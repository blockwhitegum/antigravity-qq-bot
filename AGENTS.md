# AGENTS.md — Multi-Agent Collaboration Contract (Antigravity + Codex)

This repository (`antigravity-qq-bot`) is actively co-developed by **Google Antigravity** and **OpenAI Codex**. Both agents read this file automatically—follow every rule below so commits stay clean, compatible, and safe across Windows and macOS.

## 1. Architectural Invariants (Do Not Break)
- **Zero external npm dependencies**: Keep runtime 100% pure Node.js ESM (`>= 22.5`, using built-in `node:sqlite` FTS5, native `WebSocket`, `fetch`, `node:http`, `node:crypto`). Do not introduce native C++ addons or `node_modules` bloat unless explicitly requested by the user.
- **Ultra-lean MCP surface (`src/mcp/server.mjs`)**: Maintain `<= 5` core eager tools with total serialized schema footprint **`< 1000` estimated tokens** (enforced by `tests/mcp.test.mjs`).
- **4-tier cognitive memory (`src/memory/`)**: Never move long-term memory back into unbounded LLM chat history. Preserve Hermes-style hard character caps on `core_blocks` / `member_cards`, CJK bigram FTS5 indexing, Graphiti bi-temporal `valid_until_ms` / `superseded_by` tracking, and async sleep-time consolidation.
- **4-layer security isolation**: Never weaken `excludeDefaultComponents: true` / `tools: []` in `plugin/agents/*.md`, `agent_permissions` in `plugin/sidecars/qq-gateway/sidecar.json`, `src/hooks/pre-tool-guard.mjs`, or fail-closed whitelist & outbound secret auditing in `src/qq/onebot-http.mjs`.
- **Cross-platform macOS + Windows parity**:
  - macOS native (zero Docker) uses built-in Reverse WS (`src/qq/onebot-reverse-ws.mjs`) + `Lagrange.OneBot`.
  - Windows uses Forward WS + HTTP (`src/qq/snowluma-discovery.mjs` + `src/qq/onebot-ws.mjs`).
  - Keep `.sh` scripts LF-only (`.gitattributes` enforces `eol=lf`).

### Task permissions before release

- Keep `runtime.tasks.access` set to `owner` in both `src/config.mjs` and `config.example.json`. A private installation may deliberately opt into `allowlist` in its untracked `config.json`. This authorizes **every member** of each explicitly allowed group and every explicitly allowed friend. Never infer the publication default from a running machine. Use `off` to disable standalone jobs.
- Preserve the local approval boundary. Antigravity chat tools reply only to the originating chat. The only assisted forwarding path requires the owner to confirm an immutable allowlisted QQ number and exact plain text on the Mac. Payments, original-file changes and system settings remain manual. Never use real chat messages, recipients or desktop actions in smoke tests.
- Keep normal chat and consolidation separate from one-shot Neon and Carbon tasks. Restrict task tiers to Low and Medium. Keep the scoped hook, deadline, permission recheck and single delivery across model fallback, timeout and restart.

## 2. Antigravity Plugin Schema Rules
If modifying anything under `plugin/`:
- `plugin/plugin.json`: Only use documented top-level fields (`name`, `displayName`, `version`, `description`, `logo`, `suggestedPrompts`, `author`, `disabled`).
- `plugin/hooks.json`: Must stay at plugin root; relative script paths (`./scripts/...`).
- `plugin/sidecars/qq-gateway/sidecar.json`: Keep `agent_permissions` strictly scoped to `mcp(qq-agent_qq-hub/*)`.
- After any plugin or engine change, re-sync with:
  ```bash
  node scripts/install-plugin.mjs
  ```

## 3. Privacy & Secret Hygiene (Mandatory Before Every Commit)
- **NEVER commit** `config.json`, `data/`, `dist/`, `lagrange/`, SQLite `.db` files, API keys, OneBot tokens, personal QQ numbers, real group IDs, or machine-specific user paths (`C:\Users\<user>\...`, `/Users/<user>/...`).
- Use synthetic IDs (`group:123456789`, `100000001`, `200000001`) in tests and examples.

## 4. Verification Gate (Run Before Every Commit / Push)
```bash
npm test                     # All unit, security, MCP, Reverse WS, WebUI, and E2E tests must pass
node scripts/install-plugin.mjs
node scripts/build-bundle.mjs  # Optional when preparing a fresh MacBook portable bundle
```

## 5. Git Collaboration Protocol (Antigravity ↔ Codex)
1. **Never edit simultaneously on the same working tree**: Run `git status` and `git pull --rebase` (once remote is linked) before starting work.
2. **Use small, atomic commits** with Conventional Commit messages (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`).
3. **Prefer short-lived branches** (`codex/<topic>` or `agy/<topic>`) for large refactors so the other agent can review/merge cleanly into `main`.
4. **Keep `persona.md` user-authored**: Do not rewrite the user's persona prose unless explicitly asked.
