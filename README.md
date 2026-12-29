# Antigravity QQ Agent

QQ 群聊和私聊机器人，使用 Google Antigravity 托管 Gateway 和 5 个常驻 MCP 工具。记忆引擎基于 SQLite 和 FTS5，支持分会话召回、成员卡、事实修订和空闲整理。Node.js 层无第三方 npm 依赖。

## 原生 macOS

1. 准备 Antigravity、官方 QQ.app、Xcode Command Line Tools 和支持 `node:sqlite` 的 Node.js。项目要求 Node.js 22.5+，原生 NTQQ 路径已在 Apple Silicon 和 Homebrew Node 25 验证。使用独立的机器人数据目录。
2. 首次部署复制 `config.example.json` 为 `config.json`，填写 `ownerQQ`、`allow.groups` 和 `allow.private`，已有配置请保留。默认拒绝不在名单中的会话，显式拒绝优先。确认反向 WS 的主机、端口和路径与接入端一致。
3. 在仓库根目录运行 `npm test` 和 `npm run install-plugin`，然后在 Antigravity 的已安装插件中启用 **QQ Agent (Memory-First)**。Gateway 通过本机的 OneBot v11 反向 WebSocket 与 NTQQ 通信。在管理面板完成首次登录。仅独立运行守护进程时才需要 `npm run ntqq`，请避免重复启动。
4. 如需桌面操作，再启用 **computer-use** 并检查 macOS 辅助功能和录屏权限。`npm run build:app` 用于构建和安装可选的 SwiftUI 控制面板。

插件安装器将启动脚本指向当前仓库。移动仓库后需要重新安装。同步只替换有变化的文件，保留现有截图和源码未变的 MacCuaHelper。修改常驻代码后，请在空闲时刷新对应插件或重启相应守护进程。只重载 Gateway 无法刷新已运行的 MCP 或 NTQQ worker。

[旧版部署指南](MACBOOK_DEPLOY.md) 和 `scripts/setup-macos.sh` 使用 Lagrange.OneBot。原生 NTQQ 无需 Docker 或 Lagrange。Windows 可继续使用 SnowLuma 的正向 WS 和 HTTP，配置后在 Antigravity 中启用 QQ Agent 并启动 SnowLuma。

## 记忆范围

群聊使用本群记忆。私聊优先使用本人的私聊资料，允许读取有权访问的共同白名单群背景，来源会标明。普通好友的私聊相互隔离。`runtime.ownerReadOtherDms` 默认为 `true`，允许主人在自己的私聊中只读查询其他明确列入白名单的私聊。改成 `false` 可关闭这一例外。跨会话发送权限与读取权限分别检查。

回复和后台整理的默认模型分别为 `gemini-helium-low`、`gemini-helium-medium`。短会话复用期间只补充新消息和变化的记忆，权限变化会使当前上下文失效。

## 接话与群聊节奏

切换模型会话时，Gateway 会标出本轮待接的消息。判断发言者刚才是否在场，只查当前聊天中本批之前 10 分钟的发言时间。自动联想以本轮真人消息为准，单靠“晚上”“现在”等常用词不会带出旧事。主动查记忆仍可用这些词。群梗支持用 `/`、`、` 等分隔的别名和数字接龙。

可选的群聊插话按群冷却，`social.chatterCooldownMs` 默认为 45000，设为 0 可关闭冷却。普通唤醒额度至少 8 次时，用到约四分之三就暂停这类插话。私聊、直接点名、已启用的问题触发和活跃对话的跟进照常参与路由。所有发言仍受原有硬限额约束。

## 运行检查

在项目根目录使用下列命令。诊断仅连接本机，输出聚合状态，不输出原始事件、消息、账号或令牌。

| 命令 | 用途 |
| --- | --- |
| `npm run diagnose` | 读取当前队列、额度、近期事件类型、上次五层检查、NTQQ 和桌面权限状态 |
| `npm run diagnose -- --probe` | 先保留心跳快照，再执行 `POST /api/selfcheck`，指定 `autoHeal: false`。不发 QQ 消息 |
| `node scripts/repair-memory.mjs` | 只读核对旧版个人事实的工具回执、原始消息与当前归属，只输出数量 |
| `npm test` | 运行自动化测试 |
| `npm run benchmark` | 运行合成提示词估算，不代表实际模型计费 |
| `npm run bundle` | 创建便携部署包 |

`diagnose` 返回非零退出码时，先看 `errors`、`checkAgeSec` 和 `checks`。快照超过 150 秒或缺失可用 `--probe` 复查。`quota` 对应 `/api/status` 的 `router.wakeBudget` 和 `router.sendBudget`，其中 `retryAfterMs` 为正表示仍需等待。普通触发和直接点名共用计数，后者有更高的上限。`queue` 显示最长回合和最久排队时间。桌面权限单列，文字聊天可独立运行。

仅在核准候选数量和范围后，才使用 `node scripts/repair-memory.mjs --apply`。脚本要求 Node 支持 SQLite 在线备份，先在数据库旁的 `before-repair-*` 私有目录生成并验证快照，再以事务校准仍然匹配的事实。请保管好备份，不要用旧库覆盖后续聊天。配置、数据、备份和本地运行日志均须留在本机。
