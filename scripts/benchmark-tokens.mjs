#!/usr/bin/env node
// Quantitative Token-Efficiency Benchmark:
// Compares legacy DeepSeek Harness qq-bridge v2 (58 tools + 150-line system prompt
// + JSON message payloads + 5-step long-polling LLM wait loops + unbounded chat growth)
// against Antigravity QQ-Agent (5 lean eager tools + stripped custom agent
// + compact line protocol + Hermes frozen hot memory + bounded episode rotation).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { buildDeltaPrompt, buildEpisodeFrame } from '../src/memory/prompt-packer.mjs';
import { estimateTokens } from '../src/memory/tokenizer.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { loadConfig, loadPersonaText } from '../src/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

// Optional legacy preset path override via env for local comparison
const legacyPresetPath = process.env.LEGACY_PRESET_PATH || '';
let legacySystemPromptTokens = 6089;
if (legacyPresetPath && fs.existsSync(legacyPresetPath)) {
  legacySystemPromptTokens = estimateTokens(fs.readFileSync(legacyPresetPath, 'utf8'));
}
// From qq-bridge/src/mcp-snowluma-safe.js line 382 empirical measurement:
// "58 个工具 / 45.5 KB schema（≈14k token/次）"
const legacyToolSchemaTokens = 14000;

// Measure actual new Antigravity QQ-Agent footprint
const cfg = loadConfig(path.join(PROJECT_ROOT, 'config.json'));
const mem = new CognitiveMemoryEngine(':memory:');
const mcp = createQqHubMcpServer({ config: cfg, memoryEngine: mem });
const newToolSchemaTokens = mcp.schemaTokensEst;
const responderMd = fs.readFileSync(path.join(PROJECT_ROOT, 'plugin', 'agents', 'qq-responder.md'), 'utf8');
const newAgentPromptTokens = estimateTokens(responderMd);
const personaText = loadPersonaText(path.join(PROJECT_ROOT, 'persona.md'));

const chatKey = 'group:123456789';
mem.setCoreBlock(chatKey, 'group_core', '本群平时聊编程、二次元、美食。周五常约火锅，群风偏轻松互怼。');
mem.upsertMemberCard(chatKey, '10001', { displayName: '小明', cardText: '爱吃重庆重辣火锅；最近从Python转学Rust；在赶毕设' });
mem.upsertMemberCard(chatKey, '10002', { displayName: '阿杰', cardText: '主力写TypeScript；养了一只布偶猫叫团子；夜猫子' });
mem.upsertFact({ scope: chatKey, entityId: 'user:10001', kind: 'preference', content: '小明最喜欢吃重庆老火锅，不能接受微辣', salience: 0.85 });
mem.upsertFact({ scope: chatKey, entityId: 'user:10002', kind: 'fact', content: '阿杰的布偶猫团子上周刚做完体检，体重12斤', salience: 0.75 });

const sampleChat = [
  ['10001', '小明', '兄弟们明晚还去吃火锅不'],
  ['10002', '阿杰', '我行啊，不过我得先回家喂团子'],
  ['10001', '小明', '行，那七点半老地方见？顺便聊聊我那个Rust毕设'],
  ['10003', '老王', '又吃重辣啊我胃受不了哈哈哈'],
  ['10001', '小明', '点鸳鸯锅嘛，清汤给你涮菜'],
  ['10002', '阿杰', '对了 @ME 你觉得鸳鸯锅算不算背叛重庆火锅'],
];

const now = Date.now();
sampleChat.forEach(([uid, name, text], i) => {
  mem.ingestMessage({
    chatKey,
    msgId: String(9000 + i),
    userId: uid,
    senderName: name,
    content: text,
    tsMs: now - (sampleChat.length - i) * 30_000,
  });
});

// Compare 12 group-chat interactions (2 episodes of 6 turns each)
const TURNS = 12;
const MAX_EP_TURNS = 6;

let legacyTotalInputTokens = 0;
let legacyContextHistory = 0;

let agyTotalInputTokens = 0;
let agyTotalUncachedTokens = 0;
let agyEpisodePrefix = 0;

for (let t = 1; t <= TURNS; t += 1) {
  // Legacy DSH qq-bridge v2:
  // Each wake-up typically runs ~4 LLM tool-loop rounds (get_unread -> wait 10s -> send -> wait 300s -> mark_read/set_wake)
  // and keeps growing inside one long session!
  const legacyTurnDelta = 620; // JSON messages + tool args + wait_for_messages results
  const legacyLoopsPerWake = 4;
  for (let loop = 0; loop < legacyLoopsPerWake; loop += 1) {
    legacyTotalInputTokens += legacyToolSchemaTokens + legacySystemPromptTokens + legacyContextHistory + loop * 160;
  }
  legacyContextHistory += legacyTurnDelta;

  // Antigravity QQ-Agent:
  // 1 LLM call per wake (0 wait loops!), bounded episode of 6 turns, delta-only turns 2..6!
  const posInEpisode = ((t - 1) % MAX_EP_TURNS) + 1;
  if (posInEpisode === 1) {
    const recent = mem.getRecentMessages(chatKey, { limit: 14 });
    const frame = buildEpisodeFrame({
      chatKey,
      botSelfId: '100000001',
      personaText,
      groupCore: mem.getCoreBlock(chatKey, 'group_core').content,
      workingNotes: '',
      speakerCards: mem.getActiveSpeakerCards(chatKey, ['10001', '10002']),
      autoRecalls: mem.autoRecallForWindow(chatKey, recent, { nowMs: now }),
      recentMessages: recent,
      triggerSummary: 'Reasons=[at_mention] bundled=2',
      nowMs: now,
    });
    const fullTurn = newToolSchemaTokens + newAgentPromptTokens + frame.tokensEst;
    agyEpisodePrefix = fullTurn;
    agyTotalInputTokens += fullTurn;
    agyTotalUncachedTokens += fullTurn;
  } else {
    const delta = buildDeltaPrompt({
      chatKey,
      deltaMessages: [
        { seq: 100 + t, msgId: String(9100 + t), userId: '10001', senderName: '小明', isSelf: false, content: '那行就这么定了，明天七点半见！', tsMs: now },
      ],
      triggerSummary: 'Reasons=[active_thread_followup] bundled=1',
      nowMs: now,
    });
    const total = agyEpisodePrefix + delta.tokensEst;
    agyTotalInputTokens += total;
    agyTotalUncachedTokens += delta.tokensEst; // Prefix stays byte-identical -> cache hit!
    agyEpisodePrefix = total + 55; // ~55 tokens for assistant tool call + compact ok result
  }
}

const totalSavingsPct = ((1 - agyTotalInputTokens / legacyTotalInputTokens) * 100).toFixed(1);
const uncachedSavingsPct = ((1 - agyTotalUncachedTokens / legacyTotalInputTokens) * 100).toFixed(1);

console.log(JSON.stringify({
  scenario: '12 QQ group interactions (2 bounded episodes of 6 turns)',
  baselineComparison: {
    legacyToolSchemaTokens,
    newToolSchemaTokens,
    toolSchemaReductionPct: Number(((1 - newToolSchemaTokens / legacyToolSchemaTokens) * 100).toFixed(1)),
    legacySystemPromptTokens,
    newAgentPromptTokens,
  },
  twelveTurnSimulation: {
    legacyTotalInputTokens,
    agyTotalInputTokens,
    agyTotalUncachedNewTokens: agyTotalUncachedTokens,
    avgInputTokensPerWakeLegacy: Math.round(legacyTotalInputTokens / TURNS),
    avgInputTokensPerWakeAgy: Math.round(agyTotalInputTokens / TURNS),
    avgUncachedTokensPerWakeAgy: Math.round(agyTotalUncachedTokens / TURNS),
    totalTokenReductionPct: Number(totalSavingsPct),
    effectiveUncachedReductionPct: Number(uncachedSavingsPct),
  },
}, null, 2));

mem.close();
