<p align="center">
  <img src="icons/siri-llm.png" width="180" alt="Siri LLM icon">
</p>

<h1 align="center">Siri LLM</h1>

<p align="center">
  <a href="https://t.me/SurgeCommunity"><img src="https://img.shields.io/badge/Surge-Supported-orange?style=flat-square" alt="Surge"></a>
  <a href="https://t.me/Loon0x00"><img src="https://img.shields.io/badge/Loon-Supported-blue?style=flat-square" alt="Loon"></a>
  <a href="https://t.me/egern_app"><img src="https://img.shields.io/badge/Egern-Supported-0d9488?style=flat-square" alt="Egern"></a>
  <a href="https://t.me/QuanXApp"><img src="https://img.shields.io/badge/Quantumult%20X-Supported-brightgreen?style=flat-square" alt="Quantumult X"></a>
  <a href="https://t.me/StashFans"><img src="https://img.shields.io/badge/Stash-Supported-purple?style=flat-square" alt="Stash"></a>
  <a href="https://t.me/ShadowrocketApp"><img src="https://img.shields.io/badge/Shadowrocket-Supported-red?style=flat-square" alt="Shadowrocket"></a>
</p>

<p align="center"><a href="README.md">简体中文</a> · <strong>English</strong></p>

> Original author: baby. Upstream repository: [SirilLM/siri-llm](<https://github.com/SirilLM/siri-llm>).
> This branch (`custom` in `rayseling/siri-llm`) is a personal security/privacy-hardened fork; `main` tracks upstream untouched.

Works with Surge, Loon, Quantumult X, Stash, and Shadowrocket: replace Siri's general Q&A and image generation with your own LLM—no server needed.

The "Compose" feature in Writing Tools and Visual Intelligence are also covered. Each feature can be toggled separately; when disabled, it falls back to Qwen as before.
Supports Grok, Claude, GPT, Gemini, DeepSeek, plus OpenAI-compatible and Claude-format relays, and you can add custom providers.
Built-in Gemini (GA models), Responses, Claude formats, and DeepSeek can enable web search, with source cards attached to answers.
Gemini, ChatGPT, and Grok can edit the photos you send.

## Opening the Settings Panel

After installing and enabling MITM, go to iOS Settings → Qwen → Feedback & Complaints, and the browser will open the settings panel directly.
Models, keys, prompts, and individual toggles can all be changed there. Surge, Loon, and Stash can also set them through module / plugin / override arguments.

## Installation

Enable MITM and trust the certificate first, then install for your tool.

### Surge/Egern Module

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.sgmodule

### Loon Plugin

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.lpx

### Quantumult X Remote Rewrite

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.quanx.conf

### Stash Override

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.stoverride

Override arguments require Stash 5.0 or later.

### Shadowrocket Module

https://raw.githubusercontent.com/rayseling/siri-llm/custom/Siri.LLM.shadowrocket.sgmodule

Scripts use the WebView engine, requiring Shadowrocket 2.2.78 or later.

Surge and Stash scripts update once a day by default. To use a new version immediately, update manually in the app.

See [Usage](docs/USAGE.en.md) for parameters, image generation, custom providers, etc.; see [Development](docs/DEVELOPMENT.en.md) to build it yourself.

> Verified on real devices: text answers and Visual Intelligence on Surge and Loon; follow-up chat and Gemini image generation syntax were tested by [@Rabbit-Spec](https://github.com/Rabbit-Spec) on iOS and Mac; Quantumult X remote rewrite import was tested by [@macdaox](https://github.com/macdaox) on a real device.
> Shadowrocket has no official module documentation; the implementation is based on official changelogs and the configuration [@lijedi](https://github.com/lijedi) got working on a real device. [@find-deer-by-dust](https://github.com/find-deer-by-dust) tested it on 2.2.93 and iOS 27.3: Siri conversation, Writing Tools, Visual Intelligence, the settings-page account name, image generation, and custom prompts were all taken over, and DeepSeek balance and web search work.
> The rest—runtime after Quantumult X import, and Stash—was not tested on a real device; it was written based on packet captures, official docs, and automated tests. The settings panel has a new UI and has not yet been checked on a real device.

## `custom` Branch Notes & Limitations

Changes on top of upstream (rebuild with `npm run build:custom` after merging upstream):

- **Origin-bound credentials**: `RelayKey` and custom provider `Key` / sensitive headers are stored together with their bound origins in a single v2 JSON object (`{ version: 2, settings, origins }`) under `SiriLLMSettings` in one write (preventing cross-key mismatch on readback failures, while staying backward-compatible with legacy v1 flat objects and `SiriLLMCredOrigins`, migrating/cleaning them up on the next write or reset). They are re-validated in `loadArgs()` when merging module arguments with panel settings, preventing cross-origin leaks when editing module arguments directly or syncing via iCloud. When submitting new dynamic-URL credentials without also submitting the corresponding URL, `expectedOrigins` is strictly required; missing or mismatched values (e.g., a stale pre-upgrade panel tab or iCloud sync change) are rejected with HTTP 409. Explicit URL + credential submissions must also parse to a valid origin. Legacy unbound credentials that were already blocked must be re-entered before use. Sensitive headers are redacted in the panel UI.
- **No auto-redirect & image URL checks**: All outbound requests (including Quantumult X via `opts.redirection`) disable automatic redirects. Remote image downloads only allow default-port HTTPS and reject local, private, link-local, Tailnet, and non-standard numeric hosts (DNS rebinding cannot be blocked because scripts cannot inspect resolved IPs). Local served images use `Cache-Control: private`.
- **Fail-closed**: Unrecognized request formats or script exceptions are blocked locally instead of falling back to Qwen (returning a local error message or aborting the connection). This only covers requests intercepted by the script (not disabled MITM, untrusted certs, or unmatched paths). Explicitly disabled features still pass through.
- **Panel token & CSPRNG**: The page strips `?t=` from the address bar via `history.replaceState` on load, so refreshing requires reopening from Settings → Qwen → Feedback & Complaints. The `Math.random()` fallback is removed, returning a plain-text 500 error if `crypto.getRandomValues()` is unavailable (verify support on your real device/client, especially non-WebView engines).
- **Session privacy**: Defaults to `SessionTTL=600` (10 minutes) and `SaveSessionImages=0` (no photo persistence), adds a panel button to clear history (failing loudly on storage errors), and uses a session version to prevent in-flight requests from writing back after clearing or changing privacy settings. Setting `SessionTTL=0` in either the panel or module arguments disables saving and clears existing local history on the next request (immediately after reading config, even if takeover is disabled or the request is malformed) or panel read/save. If clearing history, stripping stored photos, or resetting saved settings fails, the panel reports the error.
  - **Lazy expiration**: Expired sessions are pruned on subsequent reads or writes; if the module stays idle, expired data may remain in local storage until next access, though it will not be reused.
  - **Isolation boundary**: Provider switching clears and isolates only the follow-up history stored locally by this module. If iOS sends a full prior conversation inside the request body, the script still forwards it to the active provider.

- **Built-in Gemini native web search** (separate `GeminiWebSearch` toggle, `0` by default; personal/evaluation use only):
  - **Separate toggle & model gating**: Controlled by its own `GeminiWebSearch` parameter (isolated from `WebSearch`, so users who previously enabled `WebSearch=1` for DeepSeek/etc. will not silently trigger Google Search or lose image generation after upgrading or switching to Gemini). Only when using the built-in official `gemini` provider with `GeminiWebSearch=1` and a versioned GA chat model (`isGeminiSearchModel` excludes `preview`, `latest`, `exp`, `experimental`, `image`, `tts`, `transcribe`, `embedding`, `live`, `omni`, `robotics`, and unversioned aliases such as `gemini-3-flash-preview` or `gemini-flash-latest`), requests switch to Google's Interactions API `v1` (`https://generativelanguage.googleapis.com/v1/interactions`, authenticated with `x-goog-api-key`, sending `tools: [{ type: "google_search" }]`, mutually exclusive with image generation via `exclusive: true`). Unsupported models stay on the OpenAI-compatible `/chat/completions` endpoint (chat and image generation remain available) with a notice in both the panel and logs. If a GA model is still rejected for unsupported search/tools (HTTP 400/404/422), requests fall back to `/chat/completions`. Non-search chat, Writing Tools, Visual Intelligence, and model listing remain unchanged (verified with local mock HTTP and bundle tests; pending live verification with a real Gemini API key).
  - **Stateless follow-up step preservation & photo stripping**: Per Google's stateless multi-turn documentation, raw model-generated steps (`thought` with `signature`, `google_search_call`, `google_search_result`, `model_output`, etc., filtering out non-objects and `user_input`) are stored verbatim under `geminiSteps` on the corresponding `assistant` message in local `SiriLLMSessions` and expanded back on subsequent Gemini grounded follow-ups (including full-history follow-up requests, where matching prior turns automatically recover their saved `geminiSteps`). Fallback or non-Gemini/OpenAI requests read only plain `parts`. Per-session serialized `geminiSteps` are capped at `KEEP_STEPS_CHARS` (`200,000` chars; oversized single-turn steps are dropped, cumulative overflow evicts oldest turns, and storage write failures fall back to text-only). If any step unexpectedly contains image payloads, `geminiSteps` on that turn is dropped when `SaveSessionImages=0` or when stripping stored photos, and all steps are cleared alongside `SessionTTL`, manual clear, or provider switches.
  - **Data retention (important)**: Forcing `store: false` **only** opts out of Interactions API conversation storage and AI Studio logs (otherwise retained 55 days on Paid Tier / 1 day on Free Tier by default). Under Google's Gemini API *Grounding with Google Search* terms, **prompts, contextual information, and outputs are still stored by Google for 30 days** for generating grounded results and debugging/testing. Paid Tier also retains short-term abuse/safety logs, and Unpaid/Free Tier content (outside the EEA, Switzerland, and the UK) may be used to improve Google products and reviewed by humans.
  - **Search Suggestions display & local retention (terms risk)**: The Siri extension protocol only supports plain text and `url_citation` source cards—it cannot render Google's `search_suggestions` HTML/CSS widget (and this module does not inject or rewrite raw HTML)—and Siri is not a user-owned application. In addition, while `SessionTTL > 0`, raw `google_search_result` steps persisted locally for stateless signature replay may temporarily contain `search_suggestions` HTML until expiration or clearing. This conflicts with Google's *Grounding with Google Search* terms regarding owned-and-operated app display, displaying associated Search Suggestions, and storage restrictions. Keep `GeminiWebSearch=0` if you require strict compliance or wish to avoid Google's 30-day server-side grounding retention; setting `SessionTTL=0` only disables local session/suggestion caching and does not eliminate Google's 30-day server-side retention.
- **Bundle slimming**: `bundle-options.mjs` strips `desc` and `options` from `src/arguments.mjs` when bundling runtime scripts (keeping only `name` and `value`), while the five generated platform config files keep full descriptions.

## Disclaimer

This project is for learning and exchange only; use it in compliance with applicable laws and regulations.
It is not affiliated with Qwen or its affiliates; any consequences of use are borne by the user.

## License

[MIT license](LICENSE)

Bundles [@nsnanocat/util](https://github.com/NSNanoCat/util) (Apache-2.0); see [NOTICE](NOTICE).

## Acknowledgments

Thanks to all contributors:

<a href="https://github.com/imbbbbb"><img src="https://avatars.githubusercontent.com/u/69034385?v=4&s=96" width="48" height="48" alt="imbbbbb" title="imbbbbb"></a> <a href="https://github.com/githubdulong"><img src="https://avatars.githubusercontent.com/u/59136159?v=4&s=96" width="48" height="48" alt="githubdulong" title="githubdulong"></a> <a href="https://github.com/Rabbit-Spec"><img src="https://avatars.githubusercontent.com/u/59154499?v=4&s=96" width="48" height="48" alt="Rabbit-Spec" title="Rabbit-Spec"></a> <a href="https://github.com/macdaox"><img src="https://avatars.githubusercontent.com/u/51317376?v=4&s=96" width="48" height="48" alt="macdaox" title="macdaox"></a> <a href="https://github.com/leozvc"><img src="https://avatars.githubusercontent.com/u/1546505?v=4&s=96" width="48" height="48" alt="leozvc" title="leozvc"></a> <a href="https://github.com/lijedi"><img src="https://avatars.githubusercontent.com/u/28985632?v=4&s=96" width="48" height="48" alt="lijedi" title="lijedi"></a> <a href="https://github.com/shine1973"><img src="https://avatars.githubusercontent.com/u/93022214?v=4&s=96" width="48" height="48" alt="shine1973" title="shine1973"></a> <a href="https://github.com/flipped0119"><img src="https://avatars.githubusercontent.com/u/46236786?v=4&s=96" width="48" height="48" alt="flipped0119" title="flipped0119"></a> <a href="https://github.com/BlankShuvi"><img src="https://avatars.githubusercontent.com/u/117816152?v=4&s=96" width="48" height="48" alt="BlankShuvi" title="BlankShuvi"></a> <a href="https://github.com/find-deer-by-dust"><img src="https://avatars.githubusercontent.com/u/87820959?v=4&s=96" width="48" height="48" alt="find-deer-by-dust" title="find-deer-by-dust"></a> <a href="https://github.com/TFOjojo"><img src="https://avatars.githubusercontent.com/u/279183633?v=4&s=96" width="48" height="48" alt="TFOjojo" title="TFOjojo"></a> <a href="https://github.com/NSRingo"><img src="https://avatars.githubusercontent.com/u/182791244?v=4&s=96" width="48" height="48" alt="NSRingo" title="NSRingo"></a>

- [@imbbbbb](https://github.com/imbbbbb): provided emotional support and encouragement.
- [@githubdulong](https://github.com/githubdulong) (MuTu): creator of the SirilLM organization.
- [@Rabbit-Spec](https://github.com/Rabbit-Spec): contributed fixes for follow-up chat, native Gemini image generation, and retry on interrupted connections, redesigned the settings panel UI, and tested on iOS and Mac.
- [@macdaox](https://github.com/macdaox): fixed the Quantumult X remote rewrite import error (removed the section header from the config file) and tested on a real device.
- [@leozvc](https://github.com/leozvc): contributed Shadowrocket support (dedicated module, storage deletion, and platform detection).
- [@lijedi](https://github.com/lijedi): provided a real-device Shadowrocket configuration for text Q&A (WebView engine, reading request body); the script-engine implementation follows it.
- [@shine1973](https://github.com/shine1973): implemented DeepSeek web search and source citation cards.
- [@flipped0119](https://github.com/flipped0119): contributed the Responses format for relays, web search for the Responses and Claude formats, and default JPEG for gpt-image, and tested on their own relay.
- [@BlankShuvi](https://github.com/BlankShuvi): contributed image editing based on the original photo (Gemini, ChatGPT, Grok) and tested it against the real Gemini API.
- [@find-deer-by-dust](https://github.com/find-deer-by-dust): tested the features on a real device with Shadowrocket 2.2.93 and iOS 27.3, and reported how the account name refreshes and the failure after a module update.
- [@TFOjojo](https://github.com/TFOjojo): found the limit on sending web search and image generation together by testing the real DeepSeek API, and suggested improvements.
- [@NSRingo](https://github.com/NSRingo): kept the author motivated.

Heartfelt thanks to everyone who starred the project and to all the fans. Thank you, everyone.
