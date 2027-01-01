import test from 'node:test';
import assert from 'node:assert/strict';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { ntRecordToOneBotEvent } from '../src/qq/native-ntqq/onebot-converter.mjs';
import { derivePersonaSocialProfile } from '../src/qq/persona-profile.mjs';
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

test('derivePersonaSocialProfile detects character name, high/low traits, and explicit overrides', () => {
  const lively = derivePersonaSocialProfile(`
    角色人设｜示例角色
    姓名：小晴
    性格：敏感、黏人、心思细腻、喜欢撒娇
    占有欲：不喜欢你长时间忽略她，看到你和别人聊得开心会忍不住吃醋
    情绪特点：开心时话很多，喜欢叽叽喳喳地分享事情
  `);
  assert.equal(lively.level, 'high');
  assert.deepEqual(lively.extractedNames, ['小晴']);
  assert.equal(lively.activeReplyProbability >= 0.8, true);
  assert.equal(lively.ambientReplyProbability >= 0.3, true);
  assert.equal(lively.proactiveRecommended, true);

  const aloof = derivePersonaSocialProfile(`
    姓名：零
    性格：高冷、寡言、惜字如金、冷淡疏离、不爱说话
  `);
  assert.equal(aloof.level, 'low');
  assert.deepEqual(aloof.extractedNames, ['零']);
  assert.equal(aloof.ambientReplyProbability <= 0.1, true);
  assert.equal(aloof.proactiveRecommended, false);

  const explicit = derivePersonaSocialProfile(`<!-- social: engagement=high activeProb=0.92 ambientProb=0.5 proactiveIdleMin=25 -->\n姓名：阿乐`);
  assert.equal(explicit.hasExplicitOverride, true);
  assert.equal(explicit.activeReplyProbability, 0.92);
  assert.equal(explicit.ambientReplyProbability, 0.5);
  assert.equal(explicit.proactiveIdleMinutes, 25);
});

test('SocialRouter supports auto-extracted persona names, peer chatter chime-in, visible throttling, and proactive check-ins', async () => {
  const profile = derivePersonaSocialProfile('姓名：小晴\n性格：黏人、话很多、占有欲强、喜欢撒娇分享');
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: [] },
    botNames: [],
    social: {
      personaDrivenEngagement: true,
      debounceNormalMs: 10,
      proactiveEnabled: true,
      proactiveIdleMinutes: 30,
      proactiveCooldownMinutes: 60,
      proactiveMaxPerDay: 3,
      proactiveQuietHours: [1, 8],
      rateLimit: { maxWakesPerHour: 2, minWakeIntervalMs: 5 },
    },
  });

  const mem = new CognitiveMemoryEngine(':memory:');
  const wakes = [];
  const throttled = [];
  let fakeNow = new Date('2026-12-21T15:00:00+08:00').getTime();
  const router = new SocialRouter({
    config: cfg,
    memoryEngine: mem,
    personaProfile: profile,
    rng: () => 0.45, // > 0.38 ambient, < 0.38*1.8=0.684 chatter boost!
    now: () => fakeNow,
    onWake: async (chatKey, ctx) => { wakes.push({ chatKey, ctx }); },
    onThrottled: (chatKey, info) => { throttled.push({ chatKey, info }); },
  });

  // 1. Auto-extracted persona name "小晴" wakes even with empty config.botNames!
  const byName = router.evaluateTrigger({
    chatKey: 'group:200000001',
    userId: '100000002',
    content: '小晴在干嘛呢',
    atSelf: false,
    isSelf: false,
  });
  assert.equal(byName.shouldWake, true);
  assert.equal(byName.reason, 'name:小晴');

  // 2. Peer chatter chime-in after 3 consecutive non-bot messages
  for (let i = 0; i < 2; i += 1) {
    router.handleIncomingMessage({
      chatKey: 'group:200000001',
      userId: '101',
      content: '今晚吃拉面',
      atSelf: false,
      isSelf: false,
    });
  }
  const third = router.handleIncomingMessage({
    chatKey: 'group:200000001',
    userId: '102',
    content: '我也觉得行',
    atSelf: false,
    isSelf: false,
  });
  assert.equal(third.accepted, true);
  assert.equal(third.reason, 'peer_chatter_chimein');

  // 3. Proactive check-in after 40 minutes idle during daytime (15:40), then no double-text while awaiting reply
  router.stopAll();
  router._getState('group:200000001').pendingBuffer = [];
  router._getState('group:200000001').pendingReasons.clear();
  fakeNow += 40 * 60_000;
  const pro1 = await router.checkProactiveChats(fakeNow);
  assert.deepEqual(pro1, ['group:200000001']);
  assert.equal(wakes[wakes.length - 1].ctx.reasons[0], 'proactive_checkin');

  // Calling again 2 hours later without human reply must NOT spam
  fakeNow += 120 * 60_000;
  const pro2 = await router.checkProactiveChats(fakeNow);
  assert.deepEqual(pro2, []);

  // Quiet hours (03:00 AM) must never proactively message
  router._getState('group:200000001').awaitingProactiveReply = false;
  router._getState('group:200000001').lastPeerMsgMs = new Date('2026-12-22T01:30:00+08:00').getTime();
  const proQuiet = await router.checkProactiveChats(new Date('2026-12-22T03:00:00+08:00').getTime());
  assert.deepEqual(proQuiet, []);

  // 4. Throttled wakes emit onThrottled visibly instead of silently dropping
  router.wakeTimestamps = [fakeNow - 1000, fakeNow - 500];
  router._getState('group:200000001').pendingBuffer = [{ content: 'ambient test' }];
  router._getState('group:200000001').pendingReasons = new Set(['ambient']);
  await router._flushWake('group:200000001');
  assert.equal(throttled.length, 1);
  assert.equal(throttled[0].info.reason, 'hourly_wake_limit');

  router.stopAll();
  mem.close();
});

test('SocialRouter suppresses group directed_at_other without false positives on bot mentions, replies, or @all', () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: ['100000001'] },
    botNames: ['小晴'],
    social: {
      personaDrivenEngagement: false,
      activeWindowMs: 300_000,
      activeReplyProbability: 1.0,
      ambientReplyProbability: 1.0,
      triggers: { question: true },
    },
  });

  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    mem.ingestMessage({ chatKey: 'group:200000001', msgId: 'msg-peer-1', userId: '202', senderName: 'PeerUser', isSelf: false, content: '晚上打游戏吗' });
    mem.ingestMessage({ chatKey: 'group:200000001', msgId: 'msg-bot-1', userId: '999', senderName: '小晴', isSelf: true, content: '我也想玩' });

    const router = new SocialRouter({
      config: cfg,
      memoryEngine: mem,
      rng: () => 0.05,
      onWake: async () => {},
    });
    router.markBotReplied('group:200000001');

    // 1. @other with question mark -> suppressed as directed_at_other
    const atOther = router.evaluateTrigger({
      chatKey: 'group:200000001',
      userId: '101',
      content: '@u202 你今晚几点上线？',
      atSelf: false,
      atUserIds: ['202'],
      isSelf: false,
    });
    assert.equal(atOther.shouldWake, false);
    assert.equal(atOther.reason, 'directed_at_other');

    // 2. Reply to another member (via handleIncomingMessage DB lookup) -> suppressed as directed_at_other
    const replyOther = router.handleIncomingMessage({
      chatKey: 'group:200000001',
      userId: '101',
      replyToMsgId: 'msg-peer-1',
      content: '八点半准时来？',
      atSelf: false,
      isSelf: false,
    });
    assert.equal(replyOther.accepted, false);
    assert.equal(replyOther.reason, 'directed_at_other');

    // 3. @other + @Bot -> wakes normally (at_mention)
    const atBoth = router.evaluateTrigger({
      chatKey: 'group:200000001',
      userId: '101',
      content: '@u202 @ME 一起吃火锅吗？',
      atSelf: true,
      atUserIds: ['202', '999'],
      isSelf: false,
    });
    assert.equal(atBoth.shouldWake, true);
    assert.equal(atBoth.reason, 'at_mention');

    // 4. @other + Bot name in text -> wakes normally (name:小晴)
    const atOtherWithName = router.evaluateTrigger({
      chatKey: 'group:200000001',
      userId: '101',
      content: '@u202 你叫小晴也一起来',
      atSelf: false,
      atUserIds: ['202'],
      isSelf: false,
    });
    assert.equal(atOtherWithName.shouldWake, true);
    assert.equal(atOtherWithName.reason, 'name:小晴');

    // 5. Reply to bot's own message -> wakes normally (reply_to_bot)
    const replyBot = router.handleIncomingMessage({
      chatKey: 'group:200000001',
      userId: '101',
      replyToMsgId: 'msg-bot-1',
      content: '好呀带你',
      atSelf: false,
      isSelf: false,
    });
    assert.equal(replyBot.accepted, true);
    assert.equal(replyBot.reason, 'reply_to_bot');

    // 6. @all -> not treated as directed_at_other, wakes normally
    const atAll = router.evaluateTrigger({
      chatKey: 'group:200000001',
      userId: '101',
      content: '今晚聚餐谁来？',
      atSelf: false,
      atUserIds: ['all'],
      isSelf: false,
    });
    assert.equal(atAll.shouldWake, true);
    assert.notEqual(atAll.reason, 'directed_at_other');

    // 7. Uncached NTQQ @other falls back to uid:<ntUid> or unknown instead of empty qq
    const obEvt = ntRecordToOneBotEvent({
      chatType: 2,
      peerUid: '200000001',
      senderUin: '101',
      msgId: '7777777777777777777',
      msgSeq: '10',
      msgTime: Math.floor(Date.now() / 1000),
      elements: [
        { elementType: 1, textElement: { atType: 2, atUid: '0', atNtUid: 'u_uncached_xyz', content: '@阿明' } },
        { elementType: 1, textElement: { atType: 0, content: ' 明天去吗？' } },
      ],
    }, { selfUin: '999' });
    assert.equal(obEvt.message[0].type, 'at');
    assert.equal(obEvt.message[0].data.qq, 'uid:u_uncached_xyz');

    router.stopAll();
  } finally {
    mem.close();
  }
});

test('SocialRouter _computeBaseDebounceMs adapts for private DM, short messages, normal messages, and unfinished utterances', () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    social: {
      debounceNormalMs: 1400,
      debouncePrivateMs: null,
      debounceShortMs: null,
      debounceUnfinishedMs: 5500,
    },
  });
  const router = new SocialRouter({ config: cfg, memoryEngine: null, onWake: async () => {} });

  assert.equal(router._computeBaseDebounceMs({ chatKey: 'private:100000001', content: '在干嘛呢' }), 3010);
  assert.equal(router._computeBaseDebounceMs({ chatKey: 'group:200000001', content: '@ME 刚到家' }), 2870);
  assert.equal(router._computeBaseDebounceMs({ chatKey: 'group:200000001', content: '好的！' }), 1400);
  assert.equal(router._computeBaseDebounceMs({ chatKey: 'group:200000001', content: '明天中午一起去吃拉面吧' }), 1400);
  assert.equal(router._computeBaseDebounceMs({ chatKey: 'group:200000001', content: '等一下' }), 5500);
});

test('Gateway _handleWake uses distinct proactive_checkin prompts for private DM vs group chat', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: ['100000001'] },
    control: { token: 'proactive_prompt_test_token_1234' },
    _meta: { configPath: '', projectRoot: '', dbPath: ':memory:', dataDir: '', personaPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const captured = [];
  const fakeRuntime = {
    async runChatTurn({ chatKey, triggerSummary }) {
      captured.push({ chatKey, triggerSummary });
      return { ok: true, reusedEpisode: false, turnIndex: 1, frameTokensEst: 100 };
    },
  };
  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, runtimeAdapter: fakeRuntime, logger: () => {} });
  try {
    await gw._handleWake('private:100000001', { reasons: ['proactive_checkin'], batch: [], wakeMs: Date.now() });
    await gw._handleWake('group:200000001', { reasons: ['proactive_checkin'], batch: [], wakeMs: Date.now() });

    const dmPrompt = captured.find((c) => c.chatKey === 'private:100000001')?.triggerSummary || '';
    const grpPrompt = captured.find((c) => c.chatKey === 'group:200000001')?.triggerSummary || '';
    assert.match(dmPrompt, /私聊安静了一会儿/);
    assert.doesNotMatch(dmPrompt, /群里安静了一会儿/);
    assert.match(grpPrompt, /群里安静了一会儿/);
    for (const prompt of [dmPrompt, grpPrompt]) {
      assert.ok(prompt.startsWith('Reasons=[proactive_checkin]'));
      assert.match(prompt, /SKIP.*优先一句纯文字，小黄脸最多一个/);
    }
    await gw._handleWake('group:200000001', { reasons: ['at_mention'], batch: [], wakeMs: Date.now() });
    assert.doesNotMatch(captured.at(-1).triggerSummary, /小黄脸最多一个/);
  } finally {
    gw.router.stopAll();
    mem.close();
  }
});
