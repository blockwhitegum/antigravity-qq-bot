import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { diagnose } from '../scripts/diagnose.mjs';

function fixture() {
  const marker = 'sensitive_fixture_marker';
  const config = deepMerge(DEFAULT_CONFIG, {
    control: { token: marker }, _meta: { resolvedTransport: 'reverse-ws' },
  });
  const selfCheck = { ok: true, overall: 'healthy', tsMs: Date.now(), summary: marker,
    checks: ['ntqq_kernel', 'onebot_bridge', 'ai_runtime', 'memory_db', 'router_policy']
      .map((id) => ({ id, status: 'ok', detail: marker })) };
  const status = {
    ok: true, selfCheck, onebot: { reverseWsConnected: true, self: marker },
    router: { globalMuted: false, chats: { [marker]: { bufferedCount: 2, inFlight: true, inFlightMs: 9000 } },
      wakeBudget: { normal: { remaining: 1, limit: 10, retryAfterMs: 0, extra: marker } } },
    runtime: { lastTurnFailure: { reason: marker, atMs: 1 }, lastTurnSuccessMs: 2 },
    recentEvents: [{ type: marker }, { type: 'subagent_wait', summary: marker, data: { chatKey: marker } }],
  };
  const nt = { ok: true, state: 'online', msfOnline: true, running: true, reverseWsConnected: true, logs: [marker] };
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, ...opts });
    const reply = url.endsWith('/api/status') ? status : url.endsWith('/api/ntqq/status') ? nt :
      url.endsWith('/api/selfcheck') ? selfCheck : { ok: true, helperStatus: { error: marker } };
    return Response.json(reply);
  };
  const run = (opts = {}) => diagnose(config, { platform: 'darwin', fetchImpl, ...opts });
  return { config, marker, status, nt, calls, run, fetchImpl };
}

test('Diagnostic snapshot only reads local status, keeping identities, payloads and tokens out of output', async () => {
  const { run, marker, calls } = fixture();
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.queue.buffered, 2);
  assert.equal(result.queue.longestTurnMs, 9000);
  assert.deepEqual(result.recent.map((e) => e.event), ['subagent_wait']);
  assert.equal(result.lastTurnError.reason, 'OTHER');
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.method === 'GET' && !c.url.includes(marker) &&
    c.headers['x-qq-control-token'] === marker && c.redirect === 'error' && c.signal));
  assert.ok(calls.some((c) => c.url === 'http://127.0.0.1:3191/api/ntqq/status'));
  assert.ok(calls.every((c) => !c.url.includes('3190/api/ntqq/')));
});

test('Only an explicit probe issues a single self-check without healing, after the heartbeat snapshot', async () => {
  const { calls, run } = fixture();
  assert.equal((await run({ probe: true })).ok, true);
  assert.deepEqual(calls.filter((c) => c.method !== 'GET'), [calls.at(-1)]);
  const active = calls.at(-1);
  assert.equal(active.url, 'http://127.0.0.1:3190/api/selfcheck');
  assert.deepEqual(JSON.parse(active.body), { autoHeal: false });
  assert.ok(calls.some((c) => c.url.endsWith('/api/cua/status?force=1')));
});

test('Cached healthy results do not mask quota exhaustion, offline sessions, stale or incomplete checks', async () => {
  const { run, status, nt } = fixture();
  nt.msfOnline = false;
  assert.equal((await run()).ok, false);
  nt.msfOnline = true;
  nt.lastSelfCheckOk = false;
  assert.equal((await run()).ok, false);
  nt.lastSelfCheckOk = true;
  status.router.wakeBudget.normal.retryAfterMs = 100;
  assert.equal((await run()).ok, false);
  status.router.wakeBudget.normal.retryAfterMs = 0;
  status.selfCheck.tsMs -= 200000;
  assert.equal((await run()).ok, false);
  status.selfCheck.tsMs = Date.now();
  status.selfCheck.checks.pop();
  assert.equal((await run()).ok, false);
});

test('Unavailable gateway preserves independent NTQQ evidence and never echoes errors', async () => {
  const { fetchImpl, marker, run } = fixture();
  const result = await run({ probe: true, fetchImpl: (url, opts) => {
    if (url.includes(':3190/')) throw new Error(marker);
    return fetchImpl(url, opts);
  } });
  assert.equal(result.ok, false);
  assert.equal(result.errors.gateway, 'unavailable');
  assert.equal(result.queue, null);
  assert.equal(result.ntqq.state, 'online');
  assert.ok(!JSON.stringify(result).includes(marker));
});

test('No control token is created and remote destinations or invalid ports are never contacted', async (t) => {
  const { config, calls, run } = fixture();
  config.control.host = 'example.invalid';
  assert.equal((await run()).error, 'loopback_required');
  config.control.host = '127.0.0.1';
  config.control.port = '3190@example.invalid';
  assert.equal((await run({ platform: 'win32' })).errors.gateway, 'invalid_port');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-snapshot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  config._meta.dataDir = dir;
  config.control.token = '';
  assert.equal((await run()).error, 'control_token_unavailable');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(calls.length, 0);
});
