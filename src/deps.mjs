import { $app } from "@nsnanocat/util/lib/app.mjs";
import { Storage as BaseStorage } from "@nsnanocat/util/polyfill/Storage.mjs";
import { fetch as baseFetch } from "@nsnanocat/util/polyfill/fetch.mjs";

/**
 * 统一从 util（@nsnanocat/util）取用工具，业务代码不直接写 util 的深层路径。
 *
 * 注意：故意不用包入口 `@nsnanocat/util`（index.mjs）。
 * 包入口会在 import 时执行 lib/argument.mjs：
 * - 它在 LogLevel 为 DEBUG 时会把整个 `$argument`（含 API 密钥）打进日志；
 * - 它用的 qs 解析会截断含 `=` 的值，遇到单独的 `%` 还会直接抛错，不适合装密钥和提示词。
 * 所以参数由 src/config.mjs 自己解析，这里只按需引入具体模块。
 */
export { $app };
export { done } from "@nsnanocat/util/lib/done.mjs";
export { time } from "@nsnanocat/util/lib/time.mjs";
export { wait } from "@nsnanocat/util/lib/wait.mjs";
export { Console } from "@nsnanocat/util/polyfill/Console.mjs";

/** util 的 Storage 在 Loon、Stash、Shadowrocket 上删不掉键：Loon 写 undefined 就是删除，Stash 和 Shadowrocket 只能写成空串（读取的地方都认空值） */
export class Storage extends BaseStorage {
	static removeItem(keyName) {
		if (keyName.startsWith("@")) return super.removeItem(keyName);
		if ($app === "Loon") return globalThis.$persistentStore.write(undefined, keyName);
		if ($app === "Stash" || $app === "Shadowrocket") return globalThis.$persistentStore.write("", keyName);
		return super.removeItem(keyName);
	}
}

/** util 的 fetch：Quantumult X 补齐二进制 bodyBytes 与 opts.redirection（util 仅在 QX 读取 auto-redirect 而非 redirection） */
export function fetch(request) {
	if ($app !== "Quantumult X") return baseFetch(request);
	const hasRedirection = typeof request.redirection === "boolean";
	if (request["binary-mode"]) {
		const { url, method = "GET", headers, policy, timeout = 5, redirection } = request;
		const opts = { ...request.opts, ...(policy && { policy }), ...(hasRedirection && { redirection }) };
		return Promise.race([
			globalThis.$task.fetch({ url, method, headers, ...(Object.keys(opts).length > 0 && { opts }) }).then(
				response => ({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, headers: response.headers, bodyBytes: new Uint8Array(response.bodyBytes ?? 0) }),
				reason => Promise.reject(reason?.error ?? reason),
			),
			new Promise((_, reject) => setTimeout(() => reject(new Error("请求超时")), timeout * 1000)),
		]);
	}
	if (hasRedirection) {
		const { redirection, ...rest } = request;
		return baseFetch({ ...rest, opts: { ...request.opts, redirection } });
	}
	return baseFetch(request);
}
