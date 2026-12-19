import test from 'node:test';
import assert from 'node:assert/strict';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { SocialRouter } from '../src/qq/social-router.mjs';

test('SocialRouter enforces fail-closed whitelist and bundles burst messages into one wake', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '200000001',
    allow: { groups: ['123456789'], private: [] },
    allowAllWhenEmpty: false,
    botNames: ['小鲸'],
    social: {
      debounceNormalMs: 35,
      debounceUnfinishedMs: 90,
      debounceMaxWaitMs: 200,
      rateLimit: { maxWakesPerHour: 10, minWakeIntervalMs: 10 },
    },
  });

  const mem = new CognitiveMemoryEngine(':memory:');
  const wakes = [];
  const router = new SocialRouter({
    config: cfg,
    memoryEngine: mem,
    onWake: async (chatKey, ctx) => { wakes.push({ chatKey, ctx }); },
  });

  // Non-whitelisted group must be ignored
  const blocked = router.handleIncomingMessage({
    chatKey: 'group:999999',
    userId: '101',
    senderName: '路人',
    content: '@ME 你好',
    atSelf: true,
    isSelf: false,
  });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.reason, 'not_whitelisted');

  // Unfinished utterance extends debounce; follow-up message gets bundled into ONE wake!
  const r1 = router.handleIncomingMessage({
    chatKey: 'group:123456789',
    seq: 1,
    userId: '101',
    senderName: '小明',
    content: '@ME 等一下',
    atSelf: true,
    isSelf: false,
  });
  assert.equal(r1.accepted, true);
  assert.equal(r1.debounceMs >= 80, true);

  await new Promise((r) => setTimeout(r, 25));
  const r2 = router.handleIncomingMessage({
    chatKey: 'group:123456789',
    seq: 2,
    userId: '101',
    senderName: '小明',
    content: '明天到底几点吃火锅？',
    atSelf: false,
    isSelf: false,
  });
  assert.equal(r2.accepted, true);
  assert.equal(r2.bufferedCount, 2);

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].ctx.batch.length, 2);
  assert.equal(wakes[0].ctx.reasons.includes('at_mention'), true);

  router.stopAll();
  mem.close();
});

test('SocialRouter respects quiet sleep hint and active thread follow-up window', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['123456789'], private: [] },
    allowAllWhenEmpty: false,
    botNames: ['小鲸'],
    social: {
      debounceNormalMs: 15,
      activeWindowMs: 60_000,
      activeReplyProbability: 1.0,
      rateLimit: { maxWakesPerHour: 10, minWakeIntervalMs: 5 },
    },
  });

  const mem = new CognitiveMemoryEngine(':memory:');
  const wakes = [];
  const router = new SocialRouter({
    config: cfg,
    memoryEngine: mem,
    rng: () => 0.1,
    onWake: async (chatKey, ctx) => { wakes.push({ chatKey, ctx }); },
  });

  // Set quiet mode -> name mention is suppressed, explicit @ still wakes
  router.setSleepHint('group:123456789', { mode: 'quiet', muteMinutes: 10 });
  const quietDec = router.evaluateTrigger({
    chatKey: 'group:123456789',
    userId: '101',
    content: '小鲸在吗',
    atSelf: false,
    isSelf: false,
  });
  assert.equal(quietDec.shouldWake, false);

  // Back to normal + bot just replied -> active thread follow-up wakes cleanly
  router.setSleepHint('group:123456789', { mode: 'normal', muteMinutes: 0 });
  router._getState('group:123456789').muteUntilMs = 0;
  router.markBotReplied('group:123456789');
  const activeDec = router.evaluateTrigger({
    chatKey: 'group:123456789',
    userId: '101',
    content: '我也觉得不错',
    atSelf: false,
    isSelf: false,
  });
  assert.equal(activeDec.shouldWake, true);
  assert.equal(activeDec.reason, 'active_thread_followup');

  router.stopAll();
  mem.close();
});
