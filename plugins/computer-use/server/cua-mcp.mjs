#!/usr/bin/env node
// Native macOS Accessibility-first Computer Use MCP Server (`computer-use_cua`).
// Drives `bin/MacCuaHelper` (Swift AXUIElement + ScreenCaptureKit + CGEvent + physical Esc kill-switch).

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LeanMcpServer } from './jsonrpc-stdio.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_HELPER_BIN = path.join(PLUGIN_ROOT, 'bin', 'MacCuaHelper');
export const DEFAULT_SHOTS_DIR = path.join(PLUGIN_ROOT, 'shots');

export function formatCompactAxTree(res) {
  if (!res || !res.ok) return JSON.stringify(res || { ok: false, error: 'AX tree failed' });
  const header = `App: ${res.app} (${res.bundleId}, pid=${res.pid}) | Window: ${res.windowTitle || '(untitled)'} | Nodes: ${res.nodeCount}${res.truncated ? ' (truncated)' : ''}`;
  const lines = [header];
  for (const n of res.nodes || []) {
    const indent = '  '.repeat(Math.max(0, Math.min(8, Number(n.depth || 0))));
    const roleShort = String(n.role || '').replace(/^AX/, '');
    const parts = [`${indent}${n.ref} [${roleShort}${n.subrole ? ':' + String(n.subrole).replace(/^AX/, '') : ''}]`];
    const label = n.title || n.desc || n.placeholder || '';
    if (label) parts.push(`"${label}"`);
    if (n.value !== undefined && n.value !== '' && n.value !== label) parts.push(`val="${n.value}"`);
    if (n.focused) parts.push('*focused');
    if (n.enabled === false) parts.push('!disabled');
    if (n.frame) parts.push(`(${n.frame.x},${n.frame.y} ${n.frame.w}x${n.frame.h})`);
    if (Array.isArray(n.actions) && n.actions.length > 0) {
      parts.push(`act=${n.actions.map((a) => String(a).replace(/^AX/, '')).join(',')}`);
    }
    lines.push(parts.join(' '));
  }
  return lines.join('\n');
}

export function pruneOldShots(shotsDir, keep = 30) {
  try {
    if (!fs.existsSync(shotsDir)) return;
    const files = fs.readdirSync(shotsDir)
      .filter((f) => /^shot-[A-Za-z0-9_.-]+\.(jpg|jpeg|png|webp)$/i.test(f))
      .map((f) => {
        const full = path.join(shotsDir, f);
        let mtime = 0;
        try { mtime = fs.statSync(full).mtimeMs; } catch {}
        return { full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(Math.max(1, keep))) {
      try { fs.unlinkSync(stale.full); } catch {}
    }
  } catch {}
}

export class MacCuaBridge {
  constructor({ helperBin = DEFAULT_HELPER_BIN } = {}) {
    this.helperBin = helperBin;
    this.proc = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
  }

  _ensureProcess() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    if (!fs.existsSync(this.helperBin)) {
      throw new Error(`MacCuaHelper binary not found at ${this.helperBin}. Run native/build.sh first.`);
    }
    const child = spawn(this.helperBin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;
    this.buf = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const id = msg?.id;
          const waiter = this.pending.get(id);
          if (waiter) {
            this.pending.delete(id);
            clearTimeout(waiter.timer);
            waiter.resolve(msg.result ?? { ok: false, error: 'Empty helper result' });
          }
        } catch {}
      }
    });

    child.on('exit', () => {
      if (this.proc === child) this.proc = null;
      for (const [id, w] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(w.timer);
        w.reject(new Error('MacCuaHelper exited unexpectedly'));
      }
    });

    return child;
  }

  call(method, params = {}, { timeoutMs = 15_000 } = {}) {
    const child = this._ensureProcess();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MacCuaHelper ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  close() {
    if (this.proc) {
      try { this.proc.kill('SIGTERM'); } catch {}
      this.proc = null;
    }
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function resolveGatewayConnection(gatewayConfigPath = '') {
  const cfgPath = String(gatewayConfigPath || '').trim()
    || path.join(os.homedir(), 'Projects', 'antigravity-qq-bot', 'config.json');
  const baseDir = path.dirname(cfgPath);
  const cfg = readJsonSafe(cfgPath, {}) || {};
  const dbPathCfg = cfg?.memory?.dbPath || 'data/memory.db';
  const resolvedDbPath = path.isAbsolute(dbPathCfg) ? dbPathCfg : path.resolve(baseDir, dbPathCfg);
  const dataDir = path.dirname(resolvedDbPath);

  const ep = readJsonSafe(path.join(dataDir, 'gateway-endpoint.json'), null);
  const host = ep?.host || cfg?.control?.host || '127.0.0.1';
  const port = Number(ep?.port || cfg?.control?.port || 3190);
  let token = String(cfg?.control?.token || '').trim();
  if (!token) {
    try {
      token = fs.readFileSync(path.join(dataDir, 'control-token'), 'utf8').trim();
    } catch {}
  }
  return { baseUrl: `http://${host}:${port}`, token };
}

export function createCuaMcpServer({
  bridge = null,
  helperBin = DEFAULT_HELPER_BIN,
  shotsDir = DEFAULT_SHOTS_DIR,
  gatewayConfigPath = process.env.QQ_BOT_CONFIG || '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const cua = bridge || new MacCuaBridge({ helperBin });
  fs.mkdirSync(shotsDir, { recursive: true });

  const server = new LeanMcpServer({
    name: 'cua',
    version: '1.0.0',
    instructions: 'Native macOS Accessibility-first Computer Use server. Prefer cua_ax_tree + cua_act over blind coordinate clicks. Physical Esc stops automation immediately.',
  });

  server.registerTool({
    name: 'cua_status',
    description: 'Check macOS Accessibility/Screen Recording permissions, screen size, frontmost app, running apps, and Esc kill-switch state.',
    inputSchema: {
      type: 'object',
      properties: {
        reset_cancel: { type: 'boolean', description: 'Reset prior physical Esc emergency-stop state at the start of a fresh user-approved task.' },
      },
      additionalProperties: false,
    },
    handler: async (args) => cua.call('status', args),
  });

  server.registerTool({
    name: 'cua_list_windows',
    description: 'List visible desktop windows with windowId, pid, app, bundleId, title, frontmost flag, and bounds.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Optional filter substring matching app name, bundleId, or title.' },
        on_screen_only: { type: 'boolean', description: 'Default true. Set false to include off-screen/minimized windows.' },
      },
      additionalProperties: false,
    },
    handler: async (args) => cua.call('list_windows', args),
  });

  server.registerTool({
    name: 'cua_ax_tree',
    description: 'Inspect macOS Accessibility (AXUIElement) tree of frontmost or specified app. Assigns short element refs (e1, e2, ...) for cua_act.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Target app name or partial match (defaults to frontmost app).' },
        bundle_id: { type: 'string', description: 'Optional exact bundle identifier.' },
        pid: { type: 'integer', description: 'Optional process ID.' },
        window_id: { type: 'integer', description: 'Optional CGWindowID from cua_list_windows to target a specific window.' },
        max_depth: { type: 'integer', description: 'Max tree depth (2-14, default 8).' },
        max_nodes: { type: 'integer', description: 'Max returned nodes (20-400, default 200).' },
        interactive_only: { type: 'boolean', description: 'Default true (buttons, inputs, links, rows, key text).' },
        search: { type: 'string', description: 'Optional case-insensitive filter across role/title/desc/value.' },
        include_menubar: { type: 'boolean', description: 'Include app top menu bar items (default false).' },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const res = await cua.call('ax_tree', args, { timeoutMs: 20_000 });
      if (!res?.ok) return res;
      return {
        _mcpContent: [{ type: 'text', text: formatCompactAxTree(res) }],
        isError: false,
      };
    },
  });

  server.registerTool({
    name: 'cua_screenshot',
    description: 'Capture display, specific app window, or region via ScreenCaptureKit. Returns multimodal image + shot_id (usable with qq_send image_shot).',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Optional app name to capture a single window (even if occluded).' },
        window_id: { type: 'integer', description: 'Optional CGWindowID from cua_list_windows.' },
        max_width: { type: 'integer', description: 'Max output pixel width (320-2048, default 1280).' },
        quality: { type: 'number', description: 'JPEG quality 0.25-0.95 (default 0.78).' },
        rect: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            w: { type: 'number' },
            h: { type: 'number' },
          },
          required: ['x', 'y', 'w', 'h'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      fs.mkdirSync(shotsDir, { recursive: true });
      const shotId = `shot-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.jpg`;
      const outPath = path.join(shotsDir, shotId);
      const res = await cua.call('screenshot', { ...args, out_path: outPath }, { timeoutMs: 18_000 });
      if (!res?.ok || !res.base64) {
        return {
          ok: false,
          error: res?.error || 'Screenshot failed',
          needsPermission: res?.needsPermission,
          ...(res?.screenLocked !== undefined ? { screenLocked: res.screenLocked } : {}),
          ...(res?.displayAsleep !== undefined ? { displayAsleep: res.displayAsleep } : {}),
        };
      }
      pruneOldShots(shotsDir, 30);
      return {
        _mcpContent: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              shot_id: shotId,
              target: res.target,
              width: res.width,
              height: res.height,
              bytes: res.bytes,
              mimeType: res.mimeType || 'image/jpeg',
            }),
          },
          {
            type: 'image',
            data: res.base64,
            mimeType: res.mimeType || 'image/jpeg',
          },
        ],
        isError: false,
      };
    },
  });

  server.registerTool({
    name: 'cua_act',
    description: 'Interact with a UI element ref (e.g. e12) from cua_ax_tree via macOS Accessibility (press, set_value, focus, show_menu, click_center, double_click, right_click).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref returned by cua_ax_tree (e.g. e5).' },
        action: {
          type: 'string',
          enum: ['press', 'set_value', 'focus', 'confirm', 'show_menu', 'increment', 'decrement', 'raise', 'click_center', 'double_click', 'right_click'],
        },
        value: { type: 'string', description: 'Text to write when action=set_value.' },
        fallback_click: { type: 'boolean', description: 'Fallback to center click if AXPress is unsupported (default true).' },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    handler: async (args) => cua.call('act', args),
  });

  server.registerTool({
    name: 'cua_mouse',
    description: 'Coordinate-based mouse move, click, double_click, right_click, drag, or scroll in logical screen points.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'drag', 'scroll'] },
        x: { type: 'number' },
        y: { type: 'number' },
        to_x: { type: 'number' },
        to_y: { type: 'number' },
        dx: { type: 'integer' },
        dy: { type: 'integer' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler: async (args) => cua.call('mouse', args),
  });

  server.registerTool({
    name: 'cua_keyboard',
    description: 'Type Unicode/CJK text (with clipboard-preserving paste fallback) or press key/hotkeys (e.g. cmd+c, cmd+space, return).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['type', 'hotkey', 'key'] },
        text: { type: 'string' },
        keys: { type: 'string', description: 'Key or combo like cmd+space, cmd+l, return, tab, down.' },
        paste: { type: 'boolean', description: 'Force clipboard-preserving paste mode (auto-enabled for CJK/multiline).' },
        press_enter: { type: 'boolean', description: 'Press Return after typing text.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler: async (args) => cua.call('keyboard', args),
  });

  server.registerTool({
    name: 'cua_app',
    description: 'Launch, activate, or hide a macOS app, open an http/https URL, open a received QQ file safely via Gateway (open_qq_file), or wait ms.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['launch', 'activate', 'hide', 'open_url', 'open_qq_file', 'wait'] },
        app: { type: 'string', description: 'App name (e.g. Finder, Safari, Notes, Calculator, Music, Microsoft Excel, Preview).' },
        bundle_id: { type: 'string' },
        pid: { type: 'integer' },
        url: { type: 'string' },
        chat_key: { type: 'string', description: 'QQ chat_key for action=open_qq_file (e.g. private:<qq> or group:<id>).' },
        msg_id: { type: 'string', description: 'QQ msg_id of the received file for action=open_qq_file.' },
        index: { type: 'integer', description: 'Optional attachment index (default 0) for action=open_qq_file.' },
        ms: { type: 'integer' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler: async (args) => {
      if (args.action === 'open_qq_file') {
        const { baseUrl, token } = resolveGatewayConnection(gatewayConfigPath);
        try {
          const res = await fetchImpl(`${baseUrl}/api/mcp/open-file`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token ? { 'x-qq-control-token': token } : {}),
            },
            body: JSON.stringify({
              chat_key: args.chat_key,
              msg_id: args.msg_id,
              index: args.index ?? 0,
              ...(args.app ? { app: args.app } : {}),
            }),
            signal: AbortSignal.timeout(25_000),
          });
          const data = await res.json().catch(() => ({ ok: false, error: `Gateway HTTP ${res.status}` }));
          return data;
        } catch (err) {
          return { ok: false, error: `Failed to contact QQ Gateway /api/mcp/open-file: ${err?.message ?? err}` };
        }
      }
      return cua.call('app', args);
    },
  });

  return { server, bridge: cua };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, bridge } = createCuaMcpServer();
  process.on('exit', () => bridge.close());
  process.on('SIGTERM', () => { bridge.close(); process.exit(0); });
  process.on('SIGINT', () => { bridge.close(); process.exit(0); });
  server.startStdio();
}
