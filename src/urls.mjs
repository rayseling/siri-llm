/**
 * 服务商地址的整理。放在单独的文件里，config.mjs（解析配置）和 custom.mjs（自定义服务商）都要用，互相引用会绕成圈。
 */

/** Azure OpenAI 没指定 api-version 时用的版本（正式发布的版本） */
export const DEFAULT_AZURE_VERSION = "2024-10-21";

/** Gemini 原生接口的地址前缀（画图用 :generateContent） */
export const GEMINI_ROOT = "https://generativelanguage.googleapis.com/v1beta";
/** Gemini 原生 Interactions API 地址（v1 稳定版，用于官方 Gemini 联网搜索） */
export const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1/interactions";

const isHost = host => {
	const pattern = new RegExp(`^https://${host.replaceAll(".", "\\.")}(?:[/:?#]|$)`, "i");
	return url => pattern.test(url.trim());
};

/**
 * 这个地址是不是 Google 的 Gemini 接口（官方的 OpenAI 兼容地址 …/v1beta/openai 也算）。
 * @param {string} url 服务商地址
 * @returns {boolean} 是 generativelanguage.googleapis.com 就返回 true
 */
export const isGeminiURL = isHost("generativelanguage.googleapis.com");

/**
 * 这个地址是不是 OpenAI 官方接口（改图走 JSON 版的 /images/edits）。
 * @param {string} url 服务商地址
 * @returns {boolean} 是 api.openai.com 就返回 true
 */
export const isOpenAIURL = isHost("api.openai.com");

/**
 * 这个地址是不是 xAI（Grok）官方接口（改图走 JSON 版的 /images/edits）。
 * @param {string} url 服务商地址
 * @returns {boolean} 是 api.x.ai 就返回 true
 */
export const isXAIURL = isHost("api.x.ai");

/**
 * 规范中转地址：必须以 http(s):// 开头；只写了域名时自动补 /v1。
 * @param {string} raw 用户填写的地址
 * @returns {string} 规范后的地址；不合法时返回空字符串
 */
export function normalizeRelayURL(raw) {
	const url = raw.trim().replace(/\/+$/, "");
	if (!/^https?:\/\/[^/\s]+/i.test(url)) return "";
	return /^https?:\/\/[^/]+$/i.test(url) ? `${url}/v1` : url;
}

/**
 * 整理 Azure OpenAI 的地址。Azure 的接口是 {资源地址}/openai/deployments/{部署名}/chat/completions?api-version=…，
 * 所以这里只留下资源地址：用户多写的 /openai、/openai/v1、/openai/deployments/…（整条接口地址）都去掉；
 * 地址后面带的 ?api-version=… 单独取出来，没带就用默认版本。不会自动补 /v1（Azure 没有这一段）。
 * @param {string} raw 用户填写的地址
 * @returns {{baseURL:string,apiVersion:string}|null} 资源地址和 api-version；不合法时返回 null
 */
export function normalizeAzureURL(raw) {
	const text = raw.trim();
	const cut = text.indexOf("?");
	const head = (cut < 0 ? text : text.slice(0, cut)).replace(/\/+$/, "");
	if (!/^https?:\/\/[^/\s]+/i.test(head)) return null;
	const query = cut < 0 ? "" : text.slice(cut + 1);
	const version = /(?:^|&)api-version=([^&#\s]+)/i.exec(query)?.[1];
	return { baseURL: head.replace(/\/openai(?:\/(?:deployments\/[^/]+(?:\/.*)?|v1(?:\/.*)?))?$/i, ""), apiVersion: version ?? DEFAULT_AZURE_VERSION };
}

/**
 * 拆出 URL 的协议、主机和端口（不依赖全局 URL，兼容最小脚本沙盒）。
 * 拒绝含 userinfo（@）、反斜杠、空白、控制字符或非法端口的地址。
 * @param {unknown} raw 原始地址
 * @returns {{scheme:string,host:string,ipv6:boolean,port:string}|null} 解析结果；不合法时返回 null
 */
function parseAuthority(raw) {
	if (typeof raw !== "string") return null;
	const text = raw.trim();
	if (!text || /[\u0000-\u0020\u007f-\uffff\\]/.test(text)) return null;
	const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)(?:[/?#]|$)/i.exec(text);
	if (!match) return null;
	const scheme = match[1].toLowerCase();
	const authority = match[2];
	if (authority.includes("@")) return null;
	let host = "";
	let port = "";
	let ipv6 = false;
	if (authority.startsWith("[")) {
		const end = authority.indexOf("]");
		if (end <= 1) return null;
		host = authority.slice(1, end).toLowerCase();
		const rest = authority.slice(end + 1);
		if (rest) {
			if (!/^:\d{1,5}$/.test(rest)) return null;
			port = rest.slice(1);
		}
		ipv6 = true;
	} else {
		const colon = authority.lastIndexOf(":");
		if (colon >= 0) {
			host = authority.slice(0, colon);
			port = authority.slice(colon + 1);
			if (!/^\d{1,5}$/.test(port)) return null;
		} else host = authority;
		host = host.toLowerCase().replace(/\.+$/, "");
		if (!host || host.includes(":")) return null;
	}
	if (port) {
		const num = Number(port);
		if (num < 1 || num > 65535) return null;
		port = String(num);
	}
	return { scheme, host, ipv6, port };
}

/**
 * 归一化 http(s) 地址的 origin（协议 + 主机 + 非默认端口），用于凭据绑定与会话隔离。
 * @param {unknown} raw 原始地址
 * @returns {string} 归一化 origin；不是合法 http(s) 地址时返回空字符串
 */
export function originOf(raw) {
	const parsed = parseAuthority(raw);
	if (!parsed || (parsed.scheme !== "http" && parsed.scheme !== "https")) return "";
	const defaultPort = parsed.scheme === "https" ? "443" : "80";
	const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : "";
	const host = parsed.ipv6 ? `[${parsed.host}]` : parsed.host;
	return `${parsed.scheme}://${host}${port}`;
}

const isPrivateIPv4 = (a, b, c) =>
	a === 0 ||
	a === 10 ||
	(a === 100 && b >= 64 && b <= 127) ||
	a === 127 ||
	(a === 169 && b === 254) ||
	(a === 172 && b >= 16 && b <= 31) ||
	(a === 192 && b === 0 && (c === 0 || c === 2)) ||
	(a === 192 && b === 168) ||
	(a === 198 && (b === 18 || b === 19)) ||
	(a === 198 && b === 51 && c === 100) ||
	(a === 203 && b === 0 && c === 113) ||
	a >= 224;

function parseStandardIPv4(text) {
	const parts = text.split(".");
	if (parts.length !== 4 || parts.some(part => !/^(?:0|[1-9]\d{0,2})$/.test(part))) return null;
	const nums = parts.map(Number);
	return nums.every(n => n <= 255) ? nums : null;
}

const isNumericHost = host => {
	const parts = host.split(".");
	return parts.length >= 1 && parts.length <= 4 && parts.every(part => /^(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)$/i.test(part));
};

function parseIPv6(raw) {
	if (!raw || raw.includes("%")) return null;
	let text = raw;
	if (text.includes(".")) {
		const last = text.lastIndexOf(":");
		if (last < 0) return null;
		const v4 = parseStandardIPv4(text.slice(last + 1));
		if (!v4) return null;
		text = `${text.slice(0, last)}:${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	if (halves.length === 1 && head.length !== 8) return null;
	if (halves.length === 2 && head.length + tail.length >= 8) return null;
	const valid = part => /^[0-9a-f]{1,4}$/.test(part);
	if (!head.every(valid) || !tail.every(valid)) return null;
	const zeros = new Array(8 - head.length - tail.length).fill(0);
	return [...head.map(p => parseInt(p, 16)), ...zeros, ...tail.map(p => parseInt(p, 16))];
}

function isPrivateIPv6(w) {
	const z03 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0;
	if (z03 && w[4] === 0 && w[5] === 0 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true;
	if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
	if (w[0] === 0x2001 && (w[1] === 0x0000 || w[1] === 0x0db8 || (w[1] === 0x0002 && w[2] === 0))) return true;
	if ((w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xff00) === 0xff00) return true;
	if (w[0] === 0x2002) return isPrivateIPv4(w[1] >>> 8, w[1] & 255, w[2] >>> 8);
	if (w[0] === 0x0064 && w[1] === 0xff9b) {
		if (w[2] === 1) return true;
		return isPrivateIPv4(w[6] >>> 8, w[6] & 255, w[7] >>> 8);
	}
	if ((z03 && w[4] === 0 && (w[5] === 0 || w[5] === 0xffff)) || (z03 && w[4] === 0xffff && w[5] === 0)) {
		return isPrivateIPv4(w[6] >>> 8, w[6] & 255, w[7] >>> 8);
	}
	return false;
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".lan", ".home", ".home.arpa", ".ts.net"];

/**
 * 校验上游返回的远程图片下载地址：仅允许默认端口 HTTPS，拒绝本地、私网、链路本地与 Tailnet 地址。
 * 注：Surge 脚本无法读取最终 DNS 解析结果，字符串校验无法防范将公网域名解析到内网的 DNS 重绑定。
 * @param {unknown} raw 图片地址
 * @returns {string} 合法返回空字符串，否则返回中文错误原因
 */
export function checkRemoteImageURL(raw) {
	if (typeof raw !== "string") return "图片地址无效。";
	if (/[\u0000-\u001f\u007f-\uffff\\]/.test(raw)) return "图片地址包含非法字符。";
	const trimmed = raw.trim();
	if (!trimmed) return "图片地址无效。";
	if (trimmed.includes(" ")) return "图片地址包含非法字符。";
	const parsed = parseAuthority(trimmed);
	if (!parsed) return "图片地址格式无效或包含账号信息。";
	if (parsed.scheme !== "https") return "只允许下载 HTTPS 图片地址。";
	if (parsed.port && parsed.port !== "443") return "图片地址只允许使用默认 HTTPS 端口。";
	if (parsed.ipv6) {
		const words = parseIPv6(parsed.host);
		if (!words || isPrivateIPv6(words)) return "拒绝访问本地、私网或保留的 IPv6 图片地址。";
		return "";
	}
	if (!/^[a-z0-9.-]+$/.test(parsed.host) || parsed.host.includes("..") || parsed.host.startsWith(".")) return "图片主机名无效。";
	const v4 = parseStandardIPv4(parsed.host);
	if (v4) return isPrivateIPv4(v4[0], v4[1], v4[2]) ? "拒绝访问本地、私网、链路本地或 Tailnet 图片地址。" : "";
	if (isNumericHost(parsed.host)) return "拒绝非标准数字形式的图片地址。";
	if (!parsed.host.includes(".") || LOCAL_SUFFIXES.some(suffix => parsed.host.endsWith(suffix))) return "拒绝访问本地或内网域名的图片地址。";
	return "";
}
