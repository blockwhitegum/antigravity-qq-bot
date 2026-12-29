import test from 'node:test';
import assert from 'node:assert/strict';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { SocialRouter } from '../src/qq/social-router.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { packChatTurn, resolveChatFrame } from '../src/memory/chat-context.mjs';

const userId = '100000001';
const chatKey = 'group:200000001';
const other = 'group:200000002';
const dm = 'private:' + userId;
const base = deepMerge(DEFAULT_CONFIG, {
  ownerQQ: userId, allow: { groups: ['200000001', '200000002'], private: [userId] },
  social: { ambientReplyProbability: 1, activeReplyProbability: 1,
    triggers: { question: true }, rateLimit: { maxWakesPerHour: 12 } },
});

function fixture(t, config = base, opts = {}) {
  let now = Date.now();
  const router = new SocialRouter({ config, rng: () => 0, now: () => now, onWake: async () => {}, ...opts });
  t.after(() => router.stopAll());
  const msg = { chatKey, userId, content: '好巧呀' };
  return { router, msg, evaluate: (patch = {}) => router.evaluateTrigger({ ...msg, ...patch }),
    advance: (ms) => { now += ms; }, at: now };
}

test('Soft group limits reserve room for direct conversation without exempting the owner from hard limits', (t) => {
  const { router, evaluate, at } = fixture(t);
  router.wakeTimestamps = Array(9).fill(at);
  assert.equal(evaluate().reason, 'ambient_budget_reserved');
  assert.equal(evaluate({ atSelf: true }).reason, 'at_mention');
  assert.equal(evaluate({ chatKey: dm }).reason, 'private_message');
  assert.equal(evaluate({ content: '怎么回事？' }).reason, 'direct_question');
  router.markBotReplied(chatKey);
  assert.equal(evaluate().reason, 'active_thread_followup');
  router.wakeTimestamps = Array(22).fill(at);
  assert.equal(router._canWakeNow(dm, at, { isExplicitDirect: true }).reason, 'hourly_wake_limit');
  assert.equal(router.snapshot().wakeBudget.direct.remaining, 0);
});

test('A spontaneous interjection cools down only that group, leaving ongoing conversation intact', async (t) => {
  const { router, msg, evaluate, advance } = fixture(t);
  assert.equal(router.handleIncomingMessage(msg).reason, 'ambient');
  await router._flushWake(chatKey);
  assert.equal(evaluate().reason, 'chatter_cooldown');
  assert.equal(evaluate({ chatKey: other }).reason, 'ambient');
  assert.equal(evaluate({ chatKey: dm }).shouldWake, true);
  assert.equal(evaluate({ atSelf: true }).shouldWake, true);
  assert.equal(router.evaluateTrigger(msg, { replyTargetIsSelf: true }).shouldWake, true);
  advance(44999);
  assert.equal(evaluate().shouldWake, false);
  advance(1);
  assert.equal(evaluate().reason, 'ambient');
  router.markBotReplied(chatKey);
  assert.equal(evaluate().reason, 'active_thread_followup');
});

test('An explicit zero is respected unless the user supplied a persona override', (t) => {
  const cfg = deepMerge(base, { social: { ambientReplyProbability: 0, activeReplyProbability: 0 } });
  const profile = { ambientReplyProbability: 1, activeReplyProbability: 1, activeWindowMs: 300000 };
  const { router, evaluate } = fixture(t, cfg, { personaProfile: profile });
  assert.equal(evaluate().shouldWake, false);
  router.markBotReplied(chatKey);
  assert.equal(evaluate().shouldWake, false);
  assert.equal(evaluate({ atSelf: true }).shouldWake, true);
  router.setPersonaProfile({ ...profile, hasExplicitOverride: true });
  assert.equal(evaluate().reason, 'active_thread_followup');
});

test('A previous burst cannot boost chatter after a long gap or consume the next direct wake', async (t) => {
  const { router, msg, advance } = fixture(t);
  const state = router._getState(chatKey);
  state.consecutivePeerMsgs = 9;
  state.lastPeerMsgMs = Date.now();
  advance(190000);
  assert.equal(router.handleIncomingMessage(msg).reason, 'ambient');
  assert.equal(state.consecutivePeerMsgs, 1);
  router.handleIncomingMessage({ ...msg, atSelf: true });
  await router._flushWake(chatKey);
  assert.equal(state.lastChimeInMs, 0);
});

test('Slang accepts explicit aliases and number chains without matching IDs or splitting ordinary words', (t) => {
  const mem = new CognitiveMemoryEngine(':memory:');
  t.after(() => mem.close());
  mem.upsertSlang(chatKey, '纸飞机/纸鸢、KITE', '放飞');
  mem.upsertSlang(chatKey, '222接333', '数字接龙');
  mem.upsertSlang(chatKey, '棋逢对手', '棋局');
  const hit = (s) => mem.matchSlangInText(chatKey, s).map((r) => r.meaning);
  for (const s of ['纸飞机', '放纸鸢', '这个ＫＩＴＥ', 'kite！']) assert.deepEqual(hit(s), ['放飞']);
  for (const s of ['222', '333', '收到２２２']) assert.deepEqual(hit(s), ['数字接龙']);
  for (const s of ['12225', 'A333_B', 'kites', '棋逢', '手']) assert.deepEqual(hit(s), []);
  assert.deepEqual(mem.matchSlangInText(other, '纸鸢'), []);
});

test('Only human usage triggers a slang hint. Changed hints reappear once with their original scope', (t) => {
  const mem = new CognitiveMemoryEngine(':memory:');
  t.after(() => mem.close());
  const add = (key, text, isSelf = false) => mem.ingestMessage({ chatKey: key, userId, content: text, isSelf });
  add(chatKey, '在呢');
  const put = (usageHint) => mem.upsertSlang(chatKey, '纸鸢/纸飞机', '放飞', { usageHint });
  put('接下一句');
  const pack = (cursor) => packChatTurn(mem, base, resolveChatFrame(mem, base, { chatKey: dm }), {
    cursor, recentMessages: mem.getRecentMessages(dm),
  });
  add(dm, '纸飞机', true);
  const initial = pack();
  assert.doesNotMatch(initial.text, /接下一句/);
  add(dm, '纸飞机');
  const delta = pack(initial);
  assert.match(delta.text, /\[group:200000001\] 纸鸢\/纸飞机: 放飞（接法 接下一句）/);
  add(dm, '纸鸢');
  const next = pack(delta);
  assert.doesNotMatch(next.text, /接下一句/);
  put('换个接法');
  add(dm, '纸飞机');
  assert.match(pack(next).text, /换个接法/);
});
