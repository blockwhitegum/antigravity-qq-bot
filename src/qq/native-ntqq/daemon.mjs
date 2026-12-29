#!/usr/bin/env node
// Supervisor HTTP + SSE daemon for the Native macOS Headless NTQQ Engine.
// Spawns worker.mjs directly via /opt/homebrew/bin/node (NEVER via /bin/sh or
// /usr/bin/env so macOS SIP never strips DYLD_INSERT_LIBRARIES).

import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadOrCreateControlToken } from '../../config.mjs';
import { detectInstalledMacQQ, ensureMagicShimDylib } from './build-shim.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, 'worker.mjs');

function resolveNodeBinary() {
  if (process.platform === 'darwin' && fs.existsSync('/opt/homebrew/bin/node')) {
    return '/opt/homebrew/bin/node';
  }
  return process.execPath;
}

function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function setCorsHeaders(req, res) {
  const origin = String(req.headers.origin || '');
  if (!origin || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    res.setHeader('access-control-allow-origin', origin || 'http://127.0.0.1:3190');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, x-qq-control-token');
    res.setHeader('vary', 'Origin');
  }
}

function sendJson(req, res, status, data) {
  setCorsHeaders(req, res);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data, null, 2));
}

export class NativeNtqqDaemon {
  constructor({ config = null, host = null, port = null, token = null } = {}) {
    this.config = config || loadConfig();
    this.token = token || loadOrCreateControlToken(this.config);
    const nativeCfg = this.config.onebot?.nativeNtqq || {};
    this.host = host || nativeCfg.controlHost || '127.0.0.1';
    this.port = port !== null ? Number(port) : (Number(nativeCfg.controlPort) || 3191);
    this.dataDir = path.join(this.config._meta.dataDir, 'ntqq');
    this.qqInfo = detectInstalledMacQQ();
    this.worker = null;
    this.server = null;
    this.sseClients = new Set();
    this.qrWaiters = [];
    this.ipcWaiters = new Map();
    this.boundPort = null;
    this.lastAutoRecoverAtMs = 0;
    this.recoveringMsf = false;
    this.watchdogTimer = null;
    this.manualStop = false;
    this.pendingPingSentAtMs = 0;
    this.lastPongAtMs = 0;
    this.lastWatchdogAtMs = 0;
    this.wsDisconnectedSinceMs = 0;
    this.workerWsToken = null;
    this.workerStartedMs = 0;
    this.workerDisconnectedMs = 0;
    this.lastLoginProgressMs = 0;
    this.stopping = null;

    this.snapshot = {
      engine: 'mac-ntqq',
      available: this.qqInfo.available,
      qqVersion: this.qqInfo.version || '',
      appid: this.qqInfo.appid || '',
      running: false,
      pid: null,
      rssMb: 0,
      state: this.qqInfo.available ? 'stopped' : 'unavailable',
      stateText: this.qqInfo.available ? '未启动（点击获取二维码或启动内核）' : (this.qqInfo.error || '未检测到 QQ.app'),
      selfUin: '',
      selfUid: '',
      selfNick: '',
      avatarUrl: '',
      msfOnline: false,
      kickedOffline: false,
      lastSelfCheckAtMs: 0,
      lastSelfCheckOk: true,
      lastWatchdogAtMs: 0,
      lastPongAtMs: 0,
      reverseWsUrl: this._buildReverseWsUrl(),
      reverseWsConnected: false,
      qr: null,
      quickLoginAccounts: [],
      groups: [],
      lastError: this.qqInfo.available ? '' : (this.qqInfo.error || ''),
      logs: [],
    };
  }

  _buildReverseWsUrl() {
    const rev = this.config.onebot?.reverseWs || {};
    const h = rev.host || '127.0.0.1';
    const p = Number(rev.port) || 3021;
    const wsPath = rev.path || '/onebot/v11/ws';
    return `ws://${h}:${p}${wsPath}`;
  }

  _hasSavedAccount() {
    try {
      if (fs.existsSync(path.join(this.dataDir, 'last-login.json'))) return true;
      const accDir = path.join(this.dataDir, 'Accounts');
      if (fs.existsSync(accDir)) {
        return fs.readdirSync(accDir).some((name) => /^\d{5,}$/.test(name));
      }
    } catch {}
    return false;
  }

  _pushLog(level, message, tsMs = Date.now()) {
    const entry = { level, message: String(message || ''), tsMs };
    this.snapshot.logs.push(entry);
    if (this.snapshot.logs.length > 150) {
      this.snapshot.logs.splice(0, this.snapshot.logs.length - 150);
    }
    this._broadcast('log', entry);
  }

  _broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try { res.write(frame); } catch { this.sseClients.delete(res); }
    }
  }

  _resolveQrWaiters(statusSnap) {
    while (this.qrWaiters.length > 0) {
      const w = this.qrWaiters.shift();
      clearTimeout(w.timer);
      w.resolve(statusSnap);
    }
  }

  getStatus() {
    // Reload reverseWsUrl in case config.json was updated on disk
    try {
      const cfgPath = this.config._meta?.configPath;
      if (cfgPath && fs.existsSync(cfgPath)) {
        this.config = loadConfig(cfgPath);
      }
      // A status read must not overwrite the endpoint the worker actually
      // reported. The watchdog compares that value against disk configuration.
      if (!this.worker) this.snapshot.reverseWsUrl = this._buildReverseWsUrl();
    } catch {}
    return {
      ok: true,
      ...this.snapshot,
      manualStop: this.manualStop,
      workerStartedMs: this.workerStartedMs,
      lastLoginProgressMs: this.lastLoginProgressMs,
      running: Boolean(this.worker && this.worker.exitCode === null),
      pid: this.worker?.pid ?? null,
    };
  }

  ensureWorkerStarted({ autoRequestQr = false } = {}) {
    if (this.stopping) return { ok: false, error: 'Worker is stopping' };
    this.qqInfo = detectInstalledMacQQ();
    this.snapshot.available = this.qqInfo.available;
    this.snapshot.qqVersion = this.qqInfo.version || '';
    this.snapshot.appid = this.qqInfo.appid || '';
    if (!this.qqInfo.available) {
      this.snapshot.state = 'unavailable';
      this.snapshot.stateText = this.qqInfo.error || '未检测到 QQ.app';
      this.snapshot.lastError = this.snapshot.stateText;
      return { ok: false, error: this.snapshot.stateText };
    }

    if (this.worker && this.worker.exitCode === null) {
      return { ok: true, alreadyRunning: true, pid: this.worker.pid };
    }

    // Reap any stale orphan worker.mjs processes from previous crashes/restarts so two workers never fight over 3021
    try {
      const out = execFileSync('/usr/bin/pgrep', ['-f', WORKER_PATH], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        const orphanPid = Number(line.trim());
        if (Number.isInteger(orphanPid) && orphanPid > 0 && orphanPid !== process.pid && orphanPid !== this.worker?.pid) {
          this._pushLog('warn', `Cleaning up stale orphan NTQQ worker PID ${orphanPid}`);
          try { process.kill(orphanPid, 'SIGTERM'); } catch {}
        }
      }
    } catch {}

    const dylibPath = ensureMagicShimDylib(__dirname);
    const nodeBin = resolveNodeBinary();
    const rev = this.config.onebot?.reverseWs || {};
    const workerCfg = {
      qqInfo: this.qqInfo,
      dataDir: this.dataDir,
      reverseWsUrl: this._buildReverseWsUrl(),
      reverseWsToken: String(rev.accessToken || ''),
      autoRequestQr,
    };

    const childEnv = {
      ...process.env,
      DYLD_INSERT_LIBRARIES: dylibPath,
      DYLD_FRAMEWORK_PATH: this.qqInfo.appDir,
      DYLD_LIBRARY_PATH: `${this.qqInfo.appDir}:${this.qqInfo.sharpLibDir}`,
      NATIVE_NTQQ_CONFIG: JSON.stringify(workerCfg),
    };

    this.snapshot.state = 'starting';
    this.snapshot.stateText = '正在启动原生 NTQQ 内核进程...';
    this.snapshot.lastError = '';
    this._pushLog('info', `Spawning native NTQQ worker via ${nodeBin} (QQ ${this.qqInfo.version})`);

    const child = spawn(nodeBin, [WORKER_PATH], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.worker = child;
    this.workerStartedMs = Date.now();
    this.workerDisconnectedMs = 0;
    this.lastLoginProgressMs = this.workerStartedMs;
    this.workerWsToken = workerCfg.reverseWsToken;
    this.snapshot.reverseWsUrl = workerCfg.reverseWsUrl;
    this.snapshot.lastSelfCheckAtMs = 0;
    this.snapshot.lastPongAtMs = 0;
    this.snapshot.kickedOffline = false;
    this.snapshot.lastSelfCheckOk = true;
    this.snapshot.reverseWsConnected = false;
    this.snapshot.msfOnline = false;
    this.wsDisconnectedSinceMs = 0;
    this.manualStop = false;
    this.pendingPingSentAtMs = 0;
    this.lastPongAtMs = Date.now();
    this.snapshot.running = true;
    this.snapshot.pid = child.pid;
    this._broadcast('status', this.getStatus());

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this._pushLog('info', text.slice(0, 400));
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this._pushLog('warn', text.slice(0, 400));
    });

    child.on('error', (err) => {
      if (this.worker !== child) return;
      this._pushLog('warn', 'NTQQ worker IPC error (' + (err.code || 'unknown') + ')');
      if (!child.pid) {
        this._releaseWorker();
        this.snapshot.state = 'stopped';
        this.snapshot.stateText = '内核启动失败';
      }
    });
    child.on('message', (msg) => {
      if (this.worker !== child) return;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'login_progress') {
        this.lastLoginProgressMs = Date.now();
        return;
      }
      if (msg.type === 'log') {
        this._pushLog(msg.level || 'info', msg.message, msg.tsMs);
        return;
      }
      if (msg.type === 'msf_reconnect_needed') {
        const now = Date.now();
        if (this.manualStop || this.recoveringMsf || now - this.lastAutoRecoverAtMs < 30_000) {
          return;
        }
        this.recoveringMsf = true;
        this.lastAutoRecoverAtMs = now;
        this._pushLog('warn', `Auto-restarting NTQQ worker to recover offline MSF session (uin=${msg.uin || this.snapshot.selfUin || 'saved'})...`);
        void (async () => {
          try {
            await this.stopWorker();
            if (this.manualStop) return;
            if (this._hasSavedAccount()) {
              this.ensureWorkerStarted({ autoRequestQr: false });
            } else {
              await this.requestQrCode({ waitMs: 6000 });
            }
          } catch (err) {
            this._pushLog('warn', `MSF auto-recovery failed: ${err?.message || err}`);
          } finally {
            this.recoveringMsf = false;
          }
        })();
        return;
      }
      if (msg.type === 'pong') {
        this.pendingPingSentAtMs = 0;
        this.lastPongAtMs = Date.now();
        this.snapshot.lastPongAtMs = this.lastPongAtMs;
        if (typeof msg.msfOnline === 'boolean') this.snapshot.msfOnline = msg.msfOnline;
        const w = msg.reqId ? this.ipcWaiters.get(msg.reqId) : null;
        if (w) {
          this.ipcWaiters.delete(msg.reqId);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
        return;
      }
      if (msg.type === 'probe_result') {
        const w = msg.reqId ? this.ipcWaiters.get(msg.reqId) : null;
        if (w) {
          this.ipcWaiters.delete(msg.reqId);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
        return;
      }
      if (msg.type === 'group_history_result') {
        const w = this.ipcWaiters.get(msg.reqId);
        if (w) {
          this.ipcWaiters.delete(msg.reqId);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
        return;
      }
      if (msg.type === 'status') {
        const hadQr = Boolean(this.snapshot.qr?.pngDataUrl);
        if (msg.state && msg.state !== this.snapshot.state) this.lastLoginProgressMs = Date.now();
        this.snapshot.state = msg.state || this.snapshot.state;
        this.snapshot.stateText = msg.stateText || this.snapshot.stateText;
        this.snapshot.selfUin = msg.selfUin ?? this.snapshot.selfUin;
        this.snapshot.selfUid = msg.selfUid ?? this.snapshot.selfUid;
        this.snapshot.selfNick = msg.selfNick ?? this.snapshot.selfNick;
        this.snapshot.avatarUrl = msg.avatarUrl ?? this.snapshot.avatarUrl;
        if (typeof msg.msfOnline === 'boolean') this.snapshot.msfOnline = msg.msfOnline;
        if (typeof msg.kickedOffline === 'boolean') this.snapshot.kickedOffline = msg.kickedOffline;
        if (msg.lastSelfCheckAtMs) this.snapshot.lastSelfCheckAtMs = msg.lastSelfCheckAtMs;
        if (typeof msg.lastSelfCheckOk === 'boolean') this.snapshot.lastSelfCheckOk = msg.lastSelfCheckOk;
        this.snapshot.reverseWsUrl = msg.reverseWsUrl ?? this.snapshot.reverseWsUrl;
        this.snapshot.reverseWsConnected = Boolean(msg.reverseWsConnected);
        if (this.snapshot.reverseWsConnected) {
          this.wsDisconnectedSinceMs = 0;
        } else if (this.snapshot.state === 'online' && !this.wsDisconnectedSinceMs) {
          this.wsDisconnectedSinceMs = Date.now();
        }
        this.snapshot.rssMb = msg.rssMb ?? this.snapshot.rssMb;
        this.snapshot.qr = msg.qr === undefined ? this.snapshot.qr : msg.qr;
        if (Array.isArray(msg.quickLoginAccounts)) {
          this.snapshot.quickLoginAccounts = msg.quickLoginAccounts;
        }
        if (Array.isArray(msg.groups)) {
          this.snapshot.groups = msg.groups;
        }
        this.snapshot.lastError = msg.lastError ?? this.snapshot.lastError;
        const snap = this.getStatus();
        this._broadcast('status', snap);
        if (msg.qr?.pngDataUrl && (!hadQr || msg.state === 'qr_ready')) {
          this._resolveQrWaiters(snap);
        } else if (msg.state === 'online' || msg.state === 'error') {
          this._resolveQrWaiters(snap);
        }
      }
    });

    child.on('exit', (code, signal) => {
      if (this.worker === child) {
        this._releaseWorker();
        if (this.snapshot.state !== 'logged_out') {
          this.snapshot.state = 'stopped';
          this.snapshot.stateText = code === 0 ? '内核已停止' : `内核已退出 (code=${code ?? 'null'} signal=${signal ?? 'none'})`;
        }
        this._pushLog('info', `Worker exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
        this._broadcast('status', this.getStatus());
        this._resolveQrWaiters(this.getStatus());
      }
    });

    return { ok: true, alreadyRunning: false, pid: child.pid };
  }

  async stopWorker() {
    if (this.stopping) return this.stopping;
    if (!this.worker) return { ok: true, stopped: true };
    this.stopping = this._stopCurrentWorker().finally(() => { this.stopping = null; });
    return this.stopping;
  }

  _releaseWorker() {
    this.worker = null;
    this.snapshot.running = false;
    this.snapshot.pid = null;
    this.snapshot.reverseWsConnected = false;
    this.snapshot.qr = null;
    this.lastLoginProgressMs = 0;
    this.wsDisconnectedSinceMs = 0;
    this.pendingPingSentAtMs = 0;
    this.workerStartedMs = 0;
    this.workerDisconnectedMs = 0;
    this.workerWsToken = null;
    this.snapshot.msfOnline = false;
    for (const waiter of this.ipcWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.ipcWaiters.clear();
  }

  async _stopCurrentWorker() {
    const child = this.worker;
    this._releaseWorker();
    if (child.connected) {
      try { child.send({ cmd: 'logout' }, () => {}); } catch {}
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 2500);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch {}
    });
    this.snapshot.state = 'stopped';
    this.snapshot.stateText = '内核已停止';
    this._broadcast('status', this.getStatus());
    this._resolveQrWaiters(this.getStatus());
    return { ok: true, stopped: true };
  }

  async requestQrCode({ waitMs = 6000 } = {}) {
    const startRes = this.ensureWorkerStarted({ autoRequestQr: true });
    if (!startRes.ok) return { ...this.getStatus(), ok: false, error: startRes.error };

    if (this.worker && this.worker.connected) {
      this.snapshot.qr = null;
      this.worker.send({ cmd: 'get_qr' });
    }

    if (waitMs > 0 && !this.snapshot.qr?.pngDataUrl) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.qrWaiters = this.qrWaiters.filter((w) => w.resolve !== resolve);
          resolve();
        }, waitMs);
        timer.unref?.();
        this.qrWaiters.push({ resolve, timer });
      });
    }
    return this.getStatus();
  }

  async runWatchdogTick({ manual = false, autoHeal = true, reconnectWs = false } = {}) {
    const now = Date.now();
    this.lastWatchdogAtMs = now;
    this.snapshot.lastWatchdogAtMs = now;
    const actions = [];

    try {
      const cfgPath = this.config._meta?.configPath;
      if (cfgPath && fs.existsSync(cfgPath)) {
        this.config = loadConfig(cfgPath);
      }
    } catch {}

    const expectedWsUrl = this._buildReverseWsUrl();
    const expectedWsToken = String(this.config.onebot?.reverseWs?.accessToken || '');
    const workerRunning = Boolean(this.worker && this.worker.exitCode === null);

    if (this.stopping || this.recoveringMsf || this.manualStop) return { ok: true, actions, status: this.getStatus() };
    if (autoHeal && !workerRunning && this.qqInfo?.available && this._hasSavedAccount() && this.snapshot.state === 'stopped') {
      actions.push('auto_started_stopped_worker');
      this._pushLog('info', '[SelfCheck] Detected stopped worker with saved login; auto-starting NTQQ worker.');
      this.ensureWorkerStarted({ autoRequestQr: false });
      return { ok: true, actions, status: this.getStatus() };
    }

    if (workerRunning) {
      if (this.worker.connected) this.workerDisconnectedMs = 0;
      else this.workerDisconnectedMs ||= now;
      const ipcSince = this.pendingPingSentAtMs || this.workerDisconnectedMs;
      const hungIpc = ipcSince > 0 && now - ipcSince > 25_000;
      // A network outage can cause minutes of regular login retry callbacks.
      // Restart only a *silent* startup, never an active login or QR wait.
      const stalledLogin = ['starting', 'connecting', 'logging_in'].includes(this.snapshot.state)
        && this.lastLoginProgressMs > 0 && now - this.lastLoginProgressMs >= 180_000
        && !this.snapshot.qr && !this.snapshot.kickedOffline;
      if (autoHeal && !manual && (hungIpc || stalledLogin)) {
        actions.push(hungIpc ? 'restarted_hung_worker_ipc' : 'restarted_stalled_login');
        this._pushLog('warn', '[SelfCheck] ' + actions[0]);
        await this.stopWorker();
        if (!this.manualStop) this.ensureWorkerStarted({ autoRequestQr: !this._hasSavedAccount() });
        return { ok: true, actions, status: this.getStatus() };
      }
      if (!this.worker.connected) return { ok: false, actions: ['worker_ipc_disconnected'], status: this.getStatus() };

      const worker = this.worker;
      const wsUrlChanged = this.snapshot.reverseWsUrl !== expectedWsUrl || this.workerWsToken !== expectedWsToken;
      const wsStuckOffline = this.snapshot.state === 'online'
        && !this.snapshot.reverseWsConnected
        && (manual || (this.wsDisconnectedSinceMs > 0 && now - this.wsDisconnectedSinceMs >= 12_000));
      if (autoHeal && (wsUrlChanged || wsStuckOffline || reconnectWs)) {
        actions.push(wsUrlChanged ? 'synced_reverse_ws_endpoint' : 'triggered_reverse_ws_reconnect');
        try {
          this.worker.send({
            cmd: reconnectWs && !wsUrlChanged ? 'reconnect_ws' : 'update_ws',
            reverseWsUrl: expectedWsUrl,
            reverseWsToken: expectedWsToken,
          }, (err) => {
            if (!err && this.worker === worker) this.workerWsToken = expectedWsToken;
          });
        } catch {}
      }

      const pingId = `ping_${crypto.randomBytes(4).toString('hex')}`;
      if (!this.pendingPingSentAtMs) this.pendingPingSentAtMs = now;
      const pingWaiter = manual
        ? new Promise((resolve) => {
            const timer = setTimeout(() => {
              this.ipcWaiters.delete(pingId);
              resolve(null);
            }, 3500);
            timer.unref?.();
            this.ipcWaiters.set(pingId, { resolve, timer });
          })
        : null;
      try { this.worker.send({ cmd: 'ping', reqId: pingId }); } catch {}
      if (pingWaiter) {
        const pong = await pingWaiter;
        if (!pong) {
          return { ok: false, actions: [...actions, 'worker_ipc_ping_timeout'], status: this.getStatus() };
        }
      }

      if (worker !== this.worker) return { ok: false, actions: [...actions, 'worker_changed'], status: this.getStatus() };
      if (manual && this.snapshot.state === 'online') {
        const probeId = `probe_${crypto.randomBytes(4).toString('hex')}`;
        const probeWaiter = new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.ipcWaiters.delete(probeId);
            resolve(null);
          }, 4000);
          timer.unref?.();
          this.ipcWaiters.set(probeId, { resolve, timer });
        });
        try { this.worker.send({ cmd: 'probe_session', reqId: probeId, autoHeal }); } catch {}
        const probe = await probeWaiter;
        if (!probe?.ok) {
          return { ok: false, actions: [...actions, probe ? 'worker_session_unhealthy' : 'worker_probe_timeout'], status: this.getStatus() };
        }
      }
    }

    return { ok: true, actions, status: this.getStatus() };
  }

  _isAuthorized(req, url) {
    const headerTok = String(req.headers['x-qq-control-token'] ?? '').trim();
    const queryTok = String(url.searchParams.get('token') ?? '').trim();
    return Boolean(this.token) && (headerTok === this.token || queryTok === this.token);
  }

  async start() {
    this.server = http.createServer(async (req, res) => {
      setCorsHeaders(req, res);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || '/', `http://${this.host}:${this.port || 3191}`);
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return sendJson(req, res, 200, { ok: true, service: 'native-ntqq-daemon' });
      }

      if (!this._isAuthorized(req, url)) {
        return sendJson(req, res, 401, { ok: false, error: 'Unauthorized' });
      }

      try {
        if (req.method === 'GET' && url.pathname === '/api/ntqq/status') {
          return sendJson(req, res, 200, this.getStatus());
        }

        if (req.method === 'GET' && url.pathname === '/api/ntqq/events') {
          setCorsHeaders(req, res);
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          this.sseClients.add(res);
          res.write(`event: status\ndata: ${JSON.stringify(this.getStatus())}\n\n`);
          req.on('close', () => this.sseClients.delete(res));
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/start') {
          const r = this.ensureWorkerStarted({ autoRequestQr: false });
          return sendJson(req, res, r.ok ? 200 : 400, { ...this.getStatus(), ...r });
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/qrcode') {
          const snap = await this.requestQrCode({ waitMs: 7000 });
          return sendJson(req, res, snap.ok ? 200 : 400, snap);
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/quick-login') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const uin = String(body.uin || '').trim();
          if (!/^\d+$/.test(uin)) {
            return sendJson(req, res, 400, { ok: false, error: 'Invalid uin' });
          }
          const r = this.ensureWorkerStarted({ autoRequestQr: false });
          if (!r.ok) return sendJson(req, res, 400, { ...this.getStatus(), ...r });
          this.worker?.send({ cmd: 'quick_login', uin });
          return sendJson(req, res, 200, this.getStatus());
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/refresh-groups') {
          this.worker?.send({ cmd: 'refresh_groups' });
          return sendJson(req, res, 200, this.getStatus());
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/group-history') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const groupId = String(body.groupId || body.group_id || '').trim();
          if (!/^\d+$/.test(groupId)) {
            return sendJson(req, res, 400, { ok: false, error: 'Invalid groupId' });
          }
          if (!this.worker || !this.worker.connected) {
            return sendJson(req, res, 503, { ok: false, error: 'NTQQ worker is not running' });
          }
          const reqId = `hist_${crypto.randomBytes(6).toString('hex')}`;
          const result = await new Promise((resolve) => {
            const timer = setTimeout(() => {
              this.ipcWaiters.delete(reqId);
              resolve({ ok: false, error: 'Timed out waiting for group history from NTQQ worker', messages: [] });
            }, 25_000);
            timer.unref?.();
            this.ipcWaiters.set(reqId, { resolve, timer });
            this.worker.send({
              cmd: 'group_history',
              reqId,
              groupId,
              maxMessages: Number(body.maxMessages) || 400,
              maxPages: Number(body.maxPages) || 20,
            });
          });
          if (!result) return sendJson(req, res, 503, { ok: false, error: 'NTQQ worker stopped', messages: [] });
          return sendJson(req, res, result.ok ? 200 : 500, result);
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/restart') {
          await this.stopWorker();
          if (this._hasSavedAccount()) {
            const r = this.ensureWorkerStarted({ autoRequestQr: false });
            if (!r.ok) return sendJson(req, res, 400, { ...this.getStatus(), ...r });
            await new Promise((resolve) => {
              const timer = setTimeout(() => {
                this.qrWaiters = this.qrWaiters.filter((w) => w.resolve !== resolve);
                resolve();
              }, 7500);
              timer.unref?.();
              this.qrWaiters.push({ resolve, timer });
            });
            return sendJson(req, res, 200, this.getStatus());
          }
          const snap = await this.requestQrCode({ waitMs: 6000 });
          return sendJson(req, res, snap.ok ? 200 : 400, snap);
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/selfcheck') {
          const body = JSON.parse((await readBody(req)) || '{}');
          const report = await this.runWatchdogTick({ manual: true, autoHeal: body.autoHeal !== false, reconnectWs: body.reconnectWs === true });
          return sendJson(req, res, 200, report);
        }

        if (req.method === 'POST' && (url.pathname === '/api/ntqq/stop' || url.pathname === '/api/ntqq/logout')) {
          const isLogout = url.pathname.endsWith('/logout');
          this.manualStop = true;
          await this.stopWorker();
          if (isLogout) {
            this.snapshot.selfUin = '';
            this.snapshot.selfUid = '';
            this.snapshot.selfNick = '';
            this.snapshot.avatarUrl = '';
            this.snapshot.groups = [];
            this.snapshot.state = 'logged_out';
            this.snapshot.stateText = '已退出登录';
            this._broadcast('status', this.getStatus());
          }
          return sendJson(req, res, 200, this.getStatus());
        }

        if (req.method === 'POST' && url.pathname === '/api/ntqq/shutdown') {
          sendJson(req, res, 200, { ok: true, shuttingDown: true });
          setTimeout(() => {
            this.stop().finally(() => process.exit(0));
          }, 120).unref?.();
          return;
        }

        return sendJson(req, res, 404, { ok: false, error: 'Not found' });
      } catch (err) {
        return sendJson(req, res, 500, { ok: false, error: String(err?.message || err) });
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    const addr = this.server.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
    if (this.qqInfo.available && this._hasSavedAccount() && !this.worker) {
      this.ensureWorkerStarted({ autoRequestQr: false });
    }
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      void this.runWatchdogTick({ manual: false }).catch(() => {});
    }, 45_000);
    this.watchdogTimer.unref?.();
    return { host: this.host, port: this.boundPort };
  }

  async stop() {
    this.manualStop = true;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    await this.stopWorker();
    for (const res of this.sseClients) {
      try { res.end(); } catch {}
    }
    this.sseClients.clear();
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const daemon = new NativeNtqqDaemon();
  const shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  daemon.start().then((ep) => {
    console.error(`[native-ntqq ${new Date().toISOString()}] Daemon listening on http://${ep.host}:${ep.port}`);
  }).catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
