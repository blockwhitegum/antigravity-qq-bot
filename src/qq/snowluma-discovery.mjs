// SnowLuma OneBot v11 per-account token auto-discovery.
// SnowLuma stores separate HTTP and WebSocket tokens per account inside
// <SnowLuma>/config/onebot_<QQ>.json. Auto-discovering avoids hardcoded tokens
// and prevents 401 failures when switching QQ accounts.

import fs from 'node:fs';
import path from 'node:path';

export function readOneBotAccountConfigs(homeDir) {
  if (!homeDir) return [];
  const cfgDir = path.join(homeDir, 'config');
  let entries = [];
  try {
    entries = fs.readdirSync(cfgDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const m = /^onebot_(\d+)\.json$/i.exec(e.name);
    if (!m) continue;
    try {
      const raw = fs.readFileSync(path.join(cfgDir, e.name), 'utf8').replace(/^\uFEFF/, '');
      const json = JSON.parse(raw);
      const nets = json?.networks ?? {};
      const http = Array.isArray(nets.httpServers) ? nets.httpServers[0] : null;
      const ws = Array.isArray(nets.wsServers) ? nets.wsServers[0] : null;
      out.push({
        uin: m[1],
        file: path.join(cfgDir, e.name),
        http: http
          ? {
              token: String(http.accessToken ?? ''),
              url: `http://${http.host || '127.0.0.1'}:${Number(http.port) || 3000}`,
            }
          : null,
        ws: ws
          ? {
              token: String(ws.accessToken ?? ''),
              url: `ws://${ws.host || '127.0.0.1'}:${Number(ws.port) || 3001}`,
            }
          : null,
      });
    } catch {
      // Ignore malformed individual account config
    }
  }
  return out.sort((a, b) => a.uin.localeCompare(b.uin));
}

async function probeLoginInfo(httpUrl, token, timeoutMs = 4500) {
  try {
    const res = await fetch(`${httpUrl.replace(/\/+$/, '')}/get_login_info`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const body = await res.json().catch(() => ({}));
    if (body.status !== 'ok' || body.retcode !== 0) {
      return { ok: false, status: res.status, retcode: body.retcode, wording: body.wording };
    }
    return { ok: true, data: body.data };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

export async function discoverSnowLumaConnection(snowlumaCfg = {}, { timeoutMs = 4500 } = {}) {
  const defaultHttp = String(snowlumaCfg.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const defaultWs = String(snowlumaCfg.wsUrl || 'ws://127.0.0.1:3001').replace(/\/+$/, '');
  const explicitHttpToken = String(process.env.SNOWLUMA_HTTP_TOKEN || snowlumaCfg.httpToken || '');
  const explicitWsToken = String(process.env.SNOWLUMA_WS_TOKEN || snowlumaCfg.wsToken || '');

  const candidates = [];
  const wsMap = new Map();
  const seen = new Set();
  const addCandidate = (url, token, source, uin = '') => {
    const key = `${url}|${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ url, token, source, uin });
  };

  if (explicitHttpToken) {
    addCandidate(defaultHttp, explicitHttpToken, 'explicit');
  }

  if (snowlumaCfg.autoDiscover !== false && snowlumaCfg.homeDir) {
    for (const acc of readOneBotAccountConfigs(snowlumaCfg.homeDir)) {
      if (acc.http) addCandidate(acc.http.url, acc.http.token, `onebot_${acc.uin}.json`, acc.uin);
      if (acc.ws) wsMap.set(acc.uin, acc.ws);
    }
  }

  if (candidates.length === 0) {
    addCandidate(defaultHttp, '', 'unauthenticated');
  }

  const tried = [];
  for (const c of candidates) {
    const r = await probeLoginInfo(c.url, c.token, timeoutMs);
    tried.push({ source: c.source, url: c.url, ok: r.ok, status: r.status, error: r.error || r.wording });
    if (r.ok) {
      const uin = c.uin || String(r.data?.user_id ?? '');
      const wsInfo = wsMap.get(uin) ?? null;
      return {
        ok: true,
        source: c.source,
        self: r.data,
        httpUrl: c.url,
        httpToken: c.token,
        wsUrl: wsInfo?.url || defaultWs,
        wsToken: explicitWsToken || wsInfo?.token || c.token,
        tried,
      };
    }
  }

  // Even if offline right now, still return first discovered account config so WS reconnect loop can try cleanly
  const firstAcc = snowlumaCfg.homeDir ? readOneBotAccountConfigs(snowlumaCfg.homeDir)[0] : null;
  return {
    ok: false,
    httpUrl: firstAcc?.http?.url || defaultHttp,
    httpToken: explicitHttpToken || firstAcc?.http?.token || '',
    wsUrl: firstAcc?.ws?.url || defaultWs,
    wsToken: explicitWsToken || firstAcc?.ws?.token || '',
    tried,
    error: `Unable to reach SnowLuma OneBot HTTP API (${defaultHttp}). Is SnowLuma running and logged in?`,
  };
}
