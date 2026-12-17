import { parseArgument } from "./config.mjs";
import { customName, hasSensitiveHeader, parseCustomName, parseIds, stripSensitiveHeadersText } from "./custom.mjs";
import { Storage } from "./deps.mjs";
import { normalizeRelayURL, originOf } from "./urls.mjs";

/**
 * 设置面板里保存的设置。键名和模块参数同名，值都是文字。
 * 面板里保存过的项优先于模块参数；没保存过的项仍然用模块参数（中转/自定义凭据会在 loadArgs 中按 origin 校验）。
 * 不同脚本之间要共享数据，必须用同一个显式键名（Surge 的限制），和 src/state.mjs 一样。
 *
 * v2 起将设置与凭据绑定信息合并为单对象 `{ version: 2, settings, origins }` 存入 `SiriLLMSettings`，
 * 单次写入/删除避免跨存储键在回读异常或部分失败时产生错配；读取时兼容旧版 v1 扁平格式与旧键 `SiriLLMCredOrigins`。
 */
const KEY = "SiriLLMSettings";
const LEGACY_ORIGINS_KEY = "SiriLLMCredOrigins";
const STORE_VERSION = 2;

const relayOriginOf = url => originOf(normalizeRelayURL(String(url ?? "")));
const isPlainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const toStringMap = value => (isPlainObject(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "string")) : {});

function hasStoredKey(key) {
	const raw = Storage.getItem(key, null);
	return raw !== null && raw !== "";
}

function sameStringMap(a, b) {
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && a[key] === b[key]);
}

function lockAllCredentials(settings) {
	const locked = {};
	if (Object.hasOwn(settings, "RelayKey")) locked.RelayKey = "";
	for (const name of Object.keys(settings)) {
		const parsed = parseCustomName(name);
		if (parsed && (parsed.field === "Key" || (parsed.field === "Headers" && hasSensitiveHeader(settings[name])))) locked[name] = "";
	}
	return locked;
}

/** 读出单键存储（v2）或兼容旧版 v1 扁平存储（仅在 v1 存在时回读旧键 SiriLLMCredOrigins；v2 与损坏数据一律忽略旧键） */
function readStore() {
	const raw = Storage.getItem(KEY, null);
	if (!isPlainObject(raw)) return { settings: {}, origins: {}, legacy: false };
	if (Object.hasOwn(raw, "version")) {
		if (raw.version === STORE_VERSION && isPlainObject(raw.settings) && isPlainObject(raw.origins)) {
			return { settings: toStringMap(raw.settings), origins: toStringMap(raw.origins), legacy: false };
		}
		// 未知或损坏的版本化结构（含非数字 version）：fail-closed 视为不可用，不降级成 v1 绕过绑定校验
		return { settings: {}, origins: {}, legacy: false };
	}
	const settings = toStringMap(raw);
	const legacyRaw = Storage.getItem(LEGACY_ORIGINS_KEY, null);
	const hasLegacyOrigins = legacyRaw !== null && legacyRaw !== "";
	const origins = !hasLegacyOrigins ? {} : isPlainObject(legacyRaw) ? toStringMap(legacyRaw) : lockAllCredentials(settings);
	return { settings, origins, legacy: !hasLegacyOrigins };
}

/** 单次写入 v2 对象（或删光时删除键）并回读复核；写入成功但回读失败时也已保证盘上仍是完整的 (settings, origins) 对 */
function writeStore(settings, origins) {
	if (Object.keys(settings).length > 0) {
		const record = { version: STORE_VERSION, settings, origins };
		if (Storage.setItem(KEY, record) === false) return false;
		const raw = Storage.getItem(KEY, null);
		if (!isPlainObject(raw) || raw.version !== STORE_VERSION || !isPlainObject(raw.settings) || !isPlainObject(raw.origins)) return false;
		return sameStringMap(toStringMap(raw.settings), settings) && sameStringMap(toStringMap(raw.origins), origins);
	}
	if (!hasStoredKey(KEY)) return true;
	return Storage.removeItem(KEY) !== false && !hasStoredKey(KEY);
}

/** v2 写入或清空确认成功后，尽力清理已废弃的旧绑定键（即使失败，后续 v2 读取也不会再使用它） */
function removeLegacyOrigins() {
	try {
		if (hasStoredKey(LEGACY_ORIGINS_KEY)) Storage.removeItem(LEGACY_ORIGINS_KEY);
	} catch {}
}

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
	return ids;
}

/** 校验单项凭据是否允许在当前生效 origin 下使用（防止模块参数与面板存储跨层错配或跨 origin 继承） */
function isCredentialAllowed({ keyName, urlFromSaved, credFromSaved, origins, effOrigin, modOrigin, legacy }) {
	if (credFromSaved) {
		if (Object.hasOwn(origins, keyName)) return Boolean(origins[keyName]) && origins[keyName] === effOrigin;
		// 仅纯旧版 v1（无绑定记录）允许与 URL 同在面板层且 URL 有合法 origin 的凭据；v2 缺失绑定一律 fail-closed 拒绝
		return legacy && urlFromSaved && Boolean(effOrigin);
	}
	if (urlFromSaved) {
		// 面板覆盖了 URL、凭据来自模块参数：仅当模块自身 URL 与生效 origin 一致时允许
		return Boolean(modOrigin) && modOrigin === effOrigin;
	}
	return true;
}

/** 计算写入后的凭据 origin 绑定映射；旧版 v1 迁移时固化同层 URL 的 origin，孤立凭据或 v2 缺失绑定锁定为空串 */
function computeOrigins({ prev, next, effective, set, removeSet }) {
	const nextOrigins = { ...prev.origins };
	const syncBinding = ({ credKey, urlKey, isRelay, hasValue }) => {
		const originFn = isRelay ? relayOriginOf : originOf;
		const prevHad = Object.hasOwn(prev.settings, credKey) && hasValue(prev.settings[credKey]);
		const nextHas = Object.hasOwn(next, credKey) && hasValue(next[credKey]);
		const written = Object.hasOwn(set, credKey) && !removeSet.has(credKey);
		if (!nextHas || removeSet.has(credKey)) {
			delete nextOrigins[credKey];
			return;
		}
		if (written) {
			nextOrigins[credKey] = originFn(effective[urlKey] ?? "");
		} else if (prevHad && !Object.hasOwn(prev.origins, credKey)) {
			nextOrigins[credKey] = prev.legacy && Object.hasOwn(prev.settings, urlKey) && prev.settings[urlKey] ? originFn(prev.settings[urlKey]) : "";
		}
	};

	syncBinding({ credKey: "RelayKey", urlKey: "RelayURL", isRelay: true, hasValue: Boolean });
	for (const id of collectCustomIds(prev.settings, next, prev.origins)) {
		const urlKey = customName(id, "URL");
		syncBinding({ credKey: customName(id, "Key"), urlKey, isRelay: false, hasValue: Boolean });
		syncBinding({ credKey: customName(id, "Headers"), urlKey, isRelay: false, hasValue: hasSensitiveHeader });
	}
	for (const key of Object.keys(nextOrigins)) {
		if (!Object.hasOwn(next, key)) delete nextOrigins[key];
	}
	return nextOrigins;
}

/**
 * 读出面板里保存的设置。
 * @returns {Record<string, string>} 名称 → 值；没有保存过时是空对象
 */
export const readSettings = () => readStore().settings;

function resolveEffectiveArgs(moduleArgs, { settings: saved, origins, legacy }) {
	const merged = { ...moduleArgs, ...saved };

	const effRelayOrigin = relayOriginOf(merged.RelayURL ?? "");
	const modRelayOrigin = relayOriginOf(moduleArgs.RelayURL ?? "");
	const relayKeySaved = Object.hasOwn(saved, "RelayKey");
	const relayUrlSaved = Object.hasOwn(saved, "RelayURL");
	if (merged.RelayKey && !isCredentialAllowed({ keyName: "RelayKey", urlFromSaved: relayUrlSaved, credFromSaved: relayKeySaved, origins, effOrigin: effRelayOrigin, modOrigin: modRelayOrigin, legacy })) {
		merged.RelayKey = "";
	}

	for (const id of collectCustomIds(moduleArgs, saved, origins)) {
		const urlKey = customName(id, "URL");
		const keyKey = customName(id, "Key");
		const headersKey = customName(id, "Headers");
		const effOrigin = originOf(merged[urlKey] ?? "");
		const modOrigin = originOf(moduleArgs[urlKey] ?? "");
		const urlFromSaved = Object.hasOwn(saved, urlKey);
		if (merged[keyKey] && !isCredentialAllowed({ keyName: keyKey, urlFromSaved, credFromSaved: Object.hasOwn(saved, keyKey), origins, effOrigin, modOrigin, legacy })) {
			merged[keyKey] = "";
		}
		if (hasSensitiveHeader(merged[headersKey] ?? "") && !isCredentialAllowed({ keyName: headersKey, urlFromSaved, credFromSaved: Object.hasOwn(saved, headersKey), origins, effOrigin, modOrigin, legacy })) {
			merged[headersKey] = stripSensitiveHeadersText(merged[headersKey]);
		}
	}

	return merged;
}

/**
 * 单次读取模块参数与面板存储快照，同时返回原始面板设置与校验后的生效参数，避免保存流程初期多次读取产生不一致。
 * @returns {{moduleArgs:Record<string,string>,saved:Record<string,string>,effective:Record<string,string>}} 配置快照
 */
export function loadSettingsSnapshot() {
	const moduleArgs = parseArgument(globalThis.$argument);
	const store = readStore();
	return { moduleArgs, saved: store.settings, effective: resolveEffectiveArgs(moduleArgs, store) };
}

/**
 * 当前生效的参数：模块参数，再用面板里保存的设置盖在上面，并校验中转/自定义凭据与生效 origin 的绑定。
 * 所有脚本（对话、画图、账号、面板、测试、列模型）统一从这里取配置。
 * @returns {Record<string, string>} 交给 resolveConfig 的参数
 */
export const loadArgs = () => resolveEffectiveArgs(parseArgument(globalThis.$argument), readStore());

/**
 * 保存设置（调用前要先用 normalizeValues 校验），并将设置与凭据 origin 绑定作为单个 v2 对象一次写入。
 * 若传入 beforeWrite，将在写入前基于本次最终生效配置调用（抛错则取消写入，不触碰存储）。
 * @param {{set?:Record<string,string>,remove?:string[],beforeWrite?:(effective:Record<string,string>)=>void}} change set 里的项写入；remove 里的项删掉；beforeWrite 用于写入前二次核对目标 origin
 * @returns {Record<string, string>} 保存后的全部设置
 */
export function saveSettings({ set = {}, remove = [], beforeWrite } = {}) {
	const prev = readStore();
	const removeSet = new Set(remove);
	const next = { ...prev.settings, ...set };
	for (const name of removeSet) delete next[name];
	pruneCustom(next);

	const moduleArgs = parseArgument(globalThis.$argument);
	const effective = { ...moduleArgs, ...next };
	const nextOrigins = computeOrigins({ prev, next, effective, set, removeSet });
	beforeWrite?.(effective);
	if (!writeStore(next, nextOrigins)) throw new Error("写入本地存储失败。");
	removeLegacyOrigins();
	return next;
}

/**
 * 清掉不属于任何自定义服务商的残留：编号清单 CustomIds 里已经没有的那些，它们的设置项也一起删掉（删除服务商就是改编号清单）。
 * 编号清单空了就整项删掉。
 * @param {Record<string, string>} settings 要整理的设置（直接修改）
 */
function pruneCustom(settings) {
	const ids = new Set(parseIds(settings.CustomIds));
	if (ids.size === 0) delete settings.CustomIds;
	for (const name of Object.keys(settings)) {
		const parsed = parseCustomName(name);
		if (parsed && !ids.has(parsed.id)) delete settings[name];
	}
}

/**
 * 清掉面板里保存的设置，之后用模块参数。写入或删除失败（或复核发现存储未更新）时抛出错误。
 * @param {{keepCustom?:boolean}} [options] keepCustom 为 true 时保留自定义服务商（同时保留/迁移其凭据绑定）
 */
export function clearSettings({ keepCustom = false } = {}) {
	const prev = readStore();
	const next = keepCustom ? Object.fromEntries(Object.entries(prev.settings).filter(([name]) => name === "CustomIds" || parseCustomName(name))) : {};
	const nextOrigins = keepCustom ? computeOrigins({ prev, next, effective: next, set: {}, removeSet: new Set() }) : {};
	if (!writeStore(next, nextOrigins)) throw new Error("清除本地设置失败。");
	removeLegacyOrigins();
}
