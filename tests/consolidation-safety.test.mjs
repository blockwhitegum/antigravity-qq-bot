import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { selectConsolidationBatch, selectConsolidationFacts, buildConsolidationPrompt } from '../src/memory/consolidator.mjs';
import { planFactRepairs, applyFactRepairs } from '../src/memory/legacy-facts.mjs';
import { resolveTranscriptPaths } from '../src/runtime/transcript-reader.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';

const user = '100000001';
const group = 'group:200000001';
const dm = 'private:' + user;

function fixture(t, runtime = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cons-'));
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: [user] },
    control: { token: 'synthetic_test_control' },
    memory: { consolidation: { enabled: true, useLlm: true, minNewMessages: 8, idleTriggerMs: 1000 } },
    _meta: { dbPath: ':memory:', dataDir: dir, personaPath: '', configPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, runtimeAdapter: runtime, logger: () => {} });
  const add = (content, chatKey = group, isSelf = false) => mem.ingestMessage({
    chatKey, userId: isSelf ? 'self' : user, senderName: '甲', content, isSelf, tsMs: Date.now() - 5000,
  }).seq;
  t.after(() => { mem.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, cfg, mem, gw, add };
}

test('Long-idle tails are eligible, but bot-only batches never invoke a model', async (t) => {
  let calls = 0;
  const { add, mem, gw } = fixture(t, { runConsolidationTurn: async () => { calls++; return { ok: true }; } });
  add('回头见', dm, true);
  add('我喜欢西瓜');
  const result = await gw.triggerConsolidation();
  assert.equal(calls, 1);
  assert.deepEqual(result.runs.map((r) => r.mode).sort(), ['llm', 'self_only']);
  assert.equal(mem.getUnconsolidatedMessages(dm).length, 0);
  assert.equal(mem.getUnconsolidatedMessages(group).length, 0);
});

test('An untouched interruption gets one retry, and late arrivals survive fallback', async (t) => {
  let calls = 0;
  const { add, mem, gw } = fixture(t, {
    runConsolidationTurn: async () => {
      if (++calls === 2) add('新到的消息');
      throw new Error('unavailable');
    },
  });
  const seq = add('我喜欢冬瓜');
  assert.equal((await gw.triggerConsolidation(group)).runs[0].mode, 'deferred');
  assert.equal(mem.getUnconsolidatedMessages(group).length, 1);
  const result = (await gw.triggerConsolidation(group)).runs[0];
  assert.equal(result.mode, 'heuristic');
  assert.equal(result.throughSeq, seq);
  assert.deepEqual(mem.getUnconsolidatedMessages(group).map((m) => m.content), ['新到的消息']);
  assert.deepEqual(mem.listValidFacts(group)[0].evidenceSeqs, [seq]);
  assert.equal(calls, 2);
});

test('Partial consolidation retains completed writes without duplicate summaries or card changes', async (t) => {
  const { add, mem, gw } = fixture(t, {
    runConsolidationTurn: async () => {
      mem.upsertFact({ scope: group, entityId: group, kind: 'episode', content: '已有摘要' });
      add('下一批');
      return { ok: false, confirmedMutations: 1 };
    },
  });
  for (let i = 0; i < 4; i++) add('我喜欢蓝色' + i);
  const result = (await gw.triggerConsolidation(group)).runs[0];
  assert.equal(result.mode, 'partial');
  assert.deepEqual(mem.listValidFacts(group).map((f) => f.content), ['已有摘要']);
  assert.equal(mem.listMemberCards(group)[0].cardText, '');
  assert.deepEqual(mem.getUnconsolidatedMessages(group).map((m) => m.content), ['下一批']);
});

test('Consolidation keeps an ordered bounded prefix and relevant same-chat facts', (t) => {
  const { add, mem } = fixture(t);
  for (let i = 0; i < 20; i++) {
    add('远足' + '春'.repeat(540) + i);
    mem.upsertFact({ scope: group, entityId: 'user:' + user, content: '远足路线' + i + '步' + '田'.repeat(130) });
  }
  mem.upsertFact({ scope: dm, entityId: user, content: '远足私聊' });
  const messages = mem.getUnconsolidatedMessages(group);
  const batch = selectConsolidationBatch(messages);
  assert.ok(batch.length > 0 && batch.length < messages.length);
  assert.deepEqual(batch, messages.slice(0, batch.length));
  const facts = selectConsolidationFacts(mem, group, batch);
  assert.ok(facts.length && facts.length <= 12);
  const built = buildConsolidationPrompt({
    chatKey: group, existingFacts: facts, groupCore: mem.getCoreBlock(group, 'group_core'), messages: batch, budgets: mem.budgets,
  });
  assert.doesNotMatch(built.prompt, /远足私聊/);
  assert.equal(built.throughSeq, batch.at(-1).seq);
  assert.ok(built.prompt.split('[NEW_MESSAGES_BATCH')[1].split('\n').slice(1).join('\n').length <= 6400);
  assert.ok(built.prompt.split('[EXISTING_RELEVANT_FACTS]\n')[1].split('\n\n')[0].length <= 1400);
});

test('MCP accepts local evidence, strips the tags and refuses a foreign message sequence', async (t) => {
  const { add, mem, gw } = fixture(t);
  const seq = add('我喜欢菠萝');
  const other = add('我喜欢荔枝', dm);
  const write = (evidence) => gw.handleMemoryMutate({
    action: 'upsert_fact', chat_key: group, kind: 'preference', user_id: 'u' + user, content: evidence + ' 甲喜欢菠萝',
  });
  assert.equal((await write('[#' + other + ']')).ok, false);
  assert.equal((await write('[#' + seq + ']')).ok, true);
  const [f] = mem.listValidFacts(group);
  assert.equal(f.content, '甲喜欢菠萝');
  assert.deepEqual(f.evidenceSeqs, [seq]);
  assert.equal(f.entityId, 'user:' + user);
});

test('An ambiguous send RPC never falls through to a second transport', async (t) => {
  const { cfg, mem } = fixture(t);
  let calls = 0;
  let refused = false;
  const { server } = createQqHubMcpServer({
    config: cfg, memoryEngine: mem, controlToken: 'synthetic_test_control',
    controlFetch: async () => { throw Object.assign(new Error('offline'), { cause: { code: refused ? 'ECONNREFUSED' : 'ECONNRESET' } }); },
    onebotClient: { sendMessages: async () => { calls++; return { ok: true }; } },
  });
  const send = () => server.callToolDirect('qq_send', { chat_key: group, messages: '你好' });
  assert.equal(JSON.parse((await send()).content[0].text).ok, false);
  assert.equal(calls, 0);
  refused = true;
  assert.equal(JSON.parse((await send()).content[0].text).ok, true);
  assert.equal(calls, 1);
});

function legacyFixture(t) {
  const { mem, dir, add } = fixture(t);
  const seq = add('我喜欢草莓');
  const id = '12345678-1234-4234-8234-123456789012';
  const header = '[#' + seq + ' 12:00 -1m] 甲(u' + user + '): 我喜欢草莓';
  const steps = [{ type: 'USER_INPUT', content: header }];
  const { compact } = resolveTranscriptPaths(id, dir);
  fs.mkdirSync(path.dirname(compact), { recursive: true });
  mem.db.prepare('INSERT INTO turn_traces (id,chat_key,conversation_id,prompt_sent,ts_ms) VALUES (?,?,?,?,?)')
    .run('t', group, id, header, Date.now());
  function addFact(content, { kind = 'preference', uid = user, status = 'DONE', scope = group } = {}) {
    const fact = mem.upsertFact({ scope, entityId: scope, kind, content });
    const args = { action: 'upsert_fact', user_id: uid, content, kind, chat_key: scope };
    steps.push({
      type: 'PLANNER_RESPONSE', tool_calls: [{
        name: 'mcp_qq-agent_qq-hub_memory_mutate',
        args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, JSON.stringify(v)])),
      }],
    });
    steps.push({ type: 'GENERIC', status, content: 'Completed At: 12:00\n' + JSON.stringify(fact) });
    fs.writeFileSync(compact, steps.map((s) => JSON.stringify(s)).join('\n'));
    return fact.id;
  }
  const plan = () => planFactRepairs(mem.db, { appDataDir: dir }).changes;
  return { mem, plan, addFact };
}

test('Historical attribution requires a matching ID, witness, scope, kind and successful receipt', (t) => {
  const { mem, plan, addFact } = legacyFixture(t);
  const correct = addFact('喜欢草莓');
  addFact('喜欢西瓜', { uid: '100000002' });
  addFact('群体摘要', { kind: 'episode' });
  addFact('喜欢香蕉', { scope: dm });
  addFact('喜欢荔枝', { status: 'ERROR' });
  mem.forgetFact(group, addFact('曾经喜欢葡萄'));
  const changes = plan();
  assert.deepEqual(changes.map((c) => c.id), [correct]);
  assert.equal(applyFactRepairs(mem.db, changes), 1);
  assert.deepEqual(plan(), []);
  const [fact] = mem.listValidFacts(group, { entityId: user });
  assert.equal(fact.id, correct);
  assert.equal(mem.db.prepare('SELECT entity_id FROM memories_fts WHERE memory_id=?').get(correct).entity_id, 'user:' + user);
  assert.equal(mem.upsertFact({ scope: group, entityId: user, kind: 'preference', content: fact.content }).id, correct);
});

test('A concurrent correction rolls the entire historical repair back', (t) => {
  const { mem, plan, addFact } = legacyFixture(t);
  addFact('喜欢草莓');
  const other = addFact('喜欢芒果');
  const changes = plan();
  assert.equal(changes.length, 2);
  mem.forgetFact(group, other);
  assert.throws(() => applyFactRepairs(mem.db, changes), /conflict/);
  assert.equal(mem.listValidFacts(group, { entityId: user }).length, 0);
  assert.equal(mem.db.prepare('SELECT count(*) n FROM memories_fts WHERE entity_id != scope').get().n, 0);
});

test('A preference must cite its own speaker. One user cannot supersede another', async (t) => {
  const { add, mem, gw } = fixture(t);
  const seq = add('我喜欢海边');
  const wrong = await gw.handleMemoryMutate({
    action: 'upsert_fact', chat_key: group, kind: 'preference', user_id: '100000002',
    content: '[#' + seq + '] 喜欢海边',
  });
  assert.equal(wrong.ok, false);
  const old = mem.upsertFact({ scope: group, entityId: user, content: '喜欢海边' });
  assert.equal(mem.upsertFact({ scope: group, entityId: '100000002', content: '喜欢草原', supersedeId: old.id }).ok, false);
  assert.equal(mem.upsertFact({ scope: dm, entityId: user, content: '喜欢草原', supersedeId: old.id }).ok, false);
  assert.equal(mem.listValidFacts(group)[0].id, old.id);
  assert.equal(mem.listValidFacts(dm).length, 0);
  assert.equal(mem.upsertFact({ scope: group, entityId: 'u' + user, content: '喜欢森林', supersedeId: old.id }).ok, true);
});
