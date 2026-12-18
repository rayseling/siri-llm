import { describeAccount } from "./account.mjs";
import { ARGUMENTS } from "./arguments.mjs";
import { cachedBalance, getBalance, supportsBalance } from "./balance.mjs";
import { bytesToBase64 } from "./bytes.mjs";
import { DEFAULT_COMPOSE_PROMPT } from "./compose.mjs";
import { SESSION_TTL, TIMEOUT, defaultSystemPrompt, maskKey, normalizeRelayURL, resolveConfig, resolveImageConfig, resolveSessionTTL, sessionScopeOf } from "./config.mjs";
import { USER_AGENT } from "./constants.mjs";
import { CUSTOM_FIELDS, FORMATS, MAX_CUSTOM, TEMPLATES, customName, hasSensitiveHeader, maskHeadersText, parseCustomName, parseIds, parseProviderId, restoreHeadersText, stripSensitiveHeadersText } from "./custom.mjs";
import { describeFeatures, isEnabled } from "./features.mjs";
import { generateImage, inspectImage } from "./image.mjs";
import { failureText } from "./llm.mjs";
import { isChatModel, listModelsWithMeta } from "./models.mjs";
import { describeEntry, describeTest } from "./panel.mjs";
import { DEFAULT_PROVIDER, PROVIDERS, resolveProviderName } from "./providers.mjs";
import { bumpSessionVersion, clearSessions, countSessions, stripStoredSessionImages } from "./session.mjs";
import { clearSettings, loadArgs, loadSettingsSnapshot, readSettings, saveSettings } from "./settings.mjs";
import { isSettingName, normalizeValues } from "./settings-rules.mjs";
import { readState, recordTest, resetStats } from "./state.mjs";
import { testModel } from "./test-model.mjs";
import { THINKING_CATALOG } from "./thinking.mjs";
import { isGeminiURL, originOf } from "./urls.mjs";
import { DEFAULT_VISION_PROMPT } from "./vision.mjs";

/**
 * 设置面板的后端接口。每个操作是一个函数：收到一份 JSON，返回一份 JSON。
 * 面板里改了还没保存的值（草稿）会随「测试」「列出模型」一起提交，盖在已保存的设置上使用，
 * 所以可以先试、试好了再保存。密钥只进不出：接口永远不会把已保存的密钥发回面板。
 */

/** 各个操作最多等多少秒。浏览器等不到数据超过一分钟就会放弃，所以都要比 60 小 */
const WAIT = { test: 50, models: 15, draw: 55, balance: 8 };
const DRAW_PROMPT = "a baby penguin on an ice floe, flat illustration";
/** 版本号：打包时由 esbuild 换成 package.json 里的值（见 bundle-options.mjs）；直接运行源码（测试、本地预览）时没有，面板里显示「开发版」 */
const VERSION = typeof __SIRI_LLM_VERSION__ === "undefined" ? "" : __SIRI_LLM_VERSION__;

/** 请求有问题（令牌不对、内容不合规矩）。message 直接给用户看，status 是 HTTP 状态码 */
export class ApiError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

/**
 * 配置错误的说明里带着模块参数名，如「Grok 的密钥（GrokKey）没填」。在面板里这个括号没用，去掉。
 * 括号用 Unicode 转义写，保证打包后的脚本全是 ASCII。
 * @param {string} text 错误说明
 * @returns {string} 去掉括号里参数名的说明
 */
const plain = text => text.replace(/\uff08[A-Za-z]+\uff09/g, "");

/** 每个参数的默认值（来自模块参数表） */
const DEFAULTS = Object.fromEntries(ARGUMENTS.map(({ name, value }) => [name, value]));
/** 存密钥的那些参数：值不会出现在任何响应里 */
const SECRET_NAMES = new Set(Object.values(PROVIDERS).map(({ arg }) => `${arg}Key`));

/**
 * 给前端用的服务商清单。
 * @returns {{id:string,label:string,arg:string,format:string,model:string,relay:boolean,balance:boolean,image:{model:string}|null}[]} 服务商
 */
const describeProviders = () =>
	Object.entries(PROVIDERS).map(([id, { label, arg, format, model, image }]) => ({ id, label, arg, format, model, relay: id === "relay", balance: supportsBalance({ provider: id }), image: image ? { model: image.model } : null }));

/**
 * 把配置的结果整理成给前端看的一小段（不含密钥）。
 * @param {object} cfg resolveConfig 的结果
 * @param {object|null} image resolveImageConfig 的结果（对话配置不完整时 cfg 里没有它，所以单独传）
 * @returns {{ok:boolean,error?:string,label?:string,model?:string,image:null|{ok:boolean,label?:string,model?:string,error?:string}}} 概况
 */
function summarize(cfg, image) {
	return {
		ok: cfg.ok,
		...(cfg.ok ? {} : { error: plain(cfg.error) }),
		label: cfg.label,
		model: cfg.model,
		image: image === null ? null : image.ok ? { ok: true, label: image.label, model: image.model } : { ok: false, error: plain(image.error) },
	};
}

/**
 * 面板需要的全部信息：当前生效的设置（密钥只给遮蔽后的样子）、服务商清单、内置提示词、运行状态。
 * @returns {object} 一份 JSON
 */
export function buildView() {
	const args = loadArgs();
	const cfg = resolveConfig(args);
	const features = describeFeatures(args);
	const state = readState();
	const values = {};
	const secrets = {};
	for (const { name, value } of ARGUMENTS) {
		if (SECRET_NAMES.has(name)) {
			const key = (args[name] ?? "").replace(/^Bearer\s+/i, "");
			// 只给前端「有没有填」和遮住的样子；太短的密钥连遮住的样子也不给
			secrets[name] = key ? { hint: key.length > 12 ? maskKey(key) : "" } : null;
		} else {
			values[name] = args[name] ?? value;
		}
	}
	// 别名和大小写规范成面板里下拉选项的写法
	values.Provider = resolveProviderName(args.Provider || DEFAULT_PROVIDER) ?? values.Provider;
	values.ImageProvider = resolveProviderName(args.ImageProvider ?? "") ?? values.ImageProvider;
	const format = String(values.RelayFormat ?? "").toLowerCase();
	values.RelayFormat = format === "claude" ? "anthropic" : format || "openai";
	// 开关统一成 1 / 0（接管项没填、填空都是打开；联网搜索和追问保存照片只有填 1 才是打开）
	for (const item of features) values[item.arg] = item.enabled ? "1" : "0";
	values.WebSearch = args.WebSearch === "1" ? "1" : "0";
	values.SaveSessionImages = args.SaveSessionImages === "1" ? "1" : "0";
	// 自定义服务商：编号清单和每一份的设置；密钥只给遮蔽提示，额外请求头中的敏感头也脱敏返回
	const customIds = parseIds(args.CustomIds);
	values.CustomIds = customIds.join(",");
	for (const id of customIds) {
		for (const field of CUSTOM_FIELDS) {
			const name = customName(id, field);
			if (field === "Key") {
				const key = (args[name] ?? "").replace(/^Bearer\s+/i, "");
				secrets[name] = key ? { hint: key.length > 12 ? maskKey(key) : "" } : null;
			} else if (field === "Headers") values[name] = maskHeadersText(args[name] ?? "");
			else values[name] = args[name] ?? "";
		}
	}

	const balance = cfg.ok ? cachedBalance(cfg) : undefined;
	const test = state.test?.provider === cfg.provider && state.test?.model === cfg.model ? state.test : null;
	const records = Array.isArray(state.history) ? state.history : [];
	const finished = records.filter(entry => entry.ok === true && typeof entry.ms === "number");
	const total = (state.ok ?? 0) + (state.fail ?? 0);
	const stats = {
		ok: state.ok ?? 0,
		fail: state.fail ?? 0,
		passed: state.passed ?? 0,
		total,
		rate: total ? Math.round(((state.ok ?? 0) / total) * 100) : null,
		average: finished.length ? `${(finished.reduce((sum, entry) => sum + entry.ms, 0) / finished.length / 1000).toFixed(1)} 秒` : "",
		sessions: countSessions({ ttlMs: resolveSessionTTL(args) * 1000 }),
	};
	const origins = {};
	const relayOrig = relayOrigin(args.RelayURL);
	if (relayOrig) origins.RelayURL = relayOrig;
	for (const id of customIds) {
		const urlKey = customName(id, "URL");
		const orig = originOf(args[urlKey] ?? "");
		if (orig) origins[urlKey] = orig;
	}
	return {
		ok: true,
		version: VERSION,
		values,
		secrets,
		origins,
		saved: Object.keys(readSettings()),
		providers: describeProviders(),
		builtin: { plain: defaultSystemPrompt(false), draw: defaultSystemPrompt(true), compose: DEFAULT_COMPOSE_PROMPT, vision: DEFAULT_VISION_PROMPT },
		limits: { timeout: TIMEOUT, sessionTTL: SESSION_TTL, custom: MAX_CUSTOM },
		defaults: { userAgent: USER_AGENT },
		formats: FORMATS,
		customFields: CUSTOM_FIELDS,
		templates: TEMPLATES,
		thinkingCatalog: THINKING_CATALOG,
		features,
		stats,
		history: records.map(describeEntry),
		config: summarize(cfg, resolveImageConfig(args)),
		status: {
			test: test ? describeTest(test) : "",
			testOk: test ? test.ok : null,
			balance: balance ?? null,
			balanceSupported: cfg.ok && supportsBalance(cfg),
			accountName: describeAccount(cfg, balance),
		},
	};
}

const relayOrigin = url => originOf(normalizeRelayURL(String(url ?? "")));
/** 两个地址是否绑定在同一个合法 origin（均为空视为未变更；非空但无法解析出 origin 如含 userinfo 时一律视为跨源） */
const sameBoundOrigin = (prevUrl, nextUrl, prevOrigin, nextOrigin) => {
	const a = String(prevUrl ?? "").trim();
	const b = String(nextUrl ?? "").trim();
	return (!a && !b) || (prevOrigin !== "" && prevOrigin === nextOrigin);
};

/** 在 normalizeValues 前，将前端提交的敏感请求头占位符还原为旧值（仅当对应自定义服务商 origin 未变化时允许） */
function prepareHeadersInput(input, prevArgs, nextUrlOf) {
	if (!input || typeof input !== "object" || Array.isArray(input)) return input;
	const prepared = { ...input };
	for (const [name, raw] of Object.entries(input)) {
		if (typeof raw !== "string") continue;
		const parsed = parseCustomName(name);
		if (!parsed || parsed.field !== "Headers") continue;
		const urlKey = customName(parsed.id, "URL");
		const prevOrigin = originOf(prevArgs[urlKey] ?? "");
		const nextOrigin = originOf(nextUrlOf(urlKey));
		const allowRestore = prevOrigin !== "" && prevOrigin === nextOrigin;
		const restored = restoreHeadersText(raw, prevArgs[name] ?? "", allowRestore);
		if (!restored.ok) throw new ApiError(restored.error);
		prepared[name] = restored.value;
	}
	return prepared;
}

/** 收集本次涉及的全部自定义服务商编号 */
function collectCustomIds(...sources) {
	const ids = new Set();
	for (const src of sources) {
		if (!src || typeof src !== "object") continue;
		for (const id of parseIds(src.CustomIds)) ids.add(id);
		for (const name of Object.keys(src)) {
			const parsed = parseCustomName(name);
			if (parsed) ids.add(parsed.id);
		}
	}
	return [...ids];
}

/** 收集本次提交新动态地址凭据所对应的 URL 键：未同时提交对应 URL 的归入 required（强制 expectedOrigins），同时提交的归入 explicit */
function credentialUrlKeys(input, removeSet = new Set()) {
	const required = new Set();
	const explicit = new Set();
	if (!input || typeof input !== "object" || Array.isArray(input)) return { required, explicit };
	const hasNonEmpty = key => Object.hasOwn(input, key) && !removeSet.has(key) && (typeof input[key] === "string" || typeof input[key] === "number") && String(input[key]).trim() !== "";
	const mark = urlKey => (Object.hasOwn(input, urlKey) && !removeSet.has(urlKey) ? explicit : required).add(urlKey);
	if (hasNonEmpty("RelayKey")) mark("RelayURL");
	for (const name of Object.keys(input)) {
		const parsed = parseCustomName(name);
		if (!parsed || !hasNonEmpty(name)) continue;
		if (parsed.field === "Key" || (parsed.field === "Headers" && hasSensitiveHeader(String(input[name])))) mark(customName(parsed.id, "URL"));
	}
	return { required, explicit };
}

/** 校验前端提交凭据时所见的目标 origin 是否与当前生效地址一致；提交动态地址新凭据且未同时提交 URL 时强制要求提供，缺失或不一致均返回 409 */
function assertExpectedOrigins(expectedOrigins, readUrl, required = new Set()) {
	if (expectedOrigins !== undefined && (!expectedOrigins || typeof expectedOrigins !== "object" || Array.isArray(expectedOrigins))) {
		throw new ApiError("提交的内容格式不对。");
	}
	const entries = expectedOrigins === undefined ? [] : Object.entries(expectedOrigins);
	for (const [urlKey, expected] of entries) {
		if (typeof expected !== "string" || (urlKey !== "RelayURL" && parseCustomName(urlKey)?.field !== "URL")) {
			throw new ApiError("提交的内容格式不对。");
		}
	}
	for (const urlKey of required) {
		if (!expectedOrigins || !Object.hasOwn(expectedOrigins, urlKey)) {
			throw new ApiError("缺少目标地址校验，请回到设置重新打开面板。", 409);
		}
	}
	for (const [urlKey, expected] of entries) {
		const isRelay = urlKey === "RelayURL";
		const raw = readUrl(urlKey);
		if (raw !== undefined && raw !== null && typeof raw !== "string" && typeof raw !== "number") throw new ApiError("填的内容不是文字。");
		const text = String(raw ?? "").trim();
		const actual = isRelay ? relayOrigin(text) : originOf(text);
		if (expected !== actual || (text && !actual)) throw new ApiError("服务商地址已变化，请回到设置重新打开面板。", 409);
	}
}

/** 同时显式提交了新凭据与非空 URL 时，校验 URL 能解析出合法 origin（拒绝含 userinfo、反斜杠或非法端口的地址） */
function assertExplicitCredentialUrls(explicit, clean) {
	for (const urlKey of explicit) {
		const text = String(clean[urlKey] ?? "").trim();
		if (!text) continue;
		const actual = urlKey === "RelayURL" ? relayOrigin(text) : originOf(text);
		if (!actual) throw new ApiError("服务商地址格式无效或包含账号信息。");
	}
}

/**
 * 把面板里还没保存的修改盖在当前设置上，得到「现在保存会是什么样」的参数。
 * 地址跨 origin 变化时禁止继承旧密钥与旧敏感请求头。
 * @param {unknown} values 草稿：名称 → 用户填的文字
 * @param {Record<string, string>|undefined} expectedOrigins 前端提交凭据时看到的目标 URL origin 映射（未同时传 URL 时必填）
 * @returns {Record<string, string>} 参数
 * @throws {ApiError} 草稿里有不合规矩的值或目标 origin 缺失/已变更时
 */
function draftArgs(values, expectedOrigins) {
	const prevArgs = loadArgs();
	const raw = values ?? {};
	const hasRaw = Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
	const nextUrlOf = urlKey => (hasRaw && Object.hasOwn(raw, urlKey) ? raw[urlKey] : (prevArgs[urlKey] ?? ""));
	const { required, explicit } = credentialUrlKeys(raw);
	assertExpectedOrigins(expectedOrigins, nextUrlOf, required);
	const prepared = prepareHeadersInput(raw, prevArgs, nextUrlOf);
	const { values: clean, errors } = normalizeValues(prepared);
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	assertExplicitCredentialUrls(explicit, clean);
	const next = { ...prevArgs, ...clean };
	if (!sameBoundOrigin(prevArgs.RelayURL, next.RelayURL, relayOrigin(prevArgs.RelayURL), relayOrigin(next.RelayURL)) && !Object.hasOwn(clean, "RelayKey")) {
		next.RelayKey = "";
	}
	for (const id of collectCustomIds(prevArgs, clean)) {
		const urlKey = customName(id, "URL");
		if (sameBoundOrigin(prevArgs[urlKey], next[urlKey], originOf(prevArgs[urlKey] ?? ""), originOf(next[urlKey] ?? ""))) continue;
		const keyKey = customName(id, "Key");
		const headersKey = customName(id, "Headers");
		if (!Object.hasOwn(clean, keyKey)) next[keyKey] = "";
		if (!Object.hasOwn(clean, headersKey)) next[headersKey] = stripSensitiveHeadersText(next[headersKey] ?? "");
	}
	return next;
}

/**
 * 列模型之前，给「必填但还没填的模型名」补一个占位。自建中转没有默认模型名，
 * 不补的话，用户想先看看有哪些模型再选，却被「模型名称没填」挡住了。
 * @param {Record<string, string>} args 参数
 * @returns {Record<string, string>} 补了占位的参数
 */
function withPlaceholderModels(args) {
	const patch = {};
	const chat = resolveProviderName(args.Provider || DEFAULT_PROVIDER);
	const customId = chat && parseProviderId(chat);
	if (customId) {
		if (!args[customName(customId, "Model")]) patch[customName(customId, "Model")] = "-";
	} else if (chat && !PROVIDERS[chat].model && !args[`${PROVIDERS[chat].arg}Model`]) patch[`${PROVIDERS[chat].arg}Model`] = "-";
	const image = resolveProviderName(args.ImageProvider ?? "");
	const imageDefault = image && !parseProviderId(image) ? PROVIDERS[image].image?.model : "";
	if (image && !imageDefault && !args.ImageModel) patch.ImageModel = "-";
	return { ...args, ...patch };
}

/**
 * 保存设置。
 * @param {{set?:Record<string,string>,remove?:string[],expectedOrigins?:Record<string,string>}} body set 是改过的项；remove 是要删掉的项；expectedOrigins 是前端提交凭据时看到的目标 origin
 * @returns {object} 保存后的面板信息（若旧会话或旧照片清理失败，附带 warning）
 * @throws {ApiError} 有不合规矩的值或目标 origin 已变更时（一项都不保存）
 */
function save({ set = {}, remove = [], expectedOrigins }) {
	if (!set || typeof set !== "object" || Array.isArray(set)) throw new ApiError("提交的内容格式不对。");
	if (!Array.isArray(remove) || remove.some(name => !isSettingName(name))) throw new ApiError("要恢复的设置项不对。");
	const removeSet = new Set(remove);
	const { moduleArgs, saved: savedArgs, effective: prevArgs } = loadSettingsSnapshot();
	const nextUrlOf = urlKey => (removeSet.has(urlKey) ? (moduleArgs[urlKey] ?? "") : Object.hasOwn(set, urlKey) ? set[urlKey] : (prevArgs[urlKey] ?? ""));
	const { required, explicit } = credentialUrlKeys(set, removeSet);
	assertExpectedOrigins(expectedOrigins, nextUrlOf, required);
	const prepared = prepareHeadersInput(set, prevArgs, nextUrlOf);
	const { values, errors } = normalizeValues(prepared);
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	assertExplicitCredentialUrls(explicit, values);

	const finalSaved = { ...savedArgs, ...values };
	for (const name of removeSet) delete finalSaved[name];
	const nextArgs = { ...moduleArgs, ...finalSaved };

	// Relay 凭据与 origin 绑定：跨 origin 或 remove 导致模块参数旧 Key 错配复活时，显式写入空串覆盖
	const prevRelayOrigin = relayOrigin(prevArgs.RelayURL);
	const nextRelayOrigin = relayOrigin(nextArgs.RelayURL);
	const modRelayOrigin = relayOrigin(moduleArgs.RelayURL);
	const modRelayKey = moduleArgs.RelayKey ?? "";
	const relayKeyProvided = Object.hasOwn(values, "RelayKey") && !removeSet.has("RelayKey");
	const bothRelayRemoved = removeSet.has("RelayURL") && removeSet.has("RelayKey");
	const relaySame = sameBoundOrigin(prevArgs.RelayURL, nextArgs.RelayURL, prevRelayOrigin, nextRelayOrigin);
	if (!relaySame) {
		const safeRestore = bothRelayRemoved && modRelayOrigin !== "" && nextRelayOrigin === modRelayOrigin;
		if (!relayKeyProvided && !safeRestore && (prevArgs.RelayKey || savedArgs.RelayKey || modRelayKey)) {
			removeSet.delete("RelayKey");
			values.RelayKey = "";
		}
	} else if (removeSet.has("RelayKey")) {
		if (modRelayKey && (modRelayOrigin === "" || modRelayOrigin !== nextRelayOrigin)) {
			removeSet.delete("RelayKey");
			values.RelayKey = "";
		}
	} else if (!relayKeyProvided && !prevArgs.RelayKey && savedArgs.RelayKey) {
		// 面板中存在已被屏蔽的旧 Key（如旧版无绑定记录）：同源改路径或改其他项时一并清空，避免后续意外复活
		values.RelayKey = "";
	}

	// 自定义服务商凭据与 origin 绑定：跨 origin 变化时清空旧 Key 并剥离敏感请求头
	for (const id of collectCustomIds(prevArgs, values)) {
		const urlKey = customName(id, "URL");
		const keyKey = customName(id, "Key");
		const headersKey = customName(id, "Headers");
		const prevOrigin = originOf(prevArgs[urlKey] ?? "");
		const nextOrigin = originOf(nextArgs[urlKey] ?? "");
		const modOrigin = originOf(moduleArgs[urlKey] ?? "");
		const keyProvided = Object.hasOwn(values, keyKey) && !removeSet.has(keyKey);
		const headersProvided = Object.hasOwn(values, headersKey) && !removeSet.has(headersKey);
		if (!sameBoundOrigin(prevArgs[urlKey], nextArgs[urlKey], prevOrigin, nextOrigin)) {
			if (!keyProvided && (prevArgs[keyKey] || savedArgs[keyKey] || moduleArgs[keyKey])) {
				removeSet.delete(keyKey);
				values[keyKey] = "";
			}
			if (!headersProvided && (hasSensitiveHeader(prevArgs[headersKey] ?? "") || hasSensitiveHeader(savedArgs[headersKey] ?? "") || hasSensitiveHeader(moduleArgs[headersKey] ?? ""))) {
				removeSet.delete(headersKey);
				values[headersKey] = stripSensitiveHeadersText(prevArgs[headersKey] ?? "");
			}
		} else {
			if (removeSet.has(keyKey)) {
				if (moduleArgs[keyKey] && (modOrigin === "" || modOrigin !== nextOrigin)) {
					removeSet.delete(keyKey);
					values[keyKey] = "";
				}
			} else if (!keyProvided && !prevArgs[keyKey] && savedArgs[keyKey]) {
				values[keyKey] = "";
			}
			if (removeSet.has(headersKey)) {
				if (hasSensitiveHeader(moduleArgs[headersKey] ?? "") && (modOrigin === "" || modOrigin !== nextOrigin)) {
					removeSet.delete(headersKey);
					values[headersKey] = stripSensitiveHeadersText(moduleArgs[headersKey] ?? "");
				}
			} else if (!headersProvided && !hasSensitiveHeader(prevArgs[headersKey] ?? "") && hasSensitiveHeader(savedArgs[headersKey] ?? "")) {
				values[headersKey] = stripSensitiveHeadersText(savedArgs[headersKey] ?? "");
			}
		}
	}

	saveSettings({
		set: values,
		remove: [...removeSet],
		beforeWrite: effective => assertExpectedOrigins(expectedOrigins, urlKey => effective[urlKey] ?? "", required),
	});
	const warning = syncSessionPrivacy(prevArgs, loadArgs());
	return { ...buildView(), ...(warning && { warning: `已保存，但${warning}` }) };
}

/** 切换服务商、收紧 TTL、关闭图片保存或关闭接管时，同步清理会话并递增版本号以阻止在途请求写回；失败时返回提示文案 */
function syncSessionPrivacy(prevArgs, afterArgs) {
	const prevTTL = resolveSessionTTL(prevArgs);
	const afterTTL = resolveSessionTTL(afterArgs);
	if (sessionScopeOf(afterArgs) !== sessionScopeOf(prevArgs) || (afterTTL === 0 && prevTTL !== 0)) {
		return clearSessions() ? "" : "清理旧对话失败，请手动清除。";
	}
	const featureDisabled = ["chat", "compose", "vision"].some(id => isEnabled(prevArgs, id) && !isEnabled(afterArgs, id));
	if (prevArgs.SaveSessionImages === "1" && afterArgs.SaveSessionImages !== "1") {
		return stripStoredSessionImages() ? "" : "清理旧照片失败，请手动清除对话历史。";
	}
	if ((afterTTL < prevTTL || featureDisabled) && !bumpSessionVersion()) return "更新会话版本失败，请手动清除对话历史。";
	return "";
}

/**
 * 用草稿里的设置问模型一句话，并记下结果（Surge 里的面板也会显示）。
 * @param {{values?:object,prompt?:string,expectedOrigins?:Record<string,string>}} body values 是草稿；prompt 是要问的话，不填就问 pong；expectedOrigins 是前端提交凭据时看到的目标 origin
 * @returns {Promise<object>} { ok, label, model, ms, reply | error }
 */
async function test({ values, prompt, expectedOrigins }) {
	const cfg = resolveConfig(draftArgs(values, expectedOrigins));
	if (!cfg.ok) return { ok: false, error: plain(cfg.error) };
	const text = typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "";
	const { reply, sources, ...result } = await testModel(cfg, { ...(text && { text }), timeout: Math.min(cfg.timeout, WAIT.test) });
	recordTest(result);
	return { ok: result.ok, label: cfg.label, model: cfg.model, ms: result.ms, ...(result.ok ? { reply, ...(sources && { sources }) } : { error: result.error }) };
}

/**
 * 向服务商要模型列表，让面板里可以直接选。
 * @param {{values?:object,target?:"chat"|"image"}} body values 是草稿；target 是给对话还是给绘图选
 * @returns {Promise<object>} { ok, models, hidden } 或 { ok: false, error }。选对话模型时，名字看起来不是对话的（嵌入、语音、画图……）放在 hidden 里，其余在 models 里；选绘图模型时全在 models 里
 */
async function models({ values, target, expectedOrigins }) {
	const args = withPlaceholderModels(draftArgs(values, expectedOrigins));
	let source;
	if (target === "image") {
		const image = resolveImageConfig(args);
		if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
		if (!image.ok) return { ok: false, error: plain(image.error) };
		// Google 地址走原生 Gemini 模型列表，其余画图接口走 OpenAI 风格
		source = { ...image, format: isGeminiURL(image.baseURL) ? "gemini" : "openai", ...(args.Policy && { policy: args.Policy }) };
	} else {
		source = resolveConfig(args);
		if (!source.ok) return { ok: false, error: plain(source.error) };
	}
	try {
		const { models: all, meta } = await listModelsWithMeta(source, { timeout: WAIT.models });
		const extra = Object.keys(meta).length > 0 ? { meta } : {};
		return target === "image" ? { ok: true, models: all, hidden: [], ...extra } : { ok: true, models: all.filter(isChatModel), hidden: all.filter(id => !isChatModel(id)), ...extra };
	} catch (error) {
		return { ok: false, error: failureText(error) };
	}
}

/**
 * 用草稿里的设置画一张图（测试绘图）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是画图的描述，不填就画一只小企鹅
 * @returns {Promise<object>} { ok, label, model, ms, mime, width, height, size, b64 | error }
 */
async function draw({ values, prompt, expectedOrigins }) {
	const args = draftArgs(values, expectedOrigins);
	const image = resolveImageConfig(args);
	if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
	if (!image.ok) return { ok: false, error: plain(image.error) };
	const text = (typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "") || DRAW_PROMPT;
	const started = Date.now();
	const base = { label: image.label, model: image.model };
	try {
		const bytes = await generateImage(image, text, { timeout: WAIT.draw, ...(args.Policy && { policy: args.Policy }) });
		// 和 Siri 里画图走同样的检查，面板上能看到的才是真正能用的
		const info = inspectImage(bytes);
		return { ok: true, ...base, ms: Date.now() - started, mime: info.mime, width: info.width, height: info.height, size: bytes.length, b64: bytesToBase64(bytes) };
	} catch (error) {
		return { ok: false, ...base, ms: Date.now() - started, error: failureText(error) };
	}
}

/**
 * 重新查一次余额（忽略缓存）。
 * @returns {Promise<{ok:true,balance:string|null,accountName?:string}>} balance 为 null 表示这家查不了或没查到
 */
async function balance() {
	const cfg = resolveConfig(loadArgs());
	if (!cfg.ok || !supportsBalance(cfg)) return { ok: true, balance: null };
	const text = await getBalance(cfg, { force: true, timeout: WAIT.balance });
	return { ok: true, balance: text ?? null, accountName: describeAccount(cfg, text) };
}

const ACTIONS = {
	state: () => buildView(),
	save,
	test,
	models,
	draw,
	balance,
	/** 清掉面板里保存的设置，改回用模块参数（自定义服务商没有模块参数可退，保留）；存储清理失败返回 500 */
	reset: () => {
		const prevArgs = loadArgs();
		try {
			clearSettings({ keepCustom: true });
		} catch (error) {
			throw new ApiError(error?.message ?? "恢复默认设置失败。", 500);
		}
		const warning = syncSessionPrivacy(prevArgs, loadArgs());
		return { ...buildView(), ...(warning && { warning: `已恢复，但${warning}` }) };
	},
	/** 清除累计次数、最近一次请求和测试结果 */
	"clear-stats": () => {
		resetStats();
		return buildView();
	},
	/** 主动清除本地保存的全部对话上下文；失败时返回 500 而不假报成功 */
	"clear-sessions": () => {
		try {
			clearSessions({ strict: true });
		} catch (error) {
			throw new ApiError(error?.message ?? "清除对话历史失败。", 500);
		}
		return buildView();
	},
};

/** 面板能调用的全部操作名 */
export const ACTION_NAMES = Object.freeze(Object.keys(ACTIONS));

/**
 * 处理一次面板接口请求。
 * @param {string} action 操作名，如 save
 * @param {string|undefined} rawBody 请求体（JSON 文本）
 * @returns {Promise<object>} 响应内容（JSON）
 * @throws {ApiError} 操作不存在、请求体不是 JSON、值不合规矩时
 */
export async function handleApi(action, rawBody) {
	const handler = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
	if (!handler) throw new ApiError("没有这个操作。", 404);
	let body = {};
	if (rawBody) {
		try {
			body = JSON.parse(rawBody);
		} catch {
			throw new ApiError("提交的内容不是 JSON。");
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("提交的内容格式不对。");
	}
	return handler(body);
}
