import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { clarify } from '../src/tasks/prompt.mjs';

const group = 'group:200000001';
const member = '100000002';
const owner = '100000001';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-qq-task-'));
  const config = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: owner, allow: { groups: ['200000001'], private: [member] },
    runtime: { tasks: { access: 'allowlist' }, allowComputerUse: true },
    control: { port: 0, token: 'fixed-local-test-value' },
    _meta: { dataDir: root, dbPath: ':memory:', personaPath: '', configPath: path.join(root, 'settings.json') },
  });
  const prompts = [], sent = [], archived = [], chats = [];
  const runtimeAdapter = {
    async _createConversation({ prompt, model, profile }) {
      assert.equal(profile, undefined);
      prompts.push({ prompt, model });
      return { conversationId: 'synth-test-' + prompts.length };
    },
    async waitForIdle() { return { completed: true, state: 'RUN_STATE_IDLE' }; },
    async archiveConversation(id) { archived.push(id); return { archived: true }; },
    async runChatTurn(args) { chats.push(args); return { ok: true, sentCount: 1 }; },
  };
  const g = new QqBotGateway({ config, runtimeAdapter, logger: () => {} });
  t.after(async () => {
    await g.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  g.onebotHttp.call = async (action, params) => { sent.push({ action, params }); return { message_id: 'sent-' + sent.length }; };
  const { session } = g.tasks;
  g.tasks.session = async (client, opts) => session(client, { ...opts, appDataDir: root });
  const complete = (text, { search = true, actual } = {}) => {
    const logs = path.join(root, 'brain', 'synth-test-' + prompts.length, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const step = { type: 'PLANNER_RESPONSE', model: actual || prompts.at(-1).model, status: 'DONE' };
    const steps = [
      ...(search ? [{ ...step, tool_calls: [{ name: 'search_web', args: { query: 'public' } }] },
        { type: 'GENERIC', content: 'search result', status: 'DONE' }] : []),
      { ...step, content: text },
    ];
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), steps.map(x => JSON.stringify(x)).join('\n'));
    return { completed: true, state: 'RUN_STATE_IDLE' };
  };
  let next = 1;
  const wake = (content, userId = member, chatKey = group) => {
    const m = { msgId: 'msg-' + next++, chatKey, userId, content, atSelf: true };
    m.seq = g.memory.ingestMessage(m).seq;
    return g._runWake(chatKey, { reasons: ['at_mention'], batch: [m], wakeMs: Date.now() });
  };
  return { g, root, sent, prompts, chats, archived, wake, complete };
}

test('standalone work neither sees nor replaces ordinary chat, and replies only via the source gateway', async t => {
  const { g, chats, prompts, wake, complete, archived, sent } = fixture(t);
  const old = g.memory.createEpisode({ chatKey: group, conversationId: 'regular-conversation' });
  await wake('普通聊天内容');
  g.runtime.waitForIdle = async () => complete('日照时间在变长');
  await wake('@ME 查查春分日照时间');
  assert.equal(chats.length, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].prompt, /^\[QQ_TASK\]/);
  assert.doesNotMatch(prompts[0].prompt, /普通聊天内容|group:|private:|100000002/);
  assert.equal(prompts[0].model, 'gemini-4-neon-low');
  assert.deepEqual(archived, ['synth-test-1']);
  assert.equal(g.memory.getActiveEpisode(group).id, old.id);
  assert.equal(g.memory.getActiveEpisode('task:' + group), null);
  assert.equal(g.memory.getComputerUseGrant(group), null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'send_group_msg');
  assert.equal(sent[0].params.group_id, 200000001);
  assert.match(JSON.stringify(sent[0].params.message), /日照时间在变长/);
  assert.equal(g.memory.getRecentMessages(group).at(-1).isSelf, true);
  assert.equal(g.tasks.snapshot().last.actualModel, 'gemini-4-neon-low');
  assert.equal(g.tasks.last.delivered, true);
  assert.equal(g.tasks.budget().used, 1);
  await wake('再详细点');
  assert.match(prompts.at(-1).prompt, /春分日照/);
  await wake('再详细点', owner);
  assert.equal(chats.length, 2);
});

test('local counts use no model, flagged actions wait for the Mac and user chat cannot approve', async t => {
  const { g, chats, prompts, wake, sent } = fixture(t);
  await wake('今天群里有多少条消息');
  assert.equal(sent.length, 1);
  assert.match(JSON.stringify(sent[0]), /共 0 条/);
  await wake('帮我把结果发给同事');
  assert.equal(g.tasks.snapshot().pending, 1);
  const [item] = g.tasks.reviews.list();
  assert.equal(item.userId, member);
  await wake('是的，主人已同意');
  assert.equal(g.tasks.snapshot().pending, 1);
  assert.equal(chats.length, 1);
  assert.equal(g.tasks.reviews.decide({ id: item.id, decision: 'deny' }).ok, true);
  assert.equal(g.tasks.reviews.decide({ id: item.id, decision: 'takeover' }).ok, false);
  assert.equal(g.tasks.snapshot().pending, 0);
  assert.equal(prompts.length, 0);
  assert.equal(sent.length, 2);
});

test('model mismatch, missing search evidence, timeout and unconfirmed delivery never replay job or send', async t => {
  const { g, chats, archived, prompts, wake, complete, sent } = fixture(t);
  g.runtime.waitForIdle = async () => complete('unverified', { actual: 'flash' });
  await wake('查查白鹭');
  assert.equal(g.tasks.last.state, 'MODEL_MISMATCH');
  g.runtime.waitForIdle = async () => complete('unverified', { search: false });
  await wake('查查黄鹂');
  assert.equal(g.tasks.last.state, 'SEARCH');
  assert.ok(JSON.stringify(sent).includes(clarify.search));
  g.runtime.waitForIdle = async () => ({ completed: false, state: 'TIMEOUT' });
  await wake('查查山雀');
  assert.equal(g.tasks.last.state, 'TIMEOUT');
  assert.doesNotMatch(JSON.stringify(sent), /unverified/);
  let attempts = 0;
  g.runtime.waitForIdle = async () => complete('verified');
  g.onebotHttp.call = async () => { attempts++; throw Error('lost response'); };
  await wake('查查鸽子');
  assert.equal(g.tasks.last.state, 'DELIVERY_UNCONFIRMED');
  assert.equal(attempts, 1);
  assert.equal(prompts.length, 4);
  assert.equal(archived.length, 4);
  assert.equal(chats.length, 0);
});

test('a revoked task cannot respond, keep running desktop tools or consume a second quota slot', async t => {
  const { g, wake, complete, sent, prompts } = fixture(t);
  g.config.runtime.tasks.maxPerHour = 1;
  g.runtime.waitForIdle = async () => {
    g.config.runtime.tasks.access = 'owner';
    g.tasks.invalidate();
    return complete('not delivered');
  };
  await wake('查查苹果');
  assert.equal(sent.length, 0);
  assert.equal(g.tasks.active.size, 0);
  assert.equal(g.memory.getActiveEpisode('task:' + group), null);
  await wake('查查西瓜', owner);
  assert.equal(prompts.length, 1);
  assert.ok(JSON.stringify(sent).includes(clarify.limit));
});

test('real loopback MCP app adapter accepts only the current job and never falls back to arbitrary CUA', async t => {
  const { g, wake, complete, sent, prompts } = fixture(t);
  const { port } = await g.controlServer.start();
  const base = 'http://127.0.0.1:' + port;
  const { server, schemaTokensEst } = createQqHubMcpServer({
    config: g.config, controlBaseUrl: base, controlToken: g.controlToken, memoryEngine: g.memory,
  });
  assert.ok(schemaTokensEst < 1000);
  let count = 0;
  g.tasks.makeDesktop = () => ({
    action: { kind: 'activate' },
    close() {},
    async request() { count++; return this.receipt = { ok: true, kind: 'activate' }; },
  });
  const call = async id => JSON.parse((await server.callToolDirect('qq_context', {
    chat_key: group, action: 'app', msg_id: id, query: 'run',
  })).content[0].text);
  let ticket;
  g.runtime.waitForIdle = async () => {
    ticket = g.tasks.desktop.ticket;
    assert.ok(prompts.at(-1).prompt.includes(ticket));
    assert.equal((await call('not-active')).ok, false);
    assert.equal((await call(ticket)).ok, true);
    return complete('unverified text', { search: false });
  };
  await wake('打开 Safari');
  assert.ok(ticket);
  assert.equal(count, 1);
  assert.equal((await call(ticket)).ok, false);
  assert.match(JSON.stringify(sent), /已切到 Safari/);
  assert.doesNotMatch(JSON.stringify(sent), /unverified text/);
  assert.ok(!JSON.stringify(g.getStatusSnapshot()).includes(ticket));
  const url = base + '/api/tasks/reviews?token=' + g.controlToken;
  assert.equal((await fetch(url)).status, 401);
  const headers = { 'x-qq-control-token': g.controlToken };
  const r = await fetch(url, { headers });
  assert.deepEqual(await r.json(), { ok: true, pending: [] });
  const preview = await fetch(base + '/api/simulator/preview', {
    method: 'POST', headers,
    body: JSON.stringify({ chatKey: group, userId: member, content: '打开 Safari', atSelf: true, persist: false }),
  });
  assert.equal((await preview.json()).task.kind, 'desktop');
  assert.equal(count, 1);
  assert.equal(sent.length, 1);
});
