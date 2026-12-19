#!/usr/bin/env node
import { loadConfig } from '../config.mjs';
import { CognitiveMemoryEngine } from '../memory/engine.mjs';
import { runHeuristicConsolidation } from '../memory/consolidator.mjs';
import { discoverSnowLumaConnection } from '../qq/snowluma-discovery.mjs';
import { QqBotGateway } from './index.mjs';

const [, , cmd = 'start', ...rest] = process.argv;

async function main() {
  if (cmd === 'start') {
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

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
