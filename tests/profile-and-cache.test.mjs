import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, PROJECT_ROOT, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';
import { renderManagementWebUi } from '../src/gateway/webui.mjs';

function parseFrontmatter(mdText) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(mdText);
  assert.ok(m, 'Markdown file must begin with YAML frontmatter');
  const map = {};
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    map[key] = val;
  }
  return map;
}

test('Custom agent profiles use valid Antigravity model aliases and qq-responder retains search_web', () => {
  const validModels = new Set(['inherit', 'flash', 'pro', 'flash_lite']);

  const responderMd = fs.readFileSync(path.join(PROJECT_ROOT, 'plugin', 'agents', 'qq-responder.md'), 'utf8');
  const consolidatorMd = fs.readFileSync(path.join(PROJECT_ROOT, 'plugin', 'agents', 'qq-consolidator.md'), 'utf8');

  const responderFm = parseFrontmatter(responderMd);
  const consolidatorFm = parseFrontmatter(consolidatorMd);

  assert.equal(validModels.has(responderFm.model), true, `qq-responder model "${responderFm.model}" must be a valid alias`);
  assert.equal(validModels.has(consolidatorFm.model), true, `qq-consolidator model "${consolidatorFm.model}" must be a valid alias`);
  assert.match(responderFm.tools || '', /search_web/, 'qq-responder tools must include search_web');
  assert.equal(consolidatorFm.tools, '[]');
});

test('AntigravityRuntimeAdapter records profile fallback stats, logs warning, and fires onProfileFallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-profile-fb-'));
  const mem = new CognitiveMemoryEngine(path.join(tmpDir, 'memory.db'));
  const fallbackEvents = [];
  const logs = [];

  try {
    const cfg = deepMerge(DEFAULT_CONFIG, {
      runtime: {
        model: 'gemini-helium-low',
        responderProfile: 'qq-responder',
        consolidatorProfile: 'qq-consolidator',
        fallbackWithoutProfile: true,
        archiveRetiredEpisodes: false,
      },
    });

    let calls = 0;
    const execImpl = async (_bin, args) => {
      calls += 1;
      if (args[0] === 'new-conversation' && args.some((a) => a.startsWith('--profile='))) {
        throw new Error('invalid profile model alias');
      }
      if (args[0] === 'new-conversation') {
        return { stdout: JSON.stringify({ conversationId: `11111111-2222-4333-8444-55555555550${calls}` }), stderr: '' };
      }
      if (args[0] === 'get-conversation-metadata') {
        return { stdout: JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const adapter = new AntigravityRuntimeAdapter({
      config: cfg,
      memoryEngine: mem,
      execImpl,
      pollMs: 5,
      initialGraceMs: 0,
      onProfileFallback: (info) => fallbackEvents.push(info),
      logger: (msg) => logs.push(msg),
    });

    const res = await adapter.runChatTurn({
      chatKey: 'group:123456',
      botSelfId: '999',
      personaText: '测试人格',
      recentMessages: [{ seq: 1, userId: '101', senderName: '小明', content: '你好', tsMs: Date.now(), isSelf: false }],
      triggerSummary: 'at_mention',
    });

    assert.equal(res.ok, true);
    assert.equal(res.usedProfile, false);
    assert.equal(adapter.profileStats.fallbackCount, 1);
    assert.equal(adapter.profileStats.lastUsedProfile, false);
    assert.equal(adapter.profileStats.lastRequestedProfile, 'qq-responder');
    assert.match(adapter.profileStats.lastFallbackReason, /invalid profile model alias/);
    assert.equal(fallbackEvents.length, 1);
    assert.equal(fallbackEvents[0].profile, 'qq-responder');
    assert.equal(fallbackEvents[0].conversationId, res.conversationId);
    assert.match(fallbackEvents[0].error, /invalid profile model alias/);
    assert.equal(logs.some((l) => l.includes('[WARN] [PROFILE_FALLBACK]')), true);

    // runConsolidationTurn also exposes usedProfile
    const cons = await adapter.runConsolidationTurn({
      chatKey: 'group:123456',
      prompt: 'Consolidate test',
      tokensEst: 120,
    });
    assert.equal(cons.ok, true);
    assert.equal(cons.usedProfile, false);
    assert.equal(adapter.profileStats.fallbackCount, 2);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DEFAULT_CONFIG.runtime.episodeIdleMs is tightened to 270_000 (4.5m)', () => {
  assert.equal(DEFAULT_CONFIG.runtime.episodeIdleMs, 270_000);
});

test('memory.getStats computes bounded cacheHitRatePct = cached / (uncached + cached) and WebUI script parses cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cache-pct-'));
  const mem = new CognitiveMemoryEngine(path.join(tmpDir, 'memory.db'));

  try {
    mem.recordTelemetry({
      chatKey: 'group:123456',
      kind: 'reply',
      turnIndex: 2,
      model: 'gemini-helium-low',
      promptTokensEst: 2000,
      deltaTokensEst: 2000,
      cachedPrefixTokensEst: 18000,
    });

    const stats = mem.getStats('group:123456');
    assert.equal(stats.telemetry.totalPromptTokensEst, 2000);
    assert.equal(stats.telemetry.totalCachedTokensEst, 18000);
    assert.equal(stats.telemetry.cacheHitRatePct, 90);

    const html = renderManagementWebUi({ defaultChatKey: 'group:123456' });
    assert.match(html, /平均新增输入 Token/);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, 'WebUI must include inline script');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'WebUI inline script must have valid JS syntax');
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
