import test from 'node:test';
import assert from 'node:assert/strict';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { runHeuristicConsolidation } from '../src/memory/consolidator.mjs';
import { buildEpisodeFrame, buildDeltaPrompt } from '../src/memory/prompt-packer.mjs';

test('CJK FTS5 + Hybrid Cognitive Recall matches Chinese queries accurately', () => {
  const mem = new CognitiveMemoryEngine(':memory:');
  const chat = 'group:123456789';

  mem.ingestMessage({ chatKey: chat, msgId: '1', userId: '101', senderName: '小明', content: '明天晚上一起去吃重庆重辣老火锅吧' });
  mem.ingestMessage({ chatKey: chat, msgId: '2', userId: '102', senderName: '阿杰', content: '我得先回家给布偶猫团子铲屎' });

  mem.upsertFact({ scope: chat, entityId: 'user:101', kind: 'preference', content: '小明最爱吃重庆重辣老火锅', salience: 0.85 });
  mem.upsertFact({ scope: chat, entityId: 'user:102', kind: 'fact', content: '阿杰养了一只布偶猫叫团子', salience: 0.8 });

  const hotpot = mem.recall({ chatKey: chat, query: '火锅', includeRawMessages: true });
  assert.equal(hotpot.facts.length >= 1, true);
  assert.match(hotpot.facts[0].content, /火锅/);
  assert.equal(hotpot.rawMessages.length, 1);
  assert.match(hotpot.rawMessages[0].content, /重庆重辣老火锅/);

  const cat = mem.recall({ chatKey: chat, query: '布偶猫', userId: '102', includeRawMessages: true });
  assert.match(cat.facts[0].content, /团子/);
  assert.equal(cat.rawMessages.length, 1);
  mem.close();
});

test('Mem0 in-place dedup and Graphiti bi-temporal fact superseding', () => {
  const mem = new CognitiveMemoryEngine(':memory:');
  const chat = 'group:123456789';

  const r1 = mem.upsertFact({
    scope: chat,
    entityId: 'user:101',
    kind: 'fact',
    content: '小明最近在学 Python 写后端',
    salience: 0.7,
  });
  assert.equal(r1.action, 'created');

  // Near-duplicate merges in-place instead of bloating
  const dup = mem.upsertFact({
    scope: chat,
    entityId: 'user:101',
    kind: 'fact',
    content: '小明最近在学 Python 写后端服务',
    salience: 0.8,
  });
  assert.equal(dup.action, 'merged_in_place');
  assert.equal(dup.id, r1.id);

  // Bi-temporal supersede: Python -> Rust
  const r2 = mem.upsertFact({
    scope: chat,
    entityId: 'user:101',
    kind: 'fact',
    content: '小明已经放弃 Python，改学 Rust 写系统工具',
    salience: 0.9,
    supersedeId: r1.id,
  });
  assert.equal(r2.action, 'superseded');
  assert.equal(r2.superseded, r1.id);

  // Default recall returns ONLY currently valid fact
  const active = mem.recall({ chatKey: chat, query: '小明学什么语言', userId: '101' });
  assert.equal(active.facts.length, 1);
  assert.equal(active.facts[0].id, r2.id);
  assert.match(active.facts[0].content, /Rust/);

  // Historical recall preserves superseded history with pointer
  const hist = mem.recall({ chatKey: chat, query: 'Python Rust', userId: '101', includeHistorical: true });
  assert.equal(hist.facts.length, 2);
  const old = hist.facts.find((f) => f.id === r1.id);
  assert.equal(old.historical, true);
  assert.equal(old.supersededBy, r2.id);
  mem.close();
});

test('Hermes hard character caps and selective active-speaker card injection', () => {
  const mem = new CognitiveMemoryEngine(':memory:', {
    budgets: { groupCoreChars: 60, speakerCardChars: 40, speakerCardsTotalChars: 120 },
  });
  const chat = 'group:123456789';

  const overflow = mem.setCoreBlock(
    chat,
    'group_core',
    '这是一段非常非常长的群核心记忆，故意超过六十个字符上限以测试赫尔墨斯风格的硬上限保护机制是否生效，继续补充更多内容确保总长度绝对超过六十个字符。'
  );
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'BUDGET_EXCEEDED');

  const ok = mem.setCoreBlock(chat, 'group_core', '周五常约火锅，群风轻松。');
  assert.equal(ok.ok, true);

  // Profile 4 members, but only 2 are speaking in the active window
  mem.upsertMemberCard(chat, '1', { displayName: '甲', cardText: '爱吃辣火锅' });
  mem.upsertMemberCard(chat, '2', { displayName: '乙', cardText: '养布偶猫' });
  mem.upsertMemberCard(chat, '3', { displayName: '丙', cardText: '写Rust' });
  mem.upsertMemberCard(chat, '4', { displayName: '丁', cardText: '打羽毛球' });

  const activeCards = mem.getActiveSpeakerCards(chat, ['1', '3']);
  assert.deepEqual(activeCards.map((c) => c.userId).sort(), ['1', '3']);

  // Verify delta prompt is dramatically smaller than initial frozen frame
  const msgs = [
    { seq: 1, msgId: '10', userId: '1', senderName: '甲', isSelf: false, content: '明天吃啥', tsMs: Date.now() },
  ];
  const frame = buildEpisodeFrame({
    chatKey: chat,
    personaText: '短句聊天，不做客服。',
    groupCore: ok.content,
    speakerCards: activeCards,
    recentMessages: msgs,
    triggerSummary: 'at_mention',
  });
  const delta = buildDeltaPrompt({
    chatKey: chat,
    deltaMessages: [{ seq: 2, msgId: '11', userId: '3', senderName: '丙', isSelf: false, content: '吃火锅呗', tsMs: Date.now() }],
    triggerSummary: 'active_thread',
  });
  assert.equal(delta.tokensEst < frame.tokensEst * 0.35, true);
  mem.close();
});

test('Zero-token heuristic sleep-time consolidation extracts facts and advances watermark', () => {
  const mem = new CognitiveMemoryEngine(':memory:');
  const chat = 'group:123456789';

  mem.ingestMessage({ chatKey: chat, msgId: '1', userId: '101', senderName: '小明', content: '我最喜欢吃重庆牛油火锅！' });
  mem.ingestMessage({ chatKey: chat, msgId: '2', userId: '101', senderName: '小明', content: '我最近在学 Rust 异步编程。' });
  mem.ingestMessage({ chatKey: chat, msgId: '3', userId: '102', senderName: '阿杰', content: '我不喜欢香菜，千万别放。' });
  mem.ingestMessage({ chatKey: chat, msgId: '4', userId: '102', senderName: '阿杰', content: '行明天七点见' });

  const res = runHeuristicConsolidation(mem, chat);
  assert.equal(res.ran, true);
  assert.equal(res.processed, 4);
  assert.equal(res.factsAdded >= 3, true);
  assert.equal(res.cardsUpdated >= 2, true);
  assert.equal(mem.getUnconsolidatedMessages(chat).length, 0);

  const recall = mem.recall({ chatKey: chat, query: '香菜', userId: '102' });
  assert.match(recall.facts[0].content, /香菜/);
  mem.close();
});
