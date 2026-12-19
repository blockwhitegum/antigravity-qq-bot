---
name: qq-bot-ops
description: Manage, inspect thinking/context traces, tune 4-tier memory, edit persona.md, check token telemetry, and troubleshoot the Antigravity QQ Agent plugin.
---

# QQ Agent Operations (`/qq-bot-ops`)

Use this skill when the user wants to inspect, tune, or troubleshoot the Antigravity QQ Agent on macOS or Windows.

## Quick Capabilities
1. **Open Management WebUI** (Thinking Process, Full Prompt Context, 4-Tier Memory, Persona Studio, Live Config, Dry-Run Simulator):
   - URL: `http://127.0.0.1:3190/?token=<data/control-token>`
2. **Inspect / Edit Memory Directly**:
   - Call `memory_recall` or `memory_mutate` via MCP, or run `node src/gateway/cli.mjs recall group:<id> "<query>"`.
3. **Check Health & Telemetry**:
   - Run `node src/gateway/cli.mjs status` from the project root.
4. **Trigger Sleep-Time Consolidation**:
   - Run `node src/gateway/cli.mjs consolidate group:<id>` or click "立即睡眠整理记忆" in WebUI.
5. **macOS Native Zero-Docker Setup**:
   - Follow `MACBOOK_DEPLOY.md` and run `bash scripts/setup-macos.sh`.
