import { randomHex } from "./bytes.mjs";
import { Storage } from "./deps.mjs";
import { log } from "./log.mjs";
import { IMAGE_GONE, stripImages } from "./siri.mjs";

/** 追问的请求里只有新的一句话，前文要自己记：回答之后把对话存下来，追问时按会话号取回 */
const KEY = "SiriLLMSessions";
/** 会话版本号：主动清除、切换服务商或收紧留存策略时递增，防止在途请求返回后把旧对话写回 */
const VERSION_KEY = "SiriLLMSessionVersion";
let versionSeq = 0;
/** 一段对话隔多久没有后续就忘掉（默认 10 分钟，可通过 SessionTTL 调整） */
export const KEEP_MS = 10 * 60 * 1000;
/** 最多记几段对话；每段最多几条消息、几个字（存储是整块读写，不能让它一直长） */
export const KEEP_SESSIONS = 6;
export const KEEP_MESSAGES = 24;
export const KEEP_CHARS = 24_000;
/** 单段对话保存的 Gemini 原始步骤序列化字符上限，防止思考签名与搜索结果撑爆本地存储 */
export const KEEP_STEPS_CHARS = 200_000;
/** 照片（base64）合计最多留几个字符：Surge 单个存储值最大 4MB，要给文字留足余量 */
export const KEEP_PHOTO_CHARS = 2_400_000;

/** 解析可选参数：兼容旧调用直接传入时间戳数字，或传入配置对象 */
function parseOptions(nowOrOptions) {
	if (typeof nowOrOptions === "number") return { now: nowOrOptions, ttlMs: KEEP_MS, scope: "", saveImages: false, expectedVersion: undefined };
	const opts = nowOrOptions && typeof nowOrOptions === "object" ? nowOrOptions : {};
	return { now: opts.now ?? Date.now(), ttlMs: opts.ttlMs ?? KEEP_MS, scope: opts.scope ?? "", saveImages: opts.saveImages === true, expectedVersion: opts.expectedVersion };
}

/** 读出所有已存的对话 { 会话号: { t: 最后一次回答的时间, scope?, messages } }；没有或坏了都当作空 */
function readSessions() {
	const sessions = Storage.getItem(KEY, {});
	return sessions && typeof sessions === "object" && !Array.isArray(sessions) ? sessions : {};
}

const isLiveEntry = (entry, now, ttlMs) => Boolean(entry && typeof entry === "object" && typeof entry.t === "number" && Array.isArray(entry.messages) && now - entry.t >= 0 && now - entry.t < ttlMs);

/** 判断本地存储中是否仍存在非空的会话数据 */
function hasStoredSessions() {
	const raw = Storage.getItem(KEY, null);
	return raw !== null && raw !== "";
}

/** 读取当前会话版本号（未曾变更时返回空串） */
export function getSessionVersion() {
	try {
		const raw = Storage.getItem(VERSION_KEY, "");
		return raw === null || raw === undefined ? "" : String(raw);
	} catch {
		return "";
	}
}

/** 递增会话版本号，使此前开始但尚未写回的在途请求放弃保存上下文 */
export function bumpSessionVersion({ strict = false } = {}) {
	try {
		const next = `${Date.now()}-${++versionSeq}-${randomHex(8)}`;
		const wrote = Storage.setItem(VERSION_KEY, next);
		if (wrote === false || getSessionVersion() !== next) throw new Error("无法更新会话版本号。");
		return next;
	} catch (error) {
		log.warn(`更新会话版本号失败：${error?.message ?? error}`);
		if (strict) throw error;
		return "";
	}
}

/** 仅删除会话存储键（不更新版本号），供后台惰性清理与 clearSessions 共用 */
function removeSessionsRaw() {
	try {
		const existed = hasStoredSessions();
		const removed = Storage.removeItem(KEY);
		if (hasStoredSessions() || (existed && removed === false)) {
			return { ok: false, reason: "本地存储未能删除对话历史。" };
		}
		return { ok: true, reason: "" };
	} catch (error) {
		return { ok: false, reason: error?.message ?? String(error) };
	}
}

/**
 * 清空全部已保存的对话历史并更新会话版本号。
 * 主动清除时传 `{ strict: true }`，失败会抛错而不是静默吞掉；后台自动清理默认只记录警告。
 * @param {{strict?:boolean}} [options] strict 为 true 时删除或版本更新失败直接抛出
 * @returns {boolean} 是否清除成功
 */
export function clearSessions({ strict = false } = {}) {
	let ok = true;
	let reason = "";
	// 先更新版本号，阻止并发在途请求在删除完成后再写回
	try {
		bumpSessionVersion({ strict: true });
	} catch (error) {
		ok = false;
		reason = error?.message ?? String(error);
	}
	const removed = removeSessionsRaw();
	if (!removed.ok) {
		ok = false;
		reason = reason || removed.reason;
	}
	if (!ok) {
		log.warn(`清除对话历史失败：${reason}`);
		if (strict) throw new Error(`清除对话历史失败：${reason}`);
	}
	return ok;
}

/** 写回活跃会话；没有剩余时删除存储键 */
function writeOrClear(entries) {
	if (entries.length > 0) Storage.setItem(KEY, Object.fromEntries(entries));
	else {
		const removed = removeSessionsRaw();
		if (!removed.ok) log.warn(`清理过期对话失败：${removed.reason}`);
	}
}

/** 清理已过期或损坏的会话，返回活跃会话键值对列表 */
function pruneLiveEntries(now, ttlMs) {
	const raw = readSessions();
	const all = Object.entries(raw);
	const live = all.filter(([, entry]) => isLiveEntry(entry, now, ttlMs));
	if (live.length !== all.length) {
		try {
			writeOrClear(live);
		} catch (error) {
			log.warn(`清理过期对话失败：${error?.message ?? error}`);
		}
	}
	return live;
}

/** 当前未过期的对话段数（顺手清理过期项，不更新会话版本号） */
export function countSessions(nowOrOptions) {
	const { now, ttlMs } = parseOptions(nowOrOptions);
	if (ttlMs <= 0) {
		const removed = removeSessionsRaw();
		if (!removed.ok) log.warn(`清理过期对话失败：${removed.reason}`);
		return 0;
	}
	return pruneLiveEntries(now, ttlMs).length;
}

/** 检查 geminiSteps 中是否意外携带图片数据（不原地修改步骤以免破坏签名，含图时整条剥离） */
function hasStepImage(value) {
	if (!value || typeof value !== "object") return false;
	if (Array.isArray(value)) return value.some(hasStepImage);
	if (value.type === "image" || value.inlineData || value.inline_data || value.image_url) return true;
	const mime = value.mime_type ?? value.mimeType ?? value.mime;
	if (typeof mime === "string" && /^image\//i.test(mime)) return true;
	return Object.values(value).some(hasStepImage);
}

const dropSteps = m => {
	if (!m.geminiSteps) return m;
	const { geminiSteps: _, ...rest } = m;
	return rest;
};

/** 剥离消息中的照片及含图片数据的 geminiSteps（不破坏不含图片的步骤签名） */
const stripAllImages = messages => stripImages(messages, IMAGE_GONE).map(m => (hasStepImage(m.geminiSteps) ? dropSteps(m) : m));

/** 判断已保存的会话对象中是否仍包含图片数据（含 geminiSteps 内的图片数据） */
const hasImages = sessions => Object.values(sessions).some(entry => Array.isArray(entry?.messages) && entry.messages.some(message => (Array.isArray(message?.parts) && message.parts.some(part => part?.type === "image")) || hasStepImage(message?.geminiSteps)));

/**
 * 将已保存会话中的照片全部替换为占位文字，并更新会话版本号阻止在途请求写入旧照片。
 * @param {{strict?:boolean}} [options] strict 为 true 时写入或版本更新失败直接抛出
 * @returns {boolean} 是否清理成功
 */
export function stripStoredSessionImages({ strict = false } = {}) {
	let ok = true;
	let reason = "";
	try {
		bumpSessionVersion({ strict: true });
	} catch (error) {
		ok = false;
		reason = error?.message ?? String(error);
	}
	try {
		const raw = readSessions();
		if (hasImages(raw)) {
			const stripped = Object.entries(raw).map(([id, entry]) => (entry && Array.isArray(entry.messages) ? [id, { ...entry, messages: stripAllImages(entry.messages) }] : [id, entry]));
			if (Storage.setItem(KEY, Object.fromEntries(stripped)) === false || hasImages(readSessions())) {
				ok = false;
				reason = reason || "写入本地存储失败。";
			}
		}
	} catch (error) {
		ok = false;
		reason = reason || (error?.message ?? String(error));
	}
	if (!ok) {
		log.warn(`剥离已保存会话照片失败：${reason}`);
		if (strict) throw new Error(`剥离已保存会话照片失败：${reason}`);
	}
	return ok;
}

const charsOf = messages => messages.reduce((sum, message) => sum + message.parts.reduce((count, part) => count + (part.text?.length ?? 0), 0), 0);
const stepsSize = m => (Array.isArray(m.geminiSteps) ? JSON.stringify(m.geminiSteps).length : 0);

/** 太长就从最早的开始丢，并保证开头是用户说的话 */
function fit(messages) {
	let kept = messages.slice(-KEEP_MESSAGES).map(m => (stepsSize(m) > KEEP_STEPS_CHARS ? dropSteps(m) : m));
	let steps = kept.reduce((sum, m) => sum + stepsSize(m), 0);
	while (kept.length && (kept[0].role !== "user" || charsOf(kept) > KEEP_CHARS || steps > KEEP_STEPS_CHARS)) {
		steps -= stepsSize(kept[0]);
		kept = kept.slice(1);
	}
	return kept;
}

/**
 * 照片只留最新的：从最新的一段、最新的一条往回数，合计不超过 room 个字符；更早的和放不下的换成一句说明。
 * 各段对话合起来算，纯文字的对话不占额度。不修改入参。
 */
function thinPhotos(entries, room) {
	const thin = part => {
		if (part.type !== "image") return part;
		if (part.data.length > room) return { type: "text", text: IMAGE_GONE };
		room -= part.data.length;
		return part;
	};
	const thinMessages = messages => messages.reduceRight((kept, message) => [{ ...(room === 0 && hasStepImage(message.geminiSteps) ? dropSteps(message) : message), parts: message.parts.map(thin) }, ...kept], []);
	return entries.reduceRight((kept, [id, entry]) => [[id, { ...entry, messages: thinMessages(entry.messages) }], ...kept], []);
}

/** 写进本地存储；没写进去就抛错 */
function save(entries) {
	if (Storage.setItem(KEY, Object.fromEntries(entries)) === false) throw new Error("写入本地存储失败");
}

/**
 * 取回一段对话的前文。读取时顺手清理已过期记录；服务商 scope 不一致时返回空数组。
 * @param {string} id 会话号
 * @param {number|{now?:number,ttlMs?:number,scope?:string,saveImages?:boolean,expectedVersion?:string}} [nowOrOptions] 时间戳或选项
 * @returns {{role:string,parts:object[]}[]} 前文；没存过、已过期或不属于当前服务商时是空数组
 */
export function recallConversation(id, nowOrOptions) {
	const { now, ttlMs, scope, saveImages } = parseOptions(nowOrOptions);
	if (ttlMs <= 0) {
		const removed = removeSessionsRaw();
		if (!removed.ok) log.warn(`清理对话失败：${removed.reason}`);
		return [];
	}
	const live = pruneLiveEntries(now, ttlMs);
	const found = live.find(([key]) => key === id)?.[1];
	if (!found) return [];
	if ((found.scope ?? "") !== scope) return [];
	return saveImages ? found.messages : stripAllImages(found.messages);
}

/**
 * 存下一段对话（到这次回答为止）。默认不持久化照片；切换服务商（scope 变化）时清空其他 scope 的历史。
 * 这是尽力而为：存不下不影响本次回答，只是追问时模型看不到前文。
 * @param {string} id 会话号
 * @param {{role:string,parts:object[]}[]} messages 到这次回答为止的全部消息
 * @param {number|{now?:number,ttlMs?:number,scope?:string,saveImages?:boolean,expectedVersion?:string}} [nowOrOptions] 时间戳或选项
 * @returns {boolean} 是否存成功
 */
export function rememberConversation(id, messages, nowOrOptions) {
	try {
		const { now, ttlMs, scope, saveImages, expectedVersion } = parseOptions(nowOrOptions);
		if (expectedVersion !== undefined && getSessionVersion() !== expectedVersion) {
			log.info("会话版本号已变化，跳过保存本次上下文");
			return false;
		}
		if (ttlMs <= 0) {
			const removed = removeSessionsRaw();
			if (!removed.ok) log.warn(`清理对话失败：${removed.reason}`);
			return removed.ok;
		}
		const source = saveImages ? messages : stripAllImages(messages);
		const kept = fit(source);
		const others = Object.entries(readSessions()).filter(([key, entry]) => key !== id && isLiveEntry(entry, now, ttlMs) && (!scope || entry.scope === scope));
		if (kept.length) others.push([id, { t: now, ...(scope && { scope }), messages: kept }]);
		const entries = others.slice(-KEEP_SESSIONS);
		if (entries.length === 0) {
			const removed = removeSessionsRaw();
			if (!removed.ok) log.warn(`清理对话失败：${removed.reason}`);
			return removed.ok;
		}
		const trySave = list => {
			try {
				save(list);
			} catch {
				save(list.map(([k, v]) => [k, { ...v, messages: v.messages.map(dropSteps) }]));
			}
		};
		if (saveImages) {
			try {
				save(thinPhotos(entries, KEEP_PHOTO_CHARS));
			} catch {
				// 带着照片存不进去：先丢照片，仍失败再丢 Gemini 原始步骤，至少保留文字前文
				trySave(thinPhotos(entries, 0));
			}
		} else trySave(thinPhotos(entries, 0));
		return true;
	} catch (error) {
		log.warn(`没能存下这段对话，追问时模型会看不到前文：${error?.message ?? error}`);
		return false;
	}
}
