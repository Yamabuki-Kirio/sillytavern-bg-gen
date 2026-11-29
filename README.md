# sillytavern-bg-gen

一套适用于 [SillyTavern（酒馆）](https://github.com/SillyTavern/SillyTavern) 的轻量级 **服务端后台生成 + 前端实时进度与热更新** 二开插件组合（**Server Plugin + Client Extension**）。

解决 SillyTavern 原生架构“浏览器必须全程在线等待模型生成、切后台或关网页就断连丢回复”的痛点：**发送消息后即可直接切走、锁屏或关闭浏览器页面，模型在服务端后台继续生成并自动写入聊天记录。**

---

## 核心特性

1. **发完即可关网页（真正服务端后台生成）**
   - 前端拦截发往 `/api/backends/chat-completions/generate` 的请求，把已组装好的完整上下文（角色卡、世界书、Vector Storage 向量记忆、记忆表格、历史消息）连同当前对话 `.jsonl` 路径提交给服务端插件。
   - 服务端立即返回 `ok`，随后在后台以非流式模式请求上游大模型（兼容 OpenAI / Gemini / Anthropic Claude 等返回格式与思考内容），生成完毕后直接安全追加写入对应的 `.jsonl` 聊天记录文件。
   - 支持单角色聊天中的 **正常发送** 与 **重新生成（Regenerate）**。
2. **输入框顶栏内置实时进程状态胶囊**
   - 直接嵌入输入框大框顶栏空白区（自动识别 `GuidedGenerations` 留出的 `#gg-qr-container`，未安装该插件时自动回退到 `#send_form` 顶部），不占框外空间：
     - `⏳ 准备中...`：点击发送按钮瞬间零延迟反馈
     - `🔍 检索记忆中...`：触发 Vector Storage 向量检索时实时提示
     - `✅ 后台生成 Xs`：提交服务端后启动秒级计时，此时即可切走或关闭页面
     - `🔄 后台生成 Xs`：如果生成途中刷新或重新打开网页，会自动接续显示当前耗时并在完成后自动重载对话
     - `🎉 已保存 (N字)` / `❌ 生成失败`：完成自动提示并刷新当前聊天；出错时悬浮或弹窗展示具体报错
3. **防缓存版本号热更新**
   - `manifest.json` 指向 `index.js?v=<version>`，`index.js` 通过 `cache: 'no-store'` 读取 `./manifest.json` 的版本号后再动态 `import(./app.js?v=<version>)`。
   - 配合反向代理 `no-store` 规则，每次修改二开代码后只需提升版本号，手机/电脑端普通刷新即可立刻生效，无需手动清除浏览器或 CDN 缓存。

---

## 目录结构

```text
sillytavern-bg-gen/
├── server-plugin/                   # 服务端插件 -> 放入 SillyTavern 的 plugins/bg-gen/
│   ├── package.json
│   └── index.js                     # 注册 /api/plugins/bg-gen/submit 与 /status 接口
└── extension/                       # 前端扩展   -> 放入 public/scripts/extensions/third-party/bg-gen/
    ├── manifest.json                # 扩展元数据与热更新版本号
    ├── index.js                     # 轻量防缓存动态加载器
    └── app.js                       # 请求拦截、顶栏状态胶囊、轮询与后台续显逻辑
```

---

## 安装部署指南

### 1. 开启 SillyTavern 服务端插件支持

在 SillyTavern 的 `config.yaml` 中开启服务端插件：

```yaml
enableServerPlugins: true
```

### 2. 部署服务端插件与前端扩展

- **方式 A：直接运行源码部署**
  1. 将本仓库 `server-plugin/` 复制到 `<SillyTavern>/plugins/bg-gen/`。
  2. 将本仓库 `extension/` 复制到 `<SillyTavern>/public/scripts/extensions/third-party/bg-gen/`。
  3. 重启 SillyTavern，确认启动日志出现：
     ```text
     [bg-gen] Background Generation plugin initialized
     ```

- **方式 B：Docker Compose 挂载部署**
  在 `docker-compose.yml` 中挂载对应目录：
  ```yaml
  volumes:
    - ./plugins:/home/node/app/plugins
    - ./extensions:/home/node/app/public/scripts/extensions/third-party
  ```
  把 `server-plugin/` 放入宿主机的 `./plugins/bg-gen/`，把 `extension/` 放入宿主机的 `./extensions/bg-gen/`，然后重启容器即可。

### 3. （可选）反向代理防缓存配置

如果你的 SillyTavern 前方配置了 Nginx 静态资源强缓存或 Cloudflare CDN，建议在 Nginx 中为 `bg-gen` 目录单独添加高优先级不缓存规则（不影响其余静态资源继续享受强缓存加速）：

```nginx
location ^~ /scripts/extensions/third-party/bg-gen/ {
    proxy_pass http://127.0.0.1:8000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto;
    proxy_hide_header Cache-Control;
    proxy_hide_header Pragma;
    add_header Cache-Control "no-store, no-cache, must-revalidate" always;
    add_header CDN-Cache-Control "no-store" always;
}
```

---

## 使用说明与适用范围

- **开关位置**：在 SillyTavern 顶部 **扩展（积木图标）** 中找到 **`后台生成 (发完可关网页)`**，默认开启，可随时勾选或取消。
- **操作节奏**：点发送后在顶栏看到 `✅ 后台生成 0s` 提示即可放心切走、锁屏或关闭页面；服务端会在最长 300 秒内完成生成并自动写入 `.jsonl` 文件。
- **兼容性边界**：
  - 支持：单角色对话的 **正常发送消息** 与 **重新生成（Regenerate）**。
  - 走原生前台逻辑（不拦截）：**群聊（Group Chat）**、**Swipe 左右滑分支重抽**、**Continue 续写**、**Impersonate 代写** 以及各类扩展触发的 **静默后台总结/推荐请求（`quiet`）**。

---

## 二开热更新说明

以后修改 `extension/app.js` 后，按以下两步即可让手机与电脑端普通刷新立刻加载新版：

1. 修改 `extension/manifest.json` 中的版本号字段（例如从 `1.3.0` 改为 `1.3.1`）：
   ```json
   "js": "index.js?v=1.3.1",
   "version": "1.3.1"
   ```
2. 同步到服务器（如果改了 `server-plugin/index.js` 则需重启一次 SillyTavern；只改前端 `extension/` 无需重启）。

---

## 常见问题（FAQ）

1. **点发送后等几秒才看到 `✅ 后台生成 0s`？**
   - 如果开启了 Vector Storage（向量记忆），前端会先运行向量化与检索，此时顶栏会实时显示 `⏳ 准备中...` → `🔍 检索记忆中...`。等出现 `✅ 后台生成 0s` 后再离开页面即可确保请求已到达后台。
2. **后台生成完成但页面没自己刷新？**
   - 如果生成完成前你关闭了网页，重新打开页面时 SillyTavern 会直接读取服务端已经写好新回复的 `.jsonl` 文件；若生成期间一直停留在当前会话，扩展每 2 秒自动轮询并在完成时调用 `reloadCurrentChat()` 刷新视图。
3. **服务端接口鉴权安全吗？**
   - `/api/plugins/bg-gen/*` 挂载在 SillyTavern 主 Express 应用内，继承全部 Basic Auth、Cookie 会话及 CSRF Token 校验；同时会校验目标 `.jsonl` 路径严格位于当前用户的 `chats` 目录内，防止路径穿越。
