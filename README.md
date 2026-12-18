<p align="center">
  <img src="icons/siri-llm.png" width="180" alt="Siri 大模型图标">
</p>

<h1 align="center">Siri 大模型</h1>

<p align="center">
  <a href="https://t.me/SurgeCommunity"><img src="https://img.shields.io/badge/Surge-%E6%94%AF%E6%8C%81-orange?style=flat-square" alt="Surge"></a>
  <a href="https://t.me/Loon0x00"><img src="https://img.shields.io/badge/Loon-%E6%94%AF%E6%8C%81-blue?style=flat-square" alt="Loon"></a>
  <a href="https://t.me/egern_app"><img src="https://img.shields.io/badge/Egern-%E6%94%AF%E6%8C%81-0d9488?style=flat-square" alt="Egern"></a>
  <a href="https://t.me/QuanXApp"><img src="https://img.shields.io/badge/Quantumult%20X-%E6%94%AF%E6%8C%81-brightgreen?style=flat-square" alt="Quantumult X"></a>
  <a href="https://t.me/StashFans"><img src="https://img.shields.io/badge/Stash-%E6%94%AF%E6%8C%81-purple?style=flat-square" alt="Stash"></a>
  <a href="https://t.me/ShadowrocketApp"><img src="https://img.shields.io/badge/Shadowrocket-%E6%94%AF%E6%8C%81-red?style=flat-square" alt="Shadowrocket"></a>
</p>

<p align="center"><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

> 原作者：baby，上游维护仓库：[SirilLM/siri-llm](<https://github.com/SirilLM/siri-llm>)。
> 本分支（`rayseling/siri-llm` 的 `custom`）为自用安全与隐私加固分支；`main` 分支保留与上游一致。

Surge、Loon、Quantumult X、Stash、Shadowrocket 通用：把 Siri 的通用问答和画图改成用你自己的大模型，不需要服务器。

写作工具的「撰写」和视觉智能也一并接管，每一项都能单独开关，关掉的原样交给千问。
支持 Grok、Claude、GPT、Gemini、DeepSeek，以及 OpenAI 兼容和 Claude 格式的中转，还能添加自己的服务商。
Grok、ChatGPT、Gemini、Claude、DeepSeek，以及 Responses、Claude 格式的中转可以打开联网搜索，回答附来源卡片。
Gemini、ChatGPT 和 Grok 可以基于你发来的照片或刚画的图改图。

## 打开方法

装好并开启 MITM 后，打开 iOS 设置 → 千问 → 反馈与申诉，浏览器会直接打开设置面板。
模型、密钥、提示词和每一项开关都在里面改，Surge、Loon、Stash 也可以在模块 / 插件 / 覆写参数里填。

## 安装

先开启 MITM 并信任证书，再按你用的工具安装。

### Surge/Egern 模块

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.sgmodule

### Loon 插件

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.lpx

### Quantumult X 远程重写

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.quanx.conf

### Stash 覆写

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.stoverride

覆写参数需要 Stash 5.0 及以上。

### Shadowrocket 模块

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.shadowrocket.sgmodule

脚本用 WebView 引擎，需要 Shadowrocket 2.2.78 及以上。

Surge 和 Stash 的脚本默认一天更新一次，想马上用新版，在工具里手动更新。

参数、画图、自定义服务商等见[使用说明](docs/USAGE.md)，自己构建见[开发说明](docs/DEVELOPMENT.md)。

> 真机验证过：Surge 和 Loon 的文字回答，视觉智能；续聊和 Gemini 画图的写法由 [@Rabbit-Spec](https://github.com/Rabbit-Spec) 在 iOS 和 Mac 上测试过；Quantumult X 的远程重写导入由 [@macdaox](https://github.com/macdaox) 在真机上测试过。
> Shadowrocket 没有官方的模块文档，写法依据官方更新日志和 [@lijedi](https://github.com/lijedi) 在真机上跑通的配置；[@find-deer-by-dust](https://github.com/find-deer-by-dust) 在 2.2.93、iOS 27.3 上实测，Siri 对话、写作工具、视觉智能、设置页账号名、画图、自定义提示词都被接管，DeepSeek 的余额和联网搜索正常。
> 其余的 Quantumult X 导入之后的运行，以及 Stash 没在真机上用过，依据抓包、官方文档和自动测试编写；设置面板换了新界面，还没有在真机上看过。

## `custom` 分支说明与边界

相比上游，本分支额外做了以下加固（同步上游后请使用 `npm run build:custom` 重新构建）：

- **凭据与 origin 绑定**：`RelayKey` 与自定义服务商的 `Key` / 敏感请求头在保存时与所属 origin 合并为单个 v2 对象（`{ version: 2, settings, origins }`）一次写入 `SiriLLMSettings`（兼容读取旧版 v1 扁平格式与旧键 `SiriLLMCredOrigins` 并在下次写入/清空时迁移清理），避免跨存储键异常错配；并在 `loadArgs()` 合并模块参数与面板存储时重新校验，防止直接修改模块参数或面板 URL 造成跨 origin 错配；提交新的动态地址凭据且未同时提交对应 URL 时，后端**强制**校验 `expectedOrigins`，缺失或不一致（如旧版面板未刷新、iCloud 同步改了地址）均返回 HTTP 409 并提示重新打开；同时显式提交 URL 与新凭据时也会校验 URL 能解析出合法 origin；旧版无绑定记录且已屏蔽的凭据需重新填写；敏感请求头在面板中脱敏显示为 `[已保存]`。
- **禁止自动重定向与图片下载校验**：所有出站请求（含 Quantumult X 的 `opts.redirection`）禁用自动跳转；远程图片下载仅限默认端口 HTTPS，并拒绝本地、私网、链路本地、Tailnet 及非标准数字主机（但受限于脚本无法获取 DNS 解析结果，无法防范公网域名解析到内网的 DNS 重绑定）。本地图片缓存头改为 `private`。
- **Fail-closed**：请求格式异常或脚本内部出错时不再放行给千问，优先返回本地拦截提示，无法构造时终止连接（仅对已进入脚本的请求有效；MITM 失效、证书未信任或规则未命中时无法拦截）。用户主动关闭单项接管仍正常放行。
- **面板令牌与安全随机数**：页面打开后自动移除地址栏 `?t=`，刷新后需从 `iOS 设置 → 千问 → 反馈与申诉` 重新打开；移除了 `Math.random()` 回退，缺少 `crypto.getRandomValues()` 时返回纯文本 500 错误（请在目标客户端真机确认脚本环境支持 `crypto.getRandomValues()`，尤其是非 WebView 引擎）。
- **会话隐私控制**：默认 `SessionTTL=600`（10 分钟）、`SaveSessionImages=0`（不持久化用户照片；生成图仅存轻量本地引用 `image_ref` 供追问连续改图），支持在面板「维护 → 清除对话历史」一键删除，并通过会话版本号防止在途请求在清除或改配置后把旧上下文写回。无论在面板还是模块参数中将 `SessionTTL` 设为 `0`，均表示不保存并在下次请求（读取配置后立即执行，包括接管已关闭或请求格式异常）或面板读写/保存时清除已有本地历史；若清除历史、关闭照片保存时的清理或「恢复为模块参数」存储删除失败，面板会明确弹出错误提示。
  - **惰性过期**：超过 `SessionTTL` 的会话在下次读取或写入时才会被清理；若长时间未使用模块，过期数据可能暂留本地存储，但再次读取时不会被继续使用。
  - **隔离边界**：切换服务商仅清空并隔离本模块保存在本地的续聊历史；如果 iOS 在请求体中主动携带了完整的上一轮对话，脚本仍会将其交给当前服务商。
  - **联网搜索服务端留存提醒**：开启 `WebSearch=1` 后，对应服务商的联网搜索仍遵循其自身的数据留存与使用条款（例如 Google Gemini API 的 Google Search Grounding 会按条款在服务端留存提示词与上下文 30 天，且 Siri 协议无法展示 Google 搜索建议组件），`SessionTTL=0` 仅关闭本机续聊缓存，无法消除上游服务端的留存。
- **构建产物瘦身**：`bundle-options.mjs` 在打包运行时脚本时仅保留 `src/arguments.mjs` 中的 `name` 与 `value` 并无损压缩面板内联 CSS，各平台配置文件仍由完整源码生成并保留全部参数说明。

## 免责声明

本项目仅供学习交流使用，请在合法合规的前提下使用。
与千问及其关联公司无关，使用产生的任何后果由使用者自行承担。

## License

[MIT license](LICENSE)

脚本里打包了 [@nsnanocat/util](https://github.com/NSNanoCat/util)（Apache-2.0），见 [NOTICE](NOTICE)。

## 致谢

感谢所有贡献者：

<a href="https://github.com/imbbbbb"><img src="https://avatars.githubusercontent.com/u/69034385?v=4&s=96" width="48" height="48" alt="imbbbbb" title="imbbbbb"></a> <a href="https://github.com/githubdulong"><img src="https://avatars.githubusercontent.com/u/59136159?v=4&s=96" width="48" height="48" alt="githubdulong" title="githubdulong"></a> <a href="https://github.com/Rabbit-Spec"><img src="https://avatars.githubusercontent.com/u/59154499?v=4&s=96" width="48" height="48" alt="Rabbit-Spec" title="Rabbit-Spec"></a> <a href="https://github.com/macdaox"><img src="https://avatars.githubusercontent.com/u/51317376?v=4&s=96" width="48" height="48" alt="macdaox" title="macdaox"></a> <a href="https://github.com/leozvc"><img src="https://avatars.githubusercontent.com/u/1546505?v=4&s=96" width="48" height="48" alt="leozvc" title="leozvc"></a> <a href="https://github.com/lijedi"><img src="https://avatars.githubusercontent.com/u/28985632?v=4&s=96" width="48" height="48" alt="lijedi" title="lijedi"></a> <a href="https://github.com/shine1973"><img src="https://avatars.githubusercontent.com/u/93022214?v=4&s=96" width="48" height="48" alt="shine1973" title="shine1973"></a> <a href="https://github.com/flipped0119"><img src="https://avatars.githubusercontent.com/u/46236786?v=4&s=96" width="48" height="48" alt="flipped0119" title="flipped0119"></a> <a href="https://github.com/BlankShuvi"><img src="https://avatars.githubusercontent.com/u/117816152?v=4&s=96" width="48" height="48" alt="BlankShuvi" title="BlankShuvi"></a> <a href="https://github.com/yilee"><img src="https://avatars.githubusercontent.com/u/1199388?v=4&s=96" width="48" height="48" alt="yilee" title="yilee"></a> <a href="https://github.com/find-deer-by-dust"><img src="https://avatars.githubusercontent.com/u/87820959?v=4&s=96" width="48" height="48" alt="find-deer-by-dust" title="find-deer-by-dust"></a> <a href="https://github.com/TFOjojo"><img src="https://avatars.githubusercontent.com/u/279183633?v=4&s=96" width="48" height="48" alt="TFOjojo" title="TFOjojo"></a> <a href="https://github.com/NSRingo"><img src="https://avatars.githubusercontent.com/u/182791244?v=4&s=96" width="48" height="48" alt="NSRingo" title="NSRingo"></a>

- [@imbbbbb](https://github.com/imbbbbb)：提供了情感支持和精神鼓励。
- [@githubdulong](https://github.com/githubdulong)（MuTu）：SirilLM 组织的创建者。
- [@Rabbit-Spec](https://github.com/Rabbit-Spec)：提交了续聊、Gemini 原生画图和断流重试的修复，重做了设置面板的界面，并在 iOS 和 Mac 上测试。
- [@macdaox](https://github.com/macdaox)：提交了 Quantumult X 远程重写导入报错的修复（去掉配置文件的段头），并在真机上测试。
- [@leozvc](https://github.com/leozvc)：提交了 Shadowrocket 的支持（专用模块、存储删除和平台识别）。
- [@lijedi](https://github.com/lijedi)：提供了小火箭真机跑通文字问答的配置（WebView 引擎、读请求体），脚本引擎的写法参照了它。
- [@shine1973](https://github.com/shine1973)：提交了 DeepSeek 联网搜索和来源引用卡片的实现。
- [@flipped0119](https://github.com/flipped0119)：提交了中转的 Responses 格式、Responses 与 Claude 格式的联网搜索，以及 gpt-image 画图默认 JPEG，并在自己的中转上测试。
- [@BlankShuvi](https://github.com/BlankShuvi)：提交了基于原图改图（Gemini、ChatGPT、Grok）、连续改图、视觉智能的联网搜索、联网与画图的自动切换和思考强度设置，并在 Gemini 上用真实接口测试。
- [@yilee](https://github.com/yilee)：提交了填写完整对话接口地址时绘图路径的修复。
- [@find-deer-by-dust](https://github.com/find-deer-by-dust)：在 Shadowrocket 2.2.93、iOS 27.3 的真机上测试了各项功能，并反馈了账号名刷新和更新模块后失效的问题。
- [@TFOjojo](https://github.com/TFOjojo)：用 DeepSeek 的真实接口测出联网搜索和画图同发的限制，并提出了改进建议。
- [@NSRingo](https://github.com/NSRingo)：让作者充满了动力。

由衷感谢点亮 Star 的朋友和所有粉丝，谢谢大家。
