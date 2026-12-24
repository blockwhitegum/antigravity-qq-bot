---
name: computer-use
description: Operate macOS desktop apps natively using Accessibility (AXUIElement), ScreenCaptureKit screenshots, CGEvent input, and a physical Esc kill-switch. Use when asked to inspect or control native macOS apps, windows, or desktop UI.
---

# macOS Computer Use (Accessibility-First)

This plugin drives native macOS applications through a compiled Swift helper (`bin/MacCuaHelper`) exposed via MCP server `computer-use_cua` and a dedicated `computer-use` subagent.

## Prerequisites (macOS Privacy & Security)

Before first use, grant permissions in **System Settings → Privacy & Security**:
1. **Accessibility (辅助功能)**: Add/enable `~/.gemini/config/plugins/computer-use/bin/MacCuaHelper` (and Antigravity if prompted).
2. **Screen & System Audio Recording (录屏与系统录音)**: Add/enable `MacCuaHelper` (or Antigravity) so `cua_screenshot` can capture displays and occluded windows via ScreenCaptureKit.

## Recommended Usage

- For multi-step desktop workflows, delegate to the `computer-use` subagent via `invoke_subagent(TypeName='computer-use', Role='Desktop Operator', Prompt=...)` so screenshots and accessibility trees stay isolated from the main conversation context.
- For quick single-step checks, call tools on MCP server `computer-use_cua`:
  - `cua_status` — Verify Accessibility & Screen Recording permissions and Esc kill-switch state.
  - `cua_list_windows` — Enumerate visible windows with `windowId`, `app`, `title`, and `bounds`.
  - `cua_ax_tree` — Extract a compact Accessibility tree (`e1`, `e2`, ...) for the frontmost or named app.
  - `cua_act` — Perform `press`, `set_value`, `focus`, `show_menu`, or fallback center-click on an element `ref`.
  - `cua_screenshot` — Capture screen or window; returns multimodal image + `shot_id`.
  - `cua_mouse` / `cua_keyboard` / `cua_app` — Coordinate fallback, Unicode/CJK typing, hotkeys, and app launch/focus.

## Safety Guardrails
- **Physical `Esc` Kill-Switch**: Pressing the physical `Esc` key immediately halts automation via a non-blocking `CGEventTap`.
- **Sensitive Data Protection**: `AXSecureTextField` values are redacted automatically, and password/keychain apps (Keychain Access, Apple Passwords, 1Password, Bitwarden, KeePassXC) are hard-blocked.
