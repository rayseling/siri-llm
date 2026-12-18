import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const ARGUMENTS_PATH = resolve(ROOT, "src/arguments.mjs");
const WEB_STYLE_PATH = resolve(ROOT, "src/web-style.mjs");
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

/** 运行时脚本仅使用 ARGUMENTS 的 name 和 value；desc / options 仅用于构建期生成各平台配置 */
const stripArgumentDocs = {
	name: "strip-argument-docs",
	setup(build) {
		build.onLoad({ filter: /[/\\]src[/\\]arguments\.mjs$/ }, async args => {
			if (resolve(args.path) !== ARGUMENTS_PATH) return null;
			const { ARGUMENTS } = await import(new URL("./src/arguments.mjs", import.meta.url));
			const minimal = ARGUMENTS.map(({ name, value }) => ({ name, value }));
			return { contents: `export const ARGUMENTS = ${JSON.stringify(minimal)};\n`, loader: "js" };
		});
	},
};

/** 无损压缩设置面板内联 CSS，减小 SiriLLM.web.js 体积 */
const minifyWebStyle = {
	name: "minify-web-style",
	setup(build) {
		build.onLoad({ filter: /[/\\]src[/\\]web-style\.mjs$/ }, async args => {
			if (resolve(args.path) !== WEB_STYLE_PATH) return null;
			const { STYLE } = await import(new URL("./src/web-style.mjs", import.meta.url));
			const { code } = await transform(STYLE, { loader: "css", minify: true });
			return { contents: `export const STYLE = ${JSON.stringify(code.trim())};\n`, loader: "js" };
		});
	},
};

/**
 * esbuild 打包选项。build.mjs 和测试共用，保证测试跑的就是最终发布的那份代码。
 * 输出到 dist/，每个入口一个文件：SiriLLM.request.js、SiriLLM.account.js、SiriLLM.image.js、SiriLLM.panel.js、SiriLLM.web.js。
 */
export const bundleOptions = {
	entryPoints: {
		"SiriLLM.request": "src/request.entry.mjs",
		"SiriLLM.account": "src/account.entry.mjs",
		"SiriLLM.image": "src/image.entry.mjs",
		"SiriLLM.panel": "src/panel.entry.mjs",
		"SiriLLM.web": "src/web.entry.mjs",
	},
	outdir: "dist",
	bundle: true,
	// Surge 把脚本当普通脚本执行（不是 ES 模块），所以打成自执行函数
	format: "iife",
	// 取 util 的通用入口，不会带进 Node 专用的 node-fetch
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "none",
	// 固定严格模式，产物不随上级目录里的 tsconfig 变
	tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
	// 设置面板的「关于」里显示版本号（src/web-api.mjs 里读它）
	define: { __SIRI_LLM_VERSION__: JSON.stringify(version) },
	plugins: [stripArgumentDocs, minifyWebStyle],
};
