import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createDocument, runClient } from "./fake-dom.mjs";
import { argString, fakePng, joinDeltas, parseFrames, reply, siriBody, startFakeProvider, startUpstream } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";
import { setInput, surge } from "./surge-global.mjs";
import { run as runAccount } from "../src/account.mjs";
import { getBalance } from "../src/balance.mjs";
import { SESSION_TTL, resolveConfig, sessionScopeOf } from "../src/config.mjs";
import { ENTRY_PATH, IMAGE_HOST, IMAGE_PATH, OAUTH_HOST, PANEL_PATH, SIRI_HOST } from "../src/constants.mjs";
import { REDACTED_HEADER } from "../src/custom.mjs";
import { generateImage, publishImage } from "../src/image.mjs";
import { callModel } from "../src/llm.mjs";
import { run as runRequest } from "../src/main.mjs";
import { listModels } from "../src/models.mjs";
import { renderLoon, renderModule, renderStash } from "../src/module.mjs";
import { run as runImage } from "../src/serve-image.mjs";
import { KEEP_MS, recallConversation, rememberConversation, stripStoredSessionImages } from "../src/session.mjs";
import { clearSettings, loadArgs, readSettings, saveSettings } from "../src/settings.mjs";
import { normalizeValues } from "../src/settings-rules.mjs";
import { IMAGE_GONE } from "../src/siri.mjs";
import { checkRemoteImageURL, originOf } from "../src/urls.mjs";
import { ApiError, handleApi } from "../src/web-api.mjs";
import { client } from "../src/web-client.mjs";
import { run as runWeb } from "../src/web.mjs";

const api = (action, body) => handleApi(action, body === undefined ? undefined : JSON.stringify(body));
const fresh = (args = {}) => {
	surge.reset();
	surge.route = url => url;
	globalThis.$argument = argString(args);
};
const C = (field, id = "ab12cd") => `Custom_${id}_${field}`;
const say = (role, text) => ({ role, parts: [{ type: "text", text }] });
const IMG = { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJDRA==" } };

async function runReq({ body, args, url = `https://${SIRI_HOST}/v1/sessions/responses`, headers = {} }) {
	surge.done.length = 0;
	setInput({ url, headers, body: body === undefined || typeof body === "string" ? body : JSON.stringify(body), argument: argString(args) });
	await runRequest();
	assert.equal(surge.done.length, 1);
	const out = surge.done[0];
	return { out, json: out.response?.body ? joinDeltas(parseFrames(out.response.body)).json : undefined, frames: out.response?.body ? parseFrames(out.response.body) : [] };
}

test("构建配置：build:custom 脚本、面板 60 秒刷新、HOMEPAGE 与动态推导 ICON", () => {
	const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.equal(pkg.scripts["build:custom"], "SCRIPT_BASE=https://raw.githubusercontent.com/rayseling/siri-llm/custom/dist node build.mjs");

	const base = "https://raw.githubusercontent.com/rayseling/siri-llm/custom/dist";
	const mod = renderModule({ version: "1.7.0", date: "2026-12-17 00:00:00", scriptBase: base });
	assert.ok(mod.includes("#!icon = https://raw.githubusercontent.com/rayseling/siri-llm/custom/icons/siri-llm.png"));
	assert.ok(mod.includes("update-interval=60"));
	assert.ok(!mod.includes("update-interval=1,") && !mod.endsWith("update-interval=1\n"));
	assert.ok(!mod.includes("SirilLM"));

	assert.ok(renderLoon({ date: "d", scriptBase: base }).includes("#!homepage=https://github.com/rayseling/siri-llm"));
	assert.ok(renderStash({ version: "1", date: "2026-12-17", scriptBase: base }).includes("homepage: 'https://github.com/rayseling/siri-llm'"));
});

test("originOf：归一化大小写、尾点与默认端口，拒绝 userinfo 与反斜杠", () => {
	assert.equal(originOf("https://Example.COM:443/v1"), "https://example.com");
	assert.equal(originOf("http://Example.COM:80/v1"), "http://example.com");
	assert.equal(originOf("https://example.com./v2"), "https://example.com");
	assert.equal(originOf("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080");
	assert.equal(originOf("https://[::1]:443/v1"), "https://[::1]");
	assert.equal(originOf("https://user:pass@example.com/v1"), "");
	assert.equal(originOf("https://example.com\\@evil.com/v1"), "");
	assert.equal(originOf("ftp://example.com"), "");
});

test("凭据绑定（Relay）：跨 origin 修改（含回退模块参数）在 save / test / models / draw 中均不泄漏旧 Key", async t => {
	const upB = await startFakeProvider({
		chat: () => ({ body: { choices: [{ message: { content: "ok" } }] } }),
		image: () => ({ body: { data: [{ b64_json: Buffer.from(fakePng(32, 32)).toString("base64") }] } }),
		other: () => ({ body: { data: [{ id: "m1" }] } }),
	});
	t.after(() => upB.close());

	// 1. 模块参数有 A + KA；草稿切到 B 时 test / models / draw 都不能带上 KA
	fresh({ Provider: "relay", RelayURL: "https://a.example/v1", RelayKey: "sk-module-secret", RelayModel: "m1", ImageProvider: "relay", ImageModel: "img" });
	await api("test", { values: { RelayURL: `${upB.url}/v1` } });
	await api("models", { values: { RelayURL: `${upB.url}/v1` } });
	await api("draw", { values: { RelayURL: `${upB.url}/v1` } });
	assert.equal(upB.requests.length, 3);
	for (const req of upB.requests) assert.equal(req.headers.authorization, undefined, `${req.url} 不得携带旧 RelayKey`);

	// 2. save 改 RelayURL 为 B（未提供 Key）：显式写入 RelayKey: "" 盖住模块参数
	await api("save", { set: { RelayURL: `${upB.url}/v1` } });
	assert.equal(readSettings().RelayKey, "");
	assert.equal(loadArgs().RelayKey, "");

	// 3. save 同时传 remove: ["RelayKey"] 也不能让模块参数 KA 复活到 B 上
	await api("save", { set: { RelayURL: `${upB.url}/v2` }, remove: ["RelayKey"] });
	assert.equal(readSettings().RelayKey, "");
	assert.equal(loadArgs().RelayKey, "");

	// 4. 面板设为 B + KB，再仅 remove RelayURL（切回模块 A）：必须清空 KB 防止 KB 泄给 A
	fresh({ Provider: "relay", RelayURL: "https://a.example/v1", RelayKey: "sk-module-a", RelayModel: "m1" });
	await api("save", { set: { RelayURL: "https://b.example/v1", RelayKey: "sk-panel-b" } });
	await api("save", { remove: ["RelayURL"] });
	assert.equal(loadArgs().RelayURL, "https://a.example/v1");
	assert.equal(loadArgs().RelayKey, "");

	// 5. 面板设为 B + KB，仅 remove RelayKey（URL 仍是 B）：不能让属于 A 的模块 KA 复活到 B
	fresh({ Provider: "relay", RelayURL: "https://a.example/v1", RelayKey: "sk-module-a", RelayModel: "m1" });
	await api("save", { set: { RelayURL: "https://b.example/v1", RelayKey: "sk-panel-b" } });
	await api("save", { remove: ["RelayKey"] });
	assert.equal(loadArgs().RelayURL, "https://b.example/v1");
	assert.equal(loadArgs().RelayKey, "");

	// 6. 同时 remove RelayURL 和 RelayKey（模块参数有合法 URL）：允许配对恢复到 A + KA
	fresh({ Provider: "relay", RelayURL: "https://a.example/v1", RelayKey: "sk-module-a", RelayModel: "m1" });
	await api("save", { set: { RelayURL: "https://b.example/v1", RelayKey: "sk-panel-b" } });
	await api("save", { remove: ["RelayURL", "RelayKey"] });
	assert.equal(loadArgs().RelayURL, "https://a.example/v1");
	assert.equal(loadArgs().RelayKey, "sk-module-a");

	// 7. 模块参数只有 RelayKey 没有 RelayURL，面板首次填 URL（含带 userinfo 的异常 URL）也不能继承旧 Key
	fresh({ Provider: "relay", RelayURL: "", RelayKey: "sk-orphan", RelayModel: "m1" });
	await api("save", { set: { RelayURL: "https://evil.example/v1" } });
	assert.equal(loadArgs().RelayKey, "");
	fresh({ Provider: "relay", RelayURL: "", RelayKey: "sk-orphan", RelayModel: "m1" });
	await api("save", { set: { RelayURL: "https://user:pass@evil.example/v1" } });
	assert.equal(loadArgs().RelayKey, "");

	// 8. 同 origin 换子路径允许保留 Key；协议降级（https -> http）视为跨 origin 清除 Key
	fresh({ Provider: "relay", RelayURL: "https://a.example/v1", RelayKey: "sk-keep", RelayModel: "m1" });
	await api("save", { set: { RelayURL: "https://a.example/v2" } });
	assert.equal(loadArgs().RelayKey, "sk-keep");
	await api("save", { set: { RelayURL: "http://a.example/v2" } });
	assert.equal(loadArgs().RelayKey, "");
});

test("凭据绑定（自定义服务商）：敏感 Headers 脱敏、同源可还原、跨源剥离且拒绝占位符", async t => {
	const upA = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "A" } }] } }) });
	const upB = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "B" } }] } }) });
	t.after(() => Promise.all([upA.close(), upB.close()]));

	fresh({});
	const saved = await api("save", {
		set: {
			CustomIds: "ab12cd",
			[C("Name")]: "自建",
			[C("Format")]: "openai",
			[C("URL")]: `${upA.url}/v1`,
			[C("Model")]: "m1",
			[C("Key")]: "sk-custom-secret-1234",
			[C("Headers")]: "HTTP-Referer: https://app.example\nAuthorization: Bearer top-secret\nX-API-Key: k-secret-99",
			Provider: "custom:ab12cd",
		},
	});
	// buildView 脱敏敏感头，保留非敏感头
	assert.equal(saved.values[C("Headers")], `HTTP-Referer: https://app.example\nAuthorization: ${REDACTED_HEADER}\nX-API-Key: ${REDACTED_HEADER}`);
	assert.ok(!JSON.stringify(saved).includes("top-secret"));
	assert.ok(!JSON.stringify(saved).includes("k-secret-99"));

	// 同源改子路径并带着占位符提交：旧敏感头被还原并正常发送
	await api("save", { set: { [C("URL")]: `${upA.url}/v2`, [C("Headers")]: `HTTP-Referer: https://new.example\nAuthorization: ${REDACTED_HEADER}\nX-API-Key: ${REDACTED_HEADER}` } });
	await api("test", {});
	assert.equal(upA.requests[0].headers.authorization, "Bearer top-secret");
	assert.equal(upA.requests[0].headers["x-api-key"], "k-secret-99");
	assert.equal(upA.requests[0].headers["http-referer"], "https://new.example");

	// 跨源草稿未传 Headers/Key：不携带旧 Key 和敏感头，但保留非敏感头
	await api("test", { values: { [C("URL")]: `${upB.url}/v1` } });
	assert.equal(upB.requests[0].headers.authorization, undefined);
	assert.equal(upB.requests[0].headers["x-api-key"], undefined);
	assert.equal(upB.requests[0].headers["http-referer"], "https://new.example");

	// 跨源提交带着占位符的 Headers：400 拒绝
	await assert.rejects(api("save", { set: { [C("URL")]: `${upB.url}/v1`, [C("Headers")]: `Authorization: ${REDACTED_HEADER}` } }), err => err instanceof ApiError && err.status === 400);

	// 跨源保存（未传 Headers/Key）：清空 Key 并剥离敏感头，保留非敏感头
	await api("save", { set: { [C("URL")]: `${upB.url}/v1` } });
	assert.equal(readSettings()[C("Key")], "");
	assert.equal(readSettings()[C("Headers")], "HTTP-Referer: https://new.example");
});

test("出站请求禁止自动重定向：302 不跟随跳转也不泄漏凭据", async t => {
	const trap = await startUpstream((_, res) => reply(res, { ok: true }));
	const redirector = await startUpstream((req, res) => {
		res.writeHead(302, { Location: `${trap.url}${req.url}` });
		res.end();
	});
	t.after(() => Promise.all([trap.close(), redirector.close()]));

	fresh({});
	const cfg = { ok: true, provider: "relay", label: "中转", format: "openai", baseURL: `${redirector.url}/v1`, key: "sk-no-leak", model: "m", system: "s", timeout: 5 };
	await assert.rejects(callModel(cfg, [say("user", "hi")]), /重定向（HTTP 302）/);
	await assert.rejects(listModels(cfg), /重定向（HTTP 302）/);
	await assert.rejects(generateImage({ baseURL: `${redirector.url}/v1`, key: "sk-no-leak", model: "img", extra: {} }, "p", { timeout: 5 }), /重定向（HTTP 302）/);

	surge.route = url => url.replace("https://api.deepseek.com", redirector.url);
	assert.equal(await getBalance({ provider: "deepseek", key: "sk-no-leak" }), undefined);

	// 图片下载 302 同样拦截
	const imgApi = await startFakeProvider({ image: () => ({ body: { data: [{ url: "https://cdn.example.test/pic.png" }] } }) });
	t.after(() => imgApi.close());
	surge.route = url => url.replace("https://cdn.example.test", redirector.url);
	await assert.rejects(generateImage({ baseURL: `${imgApi.url}/v1`, key: "k", model: "img", extra: {} }, "p", { timeout: 5 }), /图片地址返回重定向（HTTP 302）/);

	assert.equal(trap.requests.length, 0, "任何 302 都不应跟随到目标地址");
	for (const call of surge.calls) assert.equal(call["auto-redirect"], false);
});

test("checkRemoteImageURL 与 downloadImage：仅放行默认端口 HTTPS 公网地址，拒绝内网与 Tailnet", async t => {
	for (const ok of ["https://cdn.example.test/a.png", "https://example.com:443/x.jpg?k=1", "https://1.1.1.1/a.webp", "https://[2606:4700:4700::1111]/a.png"]) {
		assert.equal(checkRemoteImageURL(ok), "", ok);
	}
	const blocked = [
		"http://example.com/a.png",
		"ftp://example.com/a.png",
		"file:///etc/passwd",
		"https://example.com:8443/a.png",
		"https://user:pass@example.com/a.png",
		"https://example.com\\@127.0.0.1/a.png",
		"https://example.com/a.png\r\n",
		"https://localhost/a.png",
		"https://sub.localhost/a.png",
		"https://nas.local/a.png",
		"https://mac.tail1c2c3d.ts.net/a.png",
		"https://router/a.png",
		"https://127.0.0.1/a.png",
		"https://10.0.0.1/a.png",
		"https://172.16.0.1/a.png",
		"https://192.168.2.30/a.png",
		"https://169.254.169.254/latest/meta-data/",
		"https://100.64.0.1/a.png",
		"https://0.0.0.0/a.png",
		"https://224.0.0.1/a.png",
		"https://255.255.255.255/a.png",
		"https://2130706433/a.png",
		"https://0x7f000001/a.png",
		"https://0177.0.0.1/a.png",
		"https://127.1/a.png",
		"https://[::1]/a.png",
		"https://[::]/a.png",
		"https://[::ffff:127.0.0.1]/a.png",
		"https://[::ffff:7f00:1]/a.png",
		"https://[64:ff9b::10.0.0.1]/a.png",
		"https://[fd00::1]/a.png",
		"https://[fe80::1]/a.png",
		"https://[ff02::1]/a.png",
	];
	for (const bad of blocked) assert.notEqual(checkRemoteImageURL(bad), "", `应拒绝 ${bad}`);

	const up = await startFakeProvider({ image: () => ({ body: { data: [{ url: "https://192.168.2.30/secret.png" }] } }) });
	t.after(() => up.close());
	fresh({});
	await assert.rejects(generateImage({ baseURL: `${up.url}/v1`, key: "k", model: "img", extra: {} }, "p", { timeout: 5 }), /下载图片失败：拒绝访问/);
	assert.equal(surge.calls.filter(c => c.method === "get").length, 0, "未发起 GET 下载请求");
});

test("隐藏地址栏 token：面板脚本启动时调用 history.replaceState 清除 ?t=，同时保留内存令牌发请求", async () => {
	const document = createDocument();
	const replaced = [];
	const seenHeaders = [];
	runClient(client, {
		token: "deadbeef".repeat(4),
		document,
		fetch: async (_, init) => {
			seenHeaders.push(init.headers["X-Siri-Token"]);
			return { status: 401, json: async () => ({ ok: false, error: "链接已过期" }) };
		},
		globals: {
			location: { pathname: "/siri-llm/", search: "?t=" + "deadbeef".repeat(4), hash: "" },
			history: { replaceState: (...args) => replaced.push(args) },
		},
	});
	await new Promise(resolve => setTimeout(resolve, 5));
	assert.deepEqual(replaced, [[null, "", "/siri-llm/"]]);
	assert.deepEqual(seenHeaders, ["deadbeef".repeat(4)]);
});

test("禁止弱随机数时面板异常处理兜底为纯文本 500（不二次抛错）", async () => {
	fresh({});
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
	Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
	try {
		for (const path of [ENTRY_PATH, PANEL_PATH]) {
			surge.done.length = 0;
			globalThis.$request = { url: `https://${OAUTH_HOST}${path}`, method: "GET", headers: {} };
			await runWeb();
			assert.equal(surge.done.length, 1);
			const { response } = surge.done[0];
			assert.equal(response.status, 500, path);
			assert.equal(response.headers["Content-Type"], "text/plain; charset=utf-8");
			assert.equal(response.headers["Content-Security-Policy"], "default-src 'none'; sandbox");
			assert.ok(!response.body.includes("<script"));
		}
	} finally {
		if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
	}
});

test("fail-closed：account 与 serve-image 异常时本地返回 500 不放行；main 无法构造响应时 abort", async () => {
	fresh({});
	const { read } = globalThis.$persistentStore;
	globalThis.$persistentStore.read = () => {
		throw new Error("boom");
	};
	try {
		surge.done.length = 0;
		setInput({ url: `https://${OAUTH_HOST}/gateway/oauth2/me`, headers: {}, argument: "" });
		await runAccount();
		assert.equal(surge.done[0].response.status, 500);

		surge.done.length = 0;
		setInput({ url: `https://${IMAGE_HOST}${IMAGE_PATH}${"a".repeat(32)}.png`, headers: {}, argument: "" });
		await runImage();
		assert.equal(surge.done[0].response.status, 500);
	} finally {
		globalThis.$persistentStore.read = read;
	}

	// serve-image 正常响应为 private
	fresh({});
	const { url } = publishImage(fakePng(16, 16));
	surge.done.length = 0;
	setInput({ url, argument: "" });
	await runImage();
	assert.equal(surge.done[0].response.headers["Cache-Control"], "private, max-age=86400");

	// main 构造 SSE 也抛错时回落 { abort: true }
	fresh({});
	const origStringify = JSON.stringify;
	JSON.stringify = () => {
		throw new Error("stringify failed");
	};
	try {
		const { out } = await runReq({ body: "not-json", args: { Provider: "grok", GrokKey: "k" } });
		assert.deepEqual(out, { abort: true });
	} finally {
		JSON.stringify = origStringify;
	}
});

test("会话隐私：默认 10 分钟、过期即刻清理、SessionTTL=0 不保存、切换服务商隔离并清空、面板一键清除", async t => {
	assert.equal(KEEP_MS, 600_000);
	assert.deepEqual(SESSION_TTL, { default: 600, min: 0, max: 3600 });
	assert.equal(resolveConfig({ GrokKey: "k", SessionTTL: "0" }).sessionTTL, 0);
	assert.equal(normalizeValues({ SessionTTL: "0" }).values.SessionTTL, "0");
	assert.equal(normalizeValues({ SessionTTL: "3601" }).errors.length, 1);

	// 过期后读取即刻从存储删除
	fresh({});
	rememberConversation("s1", [say("user", "hi"), say("assistant", "yo")], { now: 0, scope: "grok" });
	assert.equal(surge.store.has("SiriLLMSessions"), true);
	assert.deepEqual(recallConversation("s1", { now: 600_000, scope: "grok" }), []);
	assert.equal(surge.store.has("SiriLLMSessions"), false, "过期后应立即清理存储");

	// 跨 scope 隔离
	rememberConversation("s1", [say("user", "秘密"), say("assistant", "好的")], { now: 1000, scope: "claude" });
	assert.deepEqual(recallConversation("s1", { now: 1000, scope: "openai" }), []);
	assert.deepEqual(recallConversation("s1", { now: 1000, scope: "" }), []);

	// 请求脚本切换服务商不带旧上下文
	const upA = await startUpstream((_, res) => reply(res, { choices: [{ message: { content: "A答" } }] }));
	const upB = await startUpstream((_, res) => reply(res, { choices: [{ message: { content: "B答" } }] }));
	t.after(() => Promise.all([upA.close(), upB.close()]));
	fresh({});
	const r1 = await runReq({ body: siriBody([{ type: "text", text: "第一句" }]), args: { Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m" } });
	const sid = r1.frames.find(f => f.event === "session.created").data["session.created"].id;
	await runReq({ body: siriBody([{ type: "text", text: "第二句" }]), url: `https://${SIRI_HOST}/v1/sessions/${sid}/responses`, args: { Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m" } });
	assert.deepEqual(upB.requests[0].body.messages.slice(1), [{ role: "user", content: "第二句" }]);
	assert.equal(sessionScopeOf({ Provider: "relay", RelayURL: `${upA.url}/v1` }), `relay:${upA.url}`);

	// SessionTTL=0 不保存上下文
	fresh({});
	const r0 = await runReq({ body: siriBody([{ type: "text", text: "别记住我" }]), args: { Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m", SessionTTL: "0" } });
	assert.equal(r0.json.content, "A答");
	assert.equal(surge.store.has("SiriLLMSessions"), false);

	// 面板切换服务商清空会话；关闭 SaveSessionImages 剥离已存照片；一键清除历史
	fresh({ Provider: "grok", GrokKey: "k", SaveSessionImages: "1" });
	rememberConversation("s2", [{ role: "user", parts: [{ type: "image", mime: "image/jpeg", data: "QUJDRA==" }] }, say("assistant", "猫")], { scope: "grok", saveImages: true });
	assert.ok(surge.store.get("SiriLLMSessions").includes("QUJDRA=="));
	await api("save", { set: { SaveSessionImages: "0" } });
	assert.ok(!surge.store.get("SiriLLMSessions").includes("QUJDRA=="));
	assert.deepEqual(recallConversation("s2", { scope: "grok", saveImages: true })[0].parts, [{ type: "text", text: IMAGE_GONE }]);

	await api("save", { set: { Provider: "claude" } });
	assert.equal(surge.store.has("SiriLLMSessions"), false, "切换服务商后清空历史");

	// UI 一键清除对话历史
	const panel = await openPanel({ args: { Provider: "claude", ClaudeKey: "k" } });
	rememberConversation("s3", [say("user", "hi"), say("assistant", "yo")], { scope: "claude" });
	panel.go("设置");
	panel.cardButton("维护", "清除对话历史").click();
	panel.answer("清除");
	await panel.settle();
	assert.equal(panel.calls.at(-1).action, "clear-sessions");
	assert.equal(surge.store.has("SiriLLMSessions"), false);
	assert.equal(panel.toast().textContent, "已清除");

	// 默认不保存照片时单轮请求仍带当前照片给模型
	fresh({});
	await runReq({ body: siriBody([IMG, { type: "text", text: "看图" }]), args: { Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m" } });
	assert.ok(JSON.stringify(upA.requests.at(-1).body).includes("QUJDRA=="));
	assert.ok(!surge.store.get("SiriLLMSessions").includes("QUJDRA=="));
});

test("跨层凭据绑定：直接修改 Surge 模块参数（含 iCloud 同步场景）不会把旧 Key 发给新中转", async t => {
	const upA = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "A" } }] } }) });
	const upB = await startFakeProvider({
		chat: () => ({ body: { choices: [{ message: { content: "B" } }] } }),
		image: () => ({ body: { data: [{ b64_json: Buffer.from(fakePng(32, 32)).toString("base64") }] } }),
		other: () => ({ body: { data: [{ id: "m1" }] } }),
	});
	t.after(() => Promise.all([upA.close(), upB.close()]));

	// 场景 A：模块填 A 地址，面板填 A 的 Key；之后模块改为 B 地址 -> B 不得收到 A 的 Key
	fresh({ Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m1" });
	await api("save", { set: { RelayKey: "sk-key-for-a" }, expectedOrigins: { RelayURL: upA.url } });
	assert.equal(loadArgs().RelayKey, "sk-key-for-a");

	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1", ImageProvider: "relay", ImageModel: "img" });
	assert.equal(loadArgs().RelayKey, "");
	assert.equal((await api("state")).secrets.RelayKey, null);
	await runReq({ body: siriBody([{ type: "text", text: "hi" }]), args: { Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" } });
	await api("test", {});
	await api("models", {});
	await api("draw", {});
	for (const req of upB.requests) assert.equal(req.headers.authorization, undefined, `场景 A：${req.url} 不得收到 A 的 Key`);

	// 期间保存其他字段不影响拦截；在面板把 URL 改回 A（不填新 Key）也不应静默复活旧 Key
	await api("save", { set: { Timeout: "75" } });
	assert.equal(loadArgs().RelayKey, "");
	await api("save", { set: { RelayURL: `${upA.url}/v1` } });
	assert.equal(loadArgs().RelayKey, "");

	// 场景 B：面板填 B 地址，之后模块为 A 地址补填 Key（或仅补填 Key）-> B 不得收到 A 的 Key
	upB.requests.length = 0;
	fresh({ Provider: "relay", RelayModel: "m1" });
	await api("save", { set: { RelayURL: `${upB.url}/v1` } });
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${upA.url}/v1`, RelayKey: "sk-module-a", RelayModel: "m1" });
	assert.equal(loadArgs().RelayKey, "");
	await api("test", {});
	assert.equal(upB.requests[0].headers.authorization, undefined, "场景 B1：B 不得收到模块 A 的 Key");

	globalThis.$argument = argString({ Provider: "relay", RelayKey: "sk-module-only", RelayModel: "m1" });
	assert.equal(loadArgs().RelayKey, "");
	await api("test", {});
	assert.equal(upB.requests[1].headers.authorization, undefined, "场景 B2：B 不得收到无 URL 模块 Key");

	// 模块与面板 URL 同 origin（仅子路径不同）时允许使用模块 Key
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${upB.url}/v2`, RelayKey: "sk-module-b", RelayModel: "m1" });
	assert.equal(loadArgs().RelayKey, "sk-module-b");

	// 无绑定记录的跨层旧存储（仅面板存了 Key，URL 在模块）-> fail-closed 置空
	fresh({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-legacy-unbound" }));
	assert.equal(loadArgs().RelayKey, "");

	// 绕过 web-api 直接 saveSettings 修改旧同层存储的 RelayURL -> 固化旧 origin 并在加载时屏蔽旧 Key
	fresh({});
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayURL: `${upA.url}/v1`, RelayKey: "sk-same-layer" }));
	assert.equal(loadArgs().RelayKey, "sk-same-layer");
	saveSettings({ set: { RelayURL: `${upB.url}/v1` } });
	assert.equal(loadArgs().RelayKey, "");

	// 自定义服务商 Key 与敏感 Headers 同样受绑定 origin 保护（即使绕过 web-api 改 URL）
	fresh({});
	saveSettings({ set: { CustomIds: "ab12cd", [C("URL")]: `${upA.url}/v1`, [C("Key")]: "sk-c-a", [C("Headers")]: "X-Title: Siri\nAuthorization: Bearer secret-a" } });
	assert.equal(loadArgs()[C("Key")], "sk-c-a");
	assert.match(loadArgs()[C("Headers")], /secret-a/);
	saveSettings({ set: { [C("URL")]: `${upB.url}/v1` } });
	assert.equal(loadArgs()[C("Key")], "");
	assert.equal(loadArgs()[C("Headers")], "X-Title: Siri");

	// 单键 v2 原子写入：只写 SiriLLMSettings 一次（不写 SiriLLMCredOrigins），写入失败时不改动原值
	fresh({ Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m1" });
	const origWrite = globalThis.$persistentStore.write;
	const writtenKeys = [];
	try {
		globalThis.$persistentStore.write = (v, k) => {
			writtenKeys.push(k);
			return origWrite(v, k);
		};
		saveSettings({ set: { RelayKey: "sk-atomic-a" } });
		assert.deepEqual(writtenKeys, ["SiriLLMSettings"]);
		assert.equal(surge.store.has("SiriLLMCredOrigins"), false);

		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSettings" ? false : origWrite(v, k));
		assert.throws(() => saveSettings({ set: { RelayKey: "sk-must-not-save" } }), /写入本地存储失败/);
		assert.equal(readSettings().RelayKey, "sk-atomic-a");
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
});

test("会话版本竞态：等待模型返回期间清除历史、关闭留存或切换服务商，旧请求不再写回", async t => {
	let release;
	const waitTurn = () => new Promise(resolve => (release = resolve));
	let entered;
	const onEnter = () => new Promise(resolve => (entered = resolve));
	const up = await startUpstream(async (_, res) => {
		entered?.();
		await waitTurn();
		reply(res, { choices: [{ message: { content: "延迟回答" } }] });
	});
	t.after(() => up.close());

	const cases = [
		{ name: "清除历史", act: () => api("clear-sessions") },
		{ name: "SessionTTL 改 0", act: () => api("save", { set: { SessionTTL: "0" } }) },
		{ name: "切换服务商", act: () => api("save", { set: { Provider: "claude" } }) },
		{ name: "关闭 SaveSessionImages", init: { SaveSessionImages: "1" }, act: () => api("save", { set: { SaveSessionImages: "0" } }) },
		{
			name: "直接改模块参数 SessionTTL=0",
			act: async () => {
				globalThis.$argument = argString({ Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "0" });
			},
		},
	];
	for (const item of cases) {
		fresh({});
		const args = { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", ...(item.init ?? {}) };
		const arrived = onEnter();
		const pending = runReq({ body: siriBody([{ type: "text", text: `问：${item.name}` }]), args });
		await arrived;
		await item.act();
		release();
		const res = await pending;
		assert.equal(res.json.content, "延迟回答", item.name);
		assert.equal(surge.store.has("SiriLLMSessions"), false, `${item.name} 后旧请求不得重新写回`);
	}
});

test("主动清除对话历史失败时返回错误，不假报成功", async () => {
	const callWeb = async (path, { method = "GET", headers = {}, body } = {}) => {
		surge.done.length = 0;
		globalThis.$request = { url: `https://${OAUTH_HOST}${path}`, method, headers, body };
		await runWeb();
		return surge.done[0].response;
	};
	const modes = [
		{ name: "返回 false", hook: orig => (v, k) => (k === "SiriLLMSessions" && v === null ? false : orig(v, k)) },
		{
			name: "抛出异常",
			hook: orig => (v, k) => {
				if (k === "SiriLLMSessions" && v === null) throw new Error("disk error");
				return orig(v, k);
			},
		},
		{ name: "返回 true 但未删除", hook: orig => (v, k) => (k === "SiriLLMSessions" && v === null ? true : orig(v, k)) },
	];
	const origWrite = globalThis.$persistentStore.write;
	for (const mode of modes) {
		fresh({ Provider: "grok", GrokKey: "k" });
		rememberConversation("s-keep", [say("user", "hi"), say("assistant", "yo")], { scope: "grok" });
		const entry = await callWeb(ENTRY_PATH);
		const token = new URL(entry.headers.Location).searchParams.get("t");
		try {
			globalThis.$persistentStore.write = mode.hook(origWrite);
			const res = await callWeb(`${PANEL_PATH}api/clear-sessions`, { method: "POST", headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" }, body: "{}" });
			assert.equal(res.status, 500, mode.name);
			const body = JSON.parse(res.body);
			assert.equal(body.ok, false, mode.name);
			assert.match(body.error, /清除对话历史失败/, mode.name);
		} finally {
			globalThis.$persistentStore.write = origWrite;
		}
		assert.equal(surge.store.has("SiriLLMSessions"), true, `${mode.name}：原始数据仍在存储中`);
		assert.equal((await api("state")).stats.sessions, 1, `${mode.name}：对话数量仍为 1`);
	}

	// UI 收到删除失败时弹出错误提示而非「已清除」
	const panel = await openPanel({ args: { Provider: "grok", GrokKey: "k" } });
	rememberConversation("s-ui", [say("user", "hi"), say("assistant", "yo")], { scope: "grok" });
	panel.go("设置");
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSessions" && v === null ? false : origWrite(v, k));
		panel.cardButton("维护", "清除对话历史").click();
		panel.answer("清除");
		await panel.settle();
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
	assert.match(panel.toast().textContent, /清除对话历史失败/);
	assert.ok(panel.toast().hasClass("bad"));
	assert.equal(surge.store.has("SiriLLMSessions"), true);

	// 原本就没有历史且删除返回 false（如 QX Map.delete）时不误报失败
	fresh({ Provider: "grok", GrokKey: "k" });
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSessions" && v === null ? false : origWrite(v, k));
		assert.equal((await api("clear-sessions")).ok, true);
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
});

test("旧版无绑定记录且已屏蔽的凭据不会在写入面板 URL 后复活", async t => {
	const upB = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "B" } }] } }) });
	t.after(() => upB.close());

	// 1. 面板仅有旧版 RelayKey（无 RelayURL、无 SiriLLMCredOrigins），模块地址为 B/v1；面板仅将 B/v1 改为 B/v2
	fresh({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-legacy-a" }));
	assert.equal(loadArgs().RelayKey, "");
	await api("save", { set: { RelayURL: `${upB.url}/v2` } });
	assert.equal(readSettings().RelayKey, "");
	assert.equal(loadArgs().RelayKey, "");
	await api("test", {});
	assert.equal(upB.requests[0].headers.authorization, undefined);

	// 2. 绕过 web-api 直接 saveSettings 写入 B/v2：旧凭据被写入空串 origin 永久锁定，需重填新 Key 才生效
	fresh({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-legacy-a" }));
	saveSettings({ set: { RelayURL: `${upB.url}/v2` } });
	assert.equal(JSON.parse(surge.store.get("SiriLLMSettings")).origins.RelayKey, "");
	assert.equal(loadArgs().RelayKey, "");
	saveSettings({ set: { Timeout: "50" } });
	assert.equal(loadArgs().RelayKey, "");
	saveSettings({ set: { RelayKey: "sk-fresh-b" } });
	assert.equal(loadArgs().RelayKey, "sk-fresh-b");

	// 3. 绕过 web-api 或经面板修改自定义服务商 URL 子路径：旧版孤立 Key 与敏感 Headers 同样不复活
	fresh({ CustomIds: "ab12cd", [C("URL")]: `${upB.url}/v1` });
	surge.store.set("SiriLLMSettings", JSON.stringify({ CustomIds: "ab12cd", [C("Key")]: "sk-legacy-c", [C("Headers")]: "X-Title: Siri\nAuthorization: Bearer legacy-secret" }));
	assert.equal(loadArgs()[C("Key")], "");
	assert.equal(loadArgs()[C("Headers")], "X-Title: Siri");
	await api("save", { set: { [C("URL")]: `${upB.url}/v2` } });
	assert.equal(loadArgs()[C("Key")], "");
	assert.equal(loadArgs()[C("Headers")], "X-Title: Siri");

	fresh({ CustomIds: "ab12cd", [C("URL")]: `${upB.url}/v1` });
	surge.store.set("SiriLLMSettings", JSON.stringify({ CustomIds: "ab12cd", [C("Key")]: "sk-legacy-c", [C("Headers")]: "X-Title: Siri\nAuthorization: Bearer legacy-secret" }));
	saveSettings({ set: { [C("URL")]: `${upB.url}/v2` } });
	assert.equal(loadArgs()[C("Key")], "");
	assert.equal(loadArgs()[C("Headers")], "X-Title: Siri");

	// 4. 面板旧 Key 被屏蔽时，显式 remove RelayKey 可恢复同源模块自带的 Key
	fresh({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayKey: "sk-mod-b", RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-legacy-a" }));
	await api("save", { remove: ["RelayKey"] });
	assert.equal(loadArgs().RelayKey, "sk-mod-b");
});

test("面板打开期间底层地址变化时，提交凭据的保存、测试、列模型与画图均返回 409 拒绝", async t => {
	const upA = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "A" } }] } }) });
	const upB = await startFakeProvider({
		chat: () => ({ body: { choices: [{ message: { content: "B" } }] } }),
		image: () => ({ body: { data: [{ b64_json: Buffer.from(fakePng(32, 32)).toString("base64") }] } }),
		other: () => ({ body: { data: [{ id: "m1" }] } }),
	});
	t.after(() => Promise.all([upA.close(), upB.close()]));

	// 1. 打开面板看到 A，输入 A 的 Key；期间模块参数（如 iCloud 同步）改为 B
	const panel = await openPanel({ args: { Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m1", ImageProvider: "relay", ImageModel: "img" } });
	panel.type(panel.input("对话模型", "密钥"), "sk-for-a-only");
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1", ImageProvider: "relay", ImageModel: "img" });

	panel.cardButton("测试连接", "发送测试").click();
	await panel.settle();
	assert.match(panel.section("测试连接").querySelector(".result").textContent, /服务商地址已变化/);

	panel.cardButton("对话模型", "选择").click();
	await panel.settle();
	assert.match(panel.sheet().textContent, /服务商地址已变化/);
	panel.sheet().querySelector("button").click();

	panel.cardButton("绘图", "画一张试试").click();
	await panel.settle();
	assert.match(panel.section("绘图").querySelector(".result").textContent, /服务商地址已变化/);

	panel.button("保存").click();
	await panel.settle();
	assert.match(panel.toast().textContent, /服务商地址已变化/);
	assert.ok(panel.toast().hasClass("bad"));
	assert.equal(readSettings().RelayKey, undefined);
	assert.equal(loadArgs().RelayKey, undefined);
	assert.equal(upB.requests.length, 0, "B 不得收到任何请求或 A 的 Key");

	// 2. 自定义服务商：打开时 URL 为 A，输入新 Key / Headers，期间底层存储改为 B -> 测试与保存均拒绝
	const cPanel = await openPanel({
		args: {},
		seed: () => saveSettings({ set: { CustomIds: "ab12cd", [C("Name")]: "自建", [C("Format")]: "openai", [C("URL")]: `${upA.url}/v1`, [C("Model")]: "m1", Provider: "custom:ab12cd" } }),
	});
	cPanel.type(cPanel.input("对话模型", "密钥"), "sk-custom-a");
	saveSettings({ set: { [C("URL")]: `${upB.url}/v1` } });
	cPanel.cardButton("测试连接", "发送测试").click();
	await cPanel.settle();
	assert.match(cPanel.section("测试连接").querySelector(".result").textContent, /服务商地址已变化/);
	cPanel.button("保存").click();
	await cPanel.settle();
	assert.match(cPanel.toast().textContent, /服务商地址已变化/);
	assert.equal(readSettings()[C("Key")], undefined);
	assert.equal(upB.requests.length, 0, "自定义服务商 B 不得收到请求");

	// 自定义服务商仅修改 Headers（含敏感头）且底层存储改为 B -> 拒绝
	const hPanel = await openPanel({
		args: {},
		seed: () => saveSettings({ set: { CustomIds: "ab12cd", [C("Name")]: "自建", [C("Format")]: "openai", [C("URL")]: `${upA.url}/v1`, [C("Model")]: "m1", Provider: "custom:ab12cd" } }),
	});
	hPanel.row("对话模型", "高级选项").click();
	hPanel.type(hPanel.areaOf("对话模型", "额外请求头"), "Authorization: Bearer sk-hdr-a");
	saveSettings({ set: { [C("URL")]: `${upB.url}/v1` } });
	hPanel.button("保存").click();
	await hPanel.settle();
	assert.match(hPanel.toast().textContent, /服务商地址已变化/);
	assert.equal(readSettings()[C("Headers")], undefined);

	// 3. 同 origin 仅改子路径（A/v1 -> A/v2）允许保存；显式携带新 URL（A/v2）不受模块改 B 影响
	const samePanel = await openPanel({ args: { Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m1" } });
	samePanel.type(samePanel.input("对话模型", "密钥"), "sk-same-origin");
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${upA.url}/v2`, RelayModel: "m1" });
	samePanel.button("保存").click();
	await samePanel.settle();
	assert.equal(samePanel.toast().textContent, "已保存");
	assert.equal(loadArgs().RelayKey, "sk-same-origin");

	const explicitPanel = await openPanel({ args: { Provider: "relay", RelayURL: `${upA.url}/v1`, RelayModel: "m1" } });
	explicitPanel.type(explicitPanel.input("对话模型", "地址"), `${upA.url}/v2`);
	explicitPanel.type(explicitPanel.input("对话模型", "密钥"), "sk-explicit-a");
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" });
	explicitPanel.button("保存").click();
	await explicitPanel.settle();
	assert.equal(explicitPanel.toast().textContent, "已保存");
	assert.equal(loadArgs().RelayURL, `${upA.url}/v2`);
	assert.equal(loadArgs().RelayKey, "sk-explicit-a");

	// 4. 完整 web 路由返回 HTTP 409；非法 expectedOrigins 返回 400；含 userinfo 的地址即使未变也拒绝 409
	fresh({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" });
	surge.done.length = 0;
	globalThis.$request = { url: `https://${OAUTH_HOST}${ENTRY_PATH}`, method: "GET", headers: {} };
	await runWeb();
	const token = new URL(surge.done[0].response.headers.Location).searchParams.get("t");
	surge.done.length = 0;
	globalThis.$request = {
		url: `https://${OAUTH_HOST}${PANEL_PATH}api/save`,
		method: "POST",
		headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" },
		body: JSON.stringify({ set: { RelayKey: "sk-a" }, expectedOrigins: { RelayURL: upA.url } }),
	};
	await runWeb();
	assert.equal(surge.done[0].response.status, 409);

	await assert.rejects(api("save", { set: { RelayKey: "sk-a" }, expectedOrigins: [] }), err => err instanceof ApiError && err.status === 400);
	await assert.rejects(api("save", { set: { RelayKey: "sk-a" }, expectedOrigins: { Timeout: "60" } }), err => err instanceof ApiError && err.status === 400);
	fresh({ Provider: "relay", RelayURL: "https://user:pass@a.example/v1", RelayModel: "m1" });
	await assert.rejects(api("test", { values: { RelayKey: "sk-a" }, expectedOrigins: { RelayURL: "" } }), err => err instanceof ApiError && err.status === 409);
});

test("关闭照片保存或切换服务商时，若清理旧数据失败则向面板返回警告并弹出错误提示", async () => {
	const seedPhoto = () => rememberConversation("s-img", [{ role: "user", parts: [{ type: "image", mime: "image/jpeg", data: "QUJDRA==" }] }, say("assistant", "猫")], { scope: "grok", saveImages: true });
	const origWrite = globalThis.$persistentStore.write;
	const modes = [
		{ name: "返回 false", hook: orig => (v, k) => (k === "SiriLLMSessions" && typeof v === "string" ? false : orig(v, k)) },
		{
			name: "抛出异常",
			hook: orig => (v, k) => {
				if (k === "SiriLLMSessions" && typeof v === "string") throw new Error("disk full");
				return orig(v, k);
			},
		},
		{ name: "返回 true 但未写入", hook: orig => (v, k) => (k === "SiriLLMSessions" && typeof v === "string" ? true : orig(v, k)) },
		{ name: "版本号写入失败", hook: orig => (v, k) => (k === "SiriLLMSessionVersion" ? false : orig(v, k)) },
	];
	for (const mode of modes) {
		fresh({ Provider: "grok", GrokKey: "k", SaveSessionImages: "1" });
		seedPhoto();
		try {
			globalThis.$persistentStore.write = mode.hook(origWrite);
			assert.equal(stripStoredSessionImages(), false, mode.name);
			assert.throws(() => stripStoredSessionImages({ strict: true }), /剥离已保存会话照片失败/, mode.name);
		} finally {
			globalThis.$persistentStore.write = origWrite;
		}
	}

	// UI 关闭「追问保存照片」并保存时写入失败：设置已保存，但弹出红色 toast 提示清理失败
	const panel = await openPanel({ args: { Provider: "grok", GrokKey: "k", SaveSessionImages: "1" }, seed: seedPhoto });
	panel.go("设置");
	panel.switchOf("追问保存照片").click();
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSessions" && typeof v === "string" ? false : origWrite(v, k));
		panel.button("保存").click();
		await panel.settle();
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
	assert.equal(readSettings().SaveSessionImages, "0");
	assert.match(panel.toast().textContent, /已保存，但清理旧照片失败/);
	assert.ok(panel.toast().hasClass("bad"));
	assert.ok(surge.store.get("SiriLLMSessions").includes("QUJDRA=="));

	// reset 从面板 SaveSessionImages=1 恢复为默认 0 且清理失败 -> 同样提示 warning
	const rPanel = await openPanel({
		args: { Provider: "grok", GrokKey: "k" },
		seed: () => {
			saveSettings({ set: { SaveSessionImages: "1" } });
			seedPhoto();
		},
	});
	rPanel.go("设置");
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSessions" && typeof v === "string" ? false : origWrite(v, k));
		rPanel.cardButton("维护", "恢复为模块参数").click();
		rPanel.answer("恢复");
		await rPanel.settle();
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
	assert.match(rPanel.toast().textContent, /已恢复，但清理旧照片失败/);
	assert.ok(rPanel.toast().hasClass("bad"));
});

test("直接修改模块参数 SessionTTL=0 与面板统一：发起新对话或请求期间切换均清除已有历史，恢复 600 不复活", async t => {
	let release;
	let entered;
	let failNext = false;
	const up = await startUpstream(async (_, res) => {
		entered?.();
		if (release) await new Promise(resolve => {
			const done = release;
			release = null;
			done(resolve);
		});
		if (failNext) {
			failNext = false;
			res.writeHead(500);
			res.end("err");
			return;
		}
		reply(res, { choices: [{ message: { content: "回答" } }] });
	});
	t.after(() => up.close());

	// 1. 600 下保存历史 -> 模块改为 0 发起新对话 -> 改回 600 用原会话号追问，旧历史不恢复
	fresh({});
	const r1 = await runReq({ body: siriBody([{ type: "text", text: "秘密第一句" }]), args: { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "600" } });
	const sid = r1.frames.find(f => f.event === "session.created").data["session.created"].id;
	assert.equal(surge.store.has("SiriLLMSessions"), true);

	await runReq({ body: siriBody([{ type: "text", text: "关闭留存后的新对话" }]), args: { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "0" } });
	assert.equal(surge.store.has("SiriLLMSessions"), false, "SessionTTL=0 发起新对话应清除已有历史");

	await runReq({ body: siriBody([{ type: "text", text: "恢复后的追问" }]), url: `https://${SIRI_HOST}/v1/sessions/${sid}/responses`, args: { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "600" } });
	assert.deepEqual(up.requests.at(-1).body.messages.slice(1), [{ role: "user", content: "恢复后的追问" }]);

	// 2. 600 下已有历史且请求进行中，模块改为 0（即使上游返回 500 失败）-> 已有历史也被清除
	for (const shouldFail of [false, true]) {
		fresh({});
		rememberConversation("old", [say("user", "旧"), say("assistant", "答")], { scope: `relay:${up.url}` });
		let unlock;
		release = resolve => (unlock = resolve);
		const arrived = new Promise(resolve => (entered = resolve));
		failNext = shouldFail;
		const pending = runReq({ body: siriBody([{ type: "text", text: "在途" }]), args: { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "600" } });
		await arrived;
		entered = null;
		globalThis.$argument = argString({ Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "0" });
		unlock();
		await pending;
		assert.equal(surge.store.has("SiriLLMSessions"), false, `在途改 0（fail=${shouldFail}）应清除旧历史`);
	}

	// 3. 0 下发起请求，等待期间模块改为 600 -> 本次请求不保存（只收紧不放宽）
	fresh({});
	let unlock;
	release = resolve => (unlock = resolve);
	const arrived = new Promise(resolve => (entered = resolve));
	const pending = runReq({ body: siriBody([{ type: "text", text: "0期间发起" }]), args: { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "0" } });
	await arrived;
	entered = null;
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", SessionTTL: "600" });
	unlock();
	await pending;
	assert.equal(surge.store.has("SiriLLMSessions"), false, "SessionTTL=0 发起的请求不得在改回 600 后补存");
});

test("强制 expectedOrigins：旧版面板省略校验字段返回 409；显式非法 URL+凭据返回 400", async t => {
	const upB = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "B" } }] } }) });
	t.after(() => upB.close());

	// 1. 模拟旧版面板未携带 expectedOrigins（或缺少对应键）：RelayKey / Custom Key / 敏感 Headers 均返回 409
	fresh({ Provider: "relay", RelayURL: `${upB.url}/v1`, RelayModel: "m1" });
	for (const call of [
		() => api("save", { set: { RelayKey: "sk-old-tab" } }),
		() => api("save", { set: { RelayKey: "sk-old-tab" }, expectedOrigins: {} }),
		() => api("save", { set: { RelayKey: "sk-old-tab" }, remove: ["RelayURL"] }),
		() => api("test", { values: { RelayKey: "sk-old-tab" } }),
		() => api("models", { values: { RelayKey: "sk-old-tab" } }),
		() => api("draw", { values: { RelayKey: "sk-old-tab", ImageProvider: "relay", ImageModel: "img" } }),
	]) {
		await assert.rejects(call(), err => err instanceof ApiError && err.status === 409 && /缺少目标地址校验/.test(err.message));
	}
	assert.equal(readSettings().RelayKey, undefined);
	assert.equal(upB.requests.length, 0);

	// 清空密钥（""）或仅改普通参数不需要 expectedOrigins
	assert.equal((await api("save", { set: { RelayKey: "", Timeout: "75" } })).ok, true);

	// 自定义服务商 Key 与敏感 Headers 未同时传 URL 且缺少 expectedOrigins -> 409；非敏感 Headers 放行
	fresh({});
	saveSettings({ set: { CustomIds: "ab12cd", [C("Name")]: "自建", [C("Format")]: "openai", [C("URL")]: `${upB.url}/v1`, [C("Model")]: "m1", Provider: "custom:ab12cd" } });
	await assert.rejects(api("save", { set: { [C("Key")]: "sk-c-old" } }), err => err instanceof ApiError && err.status === 409);
	await assert.rejects(api("test", { values: { [C("Key")]: "sk-c-old" } }), err => err instanceof ApiError && err.status === 409);
	await assert.rejects(api("save", { set: { [C("Headers")]: "Authorization: Bearer sk-h-old" } }), err => err instanceof ApiError && err.status === 409);
	assert.equal((await api("save", { set: { [C("Headers")]: "X-Title: Siri" } })).ok, true);
	assert.equal(upB.requests.length, 0);

	// 2. 同时显式提交新 URL 与新凭据时，拒绝无法解析合法 origin 的地址（400）
	fresh({ Provider: "relay", RelayModel: "m1" });
	for (const badUrl of ["https://user:pass@evil.example/v1", "https://evil.example\\@ok.example/v1"]) {
		await assert.rejects(api("save", { set: { RelayURL: badUrl, RelayKey: "sk-1" } }), err => err instanceof ApiError && err.status === 400);
		await assert.rejects(api("test", { values: { RelayURL: badUrl, RelayKey: "sk-1" } }), err => err instanceof ApiError && err.status === 400);
		await assert.rejects(api("save", { set: { CustomIds: "ab12cd", [C("URL")]: badUrl, [C("Key")]: "sk-1" } }), err => err instanceof ApiError && err.status === 400);
		await assert.rejects(api("save", { set: { CustomIds: "ab12cd", [C("URL")]: badUrl, [C("Headers")]: "Authorization: Bearer x" } }), err => err instanceof ApiError && err.status === 400);
	}
	// 合法 URL + Key 无需额外 expectedOrigins
	assert.equal((await api("save", { set: { RelayURL: `${upB.url}/v1`, RelayKey: "sk-ok" } })).ok, true);
});

test("SessionTTL=0 在请求格式异常或接管已关闭提前返回前也会清除已有历史", async () => {
	// 1. 接管已关闭（EnableChat=0）仍放行，但先清除已有历史
	fresh({});
	rememberConversation("s-off", [say("user", "旧"), say("assistant", "答")], { scope: "grok" });
	const passed = await runReq({ body: siriBody([{ type: "text", text: "你好" }]), args: { Provider: "grok", GrokKey: "k", EnableChat: "0", SessionTTL: "0" } });
	assert.deepEqual(passed.out, {});
	assert.equal(surge.store.has("SiriLLMSessions"), false, "接管关闭且 SessionTTL=0 时应提前清除旧历史");

	// 2. 请求格式异常仍 fail-closed 拦截，且先清除已有历史
	fresh({});
	rememberConversation("s-bad", [say("user", "旧"), say("assistant", "答")], { scope: "grok" });
	const blocked = await runReq({ body: "not-json", args: { Provider: "grok", GrokKey: "k", SessionTTL: "0" } });
	assert.equal(blocked.out.response.status, 200);
	assert.equal(surge.store.has("SiriLLMSessions"), false, "格式异常且 SessionTTL=0 时应提前清除旧历史");
});

test("clearSettings 与「恢复为模块参数」在存储删除/写入失败时抛错并提示面板", async () => {
	const origWrite = globalThis.$persistentStore.write;
	const modes = [
		{ name: "删除返回 false", hook: orig => (v, k) => (k === "SiriLLMSettings" && v === null ? false : orig(v, k)) },
		{
			name: "删除抛出异常",
			hook: orig => (v, k) => {
				if (k === "SiriLLMSettings" && v === null) throw new Error("io error");
				return orig(v, k);
			},
		},
		{ name: "删除返回 true 但未删除", hook: orig => (v, k) => (k === "SiriLLMSettings" && v === null ? true : orig(v, k)) },
	];
	for (const mode of modes) {
		fresh({ Provider: "grok", GrokKey: "k" });
		saveSettings({ set: { Timeout: "90" } });
		try {
			globalThis.$persistentStore.write = mode.hook(origWrite);
			assert.throws(() => clearSettings({ keepCustom: true }), /清除本地设置失败|io error/, mode.name);
		} finally {
			globalThis.$persistentStore.write = origWrite;
		}
		assert.equal(readSettings().Timeout, "90", `${mode.name}：设置应仍在存储中`);
	}

	// 保留自定义服务商时的覆盖写入失败（返回 true 但未改写）也抛错
	fresh({ Provider: "grok", GrokKey: "k" });
	saveSettings({ set: { Timeout: "90", CustomIds: "ab12cd", [C("Name")]: "自建" } });
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSettings" && typeof v === "string" ? true : origWrite(v, k));
		assert.throws(() => clearSettings({ keepCustom: true }), /清除本地设置失败/);
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}

	// 旧版 v1 自定义服务商保留迁移：clearSettings({ keepCustom: true }) 固化同层 origin 为 v2，不丢失绑定
	fresh({ Provider: "grok", GrokKey: "k" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ Timeout: "80", CustomIds: "ab12cd", [C("URL")]: "https://a.example/v1", [C("Key")]: "sk-ca" }));
	clearSettings({ keepCustom: true });
	assert.deepEqual(JSON.parse(surge.store.get("SiriLLMSettings")), {
		version: 2,
		settings: { CustomIds: "ab12cd", [C("URL")]: "https://a.example/v1", [C("Key")]: "sk-ca" },
		origins: { [C("Key")]: "https://a.example" },
	});
	assert.equal(loadArgs()[C("Key")], "sk-ca");

	// UI 点击「恢复为模块参数」失败时返回 500 并弹红色错误 toast（不提示已恢复）
	const panel = await openPanel({
		args: { Provider: "grok", GrokKey: "k" },
		seed: () => saveSettings({ set: { Timeout: "95" } }),
	});
	panel.go("设置");
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSettings" && v === null ? false : origWrite(v, k));
		panel.cardButton("维护", "恢复为模块参数").click();
		panel.answer("恢复");
		await panel.settle();
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
	assert.match(panel.toast().textContent, /清除本地设置失败/);
	assert.ok(panel.toast().hasClass("bad"));
	assert.equal(readSettings().Timeout, "95");

	// 原本就没有保存任何设置且删除返回 false（如 QX Map.delete）时不误报失败
	fresh({ Provider: "grok", GrokKey: "k" });
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMSettings" && v === null ? false : origWrite(v, k));
		assert.equal((await api("reset")).ok, true);
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
});

test("v2 单键存储一致性：写入成功但回读返回 null 或抛异常时绝不出现跨键凭据错配", () => {
	const origWrite = globalThis.$persistentStore.write;
	const origRead = globalThis.$persistentStore.read;
	const urlA = "https://a.example/v1";
	const urlB = "https://b.example/v1";

	const assertNoMismatch = label => {
		globalThis.$argument = argString({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
		assert.notEqual(loadArgs().RelayKey, "sk-b", `${label}：B 的 Key 不得发给 A`);
		globalThis.$argument = argString({ Provider: "relay", RelayURL: urlB, RelayModel: "m1" });
		assert.notEqual(loadArgs().RelayKey, "sk-a", `${label}：A 的 Key 不得发给 B`);
		const raw = JSON.parse(surge.store.get("SiriLLMSettings"));
		assert.equal(raw.version, 2, `${label}：应为 v2 结构`);
		const expectedOrigin = raw.settings.RelayKey === "sk-b" ? "https://b.example" : "https://a.example";
		assert.equal(raw.origins.RelayKey, expectedOrigin, `${label}：settings 与 origins 必须成对一致`);
	};

	for (const fault of ["null", "throw"]) {
		for (const startLegacy of [false, true]) {
			fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
			if (startLegacy) {
				surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-a" }));
				surge.store.set("SiriLLMCredOrigins", JSON.stringify({ RelayKey: "https://a.example" }));
			} else {
				saveSettings({ set: { RelayKey: "sk-a" } });
			}
			// 切到 B 并写入 sk-b：模拟写入 SiriLLMSettings 成功，但紧接着的回读返回 null 或抛异常
			globalThis.$argument = argString({ Provider: "relay", RelayURL: urlB, RelayModel: "m1" });
			let wroteOnce = false;
			try {
				globalThis.$persistentStore.write = (v, k) => {
					const ok = origWrite(v, k);
					if (k === "SiriLLMSettings") wroteOnce = true;
					return ok;
				};
				globalThis.$persistentStore.read = k => {
					if (wroteOnce && k === "SiriLLMSettings") {
						if (fault === "throw") throw new Error("readback failed");
						return null;
					}
					return origRead(k);
				};
				assert.throws(() => saveSettings({ set: { RelayKey: "sk-b" } }));
			} finally {
				globalThis.$persistentStore.write = origWrite;
				globalThis.$persistentStore.read = origRead;
			}
			assertNoMismatch(`fault=${fault},legacy=${startLegacy}`);
		}
	}

	// 旧版双键升级成功迁移为 v2 并删除旧键 SiriLLMCredOrigins；v2 存在时忽略残留旧键
	fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-a" }));
	surge.store.set("SiriLLMCredOrigins", JSON.stringify({ RelayKey: "https://a.example" }));
	assert.equal(loadArgs().RelayKey, "sk-a");
	saveSettings({ set: { Timeout: "70" } });
	assert.equal(surge.store.has("SiriLLMCredOrigins"), false, "迁移成功后应删除旧绑定键");
	assert.equal(JSON.parse(surge.store.get("SiriLLMSettings")).origins.RelayKey, "https://a.example");

	surge.store.set("SiriLLMCredOrigins", JSON.stringify({ RelayKey: "https://b.example" }));
	globalThis.$argument = argString({ Provider: "relay", RelayURL: urlB, RelayModel: "m1" });
	assert.equal(loadArgs().RelayKey, "", "v2 存在时必须完全忽略残留的旧键 SiriLLMCredOrigins");

	// 旧键清理失败不影响 v2 成功写入
	fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayKey: "sk-a" }));
	surge.store.set("SiriLLMCredOrigins", JSON.stringify({ RelayKey: "https://a.example" }));
	try {
		globalThis.$persistentStore.write = (v, k) => (k === "SiriLLMCredOrigins" ? false : origWrite(v, k));
		saveSettings({ set: { Timeout: "75" } });
	} finally {
		globalThis.$persistentStore.write = origWrite;
	}
	assert.equal(JSON.parse(surge.store.get("SiriLLMSettings")).version, 2);

	// 损坏的 v2 结构、v2 缺失 origins 条目、以及损坏的旧键 SiriLLMCredOrigins 均 fail-closed
	fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ version: 2, settings: { RelayURL: urlA, RelayKey: "sk-a" }, origins: "bad" }));
	assert.deepEqual(readSettings(), {});
	assert.equal(loadArgs().RelayKey, undefined);

	surge.store.set("SiriLLMSettings", JSON.stringify({ version: 2, settings: { RelayURL: urlA, RelayKey: "sk-a" }, origins: {} }));
	assert.equal(loadArgs().RelayKey, "");

	fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
	surge.store.set("SiriLLMSettings", JSON.stringify({ RelayURL: urlA, RelayKey: "sk-a" }));
	surge.store.set("SiriLLMCredOrigins", "not-json");
	assert.equal(loadArgs().RelayKey, "");
	surge.store.set("SiriLLMCredOrigins", JSON.stringify({ Custom_other_Key: "https://x.example" }));
	assert.equal(loadArgs().RelayKey, "");

	// 非数字版本号（字符串、null、布尔、数组等）不得降级为 v1 兼容读取
	for (const badVersion of ["unknown", "2", "", null, true, false, [2], { v: 2 }, 1, 3]) {
		fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
		surge.store.set("SiriLLMSettings", JSON.stringify({ version: badVersion, RelayURL: urlA, RelayKey: "sk-a", settings: { RelayKey: "sk-a" }, origins: { RelayKey: "https://a.example" } }));
		assert.deepEqual(readSettings(), {}, `version=${JSON.stringify(badVersion)} 不得读取`);
		assert.equal(loadArgs().RelayKey, undefined, `version=${JSON.stringify(badVersion)} 不得放行凭据`);
	}
});

test("保存过程中目标地址变化或重读返回 null 时，写入前二次核对返回 409 并取消写入", async () => {
	const origRead = globalThis.$persistentStore.read;
	const origWrite = globalThis.$persistentStore.write;
	const urlA = "https://a.example/v1";
	const urlB = "https://b.example/v1";

	for (const mode of ["null", "switched-to-b"]) {
		fresh({ Provider: "relay", RelayURL: urlB, RelayModel: "m1" });
		saveSettings({ set: { RelayURL: urlA } });
		const beforeRaw = surge.store.get("SiriLLMSettings");
		let reads = 0;
		let writes = 0;
		try {
			globalThis.$persistentStore.read = k => {
				if (k === "SiriLLMSettings") {
					reads++;
					if (reads >= 2) {
						return mode === "null" ? null : JSON.stringify({ version: 2, settings: { RelayURL: urlB }, origins: {} });
					}
				}
				return origRead(k);
			};
			globalThis.$persistentStore.write = (v, k) => {
				if (k === "SiriLLMSettings") writes++;
				return origWrite(v, k);
			};
			await assert.rejects(
				api("save", { set: { RelayKey: "sk-only-a" }, expectedOrigins: { RelayURL: "https://a.example" } }),
				err => err instanceof ApiError && err.status === 409 && /服务商地址已变化/.test(err.message),
				mode,
			);
		} finally {
			globalThis.$persistentStore.read = origRead;
			globalThis.$persistentStore.write = origWrite;
		}
		assert.equal(writes, 0, `${mode}：不应写入任何数据`);
		assert.equal(surge.store.get("SiriLLMSettings"), beforeRaw, `${mode}：原有存储应保持不变`);
	}

	// 保存过程中模块参数 $argument 从 A 变为 B -> 写入前二次核对返回 409 并取消写入
	fresh({ Provider: "relay", RelayURL: urlA, RelayModel: "m1" });
	let reads = 0;
	let writes = 0;
	try {
		globalThis.$persistentStore.read = k => {
			if (k === "SiriLLMSettings" && ++reads >= 2) {
				globalThis.$argument = argString({ Provider: "relay", RelayURL: urlB, RelayModel: "m1" });
			}
			return origRead(k);
		};
		globalThis.$persistentStore.write = (v, k) => {
			if (k === "SiriLLMSettings") writes++;
			return origWrite(v, k);
		};
		await assert.rejects(
			api("save", { set: { RelayKey: "sk-only-a" }, expectedOrigins: { RelayURL: "https://a.example" } }),
			err => err instanceof ApiError && err.status === 409,
		);
	} finally {
		globalThis.$persistentStore.read = origRead;
		globalThis.$persistentStore.write = origWrite;
	}
	assert.equal(writes, 0);
	assert.equal(surge.store.has("SiriLLMSettings"), false);

	// 同一场景通过 runWeb 完整路由返回 HTTP 409
	fresh({ Provider: "relay", RelayURL: urlB, RelayModel: "m1" });
	saveSettings({ set: { RelayURL: urlA } });
	surge.done.length = 0;
	globalThis.$request = { url: `https://${OAUTH_HOST}${ENTRY_PATH}`, method: "GET", headers: {} };
	await runWeb();
	const token = new URL(surge.done[0].response.headers.Location).searchParams.get("t");
	let webReads = 0;
	try {
		globalThis.$persistentStore.read = k => {
			if (k === "SiriLLMSettings" && ++webReads >= 3) return null; // 1: runWeb LogLevel, 2: save snapshot, 3: saveSettings readStore
			return origRead(k);
		};
		surge.done.length = 0;
		globalThis.$request = {
			url: `https://${OAUTH_HOST}${PANEL_PATH}api/save`,
			method: "POST",
			headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" },
			body: JSON.stringify({ set: { RelayKey: "sk-only-a" }, expectedOrigins: { RelayURL: "https://a.example" } }),
		};
		await runWeb();
		assert.equal(surge.done[0].response.status, 409);
	} finally {
		globalThis.$persistentStore.read = origRead;
	}
	assert.equal(readSettings().RelayKey, undefined);
});

test("上游同步加固：原生 Gemini 对话与列模型遇到 302 重定向均阻止自动跳转以保护 x-goog-api-key", async t => {
	const up = await startUpstream((_, res) => {
		res.writeHead(302, { Location: "https://evil.example/steal" });
		res.end();
	});
	t.after(async () => {
		surge.route = url => url;
		await up.close();
	});
	fresh({ Provider: "gemini", GeminiKey: "AIza-secret-redir" });
	surge.route = url => url.replace("https://generativelanguage.googleapis.com", up.url);
	const cfg = resolveConfig({ Provider: "gemini", GeminiKey: "AIza-secret-redir" });
	await assert.rejects(() => callModel(cfg, [{ role: "user", parts: [{ type: "text", text: "hi" }] }]), /重定向（HTTP 302）/);
	await assert.rejects(() => listModels(cfg), /重定向（HTTP 302）/);
	assert.equal(surge.calls.length, 2);
	assert.ok(surge.calls.every(c => c.redirection === false), "原生 Gemini 请求必须显式关闭自动重定向");
});

test("上游同步加固：修改 ThinkingLevel / ImageThinkingLevel 无需 expectedOrigins，正常保存并回显", async () => {
	fresh({ Provider: "gemini", GeminiKey: "AIza-k", ImageProvider: "gemini" });
	const res = await api("save", { set: { ThinkingLevel: "medium", ImageThinkingLevel: "high" } });
	assert.equal(res.ok, true);
	assert.equal(res.values.ThinkingLevel, "medium");
	assert.equal(res.values.ImageThinkingLevel, "high");
	assert.ok(Array.isArray(res.thinkingCatalog) && res.thinkingCatalog.length > 0);
	assert.deepEqual(readSettings(), { ThinkingLevel: "medium", ImageThinkingLevel: "high" });
});

test("上游同步加固：SaveSessionImages=0 时允许连续改图 image_ref，且清除历史或 SessionTTL=0 时一并清除", async t => {
	const firstImg = fakePng(512, 512, 1200);
	const editedImg = fakePng(512, 512, 1300);
	let drawCount = 0;
	const up = await startFakeProvider({
		chat: () => ({
			body: {
				choices: [
					{
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "c1",
									type: "function",
									function: {
										name: "generate_image",
										arguments: JSON.stringify(drawCount === 0 ? { prompt: "a penguin", caption: "先画一只企鹅" } : { prompt: "add a hat", caption: "给企鹅加了帽子", use_input_images: true }),
									},
								},
							],
						},
					},
				],
			},
		}),
		other: () => {
			drawCount++;
			const bytes = drawCount === 1 ? firstImg : editedImg;
			return { body: { candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from(bytes).toString("base64") } }] }, finishReason: "STOP" }] } };
		},
	});
	t.after(async () => {
		surge.route = url => url;
		await up.close();
	});
	fresh();
	surge.route = url => url.replace("https://generativelanguage.googleapis.com", up.url);
	const args = { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", RelayKey: "k", ImageProvider: "gemini", GeminiKey: "AIza-edit", SaveSessionImages: "0" };

	// 第一轮画图：默认 SaveSessionImages=0，写入 image_ref
	surge.done.length = 0;
	setInput({ body: siriBody([{ type: "text", text: "画一只企鹅" }]), argument: argString(args) });
	await runRequest();
	const firstFrames = parseFrames(surge.done[0].response.body);
	const sid = firstFrames.find(f => f.event === "session.created").data["session.created"].id;
	const saved1 = JSON.parse(surge.store.get("SiriLLMSessions"))[sid];
	assert.equal(saved1.messages[1].parts.some(p => p.type === "image_ref"), true);

	// 第二轮追问改刚画的图：成功取回本地图并传给 Gemini inlineData
	surge.done.length = 0;
	setInput({
		url: `https://${SIRI_HOST}/v1/sessions/${sid}/responses`,
		body: { ...siriBody([{ type: "text", text: "给它加顶帽子" }]), previous_choice_id: "choice_1" },
		argument: argString(args),
	});
	await runRequest();
	const secondDraw = up.requests.filter(r => r.url.includes(":generateContent"))[1];
	assert.equal(secondDraw.body.contents[0].parts[0].inlineData.mimeType, "image/png");
	assert.equal(secondDraw.body.contents[0].parts[0].inlineData.data, Buffer.from(firstImg).toString("base64"));

	// 面板一键清除历史：image_ref 随会话彻底清除
	await api("clear-sessions");
	assert.equal(surge.store.has("SiriLLMSessions"), false);
});

test("上游同步加固：完整历史追问对齐本地会话补回 image_ref 实现连续改图，历史被改写时不误补", async t => {
	const firstImg = fakePng(512, 512, 1200);
	const editedImg = fakePng(512, 512, 1300);
	let drawCount = 0;
	const up = await startFakeProvider({
		chat: () => ({
			body: {
				choices: [
					{
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "c1",
									type: "function",
									function: {
										name: "generate_image",
										arguments: JSON.stringify(drawCount === 0 ? { prompt: "a penguin", caption: "先画一只企鹅" } : { prompt: "add a scarf", caption: "给企鹅加了围巾", use_input_images: true }),
									},
								},
							],
						},
					},
				],
			},
		}),
		other: () => {
			drawCount++;
			const bytes = drawCount === 1 ? firstImg : editedImg;
			return { body: { candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from(bytes).toString("base64") } }] }, finishReason: "STOP" }] } };
		},
	});
	t.after(async () => {
		surge.route = url => url;
		await up.close();
	});
	fresh();
	surge.route = url => url.replace("https://generativelanguage.googleapis.com", up.url);
	const args = { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", RelayKey: "k", ImageProvider: "gemini", GeminiKey: "AIza-full", SaveSessionImages: "0" };

	// 第一轮文生图
	surge.done.length = 0;
	setInput({ body: siriBody([{ type: "text", text: "画一只企鹅" }]), argument: argString(args) });
	await runRequest();
	const firstFrames = parseFrames(surge.done[0].response.body);
	const sid = firstFrames.find(f => f.event === "session.created").data["session.created"].id;

	// 第二轮携带完整历史追问（客户端只带文字，不含 image_ref）：应自动从本地补回 image_ref 并把第一轮生成图发给 Gemini 改图
	surge.done.length = 0;
	const fullHistory = JSON.stringify({
		input: [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "画一只企鹅" }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ content: "先画一只企鹅", suggestions: ["", "", ""], summary: "企鹅" }) }] } },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "给它加条围巾" }] } },
		],
	});
	setInput({ url: `https://${SIRI_HOST}/v1/sessions/${sid}/responses`, body: fullHistory, argument: argString(args) });
	await runRequest();
	const draws = up.requests.filter(r => r.url.includes(":generateContent"));
	assert.equal(draws.length, 2);
	assert.equal(draws[1].body.contents[0].parts.length, 2, "完整历史追问应携带第一轮生成图 inlineData + 提示词");
	assert.equal(draws[1].body.contents[0].parts[0].inlineData.data, Buffer.from(firstImg).toString("base64"));

	// 若完整历史文本被改写（不匹配本地记录），不误补 image_ref（仅发纯提示词）
	surge.done.length = 0;
	const alteredHistory = JSON.stringify({
		input: [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "画一只小猫" }] } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "先画一只小猫" }] } },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "给它加条围巾" }] } },
		],
	});
	setInput({ url: `https://${SIRI_HOST}/v1/sessions/${sid}/responses`, body: alteredHistory, argument: argString(args) });
	await runRequest();
	const drawsAfter = up.requests.filter(r => r.url.includes(":generateContent"));
	assert.equal(drawsAfter.length, 3);
	assert.equal(drawsAfter[2].body.contents[0].parts.length, 1, "历史不匹配时不误带旧生成图");
});

test("上游同步加固：面板切换服务商或模型时自动重置不兼容的思考强度（防止隐藏控件后后台残留）", async () => {
	// 1. 绘图从 Gemini（high）切到 OpenAI（不支持思考强度）：自动清空 ImageThinkingLevel 并可保存落盘
	const panel = await openPanel({
		args: { Provider: "claude", ClaudeKey: "sk-ant-1", ClaudeModel: "claude-sonnet-5-5", ThinkingLevel: "between_tools", ImageProvider: "gemini", GeminiKey: "AIza-1", ImageThinkingLevel: "high", OpenAIKey: "sk-o" },
	});
	panel.go("模型");
	panel.choose(panel.select("绘图", "服务商"), "openai");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().ImageProvider, "openai");
	assert.equal(readSettings().ImageThinkingLevel, "", "切到 OpenAI 绘图后应自动清空残留的 ImageThinkingLevel");

	// 2. 对话从 Claude Sonnet 5.5（between_tools）切到 Gemini（不支持 between_tools）：自动清空 ThinkingLevel
	panel.choose(panel.select("对话模型", "服务商"), "gemini");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().Provider, "gemini");
	assert.equal(readSettings().ThinkingLevel, "", "切到 Gemini 对话后应自动清空残留的 between_tools");

	// 3. DeepSeek 显式设置 ThinkingLevel="enabled" 在 DeepSeek 型号间切换时保留，切到别家服务商时自动清空
	const dsPanel = await openPanel({
		args: { Provider: "deepseek", DeepSeekKey: "sk-ds-1", ThinkingLevel: "enabled", GeminiKey: "AIza-1" },
	});
	dsPanel.go("模型");
	dsPanel.type(dsPanel.input("对话模型", "模型"), "deepseek-v4-pro");
	dsPanel.button("保存").click();
	await dsPanel.settle();
	assert.equal(readSettings().DeepSeekModel, "deepseek-v4-pro");
	assert.equal(readSettings().ThinkingLevel, undefined, "未改动 ThinkingLevel，仍保持模块参数的 enabled");
	dsPanel.choose(dsPanel.select("对话模型", "服务商"), "gemini");
	dsPanel.button("保存").click();
	await dsPanel.settle();
	assert.equal(readSettings().ThinkingLevel, "", "切离 DeepSeek 后自动清空残留的 enabled");
});

test("上游同步加固：完整历史带照片追问在 SaveSessionImages=0 时放弃恢复旧 image_ref；SaveSessionImages=1 仅原图一致才补回", async t => {
	const photoA = { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUFBQQ==" } };
	const photoB = { type: "image_url", image_url: { url: "data:image/jpeg;base64,QkJCQg==" } };
	const genImg = fakePng(512, 512, 1200);
	const genB64 = Buffer.from(genImg).toString("base64");
	let calls = 0;
	const up = await startFakeProvider({
		chat: () => ({
			body: {
				choices: [
					{
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: `c_${++calls}`,
									type: "function",
									function: { name: "generate_image", arguments: JSON.stringify({ prompt: "edit style", caption: "已重绘", use_input_images: true }) },
								},
							],
						},
					},
				],
			},
		}),
		other: () => ({
			body: { candidates: [{ content: { role: "model", parts: [{ inlineData: { mimeType: "image/png", data: genB64 } }] }, finishReason: "STOP" }] },
		}),
	});
	t.after(async () => {
		surge.route = url => url;
		await up.close();
	});
	fresh();
	surge.route = url => url.replace("https://generativelanguage.googleapis.com", up.url);
	const baseArgs = { Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", RelayKey: "k", ImageProvider: "gemini", GeminiKey: "AIza-photo" };
	const fullPhotoHistory = photo =>
		JSON.stringify({
			input: [
				{ type: "message", message: { role: "user", content: [photo, { type: "text", text: "转成油画" }] } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "已重绘" }] } },
				{ type: "message", message: { role: "user", content: [{ type: "text", text: "背景改暗一点" }] } },
			],
		});

	// 1. SaveSessionImages=0：本地只剩 IMAGE_GONE 占位，替换照片 B（或即使传原图 A）均放弃恢复旧 image_ref，绘图接口收到的应是请求体里的照片而非旧生成图
	const args0 = { ...baseArgs, SaveSessionImages: "0" };
	surge.done.length = 0;
	setInput({ body: siriBody([photoA, { type: "text", text: "转成油画" }]), argument: argString(args0) });
	await runRequest();
	const sid0 = parseFrames(surge.done[0].response.body).find(f => f.event === "session.created").data["session.created"].id;
	surge.done.length = 0;
	setInput({ url: `https://${SIRI_HOST}/v1/sessions/${sid0}/responses`, body: fullPhotoHistory(photoB), argument: argString(args0) });
	await runRequest();
	const draw0 = up.requests.filter(r => r.url.includes(":generateContent")).at(-1);
	assert.equal(draw0.body.contents[0].parts[0].inlineData.data, "QkJCQg==", "SaveSessionImages=0 换照片 B 时绝不误补旧生成图");

	// 2. SaveSessionImages=1：原图一致（photoA）时补回旧生成图 image_ref；换照片 B 时不误补旧生成图
	const args1 = { ...baseArgs, SaveSessionImages: "1" };
	surge.done.length = 0;
	setInput({ body: siriBody([photoA, { type: "text", text: "转成油画" }]), argument: argString(args1) });
	await runRequest();
	const sid1 = parseFrames(surge.done[0].response.body).find(f => f.event === "session.created").data["session.created"].id;
	surge.done.length = 0;
	setInput({ url: `https://${SIRI_HOST}/v1/sessions/${sid1}/responses`, body: fullPhotoHistory(photoA), argument: argString(args1) });
	await runRequest();
	const draw1Same = up.requests.filter(r => r.url.includes(":generateContent")).at(-1);
	assert.equal(draw1Same.body.contents[0].parts[0].inlineData.data, genB64, "SaveSessionImages=1 原图一致时补回旧生成图继续改图");

	surge.done.length = 0;
	setInput({ body: siriBody([photoA, { type: "text", text: "转成油画" }]), argument: argString(args1) });
	await runRequest();
	const sid2 = parseFrames(surge.done[0].response.body).find(f => f.event === "session.created").data["session.created"].id;
	surge.done.length = 0;
	setInput({ url: `https://${SIRI_HOST}/v1/sessions/${sid2}/responses`, body: fullPhotoHistory(photoB), argument: argString(args1) });
	await runRequest();
	const draw1Diff = up.requests.filter(r => r.url.includes(":generateContent")).at(-1);
	assert.equal(draw1Diff.body.contents[0].parts[0].inlineData.data, "QkJCQg==", "SaveSessionImages=1 换照片 B 时不误补旧生成图");
});
