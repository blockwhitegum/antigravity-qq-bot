#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadOrCreateControlToken } from '../config.mjs';
import { CognitiveMemoryEngine } from '../memory/engine.mjs';
import { runHeuristicConsolidation } from '../memory/consolidator.mjs';
import { discoverSnowLumaConnection } from '../qq/snowluma-discovery.mjs';
import { QqBotGateway } from './index.mjs';

export async function probeExistingGateway(host, port, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const res = await fetchImpl(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.service === 'antigravity-qq-gateway' ? data : null;
  } catch {
    return null;
  }
}

export async function coordinateGatewayStartup({
  config,
  isSidecar = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  loadTokenImpl = loadOrCreateControlToken,
} = {}) {
  const ctrlHost = config?.control?.host || '127.0.0.1';
  const ctrlPort = Number(config?.control?.port ?? 3190);
  if (ctrlPort <= 0) {
    return { action: 'proceed' };
  }

  const existing = await probeExistingGateway(ctrlHost, ctrlPort, { fetchImpl });
  if (!existing) {
    return { action: 'proceed' };
  }

  if (isSidecar && !existing.sidecar) {
    const tok = loadTokenImpl(config);
    try {
      await fetchImpl(`http://${ctrlHost}:${ctrlPort}/api/shutdown`, {
        method: 'POST',
        headers: { 'x-qq-control-token': tok },
        signal: AbortSignal.timeout(2000),
      });
    } catch {}
    for (let i = 0; i < 15; i += 1) {
      await sleepImpl(200);
      if (!(await probeExistingGateway(ctrlHost, ctrlPort, { fetchImpl }))) {
        return { action: 'proceed', tookOverFromPid: existing.pid || null };
      }
    }
  }

  const stillAlive = await probeExistingGateway(ctrlHost, ctrlPort, { fetchImpl });
  if (!stillAlive) {
    return { action: 'proceed' };
  }
  return isSidecar
    ? { action: 'passive_wait', existing: stillAlive }
    : { action: 'already_running', existing: stillAlive };
}

async function main() {
  const [, , cmd = 'start', ...rest] = process.argv;

  if (cmd === 'start') {
    const preCfg = loadConfig();
    const ctrlHost = preCfg.control?.host || '127.0.0.1';
    const ctrlPort = Number(preCfg.control?.port ?? 3190);
    const coord = await coordinateGatewayStartup({ config: preCfg });

    if (coord.action === 'already_running') {
      console.error(`[qq-gateway] Already running on http://${ctrlHost}:${ctrlPort} (pid=${coord.existing?.pid || 'unknown'}).`);
      process.exit(0);
    }

    if (coord.action === 'passive_wait') {
      const stopWait = () => process.exit(0);
      process.once('SIGINT', stopWait);
      process.once('SIGTERM', stopWait);
      while (await probeExistingGateway(ctrlHost, ctrlPort)) {
        await new Promise((r) => setTimeout(r, 5000));
      }
      process.off('SIGINT', stopWait);
      process.off('SIGTERM', stopWait);
    }

    const gw = new QqBotGateway();
    const shutdown = async () => {
      await gw.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await gw.start();
    return;
  }

  const cfg = loadConfig();

  if (cmd === 'status') {
    const mem = new CognitiveMemoryEngine(cfg._meta.dbPath, { budgets: cfg.memory.coreBudgets });
    const sl = await discoverSnowLumaConnection(cfg.snowluma, { timeoutMs: 3000 });
    const chatKey = rest[0] || (cfg.allow.groups[0] ? `group:${cfg.allow.groups[0]}` : null);
    console.log(JSON.stringify({
      configPath: cfg._meta.configPath,
      dbPath: cfg._meta.dbPath,
      personaPath: cfg._meta.personaPath,
      runtimeMode: cfg.runtime.mode,
      snowluma: { ok: sl.ok, httpUrl: sl.httpUrl, wsUrl: sl.wsUrl, self: sl.self || null, error: sl.error || null },
      memory: mem.getStats(chatKey),
    }, null, 2));
    mem.close();
    return;
  }

  if (cmd === 'recall') {
    const chatKey = rest[0] || (cfg.allow.groups[0] ? `group:${cfg.allow.groups[0]}` : 'group:123456789');
    const query = rest.slice(1).join(' ');
    const mem = new CognitiveMemoryEngine(cfg._meta.dbPath, { budgets: cfg.memory.coreBudgets });
    console.log(JSON.stringify(mem.recall({ chatKey, query, includeRawMessages: true, limit: 8 }), null, 2));
    mem.close();
    return;
  }

  if (cmd === 'consolidate') {
    const chatKey = rest[0] || (cfg.allow.groups[0] ? `group:${cfg.allow.groups[0]}` : 'group:123456789');
    const mem = new CognitiveMemoryEngine(cfg._meta.dbPath, { budgets: cfg.memory.coreBudgets });
    const res = runHeuristicConsolidation(mem, chatKey);
    console.log(JSON.stringify(res, null, 2));
    mem.close();
    return;
  }

  console.error('Usage: node src/gateway/cli.mjs <start|status|recall|consolidate>');
  process.exit(1);
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err?.stack || err);
    process.exit(1);
  });
}
