import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { CognitiveMemoryEngine, normalizeSpeakerId } from '../src/memory/engine.mjs';
import { isChatAllowed, isUserDenied } from '../src/qq/onebot-http.mjs';
import { SocialRouter } from '../src/qq/social-router.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';
import { extractTurnTranscript, inspectTurnSubagentState } from '../src/runtime/transcript-reader.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { ControlApiServer } from '../src/gateway/control-api.mjs';
import { coordinateGatewayStartup } from '../src/gateway/cli.mjs';

function makeTmpDir(prefix = 'qq-tier1-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTestConfig(tmpDir, overrides = {}) {
  const dbPath = path.join(tmpDir, 'memory.db');
  const cfgPath = path.join(tmpDir, 'config.json');
  const personaPath = path.join(tmpDir, 'persona.md');
  fs.writeFileSync(personaPath, '你是一个群聊小助手。', 'utf8');
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: [] },
    deny: { groups: [], private: [], users: [] },
    control: { host: '127.0.0.1', port: 0, token: 'test_token_1234567890' },
    runtime: {
      mode: 'antigravity',
      model: 'gemini-helium-low',
      episodeIdleMs: 270_000,
      maxEpisodeTurns: 6,
      archiveRetiredEpisodes: true,
    },
    memory: { dbPath },
    personaPath,
    ...overrides,
  });
  cfg._meta = {
    configPath: cfgPath,
    projectRoot: tmpDir,
    dbPath,
    dataDir: tmpDir,
    personaPath,
    resolvedTransport: 'reverse-ws',
  };
  fs.writeFileSync(cfgPath, JSON.stringify({ ...cfg, _meta: undefined }, null, 2), 'utf8');
  return cfg;
}

test('isChatAllowed auto-allows ownerQQ DM unless denied, and deny.users blocks group @mention and poke', () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: [] },
    deny: { groups: [], private: [], users: ['999999999'] },
    allowAllWhenEmpty: false,
  });

  // Owner DM auto-authorized even when allow.private is empty
  assert.equal(isChatAllowed(cfg, 'private:100000001'), true);
  // Random non-owner DM still rejected
  assert.equal(isChatAllowed(cfg, 'private:300000001'), false);
  // Blacklisted user DM rejected even if added to allow.private
  cfg.allow.private.push('999999999');
  assert.equal(isUserDenied(cfg, '999999999'), true);
  assert.equal(isChatAllowed(cfg, 'private:999999999'), false);
  // Owner explicitly placed in deny.private is denied
  const deniedOwnerCfg = deepMerge(cfg, { deny: { private: ['100000001'] } });
  assert.equal(isChatAllowed(deniedOwnerCfg, 'private:100000001'), false);

  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    const router = new SocialRouter({ config: cfg, memoryEngine: mem, onWake: async () => {} });
    const msgRes = router.handleIncomingMessage({
      chatKey: 'group:200000001',
      userId: '999999999',
      senderName: '捣乱者',
      content: '@ME 在吗',
      atSelf: true,
      isSelf: false,
    });
    assert.equal(msgRes.accepted, false);
    assert.equal(msgRes.reason, 'blacklisted_user');

    const pokeRes = router.handlePoke({
      chatKey: 'group:200000001',
      userId: '999999999',
      senderName: '捣乱者',
      targetId: '300000000',
      targetIsSelf: true,
    });
    assert.equal(pokeRes.accepted, false);
    assert.equal(pokeRes.reason, 'blacklisted_user');
    router.stopAll();
  } finally {
    mem.close();
  }
});

test('Episode reuse send-message failure retires broken episode and falls back cleanly to a fresh episode', async () => {
  const tmpDir = makeTmpDir();
  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    const cfg = makeTestConfig(tmpDir);
    const createdIds = ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'];
    let createCount = 0;
    const archivedIds = [];

    const adapter = new AntigravityRuntimeAdapter({
      config: cfg,
      memoryEngine: mem,
      lsAddress: '127.0.0.1:9999',
      csrfToken: 'dummy-csrf',
      pollMs: 5,
      initialGraceMs: 0,
      logger: () => {},
      execImpl: async (_cmd, args) => {
        if (args[0] === 'new-conversation') {
          const cid = createdIds[createCount++] || `33333333-3333-3333-3333-33333333333${createCount}`;
          return { stdout: `conversation_id: ${cid}\n`, stderr: '' };
        }
        if (args[0] === 'send-message') {
          throw new Error('conversation not found or deleted');
        }
        if (args[0] === 'get-conversation-metadata') {
          return { stdout: 'runState: RUN_STATE_IDLE\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('UpdateConversation')) {
          const body = JSON.parse(init?.body || '{}');
          archivedIds.push(body.conversationId);
          return { ok: true, json: async () => ({}) };
        }
        return { ok: true, json: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }) };
      },
    });

    const m1 = mem.ingestMessage({ chatKey: 'group:200000001', msgId: 'm1', userId: '100000001', senderName: 'Owner', content: '你好呀', isSelf: false });
    const r1 = await adapter.runChatTurn({
      chatKey: 'group:200000001',
      botSelfId: '300000000',
      personaText: '小助手',
      recentMessages: [{ seq: m1.seq, msgId: 'm1', userId: '100000001', senderName: 'Owner', content: '你好呀', isSelf: false, tsMs: Date.now() }],
      triggerSummary: 'turn1',
      appDataDir: tmpDir,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.reusedEpisode, false);
    assert.equal(r1.conversationId, createdIds[0]);

    const m2 = mem.ingestMessage({ chatKey: 'group:200000001', msgId: 'm2', userId: '100000001', senderName: 'Owner', content: '继续聊聊', isSelf: false });
    const r2 = await adapter.runChatTurn({
      chatKey: 'group:200000001',
      botSelfId: '300000000',
      personaText: '小助手',
      recentMessages: [
        { seq: m1.seq, msgId: 'm1', userId: '100000001', senderName: 'Owner', content: '你好呀', isSelf: false, tsMs: Date.now() - 1000 },
        { seq: m2.seq, msgId: 'm2', userId: '100000001', senderName: 'Owner', content: '继续聊聊', isSelf: false, tsMs: Date.now() },
      ],
      triggerSummary: 'turn2',
      appDataDir: tmpDir,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.reusedEpisode, false);
    assert.equal(r2.conversationId, createdIds[1]);
    assert.equal(archivedIds.includes(createdIds[0]), true);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Episode watermark recovery preserves new messages after restart and Gateway start sweeps archived episodes', async () => {
  const tmpDir = makeTmpDir();
  const cfg = makeTestConfig(tmpDir);
  const mem = new CognitiveMemoryEngine(cfg._meta.dbPath);
  try {
    const sentPrompts = [];
    const adapter1 = new AntigravityRuntimeAdapter({
      config: cfg,
      memoryEngine: mem,
      lsAddress: '127.0.0.1:9999',
      csrfToken: 'dummy',
      pollMs: 5,
      initialGraceMs: 0,
      execImpl: async (_cmd, args) => {
        if (args[0] === 'new-conversation') return { stdout: '44444444-4444-4444-4444-444444444444\n', stderr: '' };
        if (args[0] === 'send-message') { sentPrompts.push(args[args.length - 1]); return { stdout: '', stderr: '' }; }
        return { stdout: '', stderr: '' };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }) }),
    });

    const t0 = Date.now() - 10_000;
    const m1 = mem.ingestMessage({ chatKey: 'group:200000001', msgId: 'w1', userId: '100000001', senderName: 'Owner', content: '第一句', isSelf: false, tsMs: t0 });
    await adapter1.runChatTurn({
      chatKey: 'group:200000001',
      botSelfId: '300000000',
      personaText: '小助手',
      recentMessages: [{ seq: m1.seq, msgId: 'w1', userId: '100000001', senderName: 'Owner', content: '第一句', isSelf: false, tsMs: t0 }],
      triggerSummary: 'w1',
      appDataDir: tmpDir,
      nowMs: t0,
    });

    // Simulate Gateway restart: brand new adapter instance with empty episodeLastSeq Map
    const adapter2 = new AntigravityRuntimeAdapter({
      config: cfg,
      memoryEngine: mem,
      lsAddress: '127.0.0.1:9999',
      csrfToken: 'dummy',
      pollMs: 5,
      initialGraceMs: 0,
      execImpl: async (_cmd, args) => {
        if (args[0] === 'send-message') { sentPrompts.push(args[args.length - 1]); return { stdout: '', stderr: '' }; }
        return { stdout: '55555555-5555-5555-5555-555555555555\n', stderr: '' };
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({ state: { runState: 'RUN_STATE_IDLE' } }) }),
    });

    const t1 = t0 + 5_000;
    const m2 = mem.ingestMessage({ chatKey: 'group:200000001', msgId: 'w2', userId: '100000001', senderName: 'Owner', content: '重启后新消息', isSelf: false, tsMs: t1 });
    const r2 = await adapter2.runChatTurn({
      chatKey: 'group:200000001',
      botSelfId: '300000000',
      personaText: '小助手',
      recentMessages: [
        { seq: m1.seq, msgId: 'w1', userId: '100000001', senderName: 'Owner', content: '第一句', isSelf: false, tsMs: t0 },
        { seq: m2.seq, msgId: 'w2', userId: '100000001', senderName: 'Owner', content: '重启后新消息', isSelf: false, tsMs: t1 },
      ],
      triggerSummary: 'w2',
      appDataDir: tmpDir,
      nowMs: t1,
    });
    assert.equal(r2.reusedEpisode, true);
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0], /重启后新消息/);
  } finally {
    mem.close();
  }

  // Test startup archived-episode sweep
  const swept = [];
  const gw = new QqBotGateway({
    config: cfg,
    runtimeAdapter: {
      config: cfg,
      profileStats: null,
      archiveConversation: async (cid) => { swept.push(cid); return { archived: true }; },
    },
    logger: () => {},
  });
  const ep = gw.memory.createEpisode({
    chatKey: 'group:200000002',
    conversationId: '66666666-6666-6666-6666-666666666666',
    frozenCoreHash: 'h1',
    promptTokensEst: 100,
    nowMs: Date.now() - 1000,
  });
  gw.memory.retireEpisode(ep.id, { status: 'archived', nowMs: Date.now() });
  await gw.start({ skipSnowLumaDiscovery: true, startWs: false, startControl: false, startReverseWs: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(swept.includes('66666666-6666-6666-6666-666666666666'), true);
  await gw.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('transcript-reader slices SYSTEM_MESSAGE [DELTA chat=...] as turn boundaries', () => {
  const tmpDir = makeTmpDir();
  try {
    const convId = '77777777-7777-7777-7777-777777777777';
    const logDir = path.join(tmpDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '[PROTOCOL]\nchat_key=group:200000001' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-helium-low', thinking: 'turn1 thought', input_tokens: 1000, cache_read_tokens: 0, output_tokens: 50, tool_calls: [{ name: 'qq_send', args: { chat_key: 'group:200000001', messages: 'hi1' } }] },
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[DELTA chat=group:200000001 now=12:00]\n第二轮消息' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-helium-low', thinking: 'turn2 thought', input_tokens: 200, cache_read_tokens: 900, output_tokens: 30, tool_calls: [{ name: 'qq_send', args: { chat_key: 'group:200000001', messages: 'hi2' } }] },
    ];
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    const t1 = extractTurnTranscript(convId, 1, { appDataDir: tmpDir });
    const t2 = extractTurnTranscript(convId, 2, { appDataDir: tmpDir });
    assert.equal(t1.found, true);
    assert.equal(t1.totals.inputTokens, 1000);
    assert.equal(t1.thinkingSteps[0].thinking, 'turn1 thought');
    assert.equal(t2.found, true);
    assert.equal(t2.totals.inputTokens, 200);
    assert.equal(t2.totals.cacheReadTokens, 900);
    assert.equal(t2.thinkingSteps[0].thinking, 'turn2 thought');
    assert.equal(inspectTurnSubagentState(convId, 2, { appDataDir: tmpDir }).allSettled, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ControlApi /healthz, strict header-only /api/shutdown, placeholder chatKey, events JSON, and CLI startup guard', async () => {
  const tmpDir = makeTmpDir();
  const cfg = makeTestConfig(tmpDir);
  let shutdownCalls = 0;
  const gw = new QqBotGateway({ config: cfg, logger: () => {} });
  gw.controlServer = new ControlApiServer({
    config: cfg,
    token: 'test_token_1234567890',
    gateway: gw,
    onShutdown: () => { shutdownCalls += 1; },
  });

  const ep = await gw.controlServer.start();
  const base = `http://${ep.host}:${ep.port}`;
  try {
    const hz = await (await fetch(`${base}/healthz`)).json();
    assert.equal(hz.service, 'antigravity-qq-gateway');
    assert.equal(typeof hz.sidecar, 'boolean');
    assert.equal(hz.pid, process.pid);

    // Query-only token MUST be rejected on /api/shutdown
    const qShutdown = await fetch(`${base}/api/shutdown?token=test_token_1234567890`, { method: 'POST' });
    assert.equal(qShutdown.status, 401);

    // Non-whitelisted message emits throttled whitelist_blocked event
    gw.reverseWs.emit('message', { chatKey: 'group:888888888', userId: '500000001', senderName: 'Stranger', content: 'hi', isSelf: false });
    gw.reverseWs.emit('message', { chatKey: 'group:888888888', userId: '500000001', senderName: 'Stranger', content: 'hi again', isSelf: false });
    const evRes = await (await fetch(`${base}/api/events?format=json`, {
      headers: { 'x-qq-control-token': 'test_token_1234567890' },
    })).json();
    assert.equal(evRes.ok, true);
    assert.equal(evRes.events.filter((e) => e.type === 'whitelist_blocked').length, 1);

    // Placeholder group:123456789 resolves to real configured group and preserves snowluma compat field
    const st = await (await fetch(`${base}/api/status?chatKey=group:123456789`, {
      headers: { 'x-qq-control-token': 'test_token_1234567890' },
    })).json();
    assert.equal(st.activeChatKey, 'group:200000001');
    assert.equal(st.memory.chatKey, 'group:200000001');
    assert.equal(typeof st.snowluma, 'object');
    assert.equal(Array.isArray(st.recentEvents), true);

    const ov = await (await fetch(`${base}/api/memory/overview?chatKey=group:123456789`, {
      headers: { 'x-qq-control-token': 'test_token_1234567890' },
    })).json();
    assert.equal(ov.chatKey, 'group:200000001');
    assert.equal(Array.isArray(ov.recentMessages), true);

    const tr = await (await fetch(`${base}/api/traces?chatKey=group:123456789`, {
      headers: { 'x-qq-control-token': 'test_token_1234567890' },
    })).json();
    assert.equal(tr.chatKey, 'group:200000001');

    // Valid header-authorized loopback shutdown invokes onShutdown callback
    const okShutdown = await fetch(`${base}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-qq-control-token': 'test_token_1234567890' },
    });
    assert.equal(okShutdown.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(shutdownCalls, 1);

    // CLI coordinateGatewayStartup unit checks
    const dupRes = await coordinateGatewayStartup({
      config: { control: { host: '127.0.0.1', port: 3190 } },
      isSidecar: false,
      fetchImpl: async () => ({ ok: true, json: async () => ({ service: 'antigravity-qq-gateway', sidecar: true, pid: 1234 }) }),
    });
    assert.equal(dupRes.action, 'already_running');

    let shutdownSent = false;
    const takeoverRes = await coordinateGatewayStartup({
      config: { control: { host: '127.0.0.1', port: 3190, token: 'test_token_1234567890' } },
      isSidecar: true,
      sleepImpl: async () => {},
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/api/shutdown')) {
          shutdownSent = init?.headers?.['x-qq-control-token'] === 'test_token_1234567890';
          return { ok: true, json: async () => ({ ok: true }) };
        }
        if (!shutdownSent) {
          return { ok: true, json: async () => ({ service: 'antigravity-qq-gateway', sidecar: false, pid: 4321 }) };
        }
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(shutdownSent, true);
    assert.equal(takeoverRes.action, 'proceed');
    assert.equal(takeoverRes.tookOverFromPid, 4321);
  } finally {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-speaker alternating turns reuse Episode across window eviction and inject new speaker cards via DELTA', async () => {
  const tmpDir = makeTmpDir('qq-ep-alt-');
  const mem = new CognitiveMemoryEngine(path.join(tmpDir, 'memory.db'));
  try {
    const chat = 'group:200000001';
    const baseNow = Date.now();
    mem.setCoreBlock(chat, 'group_core', '轻松聊天群。', { nowMs: baseNow });
    mem.upsertMemberCard(chat, '100000001', { displayName: 'Alice', cardText: '喜欢咖啡和猫', nowMs: baseNow });
    mem.upsertMemberCard(chat, '100000002', { displayName: 'Bob', cardText: '喜欢火锅和游戏', nowMs: baseNow });
    mem.upsertMemberCard(chat, '100000003', { displayName: 'Carol', cardText: '喜欢爬山和摄影', nowMs: baseNow });

    // Order-invariant core hash
    assert.equal(
      mem.getCoreSnapshotHash(chat, ['100000001', '100000002']),
      mem.getCoreSnapshotHash(chat, ['100000002', '100000001'])
    );

    const cfg = makeTestConfig(tmpDir, {
      runtime: {
        model: 'gemini-helium-low',
        responderProfile: 'qq-responder',
        fallbackWithoutProfile: true,
        archiveRetiredEpisodes: false,
        maxEpisodeTurns: 6,
        episodeIdleMs: 270_000,
      },
      memory: { workingWindowMessages: 14 },
    });

    let newConvCount = 0;
    const sentPrompts = [];
    const execImpl = async (_bin, args) => {
      if (args[0] === 'new-conversation') {
        newConvCount += 1;
        sentPrompts.push({ kind: 'new', prompt: args[args.length - 1] });
        return {
          stdout: JSON.stringify({ conversationId: `11111111-2222-4333-8444-55555555560${newConvCount}` }),
          stderr: '',
        };
      }
      if (args[0] === 'send-message') {
        sentPrompts.push({ kind: 'delta', prompt: args[args.length - 1] });
        return { stdout: '{}', stderr: '' };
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
    });

    let seqTs = baseNow;
    const addMsg = (userId, senderName, content, isSelf = false) => {
      seqTs += 1000;
      mem.ingestMessage({
        chatKey: chat,
        msgId: `m_${seqTs}`,
        userId,
        senderName,
        isSelf,
        content,
        tsMs: seqTs,
      });
    };
    const botBurst = (turnLabel) => {
      for (let i = 1; i <= 6; i += 1) {
        addMsg('self', 'ME', `回复${turnLabel}-${i}`, true);
      }
    };
    const runTurn = (trigger, persona = '你是一个群聊小助手。') =>
      adapter.runChatTurn({
        chatKey: chat,
        botSelfId: '300000000',
        personaText: persona,
        recentMessages: mem.getRecentMessages(chat, { limit: 14 }),
        triggerSummary: trigger,
        nowMs: seqTs + 500,
      });

    // Turn 1: Alice speaks (Bob also active earlier via member_cards touch)
    addMsg('100000002', 'Bob', '我先打个招呼');
    addMsg('100000001', 'Alice', '今天喝了冰美式');
    const t1 = await runTurn('t1');
    assert.equal(t1.reusedEpisode, false);
    assert.equal(t1.turnIndex, 1);
    assert.match(sentPrompts[0].prompt, /Alice\(u100000001\): 喜欢咖啡和猫/);
    assert.match(sentPrompts[0].prompt, /Bob\(u100000002\): 喜欢火锅和游戏/);
    botBurst('t1');

    // Turn 2: Bob replies
    addMsg('100000002', 'Bob', '晚上吃火锅吗');
    const t2 = await runTurn('t2');
    assert.equal(t2.reusedEpisode, true);
    assert.equal(t2.turnIndex, 2);
    assert.equal(t2.episodeId, t1.episodeId);
    botBurst('t2');

    // Turn 3: Alice replies
    addMsg('100000001', 'Alice', '好呀我也想吃');
    const t3 = await runTurn('t3');
    assert.equal(t3.reusedEpisode, true);
    assert.equal(t3.turnIndex, 3);
    assert.equal(t3.episodeId, t1.episodeId);
    botBurst('t3');

    // Turn 4: Alice speaks again; Bob's older messages have scrolled completely out of 14-msg window
    addMsg('100000001', 'Alice', '叫个辣锅吧');
    const win4 = mem.getRecentMessages(chat, { limit: 14 });
    assert.equal(win4.some((m) => m.userId === '100000002'), false, 'Bob must be evicted from 14-message window on Turn 4');
    const t4 = await runTurn('t4');
    assert.equal(t4.reusedEpisode, true);
    assert.equal(t4.turnIndex, 4);
    assert.equal(t4.episodeId, t1.episodeId);
    botBurst('t4');

    // Turn 5: Bob returns after window eviction — must still reuse Episode and NOT re-send Bob's card
    addMsg('100000002', 'Bob', '微辣就行');
    const t5 = await runTurn('t5');
    assert.equal(t5.reusedEpisode, true);
    assert.equal(t5.turnIndex, 5);
    assert.equal(t5.episodeId, t1.episodeId);
    assert.doesNotMatch(sentPrompts[sentPrompts.length - 1].prompt, /SpeakerCards:/);
    botBurst('t5');

    // Turn 6: Brand-new Speaker Carol joins — must reuse Episode and inject Carol's card via [DELTA]
    addMsg('100000003', 'Carol', '带上我呀');
    const t6 = await runTurn('t6');
    assert.equal(t6.reusedEpisode, true);
    assert.equal(t6.turnIndex, 6);
    assert.equal(t6.episodeId, t1.episodeId);
    assert.equal(t6.conversationId, t1.conversationId);
    assert.equal(newConvCount, 1);
    assert.match(sentPrompts[sentPrompts.length - 1].prompt, /SpeakerCards:\n- Carol\(u100000003\): 喜欢爬山和摄影/);

    // Modifying group_core rotates cleanly to a new Episode
    mem.setCoreBlock(chat, 'group_core', '轻松聊天群（周五固定约饭）。', { nowMs: seqTs + 2000 });
    addMsg('100000001', 'Alice', '出发吧');
    const t7 = await runTurn('t7');
    assert.equal(t7.reusedEpisode, false);
    assert.notEqual(t7.episodeId, t1.episodeId);
    assert.equal(newConvCount, 2);

    // Modifying personaText also rotates cleanly to a new Episode
    addMsg('100000002', 'Bob', '马上到');
    const t8 = await runTurn('t8', '你是一个更活泼的群聊小助手。');
    assert.equal(t8.reusedEpisode, false);
    assert.notEqual(t8.episodeId, t7.episodeId);
    assert.equal(newConvCount, 3);
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('normalizeSpeakerId repairs legacy u<qq> and undefined rows in member_cards', () => {
  assert.equal(normalizeSpeakerId('u100000001'), '100000001');
  assert.equal(normalizeSpeakerId('user:100000002'), '100000002');
  assert.equal(normalizeSpeakerId('undefined'), '');
  assert.equal(normalizeSpeakerId('0'), '');

  const tmpDir = makeTmpDir('qq-member-repair-');
  const dbPath = path.join(tmpDir, 'memory.db');
  const chat = 'group:200000001';
  let mem = new CognitiveMemoryEngine(dbPath);
  try {
    const older = Date.now() - 10_000;
    const newer = Date.now();
    // Seed canonical older row, legacy u-prefixed newer row, and bogus 'undefined' row
    mem.db
      .prepare(
        `INSERT INTO member_cards (chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, 240, ?, ?, ?)`
      )
      .run(chat, '100000001', 'Alice', JSON.stringify(['Alice']), '旧卡片', 12, older, older);
    mem.db
      .prepare(
        `INSERT INTO member_cards (chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, 240, ?, ?, ?)`
      )
      .run(chat, 'u100000001', 'AliceNew', JSON.stringify(['AliceNew']), '新卡片内容', 0, newer, newer);
    mem.db
      .prepare(
        `INSERT INTO member_cards (chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, 240, ?, ?, ?)`
      )
      .run(chat, 'undefined', '', '[]', '垃圾卡片', 0, newer, newer);
    mem.close();

    // Reopen triggers _repairLegacyMemberCards()
    mem = new CognitiveMemoryEngine(dbPath);
    const rows = mem.db.prepare(`SELECT user_id, card_text, msg_count FROM member_cards WHERE chat_key = ?`).all(chat);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, '100000001');
    assert.equal(rows[0].card_text, '新卡片内容');
    assert.equal(Number(rows[0].msg_count), 12);

    // Canonicalization on upsertMemberCard
    const res = mem.upsertMemberCard(chat, 'user:100000002', { displayName: 'Bob', cardText: '测试卡片' });
    assert.equal(res.ok, true);
    assert.equal(res.userId, '100000002');
    const bad = mem.upsertMemberCard(chat, 'undefined', { displayName: 'Bad', cardText: 'x' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'INVALID_USER_ID');
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('listChatsNeedingConsolidation respects activeQuietMs and forceMaxPending guardrails', () => {
  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    const chat = 'group:200000001';
    const t0 = 1_700_000_000_000;
    for (let i = 1; i <= 20; i += 1) {
      mem.ingestMessage({
        chatKey: chat,
        msgId: `c_${i}`,
        userId: i % 2 === 0 ? '100000001' : '100000002',
        senderName: i % 2 === 0 ? 'Alice' : 'Bob',
        content: `消息 ${i}`,
        tsMs: t0 + i * 1000,
      });
    }
    const latestTs = t0 + 20 * 1000;

    // 20 pending messages but only 15s idle (< 90s activeQuietMs) -> do NOT trigger mid-conversation
    assert.equal(
      mem.listChatsNeedingConsolidation({ minNewMessages: 16, activeQuietMs: 90_000, forceMaxPending: 80, nowMs: latestTs + 15_000 }).length,
      0
    );

    // 95s idle (>= 90s activeQuietMs) -> trigger!
    assert.equal(
      mem.listChatsNeedingConsolidation({ minNewMessages: 16, activeQuietMs: 90_000, forceMaxPending: 80, nowMs: latestTs + 95_000 }).length,
      1
    );

    // 80 pending messages -> forceMaxPending triggers even when only 5s idle
    for (let i = 21; i <= 80; i += 1) {
      mem.ingestMessage({
        chatKey: chat,
        msgId: `c_${i}`,
        userId: '100000001',
        senderName: 'Alice',
        content: `刷屏 ${i}`,
        tsMs: t0 + i * 1000,
      });
    }
    const latest80 = t0 + 80 * 1000;
    assert.equal(
      mem.listChatsNeedingConsolidation({ minNewMessages: 16, activeQuietMs: 90_000, forceMaxPending: 80, nowMs: latest80 + 5_000 }).length,
      1
    );
  } finally {
    mem.close();
  }
});
