# MacBook 原生部署指南（零 Docker · 供你或 Mac 上的 Antigravity 直接执行）

> 你可以直接把本仓库（或压缩包）放到 MacBook 的任意固定目录（例如 `~/Projects/antigravity-qq-bot`），然后在 MacBook 的 **Antigravity App** 中打开该目录，发送：
> **“请阅读并按 `MACBOOK_DEPLOY.md` 帮我完成这台 MacBook 的原生部署与验收。”**

---

## 为什么这套方案不需要 Docker？

旧方案（SnowLuma）之所以在 MacBook 上必须挂 Docker，是因为 SnowLuma 是闭源注入型客户端且未发布 macOS 原生版，只能在 Linux 容器里再跑一套 Linux QQ + 远程桌面（耗内存 4~8 GB）。

本项目的架构已经彻底解耦为 **标准 OneBot v11 反向 WebSocket 服务端 (`ws://127.0.0.1:3001/onebot/v11/ws`)**：
- **核心引擎 & 记忆系统 & 管理 WebUI**：纯 Node.js 原生运行在 macOS（零 npm 依赖，直接调用内置 `node:sqlite` FTS5 + 零依赖 RFC 6455 反向 WS 服务端，内存占用仅 ~40 MB）。
- **QQ 协议层（零 Docker · 零 QQ.app）**：直接采用原生 Apple Silicon (`osx-arm64`) / Intel (`osx-x64`) 纯协议后端 **[Lagrange.OneBot](https://github.com/LagrangeDev/Lagrange.Core)**（.NET 8 原生运行，无需挂桌面版 QQ 客户端，内存占用 < 100 MB）。
- **推理模型**：默认采用 Antigravity **Gemini Helium (`gemini-helium-high`)** 负责群聊回复（高思考、低幻觉、响应快），**`gemini-helium-medium`** 负责后台睡眠时间记忆整理。

---

## 一、给 MacBook Antigravity 的自动部署步骤

### Step 1：环境预检
```bash
uname -s && uname -m
node -v
```
要求 **Node.js ≥ 22.5**（推荐 Homebrew 安装 `brew install node` 获取 Node 24+，内置 `node:sqlite` 与 FTS5）。

### Step 2：一键初始化配置、反向 WS 令牌并安装 Antigravity 插件
```bash
cd ~/Projects/antigravity-qq-bot
bash scripts/setup-macos.sh
```
此脚本会自动完成：
1. 验证 Node.js 与 SQLite FTS5。
2. 生成配对的随机 `AccessToken`，同时写入本机 `config.json`（`onebot.transport = "reverse-ws"`）和 `lagrange/appsettings.json`（不回显密钥）。
3. 将全局插件安装到 `~/.gemini/config/plugins/qq-agent/`。
4. 运行 `npm test` 验证所有单元测试、安全钩子、MCP 协议、反向 WS 与端到端模拟全部通过。

### Step 3：填写群白名单与管理员 QQ
编辑 `config.json`（或等插件启动后直接在 WebUI「模型与系统配置」页修改）：
- `allow.groups`: `["你的目标群号"]`
- `ownerQQ`: `"你的管理员QQ"`
- `botNames`: `["机器人昵称或别名"]`（可选，被叫名字时触发）

### Step 4：在 MacBook 的 Antigravity App 启用插件
1. 打开 Antigravity App 左侧 **Plugins → Installed**（若未立即显示，刷新界面或重启一次 Antigravity App）。
2. 找到 **QQ Agent (Memory-First)**，点击 **Enable**。
3. 在弹出的设置与权限确认框中核对：
   - `ONEBOT_TRANSPORT`: `reverse-ws`
   - `CHAT_MODEL`: `gemini-helium-high`
   - `CONSOLIDATOR_MODEL`: `gemini-helium-medium`
   - `ALLOW_GROUPS` / `OWNER_QQ`
   - 权限范围**仅限** `mcp(qq-agent_qq-hub/*)`（无任何本机命令/文件读写权限）。
4. 启用后，Antigravity App 会自动托管启动 Sidecar（反向 WS 监听 `127.0.0.1:3001/onebot/v11/ws`，管理 WebUI 监听 `127.0.0.1:3190`）。

### Step 5：原生安装并扫码登录 Lagrange.OneBot（无 Docker！）
1. 若未安装 .NET 8 运行时（独立单文件构建通常免装，若提示缺少 runtime 再装）：
   ```bash
   brew install --cask dotnet-sdk
   ```
2. 前往 [Lagrange.Core Releases / Actions](https://github.com/LagrangeDev/Lagrange.Core/releases) 下载对应架构的 `Lagrange.OneBot`：
   - Apple Silicon (M1/M2/M3/M4)：选 `osx-arm64`
   - Intel Mac：选 `osx-x64`
3. 将可执行文件 `Lagrange.OneBot` 放入 `~/Projects/antigravity-qq-bot/lagrange/`（同目录下已有 Step 2 生成好的 `appsettings.json`）。
4. 检查 `lagrange/appsettings.json` 中的 `SignServerUrl`（默认已填官方签名地址；如社区有更新，按 Lagrange 文档替换为最新可用 NTQQ SignServerUrl）。
5. 启动并扫码登录机器人 QQ：
   ```bash
   cd ~/Projects/antigravity-qq-bot/lagrange
   chmod +x ./Lagrange.OneBot
   ./Lagrange.OneBot
   ```
   用手机 QQ 扫描终端显示的二维码（或同目录生成的 `qr-0.png`），勾选“下次登录无需确认”。登录成功后，它会自动连上 Antigravity Sidecar 的 `ws://127.0.0.1:3001/onebot/v11/ws`。

### Step 6：打开管理控制台（WebUI）验收
```bash
open "http://127.0.0.1:3190/?token=$(cat ~/Projects/antigravity-qq-bot/data/control-token)"
```
在浏览器中确认：
- 左下角显示 **OneBot 反向WS 已连** & **`gemini-helium-high`**。
- 在「人格设定工作室」中确认已加载你的人格设定（后续可随时在线修改并支持一键回滚）。
- 在目标群用管理员 QQ `@机器人` 发送一条测试消息，收到自然回复后，切到 WebUI **「🧠 思考过程与上下文」** 页面即可完整看到：
  - 本轮发给 Gemini Helium 的每一段上下文与 Token 占比
  - 模型真实的思考过程（直接解析自 Antigravity `transcript.jsonl`）
  - 真实输入 Token、缓存命中数与工具调用链！

---

## 备选方案说明
- 如果后续想在同一套系统上切回 **Windows + SnowLuma** 或 **NapCat / LLBot**：只需在 WebUI「模型与系统配置」里切换 `onebot.transport`（`reverse-ws` / `forward-ws` / `both`），记忆库 `data/memory.db` 和 `persona.md` 100% 跨平台通用，直接拷贝即可无缝迁移。
