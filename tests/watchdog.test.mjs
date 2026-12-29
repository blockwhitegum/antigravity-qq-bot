import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { NativeNtqqDaemon } from '../src/qq/native-ntqq/daemon.mjs';
import { OneBotReverseWsServer } from '../src/qq/onebot-reverse-ws.mjs';

function configuration(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-selfcheck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return deepMerge(DEFAULT_CONFIG, {
    control: { token: 'isolated_test_only' },
    onebot: { transport: 'reverse-ws', reverseWs: { port: 3021 } },
    allow: { groups: ['200000001'] },
    _meta: { dataDir: dir, dbPath: ':memory:', configPath: path.join(dir, 'config.json'), personaPath: '' },
  });
}

function workerFixture(t) {
  const config = configuration(t);
  const daemon = new NativeNtqqDaemon({ config, port: 0 });
  const sent = [];
  const worker = new EventEmitter();
  worker.exitCode = null;
  worker.connected = true;
  worker.pid = 42;
  worker.send = (msg, cb) => {
    sent.push(msg);
    cb?.(null);
    if (msg.reqId) {
      const waiter = daemon.ipcWaiters.get(msg.reqId);
      if (waiter) {
        daemon.ipcWaiters.delete(msg.reqId);
        clearTimeout(waiter.timer);
        waiter.resolve({ ok: true });
      }
    }
  };
  daemon.worker = worker;
  daemon.workerWsToken = '';
  daemon.snapshot.state = 'online';
  daemon.snapshot.reverseWsConnected = true;
  daemon.snapshot.msfOnline = true;
  daemon._hasSavedAccount = () => true;
  let restarts = 0;
  daemon.ensureWorkerStarted = () => { restarts++; return { ok: true }; };
  daemon.stopWorker = async () => { daemon.worker = null; };
  return { daemon, config, sent, worker, restarts: () => restarts };
}

test('NTQQ watchdog detects disconnected IPC and silent startup, but respects genuine login progress', async (t) => {
  const f = workerFixture(t);
  f.worker.connected = false;
  const report = await f.daemon.runWatchdogTick();
  assert.equal(report.ok, false);
  assert.equal(f.restarts(), 0);
  f.daemon.workerDisconnectedMs -= 26_000;
  await f.daemon.runWatchdogTick();
  assert.equal(f.restarts(), 1);

  const g = workerFixture(t);
  g.daemon.snapshot.state = 'connecting';
  g.daemon.lastLoginProgressMs = Date.now() - 70_000;
  await g.daemon.runWatchdogTick();
  assert.equal(g.restarts(), 0);
  g.daemon.lastLoginProgressMs -= 150_000;
  await g.daemon.runWatchdogTick();
  assert.equal(g.restarts(), 1);
});

test('NTQQ status does not mask endpoint changes. Read-only probe only pings, auto-heal syncs once', async (t) => {
  const { config, daemon, sent } = workerFixture(t);
  fs.writeFileSync(config._meta.configPath, JSON.stringify({ onebot: { reverseWs: { port: 3023 } } }));
  const original = daemon.getStatus().reverseWsUrl;
  assert.match(original, /:3021\//);
  await daemon.runWatchdogTick({ manual: true, autoHeal: false, reconnectWs: true });
  assert.deepEqual(sent.map((x) => x.cmd), ['ping', 'probe_session']);
  assert.equal(sent[1].autoHeal, false);
  const healed = await daemon.runWatchdogTick();
  assert.ok(healed.actions.includes('synced_reverse_ws_endpoint'));
  const update = sent.find((s) => s.cmd === 'update_ws');
  assert.match(update.reverseWsUrl, /:3023\//);
  daemon.snapshot.reverseWsUrl = update.reverseWsUrl;
  await daemon.runWatchdogTick();
  assert.equal(sent.filter((s) => s.cmd === 'update_ws').length, 1);
  fs.writeFileSync(config._meta.configPath, JSON.stringify({ onebot: { reverseWs: { port: 3023, accessToken: 'test_only' } } }));
  await daemon.runWatchdogTick();
  assert.equal(sent.filter((s) => s.cmd === 'update_ws').length, 2);
});

test('A deliberate stop is sticky through both watchdog and gateway self-check', async (t) => {
  const f = workerFixture(t);
  f.daemon.worker = null;
  f.daemon.snapshot.state = 'stopped';
  f.daemon.manualStop = true;
  f.daemon.snapshot.quickLoginAccounts = [{}];
  assert.equal((await f.daemon.runWatchdogTick()).status.manualStop, true);
  assert.equal(f.restarts(), 0);
  const { gw, requests } = gatewayFixture(t, f.daemon.getStatus());
  const report = await gw.runSelfCheck({ probeNtqq: true, autoHeal: true });
  assert.notEqual(report.overall, 'healthy');
  assert.deepEqual(requests.map((r) => r.endpoint), ['/api/ntqq/status']);
});

function gatewayFixture(t, ntqq = { state: 'online', running: true, msfOnline: true, lastSelfCheckOk: true }) {
  const config = configuration(t);
  const memory = new CognitiveMemoryEngine(':memory:');
  t.after(() => memory.close());
  const requests = [];
  const gw = new QqBotGateway({
    config, memoryEngine: memory, logger: () => {},
    runtimeAdapter: { lsAddress: 'mock', probeReadiness: async () => ({ ok: true }) },
    fetchNtqq: async (url, init) => {
      const endpoint = new URL(url).pathname;
      const body = JSON.parse(init.body || '{}');
      requests.push({ endpoint, body });
      const result = endpoint.endsWith('/status') ? { ok: true, ...ntqq } :
        { ok: true, actions: body.reconnectWs ? ['triggered_reverse_ws_reconnect'] : [], status: ntqq };
      return { ok: true, json: async () => result };
    },
  });
  gw.reverseWs.connected = true;
  gw.onebotHttp.call = async () => ({ online: true, good: true });
  return { gw, requests };
}

test('Five checks expose stale online snapshots, missed worker pings, unavailable language service and queued messages', async (t) => {
  const { gw, requests } = gatewayFixture(t);
  const check = () => gw.runSelfCheck({ probeNtqq: true, autoHeal: false });
  const ok = await check();
  assert.equal(ok.overall, 'healthy');
  assert.equal(ok.checks.length, 5);
  assert.equal(requests.at(-1).body.autoHeal, false);

  gw.runtime.probeReadiness = async () => ({ ok: false });
  const old = gw.router._getState('group:200000001');
  old.pendingBuffer.push({});
  old.firstPendingMs = Date.now() - 120_000;
  const warn = await check();
  assert.equal(warn.checks.find((x) => x.id === 'ai_runtime').status, 'warn');
  assert.equal(warn.checks.find((x) => x.id === 'router_policy').status, 'warn');
  gw.fetchNtqq = async (url) => ({ ok: true, json: async () => url.endsWith('/status')
    ? { state: 'online', msfOnline: true } : { ok: false, actions: ['worker_ipc_ping_timeout'] } });
  assert.equal((await check()).checks[0].status, 'error');

  const stale = gatewayFixture(t, { state: 'online', msfOnline: true, lastSelfCheckAtMs: Date.now() - 240_000 });
  assert.equal((await stale.gw.runSelfCheck({ probeNtqq: true, autoHeal: false })).checks[0].status, 'error');
});

test('Two failed OneBot probes request only a WS reconnect. No recovery on an authorization failure', async (t) => {
  const { gw, requests } = gatewayFixture(t);
  gw.onebotHttp.call = async () => { throw new Error('timeout'); };
  const check = () => gw.runSelfCheck({ trigger: 'periodic', probeNtqq: true, autoHeal: true });
  assert.equal((await check()).healedActions.length, 0);
  assert.equal((await check()).healedActions.length, 1);
  assert.equal(requests.filter((r) => r.body.reconnectWs).length, 1);
  let attempts = 0;
  gw.fetchNtqq = async () => { attempts++; return { ok: false, status: 401 }; };
  assert.equal((await check()).checks[0].status, 'error');
  assert.equal(attempts, 1);
});

test('Replacing a Reverse WS client releases pending RPCs without accepting stale client data', async () => {
  const srv = new OneBotReverseWsServer({ port: 0 });
  const socket = () => Object.assign(new EventEmitter(), { write: () => true, destroy: () => {} });
  const old = socket();
  srv._attachClient(old, { headers: {} });
  const pending = assert.rejects(srv.callAction('get_status', {}), /disconnected/);
  srv._attachClient(socket(), { headers: {} });
  await pending;
  assert.equal(srv.pendingRpc.size, 0);
  old.emit('close');
  assert.equal(srv.connected, true);
  const second = assert.rejects(srv.callAction('get_status', {}), /disconnected/);
  await srv.stop();
  await second;
});

test('Worker release ends all outstanding IPC requests and invalidates stale online state', async (t) => {
  const { daemon } = workerFixture(t);
  let finished = 0;
  daemon.workerStartedMs = Date.now();
  daemon.pendingPingSentAtMs = Date.now();
  daemon.snapshot.qr = { pngDataUrl: 'pending' };
  for (const id of ['probe', 'ping', 'history']) {
    daemon.ipcWaiters.set(id, { timer: setTimeout(() => assert.fail('stale IPC timeout'), 1000),
      resolve: (value) => { assert.equal(value, null); finished++; } });
  }
  daemon._releaseWorker();
  assert.equal(finished, 3);
  assert.equal(daemon.ipcWaiters.size, 0);
  assert.equal(daemon.pendingPingSentAtMs, 0);
  assert.equal(daemon.workerStartedMs, 0);
  assert.equal(daemon.snapshot.reverseWsConnected, false);
  assert.equal(daemon.snapshot.msfOnline, false);
  assert.equal(daemon.snapshot.qr, null);
});

test('Self-check distinguishes reserved direct wakes, exhausted quota and actual send limits', async (t) => {
  const { gw } = gatewayFixture(t);
  const now = Date.now();
  gw.router.now = () => now;
  gw.config.social.rateLimit = { maxWakesPerHour: 60, maxSendsPerMinute: 2 };
  const check = async () => (await gw.runSelfCheck({ probeNtqq: true, autoHeal: false })).checks[4];
  gw.router.wakeTimestamps = Array(60).fill(now - 3500_000);
  assert.match((await check()).detail, /还可唤醒 30 次/);
  gw.router.wakeTimestamps.push(...Array(30).fill(now - 1200_000));
  const warn = await check();
  assert.equal(warn.status, 'warn');
  assert.match(warn.detail, /直接点名和私聊约 100 秒后恢复/);
  gw.router.wakeTimestamps = [];
  gw.onebotHttp.sendTimestamps = [now, now];
  assert.match((await check()).detail, /发送已限流/);
  assert.equal(gw.onebotHttp.sendTimestamps.length, 2);
  gw.onebotHttp.sendTimestamps = [];
  assert.equal((await check()).status, 'ok');
});
