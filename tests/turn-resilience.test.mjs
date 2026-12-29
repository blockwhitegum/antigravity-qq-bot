import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { SocialRouter } from '../src/qq/social-router.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';
import { extractTurnTranscript, resolveTranscriptPaths } from '../src/runtime/transcript-reader.mjs';

const chatKey = 'group:200000001';
const userId = '100000001';
const conv = '11111111-1111-4111-8111-111111111111';
const idle = { stdout: 'RUN_STATE_IDLE' };
const input = { type: 'USER_INPUT', content: '[PROTOCOL]\nchat_key=' + chatKey };
const response = { type: 'PLANNER_RESPONSE', content: 'SKIP', input_tokens: 10 };
const send = { name: 'mcp_qq-agent_qq-hub_qq_send', args: { chat_key: chatKey, messages: '收到' } };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-resilience-'));
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: userId, allow: { groups: ['200000001'], private: [userId] },
    runtime: { archiveRetiredEpisodes: false, allowComputerUse: true, computerUseAllowOwnerGroupAt: true, turnTimeoutMs: 2500 },
    social: { debounceNormalMs: 1, debounceShortMs: 1, debouncePrivateMs: 1, rateLimit: { minWakeIntervalMs: 25 } },
    control: { token: 'isolated_test_only' },
    _meta: { dbPath: ':memory:', dataDir: dir, personaPath: '', configPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const write = (steps) => {
    const { compact } = resolveTranscriptPaths(conv, dir);
    fs.mkdirSync(path.dirname(compact), { recursive: true });
    fs.writeFileSync(compact, steps.map((step, step_index) => JSON.stringify({ step_index, ...step })).join('\n') + '\n');
  };
  const adapter = (execImpl) => new AntigravityRuntimeAdapter({
    config: cfg, memoryEngine: mem, pollMs: 2, initialGraceMs: 0, lsAddress: '', csrfToken: '', execImpl,
  });
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, cfg, mem, write, adapter };
}

test('IDLE before a delta is written never borrows earlier replies or token counts', async (t) => {
  const { dir, write, adapter } = fixture(t);
  const prior = [input, { ...response, tool_calls: [send] }, { type: 'GENERIC', status: 'DONE' }];
  write(prior);
  assert.equal(extractTurnTranscript(conv, 2, { appDataDir: dir }).found, false);
  let polls = 0;
  const bot = adapter(async () => {
    if (++polls === 2) write([...prior, input]);
    if (polls === 3) write([...prior, input, { ...response, input_tokens: 13 }]);
    return idle;
  });
  const res = await bot.waitForIdle(conv, { appDataDir: dir, turnIndex: 2, timeoutMs: 1000 });
  assert.ok(res.completed);
  assert.equal(polls, 3);
  const trace = extractTurnTranscript(conv, 2, { appDataDir: dir });
  assert.equal(trace.totals.inputTokens, 13);
  assert.deepEqual(trace.sentMessages, []);
});

test('Transient errors recover, persistent errors and a hung poll release the turn', async (t) => {
  const { dir, adapter } = fixture(t);
  let calls = 0;
  const bot = adapter(async () => {
    if (!calls++) throw new Error('transient');
    return idle;
  });
  const opts = { appDataDir: dir, timeoutMs: 1000 };
  assert.ok((await bot.waitForIdle(conv, opts)).completed);
  assert.equal(calls, 2);
  const down = adapter(async () => { throw new Error('unavailable'); });
  assert.equal((await down.waitForIdle(conv, opts)).state, 'POLL_ERROR');
  const hung = adapter(() => new Promise(() => {}));
  const res = await hung.waitForIdle(conv, { ...opts, timeoutMs: 40 });
  assert.equal(res.state, 'TIMEOUT');
  assert.equal(res.completed, false);
  assert.ok(res.elapsedMs < 500);
});

test('An interrupted delta retires its episode, releases CUA and emits no success event', async (t) => {
  const { dir, cfg, mem, adapter } = fixture(t);
  const calls = [];
  let down = false;
  const bot = adapter(async (_bin, args) => {
    calls.push(args[0]);
    if (args[0] === 'new-conversation') return { stdout: conv };
    if (args[0] === 'send-message') return { stdout: 'ok' };
    if (down) throw new Error('unavailable');
    return idle;
  });
  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, runtimeAdapter: bot, logger: () => {} });
  mem.ingestMessage({ chatKey, userId, content: '你好' });
  const first = await bot.runChatTurn({ chatKey, recentMessages: mem.getRecentMessages(chatKey), appDataDir: dir,
    personaText: '自然、简短、像普通群友一样聊天。' });
  assert.equal(first.ok, true);
  down = true;
  const msg = mem.ingestMessage({ chatKey, userId, content: '继续' });
  await gw._handleWake(chatKey, { batch: [{ ...msg, userId, atSelf: true }], reasons: ['at_mention'], wakeMs: Date.now() });
  assert.equal(mem.getActiveEpisode(chatKey), null);
  assert.equal(mem.getComputerUseGrant(chatKey), null);
  assert.equal(calls.filter((c) => c === 'new-conversation').length, 1);
  assert.equal(calls.filter((c) => c === 'send-message').length, 1);
  assert.equal(gw.lastTurnFailure.reason, 'POLL_ERROR');
  assert.ok(gw.controlServer.recentEvents.some((e) => e.type === 'turn_error'));
  assert.ok(!gw.controlServer.recentEvents.some((e) => e.type === 'turn_done'));
  assert.match(mem.getTurnTrace(gw.lastTurnFailure.traceId).triggerSummary, /FAILED POLL_ERROR/);
});

test('An ambiguous agentapi failure never resubmits a prompt, downgrades a profile or logs argv', async (t) => {
  const { adapter, mem } = fixture(t);
  let calls = 0;
  const bot = adapter(async () => {
    calls++;
    throw Object.assign(new Error('Command failed: agentapi new-conversation SENSITIVE_TEXT'), { killed: true });
  });
  await assert.rejects(bot.runChatTurn({ chatKey }), (err) => {
    assert.doesNotMatch(err.message, /SENSITIVE_TEXT/);
    return /interruption/.test(err.message);
  });
  assert.equal(calls, 1);
  assert.equal(bot.profileStats.fallbackCount, 0);
  assert.equal(mem.getActiveEpisode(chatKey), null);
});

test('Transcript distinguishes an invalid bare alias, a failed send, and a confirmed retry', (t) => {
  const { dir, write } = fixture(t);
  write([input,
    { ...response, tool_calls: [{ ...send, name: 'qq_send' }] }, { type: 'GENERIC', status: 'INVALID' },
    { ...response, tool_calls: [send] }, { type: 'GENERIC', status: 'ERROR' },
    { ...response, tool_calls: [send] }, { type: 'GENERIC', status: 'DONE', content: '{"ok":true}' },
    { ...response, content: 'OK' }]);
  const trace = extractTurnTranscript(conv, 1, { appDataDir: dir });
  assert.equal(trace.failedSends, 2);
  assert.equal(trace.confirmedSends, 1);
  assert.deepEqual(trace.sentMessages, ['收到']);
});

test('Messages arriving mid-turn and during cooldown drain exactly once in order', async (t) => {
  const { cfg, mem } = fixture(t);
  const wakes = [];
  let finish;
  const busy = new Promise((resolve) => { finish = resolve; });
  let done;
  const drained = new Promise((resolve) => { done = resolve; });
  const router = new SocialRouter({
    config: cfg, memoryEngine: mem,
    onWake: async (_, ctx) => {
      wakes.push(ctx.batch.map((m) => m.content));
      if (wakes.length === 1) await busy;
      else done();
    },
  });
  t.after(() => router.stopAll());
  const push = (content) => router.handleIncomingMessage({ chatKey, userId, content, atSelf: true });
  push('第一句');
  await delay(8);
  push('第二句');
  push('第三句');
  await delay(8);
  assert.equal(wakes.length, 1);
  assert.equal(router.snapshot().chats[chatKey].bufferedCount, 2);
  finish();
  const guard = new AbortController();
  try {
    await Promise.race([drained, delay(1000, null, { signal: guard.signal }).then(() => assert.fail('not drained'))]);
  } finally { guard.abort(); }
  assert.deepEqual(wakes, [['第一句'], ['第二句', '第三句']]);
  assert.equal(router.snapshot().chats[chatKey].bufferedCount, 0);
});

test('Queued owner mention stays visible beyond the normal message window', async (t) => {
  const { cfg, mem } = fixture(t);
  let turn;
  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, runtimeAdapter: {
    runChatTurn: async (request) => { turn = request; return { ok: true }; },
  }, logger: () => {} });
  const first = { chatKey, userId, atSelf: true, content: '@ME 等一等', tsMs: Date.now() };
  const { seq } = mem.ingestMessage(first);
  for (let i = 0; i < 24; i++) mem.ingestMessage({ chatKey, userId: '100000002', content: '普通消息' + i });
  await gw._handleWake(chatKey, { batch: [{ ...first, seq }], reasons: ['at_mention'], wakeMs: Date.now() });
  assert.equal(turn.recentMessages[0].seq, seq);
  assert.deepEqual(turn.prioritySeqs, [seq]);
});

test('Hung agentapi creation and continuation both respect the full turn deadline', async (t) => {
  const { cfg, mem, adapter, dir } = fixture(t);
  cfg.runtime.turnTimeoutMs = 50;
  const calls = [];
  let stall = true;
  const bot = adapter(async (_, args, opts) => {
    calls.push(args[0]);
    assert.equal(opts.killSignal, 'SIGKILL');
    if (stall) return new Promise(() => {});
    return args[0] === 'new-conversation' ? { stdout: conv } : idle;
  });
  const run = () => bot.runChatTurn({ chatKey, appDataDir: dir });
  await assert.rejects(run(), /timeout/);
  assert.deepEqual(calls, ['new-conversation']);
  stall = false;
  assert.ok((await run()).ok);
  stall = true;
  await assert.rejects(run(), /timeout/);
  assert.equal(mem.getActiveEpisode(chatKey), null);
  assert.equal(calls.filter((x) => x === 'send-message').length, 1);
});

test('Compact JSON arguments, partial deliveries, pending receipts and nested MCP calls', async (t) => {
  const { write, dir, mem, adapter } = fixture(t);
  const args = { messages: JSON.stringify(['一', '二']), chat_key: JSON.stringify(chatKey) };
  const partial = { type: 'GENERIC', status: 'DONE',
    content: 'Completed At: 12:00\n{"ok":true,"sentTexts":["一"],"partial":true}' };
  const nested = { name: 'call_mcp_tool', args: { ToolName: '"qq_send"', Arguments: JSON.stringify(args) } };
  write([input, { ...response, tool_calls: [{ ...send, args }, nested] }, partial]);
  const tr = extractTurnTranscript(conv, 1, { appDataDir: dir });
  assert.equal(tr.partialSends, 1);
  assert.equal(tr.pendingSends, 1);
  assert.deepEqual(tr.confirmedMessages, [['一']]);
  assert.deepEqual(tr.toolCalls[1].args.Arguments.messages, ['一', '二']);
  const bot = adapter(async (_, a) => a[0] === 'new-conversation' ? { stdout: conv } : idle);
  const res = await bot.runChatTurn({ chatKey, appDataDir: dir });
  assert.equal(res.error, 'SEND_PARTIAL');
  assert.deepEqual(mem.getTurnTrace(res.traceId).sentMessages, [['一']]);
  assert.equal(mem.getActiveEpisode(chatKey), null);
});

test('Consolidation distinguishes a private SKIP from a failed mutation or a timed-out write', async (t) => {
  const { write, dir, adapter, mem } = fixture(t);
  const bot = adapter(async (_, a) => a[0] === 'new-conversation' ? { stdout: conv } : idle);
  const run = () => bot.runConsolidationTurn({ chatKey, prompt: '整理', tokensEst: 1, appDataDir: dir });
  write([input, response]);
  assert.equal((await run()).ok, true);
  const mutate = { ...response, tool_calls: [{ name: 'mcp_qq-agent_qq-hub_memory_mutate', args: {} }] };
  write([input, mutate, { type: 'GENERIC', status: 'DONE', content: '{"ok":false}' }]);
  assert.equal((await run()).ok, false);
  write([input, mutate, { type: 'GENERIC', status: 'DONE', content: '{"ok":true}' }]);
  bot.waitForIdle = async () => ({ completed: false, state: 'TIMEOUT' });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.confirmedMutations, 1);
  assert.equal(mem.getActiveEpisode('consolidate:' + chatKey), null);
});
