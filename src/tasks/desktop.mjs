import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MacCuaBridge } from '../../plugins/computer-use/server/cua-mcp.mjs';
import { buildCleanSubprocessEnv } from '../qq/file-parser.mjs';
import { validatePublicUrl } from '../qq/url-reader.mjs';
import { auditOutboundText } from '../qq/text-utils.mjs';
import { isKnownApp } from './app-targets.mjs';
import { isPublicQuery } from './policy.mjs';

const open = promisify(execFile);
const browsers = ['Chrome', 'Safari', 'Firefox', 'Edge'];
const players = ['音乐', 'Spotify', 'QQ音乐', '网易云音乐'];
const playback = [
  [/暂停/, /^(?:暂停|pause|暂停播放)$/i, '暂停'],
  [/下一首|下一曲|切歌/, /^(?:下一首|下一曲|next|next track|跳到下一首)$/i, '下一首'],
  [/上一首|上一曲/, /^(?:上一首|上一曲|previous|previous track|跳到上一首)$/i, '上一首'],
  [/继续播放|恢复播放|播放$/, /^(?:播放|play|继续播放|resume)$/i, '播放'],
];
const refuse = reason => ({ ok: false, reason });

// Compile only the original QQ request. The LLM may ask for status or run
// this one operation. It never supplies a target, path, URL, click or key.
export function requestedAction(plan) {
  const text = plan.query.trim().replace(/[吧呀嘛。！! ]+$/, '');
  const app = plan.app;
  if (!isKnownApp(app) || /(?:不要|取消|不准|不用|别|密码|隐私|无痕|登录|账户|账号|验证码|截图|地址栏|剪贴板)/.test(text)) return null;
  if (browsers.includes(app.name)) {
    const url = text.match(/https?:\/\/[^\s<>"，。！？【】]+/i)?.[0];
    if (url && /(?:打开|访问|进入)/.test(text)) return { kind: 'browse', url };
    const term = /(?:搜索|搜一下|搜搜|查找|检索|搜)\s*[:：]?\s*(.+)/.exec(text)?.[1]?.trim();
    if (term && isPublicQuery(term)) return { kind: 'browse', url: 'https://www.google.com/search?q=' + encodeURIComponent(term) };
  }
  if (players.includes(app.name)) {
    if (/在放什么|在播什么|在播放什么|当前歌曲|当前曲目/.test(text)) return { kind: 'view', titleOnly: false };

    const found = playback.find(([re]) => re.test(text));
    if (found) return { kind: 'press', label: found[2], match: found[1] };
  }
  if (/^隐藏/.test(text)) return { kind: 'hide' };
  if (['微信', 'QQ', '邮件', '访达', '备忘录', '日历'].includes(app.name)) {
    return /^(?:打开|启动|激活|切换到|切到|显示)/.test(text) ? { kind: 'activate' } : null;
  }
  if (/(?:读|查看|看看|总结|概括|提取|查一下|分析|显示什么)/.test(text) &&
      /(?:当前|正在|这[个页]|窗口|页面|标题|这一页|显示什么)/.test(text)) {
    return { kind: 'view', titleOnly: /标题/.test(text) };
  }
  if (/^(?:打开|启动|激活|切换到|切到|显示)/.test(text)) return { kind: 'activate' };
  return null;
}

async function launch(bundleId, url) {
  // Fixed bundle from app-targets.mjs. No fallback to the user's default app.
  await open('/usr/bin/open', ['-b', bundleId, ...(url ? [url] : [])],
    { timeout: 6000, env: buildCleanSubprocessEnv() });
}

function cleanWindow(tree, titleOnly) {
  if (tree.nodes.some(n => /Secure|Password/i.test(n.role + n.subrole))) return refuse('private');
  const title = String(tree.windowTitle || '').slice(0, 120);
  const lines = titleOnly ? [] : tree.nodes.filter(n => n.role === 'AXStaticText' || n.role === 'AXHeading')
    .map(n => String(n.value || n.title || n.desc || '').trim()).filter(Boolean);
  const text = [...new Set(lines)].join('\n').slice(0, 2400);
  if (!title && !text) return refuse('empty');
  if (!auditOutboundText(title + '\n' + text).ok || /密码|验证码|银行卡|一次性口令|安全码|验证身份|passcode|password|verification code/i.test(title + text)) {
    return refuse('private');
  }
  return { ok: true, kind: 'view', title, text, partial: !titleOnly };
}

function createBridge(helperBin) {
  const bridge = new MacCuaBridge({ helperBin });
  const child = bridge._ensureProcess();
  // A helper removed during an update must not crash the gateway.
  const handleExit = () => bridge.close();
  child.once('error', handleExit);
  child.stdin.on('error', handleExit);
  return bridge;
}

export class DesktopJob {
  constructor(plan, {
    helperBin, makeBridge = createBridge, launchApp = launch, checkUrl = validatePublicUrl,
    authorized, platform = process.platform,
  }) {
    this.action = requestedAction(plan);
    this.app = plan.app;
    this.helperBin = helperBin;
    this.makeBridge = makeBridge;
    this.launchApp = launchApp;
    this.checkUrl = checkUrl;
    this.authorized = authorized;
    this.platform = platform;
    this.closed = false;
    this.receipt = null;
    this.pending = null;
  }

  close() {
    this.closed = true;
    this.bridge?.close();
  }

  allowed() {
    return !this.closed && this.authorized() && this.platform === 'darwin' && this.action;
  }

  async call(method, args = {}) {
    if (!this.allowed()) throw Error('expired');
    const r = await this.bridge.call(method, args, { timeoutMs: 5000 });
    if (!this.allowed() || !r?.ok) throw Error('unavailable');
    return r;
  }

  async target() {
    const state = await this.call('status');
    if (state.escKillSwitch?.cancelled !== false || state.permissions?.accessibility !== true ||
        state.permissions?.secureInputActive !== false || state.display?.screenLocked !== false ||
        state.display?.asleep !== false) throw Error('locked');
    const matches = (state.runningApps || []).filter(a => a.bundleId === this.app.bundleId &&
      Number.isInteger(a.pid) && a.pid > 0);
    if (matches.length > 1) throw Error('ambiguous');
    return matches[0] || null;
  }

  async request(query) {
    if (!this.allowed() || !['status', 'run'].includes(query)) return refuse('denied');
    if (this.pending) return this.pending;
    try {
      this.bridge ??= this.makeBridge(this.helperBin);
      if (query === 'status') {
        const app = await this.target();
        return { ok: true, app: this.app.name, running: Boolean(app), requested: this.action.kind };
      }
      // Record the promise before the first await. Even if the caller loses
      // its response, a second run can only recover the first receipt.
      this.pending = this.execute().catch(() => refuse('unconfirmed')).then(r => {
        this.receipt = r;
        return r;
      });
      return this.pending;
    } catch {
      return refuse('unavailable');
    }
  }

  async execute() {
    const { kind, url } = this.action;
    const bundle = this.app.bundleId;
    if (url) {
      const check = await this.checkUrl(url);
      if (!check.ok || !/^https?:\/\//i.test(check.url)) return refuse('url');
    }
    const target = await this.target();
    if (kind === 'browse' || (!target && kind === 'activate')) {
      if (!this.allowed()) return refuse('denied');
      await this.launchApp(bundle, url);
      return { ok: true, kind, submitted: true };
    }
    if (!target) return refuse('not_running');
    if (kind === 'activate' || kind === 'hide') {
      const result = await this.call('app', { action: kind, pid: target.pid });
      if (kind === 'activate' && (result.pid !== target.pid || result.bundleId !== bundle)) return refuse('target');
      return { ok: true, kind };
    }

    const tree = await this.call('ax_tree', { pid: target.pid, max_nodes: 140, interactive_only: kind !== 'view' });
    if (tree.pid !== target.pid || tree.bundleId !== bundle || !Array.isArray(tree.nodes)) return refuse('target');
    if (kind === 'view') return cleanWindow(tree, this.action.titleOnly);
    if (kind !== 'press') return refuse('denied');
    const buttons = tree.nodes.filter(node => node.role === 'AXButton' && node.enabled !== false &&
      /^e\d+$/.test(node.ref) && this.action.match.test(String(node.title || node.desc || '').trim()));
    if (buttons.length !== 1 || (await this.target())?.pid !== target.pid) return refuse('target');
    await this.call('act', { action: 'press', ref: buttons[0].ref, fallback_click: false });
    return { ok: true, kind, label: this.action.label };
  }
}
