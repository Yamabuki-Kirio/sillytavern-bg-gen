# sillytavern-bg-gen

一套适用于 [SillyTavern（酒馆）](https://github.com/SillyTavern/SillyTavern) 的 **「0.1 秒服务器全流程托管后台生成 + 实时进度与热更新」** 开源二开方案（**Client Extension + Server Plugin + Headless Worker**）。

彻底解决 SillyTavern 原生架构“点发送后必须等浏览器跑完向量检索/表格拼装，且生成期间关网页/切后台就会断连丢回复”的痛点：
- **v2.0 全流程托管模式**：手机/电脑点击发送 **0.1 秒内**仅把纯文本与会话标识交给服务器，即可立刻切走或关闭网页；服务器本机常驻的无头浏览器通过 `127.0.0.1` 自动替你触发前端完整生态（**Vector Storage 向量检索、记忆增强表格、世界书、提示词模板、酒馆助手**），并等待大模型生成完毕保存至 `.jsonl`。
- **v1.3 自动回退模式**：若未部署本机无头 Worker，自动回退到服务端直调生成与 `.jsonl` 持久化逻辑。

---

## 架构与目录结构

```text
sillytavern-bg-gen/
├── worker/                          # v2.0 本机无头浏览器托管 Worker -> /opt/sillytavern-bg-worker/
│   ├── package.json                 # 依赖 playwright-core + yaml（复用系统 Chrome）
│   └── worker.js                    # 维护登录态 SillyTavern 页面，串行代发并监控生成完成
├── server-plugin/                   # 服务端插件 -> <SillyTavern>/plugins/bg-gen/
│   ├── package.json
│   └── index.js                     # 提供 /api/plugins/bg-gen/{dispatch,submit,status}
├── extension/                       # 前端扩展   -> <SillyTavern>/public/scripts/extensions/third-party/bg-gen/
│   ├── manifest.json                # 扩展元数据与热更新版本号（v2.1.0）
│   ├── index.js                     # 防缓存动态加载器
│   └── app.js                       # 点击拦截、乐观展示与增量追加、CSS 渲染加速与顶栏胶囊
```

---

## 核心特性

1. **点击发送即托管（~50ms 返回，即发即关）**
   - 捕获阶段拦截 `#send_but`，将 `{ avatarDir, chatId, characterName, text }` 发给 `/api/plugins/bg-gen/dispatch`，前端乐观渲染用户气泡后立刻显示 `✅ 托管 0s`。
   - 浏览器端的向量检索延迟、手机锁屏断网完全不再影响生成。
2. **100% 原生插件生态兼容**
   - 因为由服务器本机的无头浏览器在 `127.0.0.1` 上代发，你安装的全部前端插件（**Vector Storage、记忆增强表格、世界书、ST-Prompt-Template、酒馆助手、GuidedGenerations**）全部原汁原味正常运行。
   - Worker 内部通过 `localStorage.st_bg_gen_enabled = 'false'` 防止递归拦截，并自动拦截画图请求避免重复扣费。
3. **单条增量追加 + 零侵入渲染加速（v2.1 新增）**
   - **单条增量追加**：生成完成后 `/status` 携带最新 AI 消息体，前端优先通过 `addOneMessage()` 仅追加最新一楼，消除重主题下的整页聊天记录重载闪烁；仅当楼层不一致或切走后回来时才兜底整页重载。
   - **CSS 屏幕外楼层虚拟化**：默认注入 `#chat .mes:not(:nth-last-child(-n+3)) { content-visibility: auto; contain-intrinsic-size: auto 260px; }`（保留最新 3 楼直出防滚底抖动），在不改动任何主题外观的前提下显著减轻手机与重主题长列表重绘开销（可在扩展设置面板随时开关）。
4. **顶栏内置实时进程状态胶囊**
   - 针对手机端窄顶栏优化的紧凑提示，优先挂载至 `#gg-qr-container`（否则退回 `#send_form` 顶部）：
     - `⏳ 提交` / `⏳ 准备` / `🔍 记忆` / `✅ 托管 Xs`
     - `🔄 托管 Xs`（中途刷新或重开页面自动恢复接续计时）
     - `🎉 已存` / `❌ 失败`
5. **防缓存热更新**：`manifest.json` 指向 `index.js?v=<version>`，`index.js` 通过 `no-store` 读取版本后动态 `import(./app.js?v=<version>)`。

---

## 安装部署指南

### 1. 开启 SillyTavern 服务端插件

在 `config.yaml` 中设置：

```yaml
enableServerPlugins: true
```

### 2. 部署服务端插件与前端扩展

- 将 `server-plugin/` 复制到 `<SillyTavern>/plugins/bg-gen/`。
- 将 `extension/` 复制到 `<SillyTavern>/public/scripts/extensions/third-party/bg-gen/`。
- 若使用 Docker，请确保容器带有 `--add-host=host.docker.internal:host-gateway`（以便容器内插件访问宿主机的 `8124` 端口 Worker），然后重启 SillyTavern 容器。

### 3. 部署本机无头 Worker（v2.0 核心）

要求服务器已安装 `Node.js 18+` 与 `Google Chrome`（或 Chromium）：

```bash
mkdir -p /opt/sillytavern-bg-worker
cp -r worker/* /opt/sillytavern-bg-worker/
cd /opt/sillytavern-bg-worker && npm install --omit=dev
```

创建 systemd 服务 `/etc/systemd/system/sillytavern-bg-worker.service`：

```ini
[Unit]
Description=SillyTavern Headless Background Worker (bg-gen v2)
After=network.target docker.service

[Service]
Type=simple
WorkingDirectory=/opt/sillytavern-bg-worker
ExecStart=/usr/bin/node /opt/sillytavern-bg-worker/worker.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=BG_WORKER_PORT=8124
Environment=ST_URL=http://127.0.0.1:8123
Environment=ST_CONFIG_PATH=/opt/sillytavern/config/config.yaml

[Install]
WantedBy=multi-user.target
```

启动服务并确认 `/health` 返回 `browserReady: true`：

```bash
systemctl enable --now sillytavern-bg-worker
curl http://127.0.0.1:8124/health
```

> 安全说明：`worker.js` 内置来源 IP 白名单，仅允许本机回环（`127.0.0.1`）及内网/Docker 网桥访问，外部公网请求直接返回 `403`。

### 4. Nginx / Cloudflare 防缓存规则（可选）

```nginx
location ^~ /scripts/extensions/third-party/bg-gen/ {
    proxy_pass http://127.0.0.1:8123;
    proxy_hide_header Cache-Control;
    proxy_hide_header Pragma;
    add_header Cache-Control "no-store, no-cache, must-revalidate" always;
    add_header CDN-Cache-Control "no-store" always;
}
```

---

## 适用边界与二开热更新

- **走 v2.0 托管**：单角色对话下在输入框发送文字消息（无本地附件时）。
- **走 v1.3 后台直交 / 原生前台**：点击「重新生成（Regenerate）」、带文件附件发送、群聊、Swipe 分支重抽、Continue 续写、Impersonate 代写。
- **热更新**：修改 `extension/app.js` 后，同步提升 `extension/manifest.json` 里的 `version` 与 `js: "index.js?v=..."` 即可。

---

## 资源占用参考（实测）

基于常规云主机（多容器并行 + 挂载完整向量检索、记忆表格、世界书与美化等前端插件的重度对话场景）的实测参考：

- **内存占用**：`sillytavern-bg-worker` 进程组（含 Node.js 调度进程与常驻无头 Chrome 单标签页）在空载启动时约 **350–450 MB**；载入完整前端扩展并于连续后台生成期间，实测占用约 **750–800 MB**。
- **CPU 开销**：无任务待机时 CPU 接近 **0%**；仅在收到发送指令、触发页面渲染与向量检索拼装上下文期间短暂上升，模型流式生成阶段主要由远端 LLM API 耗时决定，本机 CPU 压力较低。
- **配置建议**：建议宿主机留有至少 **1.5–2 GB 以上可用内存**（或在内存较小机器上开启适量 Swap），即可确保无头 Worker、SillyTavern 主进程与常见伴随服务长期稳定运行。

## 许可证

[MIT + NO CLAUDE（MITNC-1.0）](LICENSE)

本许可仅适用于 Yamabuki-Kirio 有权授权的原创代码。第三方代码、素材、模型及其他贡献者的内容仍按各自原有条款处理。
