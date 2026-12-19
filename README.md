# Antigravity QQ-Agent (Memory-First · Gemini Helium · Native macOS & Windows)

原生运行在 **Google Antigravity App** 中的跨平台 QQ 群机器人系统：
- **零 Docker 原生 macOS 支持**：内置零依赖 RFC 6455 **OneBot v11 反向 WebSocket 服务端**（支持双向 Action RPC），原生对接 Apple Silicon / Intel 的 **Lagrange.OneBot**（无需 Docker Desktop，无需桌面 QQ.app，内存 < 100 MB）；同时完全兼容 Windows **SnowLuma** 正向 WS+HTTP。
- **4 层 SQLite 认知记忆引擎**：融合 **Hermes Agent**（硬上限核心记忆 + 冻结前缀缓存 + SQLite FTS5）、**Letta**（异步睡眠时间整理）、**Mem0**（原地冲突合并）与 **Zep/Graphiti**（双时态事实替代链），彻底告别把记忆堆在聊天记录里的低效模式。
- **Gemini Helium 低幻觉配置**：默认聊天模型 **`gemini-helium-high`**（高思考低幻觉与回复速度的最佳平衡），后台记忆整理 **`gemini-helium-medium`**，配合严格的抗幻觉事实锚定规则。
- **6 标签页全功能管理 WebUI (`http://127.0.0.1:3190/?token=...`)**：实时事件流、**每轮真实思考过程 (CoT) + 发送上下文分段透视**、四层记忆增删改查与混合召回测试、人格工作室（热生效 + 历史版本一键回滚）、可视化模型/白名单/限流配置中心、以及 0-Token 上下文沙盒调试器。
- **零外部 npm 依赖**：直接基于 Node.js 22.5+/26 内置 `node:sqlite` (FTS5)、原生 `WebSocket` 与 `node:http`。

## 快速开始

### MacBook 原生部署（零 Docker）
详见完整指南：[MACBOOK_DEPLOY.md](MACBOOK_DEPLOY.md)，或一键执行：
```bash
bash scripts/setup-macos.sh
```

### Windows（衔接已有 SnowLuma）
```powershell
node scripts/install-plugin.mjs
npm test
```
然后在 Antigravity App 左侧 **Plugins → Installed** 启用 **QQ Agent (Memory-First)**，手动启动 `SnowLuma/launcher.bat` 即可。

## 常用命令
- 运行全部自动化测试：`npm test`
- 运行 Token 效率基准对比：`npm run benchmark`
- 打包洁净便携部署包（`.zip` + `.tar.gz`）：`node scripts/build-bundle.mjs`
- 查看运行与记忆状态：`node src/gateway/cli.mjs status`
- 命令行测试混合记忆召回：`node src/gateway/cli.mjs recall group:<群号> "关键词"`
