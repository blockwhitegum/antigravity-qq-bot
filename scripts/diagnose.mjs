#!/usr/bin/env node
// Local, aggregate-only snapshot. Do not construct the gateway, open SQLite,
// start the daemon via the gateway proxy, or create a missing control token.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';

const layers = ['ntqq_kernel', 'onebot_bridge', 'ai_runtime', 'memory_db', 'router_policy'];
const failureCodes = ['TIMEOUT', 'MODEL_ERROR', 'POLL_ERROR', 'NO_TURN_PROGRESS', 'SUBAGENT_IDLE_NO_WAKE',
  'SEND_FAILED', 'SEND_UNCONFIRMED', 'SEND_PARTIAL', 'RUNTIME_ERROR'];
const networkStates = ['starting', 'stopped', 'connecting', 'logging_in', 'reconnecting', 'online',
  'qr_ready', 'qr_scanned', 'qr_expired', 'kicked', 'unavailable', 'error'];
const eventTypes = ['wake_start', 'subagent_wait', 'turn_done', 'turn_error', 'router_throttled',
  'onebot_disconnected', 'onebot_connected', 'consolidate_deferred', 'consolidate_partial', 'selfcheck_healed'];
const number = (v) => Number.isFinite(v) && v >= 0 ? v : null;
const flag = (v) => typeof v === 'boolean' ? v : null;
const age = (v) => number(v) ? Math.max(0, Math.floor((Date.now() - v) / 1000)) : null;
const budget = (b) => b ? { remaining: number(b.remaining), limit: number(b.limit), retryAfterMs: number(b.retryAfterMs) } : null;

function readToken(config) {
  const valid = /^[A-Za-z0-9_-]{16,128}$/;
  const explicit = String(config.control.token || '').trim();
  if (valid.test(explicit)) return explicit;
  try {
    const value = fs.readFileSync(path.join(config._meta.dataDir, 'control-token'), 'utf8').trim();
    if (valid.test(value)) return value;
  } catch {}
  return null;
}

export async function diagnose(config, { probe = false, platform = process.platform, fetchImpl = fetch } = {}) {
  const token = readToken(config);
  if (!token) return { ok: false, error: 'control_token_unavailable' };
  const gateway = Number(config.control.port);
  const native = config.onebot.nativeNtqq;
  const useNative = platform === 'darwin' && native?.enabled !== false && config._meta.resolvedTransport !== 'forward-ws';
  const daemon = Number(native?.controlPort);
  const local = (host) => ['127.0.0.1', 'localhost'].includes(host);
  if (!local(config.control.host) || (useNative && !local(native.controlHost))) {
    return { ok: false, error: 'loopback_required' };
  }
  const errors = {};
  async function get(name, port, route, active = false) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors[name] = 'invalid_port';
      return null;
    }
    try {
      const response = await fetchImpl('http://127.0.0.1:' + port + route, {
        method: active ? 'POST' : 'GET', redirect: 'error',
        headers: { 'x-qq-control-token': token, 'content-type': 'application/json' },
        ...(active ? { body: JSON.stringify({ autoHeal: false }) } : {}),
        signal: AbortSignal.timeout(active ? 16000 : 4500),
      });
      if (!response.ok) {
        errors[name] = response.status === 401 ? 'unauthorized' : 'http_error';
        return null;
      }
      const data = await response.json();
      if (data?.ok === true) return data;
      errors[name] = 'invalid_response';
    } catch (err) {
      errors[name] = err?.name === 'TimeoutError' ? 'timeout' : 'unavailable';
    }
    return null;
  }
  // Capture the previous heartbeat before a manual check can refresh it.
  const [status, nt, cua] = await Promise.all([
    get('gateway', gateway, '/api/status'),
    useNative ? get('daemon', daemon, '/api/ntqq/status') : null,
    platform === 'darwin' ? get('cua', gateway, '/api/cua/status' + (probe ? '?force=1' : '')) : null,
  ]);
  const report = probe && status ? await get('selfcheck', gateway, '/api/selfcheck', true) : status?.selfCheck;
  const rawChecks = Array.isArray(report?.checks) ? report.checks : [];
  const checks = Object.fromEntries(layers.map((id) => {
    const state = rawChecks.find((c) => c?.id === id)?.status;
    return [id, ['ok', 'warn', 'error', 'action_required'].includes(state) ? state : 'unknown'];
  }));
  const router = status?.router;
  const chats = Object.values(router?.chats || {}).filter(Boolean);
  const failure = status?.runtime?.lastTurnFailure;
  const events = Array.isArray(status?.recentEvents) ? status.recentEvents : [];
  const checkAgeSec = age(report?.tsMs);
  const ws = Boolean(status?.onebot?.reverseWsConnected || status?.onebot?.forwardWsConnected);
  const wake = router?.wakeBudget;
  const send = router?.sendBudget;
  const limited = [wake?.normal, send?.minute, send?.hour].some((b) => b?.retryAfterMs > 0);
  const latestFailed = failure?.atMs > (status?.runtime?.lastTurnSuccessMs || 0) && age(failure.atMs) < 300;
  const staleWorker = nt?.lastSelfCheckOk === false || age(nt?.lastSelfCheckAtMs) > 210;
  return {
    ok: !Object.keys(errors).length && report?.overall === 'healthy' && checkAgeSec !== null && checkAgeSec < 150 &&
      Object.values(checks).every((v) => v === 'ok') && ws && !limited && router?.globalMuted === false &&
      !latestFailed && (!useNative || (!staleWorker && nt?.state === 'online' && nt.running === true &&
        nt.msfOnline === true && nt.reverseWsConnected === true)),
    capturedAt: new Date().toISOString(), mode: probe ? 'probe' : 'snapshot', errors,
    checkAgeSec, checks, wsConnected: status ? ws : null,
    ntqq: nt && {
      state: networkStates.includes(nt.state) ? nt.state : 'unknown', manualStop: flag(nt.manualStop),
      running: flag(nt.running), msfOnline: flag(nt.msfOnline), reverseWs: flag(nt.reverseWsConnected),
      pongAgeSec: age(nt.lastPongAtMs), sessionProbeAgeSec: age(nt.lastSelfCheckAtMs), sessionOk: flag(nt.lastSelfCheckOk),
    },
    queue: router ? {
      muted: flag(router.globalMuted), inFlight: chats.filter((c) => c.inFlight).length,
      longestTurnMs: Math.max(0, ...chats.map((c) => number(c.inFlightMs) || 0)),
      buffered: chats.reduce((sum, c) => sum + (number(c.bufferedCount) || 0), 0),
      oldestQueuedMs: Math.max(0, ...chats.map((c) => number(c.queuedMs) || 0)),
    } : null,
    quota: router ? { wake: budget(wake?.normal), direct: budget(wake?.direct),
      sendMinute: budget(send?.minute), sendHour: budget(send?.hour) } : null,
    lastTurnError: failure ? { ageSec: age(failure.atMs),
      reason: failureCodes.includes(failure.reason) ? failure.reason : 'OTHER' } : null,
    lastCompletedAgeSec: age(status?.runtime?.lastTurnSuccessMs),
    pendingMemory: number(status?.memory?.messages?.unconsolidated),
    recent: events.filter((e) => eventTypes.includes(e?.type)).slice(-8)
      .map((e) => ({ event: e.type, ageSec: age(e.tsMs) })),
    cua: cua && {
      enabled: flag(cua.allowComputerUse), keepAwake: flag(cua.keepAwakeActive),
      accessibility: flag(cua.helperStatus?.permissions?.accessibility),
      screenRecording: flag(cua.helperStatus?.permissions?.screenRecording),
      locked: flag(cua.helperStatus?.display?.screenLocked), asleep: flag(cua.helperStatus?.display?.asleep),
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    const result = args.length && (args.length !== 1 || args[0] !== '--probe')
      ? { ok: false, error: 'usage: node scripts/diagnose.mjs [--probe]' }
      : await diagnose(loadConfig(), { probe: args.length === 1 });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.log('{"ok":false,"error":"diagnostic_failed"}');
    process.exitCode = 1;
  }
}
