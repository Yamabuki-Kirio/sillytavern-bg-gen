# sillytavern-bg-gen

A lightweight **Server Plugin + Client Extension** pair for [SillyTavern](https://github.com/SillyTavern/SillyTavern) that enables true background LLM generation: send a message and close or background the browser tab immediately while the server finishes generating and appends the reply directly to your `.jsonl` chat file.

## Features

- **Fire-and-forget generation**: Intercepts `POST /api/backends/chat-completions/generate` on the client and hands off the already-assembled prompt payload (including character card, World Info, Vector Storage RAG, and memory tables) to the SillyTavern backend plugin.
- **Server-side persistence**: The backend plugin runs the upstream completion in non-streaming mode, extracts the reply (`OpenAI`, `Claude`, `Gemini`, plus reasoning content), and safely appends it to the active `.jsonl` chat file.
- **Top-center compact status pill**: Renders live progress right inside the input bar's `#gg-qr-container` (or `#send_form` top fallback):
  - `⏳ 准备中...` (instant feedback on tap/send)
  - `🔍 检索记忆中...` (during Vector Storage queries)
  - `✅ 后台生成 Xs` (live elapsed timer after background handoff)
  - `🔄 后台生成 Xs` (auto-resumes if you reopen/reload the page while still generating)
  - `🎉 已保存 (N字)` / `❌ 生成失败`
- **Cache-busting hot reload**: `manifest.json` references `index.js?v=<version>`, and `index.js` fetches `manifest.json` (`cache: 'no-store'`) before dynamically importing `app.js?v=<version>`.

## Directory Layout

```text
sillytavern-bg-gen/
├── server-plugin/   # Install to <SillyTavern>/plugins/bg-gen/
│   ├── package.json
│   └── index.js
└── extension/       # Install to <SillyTavern>/public/scripts/extensions/third-party/bg-gen/
    ├── manifest.json
    ├── index.js
    └── app.js
```

## Installation

1. **Enable server plugins** in SillyTavern `config.yaml`:
   ```yaml
   enableServerPlugins: true
   ```
2. **Install the server plugin** by copying `server-plugin/` to `<SillyTavern>/plugins/bg-gen/`, then restart SillyTavern so `/api/plugins/bg-gen/*` mounts.
3. **Install the frontend extension** by copying `extension/` to `<SillyTavern>/public/scripts/extensions/third-party/bg-gen/`.

## Hot-Reload Development & Nginx Cache Tip

If you place SillyTavern behind Nginx / Cloudflare with aggressive `.js` caching, exclude the `bg-gen` extension folder so mobile browsers always pull updates immediately:

```nginx
location ^~ /scripts/extensions/third-party/bg-gen/ {
    proxy_pass http://127.0.0.1:8000;
    proxy_hide_header Cache-Control;
    proxy_hide_header Pragma;
    add_header Cache-Control "no-store, no-cache, must-revalidate" always;
    add_header CDN-Cache-Control "no-store" always;
}
```

When updating `extension/app.js`, bump `"version"` and `"js": "index.js?v=..."` in `extension/manifest.json` — mobile and desktop browsers will fetch the updated bundle on normal reload.
