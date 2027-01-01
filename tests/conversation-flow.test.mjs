import test from 'node:test';
import assert from 'node:assert/strict';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { resolveChatFrame, packChatTurn } from '../src/memory/chat-context.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';
import { DirectLlmRuntimeAdapter } from '../src/runtime/direct-llm-adapter.mjs';

const owner = '100000001';
const peer = '100000002';
const group = 'group:200000001';
const other = 'group:200000002';
const dm = 'private:' + owner;
const nowMs = new Date(Date.now() - 86_400_000).setHours(2, 15, 0, 0);

function fixture(t) {
  const memory = new CognitiveMemoryEngine(':memory:');
  t.after(() => memory.close());
  const config = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: owner, allow: { groups: ['200000001', '200000002'], private: [owner] },
    runtime: { archiveRetiredEpisodes: false, directLlm: { baseUrl: 'https://example.invalid', apiKeyEnv: '' } },
    control: { token: 'isolated_test_only' },
    _meta: { dbPath: ':memory:', dataDir: '', configPath: '', personaPath: '' },
  });
  const add = (content, agoSec = 1, patch = {}) => {
    const msg = { chatKey: group, userId: owner, content, tsMs: nowMs - agoSec * 1000, ...patch };
    return { ...msg, seq: memory.ingestMessage(msg).seq };
  };
  const pack = (batch, { chatKey = group, ...opts } = {}) =>
    packChatTurn(memory, config, resolveChatFrame(memory, config, { chatKey }), {
      recentMessages: memory.getRecentMessages(chatKey), nowMs,
      incomingSeqs: batch.map((m) => m.seq), ...opts,
    });
  return { config, memory, add, pack };
}

test('An episode boundary is not a new arrival, even with three later ME bubbles and an evicted speaker', (t) => {
  const { memory, add, pack } = fixture(t);
  memory.upsertFact({ scope: group, entityId: owner, content: '晚上失眠需要早点休息' });
  const old = add('前一个练习题', 92);
  for (let i = 0; i < 12; i++) add('下一题' + i, 40 - i, { userId: peer });
  const a = add('轮到你了', 6, { userId: peer });
  const b = add('晚上继续拼图', 6);
  const c = add('还差一块', 4);
  for (let i = 0; i < 3; i++) add('上一题的答案' + i, 2, { isSelf: true });
  const p = pack([a, b, c], { prioritySeqs: [c.seq] });
  assert.doesNotMatch(p.text, /前一个练习题|失眠/);
  assert.ok(!p.text.includes('[#' + old.seq + ' '));
  assert.ok(p.text.includes('本轮接#' + a.seq + '、#' + b.seq + '、#' + c.seq + '，穿插的 ME 已发'));
  assert.ok(p.text.includes('#' + c.seq + '发言人1分钟前也在聊'));
  assert.match(p.text, /也在聊.*续聊，别另起寒暄/);
  assert.deepEqual(p.autoRecalls, []);
  assert.equal(p.seq, c.seq + 3);
});

test('Presence ignores other chats, self, stale/future rows and the entire current burst', (t) => {
  const { add, pack } = fixture(t);
  add('跨群', 40, { chatKey: other });
  add('私聊', 35, { chatKey: dm });
  add('很久之前', 610);
  add('未来时间', -5);
  add('上一条回复', 10, { isSelf: true });
  const a = add('两句话', 5);
  const b = add('同一批', 5);
  const p = pack([b, a], { recentMessages: [b] });
  assert.doesNotMatch(p.text.split('[TRIGGER]').at(-1), /也在聊|续聊|寒暄/);
  const only = add('先聊到这里', 1, { chatKey: dm });
  assert.match(pack([only], { chatKey: dm }).text, /刚才也在聊/);
  const fresh = add('另一个人', 1, { userId: peer });
  assert.doesNotMatch(pack([fresh]).text, /也在聊/);
});

test('a recent self face nudges only the next local reply, including across a cached turn', (t) => {
  const { add, pack } = fixture(t);
  add('[表情:微笑]', 8, { isSelf: true, chatKey: dm });
  add('[表情:偷笑]', 121, { isSelf: true });
  const before = pack([add('[表情:爱心]', 7)]);
  assert.doesNotMatch(before.text, /刚用过小黄脸/);
  add('咦[表情:惊讶]', 6, { isSelf: true });
  const first = add('接着说', 4);
  const delta = pack([first], { cursor: before });
  assert.match(delta.text, /刚用过小黄脸，除非对方点名要/);
  assert.match(pack([first]).text, /刚用过小黄脸/);
  add('好呀', 2, { isSelf: true });
  assert.doesNotMatch(pack([add('继续')], { cursor: delta }).text, /刚用过小黄脸/);
});

test('A real greeting, a sleep question and a human-led follow-up stay on topic', (t) => {
  const { add, pack } = fixture(t);
  add('换个话题', 45);
  add('还没睡呀', 25, { isSelf: true });
  const m = add('提醒我看下一集', 20);
  assert.match(pack([m]).text, /已问过作息，别重复/);
  for (const text of ['@ME 晚上好', '我回来啦', '我还睡不着', '为什么呀']) {
    const next = add(text, 10);
    assert.doesNotMatch(pack([next]).text, /别另起寒暄|已问过作息/);
  }
});

test('Only chat pre-recall filters weak terms. Specific preferences and intentional lookups survive', (t) => {
  const { memory } = fixture(t);
  const old = memory.upsertFact({ scope: group, entityId: owner, content: '晚上失眠' });
  const pref = memory.upsertFact({ scope: group, entityId: owner, content: '爱喝冰咖啡' });
  const auto = (content) => memory.autoRecallForWindow(group, [{ userId: owner, content }]).map((f) => f.id);
  for (const text of ['晚上', '今天，晚上，那个', '@ME 晚上玩拼图']) assert.deepEqual(auto(text), []);
  assert.deepEqual(auto('晚上咖啡'), [pref.id]);
  assert.deepEqual(auto('昨晚失眠了'), [old.id]);
  for (const automatic of [true, false]) {
    const hit = memory.recall({ chatKey: group, query: '晚上', automatic, reinforce: false });
    assert.equal(hit.facts[0].id, old.id);
  }
  assert.ok(memory.listValidFacts(group).every((f) => f.accessCount === 0));
});

test('Deltas focus on this burst. Unrelated background and old ME lines never trigger facts or slang', (t) => {
  const { memory, add, pack } = fixture(t);
  memory.upsertFact({ scope: group, entityId: peer, content: '火锅吃清汤' });
  memory.upsertSlang(group, '火锅', '这是旧线索');
  const start = add('第一句话', 21);
  const cursor = pack([start]);
  add('火锅', 18, { userId: peer });
  const m = add('该出发了', 12);
  add('火锅', 10, { isSelf: true });
  const delta = pack([m], { cursor });
  assert.match(delta.text, /^\[DELTA /);
  assert.doesNotMatch(delta.text, /第一句话|旧线索|清汤/);
  assert.ok(delta.text.includes('本轮接#' + m.seq + '，穿插的 ME 已发'));
  const next = add('火锅', 2);
  assert.match(pack([next], { cursor: delta }).text, /旧线索[\s\S]*清汤/);
  assert.doesNotMatch(pack([], { cursor: delta }).text, /本轮接|旧线索|清汤/);
});

test('Only visible local lines are referenced. A blocked user or a different chat cannot steer the turn', (t) => {
  const { memory, config, add, pack } = fixture(t);
  const a = add('丢弃'.repeat(300));
  const b = add('在吗', 4);
  const foreign = add('外部', 3, { chatKey: other });
  const blocked = add('垃圾信息', 3, { userId: peer });
  const self = add('😀'.repeat(500), 1, { isSelf: true });
  const original = resolveChatFrame(memory, config, { chatKey: group });
  config.deny.users = [peer];
  assert.notEqual(resolveChatFrame(memory, config, { chatKey: group }).coreHash, original.coreHash);
  config.memory.workingWindowMaxChars = 160;
  const p = pack([a, b, blocked, foreign], { recentMessages: [a, b, foreign, blocked, self], prioritySeqs: [b.seq] });
  assert.doesNotMatch(p.text, /外部|垃圾信息|丢弃|也在聊/);
  assert.match(p.text, /在吗/);
  assert.ok(p.text.includes('本轮接#' + b.seq + '，穿插的 ME 已发'));
  assert.ok(p.text.isWellFormed());
});

for (const mode of ['antigravity', 'direct']) {
  test(mode + ' carries the actual Gateway batch through a six-turn rotation, including a queued @', async (t) => {
    const { memory, config, add } = fixture(t);
    const prompts = [];
    const adapter = mode === 'antigravity'
      ? new AntigravityRuntimeAdapter({
        config, memoryEngine: memory, initialGraceMs: 0, pollMs: 2, lsAddress: '', csrfToken: '',
        execImpl: async (_, args) => {
          if (args[0] === 'get-conversation-metadata') return { stdout: 'RUN_STATE_IDLE' };
          prompts.push(args.at(-1));
          return { stdout: '11111111-1111-4111-8111-111111111111' };
        },
      })
      : new DirectLlmRuntimeAdapter({
        config, memoryEngine: memory, mcpServer: { listToolsPayload: () => [] },
        fetchImpl: async (_, req) => {
          prompts.push(JSON.parse(req.body).messages.at(-1).content);
          return { ok: true, json: async () => ({ choices: [{ message: { role: 'assistant', content: 'SKIP' } }] }) };
        },
      });
    const gw = new QqBotGateway({ config, memoryEngine: memory, runtimeAdapter: adapter, logger: () => {} });
    const run = (batch) => gw._runWake(group, { batch, wakeMs: nowMs, reasons: ['at_mention'] });
    for (let i = 0; i < 6; i++) await run([add('@ME 回合' + i, 100 - i, { atSelf: true })]);
    const first = add('@ME 我来补充', 15, { atSelf: true });
    const filler = Array.from({ length: 17 }, (_, i) => add('其他内容' + i, 12, { userId: peer }));
    const last = add('具体是这一点', 8);
    add('😀'.repeat(2000), 3, { isSelf: true });
    await run([first, ...filler, last]);
    assert.equal(prompts.length, 7);
    assert.match(prompts[5], /^\[DELTA /);
    const frame = prompts[6];
    assert.match(frame, /^\[PROTOCOL\]/);
    assert.match(frame, /我来补充[\s\S]*具体是这一点/);
    assert.ok(frame.includes('本轮接#' + first.seq + '、'));
    assert.ok(frame.includes('#' + last.seq + '，穿插的 ME 已发'));
    assert.match(frame, /也在聊/);
  });
}

test('A short reply points to the actual quoted line, including an ongoing human-led sleep topic', (t) => {
  const { add, pack } = fixture(t);
  const a = add('说说新的一集吧', 24);
  const cursor = pack([a]);
  const quoted = add('你觉得结尾怎么样', 10, { isSelf: true, msgId: 't1' });
  const m = add('@ME ？', 8, { replyToMsgId: quoted.msgId });
  const delta = pack([m], { cursor });
  assert.ok(delta.text.includes('#' + m.seq + ' 在回#' + quoted.seq));
  assert.match(delta.text, /也在聊.*续聊，别另起寒暄/);
  const rest = add('昨天睡得好吗', 5, { isSelf: true, msgId: 't2' });
  const reply = add('@ME 还行', 2, { replyToMsgId: rest.msgId });
  assert.doesNotMatch(pack([reply], { cursor: delta }).text, /别另起寒暄|已问过作息/);
});

test('Nighttime deltas carry the conversation through a speaker switch and a quote from the previous turn', (t) => {
  const { add, pack } = fixture(t);
  add('更早的发言', 840);
  const a = add('说到这道题', 40, { userId: peer });
  const start = pack([a]);
  const b = add('我也试了一下', 21);
  const oldReply = add('答案算出来了吗', 18, { isSelf: true, msgId: 't1' });
  const switched = pack([b], { cursor: start, recentMessages: [a, b] });
  assert.match(switched.text, /续聊，别另起寒暄/);
  assert.doesNotMatch(switched.text, /也在聊/);
  const middle = add('没那么快', 15);
  const prior = pack([middle], { cursor: switched });
  const last = add('@ME 算出来了', 9, { replyToMsgId: oldReply.msgId });
  const delta = pack([last], { cursor: prior });
  assert.match(delta.text, /刚才也在聊.*续聊，别另起寒暄/);
  assert.doesNotMatch(delta.text, /在回#|答案算出来了吗/);
  const other = add('睡得还好吗', 7, { isSelf: true, msgId: 't2' });
  const delivered = pack([], { cursor: delta });
  const reply = add('@ME 还行', 1, { replyToMsgId: other.msgId });
  assert.doesNotMatch(pack([reply], { cursor: delivered }).text, /另起寒暄|已问过作息/);
});

test('Four pinned lines cannot displace the final clarification from a compact focus list', (t) => {
  const { add, pack } = fixture(t);
  const a = add('@ME 第一问', 16);
  const questions = Array.from({ length: 3 }, (_, i) => add('问题' + i, 14 - i, { userId: peer }));
  const b = add('最后补充', 5);
  const batch = [a, ...questions, b];
  const p = pack(batch, { prioritySeqs: batch.slice(0, 4).map((m) => m.seq) });
  const refs = p.text.match(/本轮接([#、\d]+)/)[1].split('、');
  assert.deepEqual(refs, [a, questions[1], questions[2], b].map((m) => '#' + m.seq));
});

test('Peer replies appended during debounce stay in context without taking over the conversation', async (t) => {
  const { config, memory, add } = fixture(t);
  let turn;
  const gw = new QqBotGateway({ config, memoryEngine: memory, logger: () => {}, runtimeAdapter: {
    runChatTurn: async (ctx) => { turn = ctx; return { ok: true }; },
  } });
  t.after(() => gw.router.stopAll());
  const ask = add('@ME 手工课还有位置吗', 5, { atSelf: true, msgId: 'ask' });
  const continuation = add('我想报名', 4);
  const quote = add('咖啡喝了吗', 3, { userId: peer, replyToMsgId: ask.msgId });
  const at = add('@u100000002 还有甜点', 2, { atUserIds: [peer] });
  memory.upsertFact({ scope: group, entityId: peer, content: '咖啡配甜点' });
  for (const m of [ask, continuation, quote, at]) assert.ok(gw.router.handleIncomingMessage(m).accepted);
  await gw.router._flushWake(group);
  assert.deepEqual(turn.incomingSeqs, [ask.seq, continuation.seq]);
  assert.ok(turn.prioritySeqs.includes(continuation.seq));
  const p = packChatTurn(memory, config, resolveChatFrame(memory, config, { chatKey: group }), turn);
  assert.deepEqual(p.autoRecalls, []);
  assert.match(p.text, /咖啡喝了吗[\s\S]*还有甜点/);
  assert.deepEqual(p.text.match(/本轮接([#、\d]+)/)[1].split('、'), ['#' + ask.seq, '#' + continuation.seq]);
});
