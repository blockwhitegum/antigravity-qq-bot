import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { packChatTurn, resolveChatFrame } from '../src/memory/chat-context.mjs';
import { packMessageLines } from '../src/memory/prompt-packer.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';

const group = 'group:200000001';
const other = 'group:200000002';
const user = '100000001';
const peer = '100000002';
const dm = 'private:' + user;
const cfg = deepMerge(DEFAULT_CONFIG, {
  allow: { groups: ['200000001', '200000002'], private: [user, peer] },
  runtime: { archiveRetiredEpisodes: false },
});

function fixture(t) {
  const memory = new CognitiveMemoryEngine(':memory:');
  t.after(() => memory.close());
  const add = (chatKey, content, userId = user, extra = {}) => {
    const { seq } = memory.ingestMessage({ chatKey, userId, content, ...extra });
    return { seq, chatKey, userId, content, tsMs: Date.now() };
  };
  const pack = (chatKey, cursor) => packChatTurn(memory, cfg, resolveChatFrame(memory, cfg, { chatKey }), {
    recentMessages: memory.getRecentMessages(chatKey), cursor,
  });
  return { memory, add, pack };
}

test('Personal facts accept user_id and all numeric entity spellings, never mix people', async (t) => {
  const { memory, add } = fixture(t);
  const { server } = createQqHubMcpServer({ config: cfg, memoryEngine: memory, controlToken: 'isolated_test_only' });
  const call = async (name, args) => JSON.parse((await server.callToolDirect(name, { chat_key: group, ...args })).content[0].text);
  add(group, '我喜欢抹茶');
  add(group, '我也喜欢抹茶', peer);
  const first = await call('memory_mutate', { action: 'upsert_fact', user_id: 'u' + user, content: '偏好抹茶' });
  memory.upsertFact({ scope: group, entityId: peer, content: '抹茶蛋糕' });
  for (const id of [user, 'user:' + user, 'u' + user]) {
    assert.equal(memory.upsertFact({ scope: group, entityId: id, content: '偏好抹茶' }).id, first.id);
    const result = await call('memory_recall', { user_id: id, query: '抹茶', include_raw_messages: true });
    assert.deepEqual(result.facts.map((f) => f.id), [first.id]);
    assert.deepEqual(result.rawMessages.map((m) => m.userId), [user]);
    assert.equal(result.facts[0].entity, 'user:' + user);
  }
  // Existing databases can still contain the older alias.
  memory.db.prepare('UPDATE memories SET entity_id = ? WHERE id = ?').run('u' + user, first.id);
  assert.equal(memory.listValidFacts(group, { entityId: user })[0].id, first.id);
  assert.equal(memory.recall({ chatKey: group, query: '', userId: user }).facts[0].id, first.id);
});

test('Private memory takes priority. Shared group facts, cards, slang and files keep provenance in deltas', (t) => {
  const { memory, add, pack } = fixture(t);
  add(group, '群里约咖啡');
  add(other, '另一个群', peer);
  add(dm, '咖啡');
  memory.setCoreBlock(dm, 'group_core', '私人笔记');
  memory.setCoreBlock(group, 'group_core', '周日聚会');
  memory.setCoreBlock(other, 'group_core', '不可见的安排');
  memory.upsertMemberCard(group, user, { cardText: '这是一张非常长的群名片' });
  memory.upsertMemberCard(dm, user, { cardText: '私聊卡' });
  memory.upsertFact({ scope: dm, entityId: user, content: '咖啡私聊偏好' });
  memory.upsertFact({ scope: group, entityId: user, content: '咖啡群聊偏好' });
  memory.upsertFact({ scope: other, entityId: user, content: '咖啡不可见' });
  const first = pack(dm);
  assert.match(first.text, /PrivateCore:\n私人笔记/);
  assert.match(first.text, /私聊卡/);
  assert.doesNotMatch(first.text, /长的群名片|不可见/);
  assert.ok(first.text.indexOf('咖啡私聊偏好') < first.text.indexOf('咖啡群聊偏好'));
  assert.match(first.text, /user:100000001\|group:200000001\] 咖啡群聊偏好/);
  memory.upsertFact({ scope: group, entityId: peer, content: '红茶新活动' });
  memory.upsertSlang(group, '红茶', '测试含义');
  memory.setCoreBlock(group, 'group_core', '周一聚会');
  add(group, '文件', peer, { msgId: 'm2', media: [{ type: 'file', name: '菜单.pdf' }] });
  add(dm, '红茶');
  const delta = pack(dm, first);
  assert.match(delta.text, /group:200000001\] 红茶新活动/);
  assert.match(delta.text, /\[group:200000001\] 红茶: 测试含义/);
  assert.match(delta.text, /SharedGroupContext\(group:200000001\):\n周一聚会/);
  assert.match(delta.text, /菜单.pdf/);
  assert.doesNotMatch(delta.text, /咖啡群聊偏好|咖啡私聊偏好|私人笔记/);
  add(dm, '红茶还是咖啡');
  const again = pack(dm, delta);
  assert.doesNotMatch(again.text, /菜单.pdf|聚会|红茶新活动|咖啡群聊偏好|私聊卡/);
  const groupPrompt = pack(group);
  assert.doesNotMatch(groupPrompt.text, /私聊卡|私人笔记|咖啡私聊偏好/);
  assert.ok(!memory.recall({ chatKey: group, extraScopes: [dm], query: '咖啡' }).facts.some((f) => f.scope === dm));
});

test('Noisy windows do not reinforce guesses. Superseded IDs are invalidated during an active episode', (t) => {
  const { memory, add, pack } = fixture(t);
  const fact = memory.upsertFact({ scope: group, entityId: user, content: '周末约羽毛球' });
  add(group, '@ME [图片]');
  assert.equal(pack(group).autoRecalls.length, 0);
  add(group, '无关话题');
  assert.equal(pack(group).autoRecalls.length, 0);
  add(group, '周末羽毛球');
  const first = pack(group);
  assert.equal(first.autoRecalls[0].id, fact.id);
  assert.equal(memory.listValidFacts(group)[0].accessCount, 0);
  memory.upsertFact({ scope: group, entityId: user, content: '周末改成网球', supersedeId: fact.id });
  add(group, '周末网球');
  const delta = pack(group, first);
  assert.ok(delta.text.includes('No longer valid: ' + fact.id));
  assert.match(delta.text, /周末改成网球/);
  assert.doesNotMatch(delta.text, /周末约羽毛球/);
});

test('A generated card alone cannot establish membership. A revoked group disappears immediately', (t) => {
  const { memory, add } = fixture(t);
  memory.upsertMemberCard(group, user, { cardText: '仅资料' });
  const before = resolveChatFrame(memory, cfg, { chatKey: dm });
  assert.deepEqual(before.sharedGroups, []);
  add(group, '参与');
  const joined = resolveChatFrame(memory, cfg, { chatKey: dm });
  assert.deepEqual(joined.sharedGroups, [group]);
  const denied = resolveChatFrame(memory, deepMerge(cfg, { deny: { groups: ['200000001'] } }), { chatKey: dm });
  assert.deepEqual(denied.sharedGroups, []);
  assert.notEqual(denied.coreHash, joined.coreHash);
});

test('Persisted delivery cursor preserves same-timestamp burst and skips already delivered context', async (t) => {
  const { memory, add } = fixture(t);
  const tsMs = Date.now();
  const prompts = [];
  const create = () => new AntigravityRuntimeAdapter({
    config: cfg, memoryEngine: memory, pollMs: 2, initialGraceMs: 0, lsAddress: '', csrfToken: '',
    execImpl: async (_, args) => {
      if (args[0] === 'get-conversation-metadata') return { stdout: 'RUN_STATE_IDLE' };
      prompts.push(args.at(-1));
      return { stdout: '22222222-2222-4222-8222-222222222222' };
    },
  });
  const run = () => create().runChatTurn({ chatKey: dm, recentMessages: memory.getRecentMessages(dm), nowMs: tsMs });
  memory.upsertFact({ scope: dm, entityId: user, content: '私人咖啡偏好' });
  add(dm, '第一条咖啡', user, { tsMs });
  await run();
  add(dm, '第二条咖啡', user, { tsMs });
  add(dm, '第三条咖啡', user, { tsMs });
  assert.ok((await run()).reusedEpisode);
  assert.match(prompts[0], /私人咖啡偏好/);
  assert.doesNotMatch(prompts[1], /第一条|私人咖啡偏好/);
  assert.match(prompts[1], /第二条[\s\S]*第三条/);
});

test('Changed dates or polarity cannot be merged away as a near-duplicate', (t) => {
  const { memory } = fixture(t);
  const store = (content) => memory.upsertFact({ scope: group, entityId: user, content });
  const first = store('约好周五晚上七点在体育馆打羽毛球然后一起吃火锅，日期是12.25');
  const second = store('约好周五晚上七点在体育馆打羽毛球然后一起吃火锅，日期是12.26');
  assert.notEqual(first.id, second.id);
  const third = store('约好周五晚上七点在体育馆打羽毛球然后不一起吃火锅，日期是12.26');
  assert.notEqual(third.id, second.id);
});

test('Raw archive and FTS commit together; oversized messages keep a bounded prompt and a pinned mention', (t) => {
  const { memory, add } = fixture(t);
  const first = add(group, '@ME 看一下');
  const second = add(group, '😀'.repeat(9000));
  const text = packMessageLines([first, second], { maxChars: 180, prioritySeqs: [first.seq] });
  assert.ok(text.length <= 180);
  assert.match(text, /@ME 看一下/);
  assert.ok(text.isWellFormed());
  memory.db.exec('DROP TABLE messages_fts');
  assert.throws(() => add(group, 'rollback'));
  assert.equal(memory.getRecentMessages(group).length, 2);
});

test('Shared files stay discoverable after a long picture burst and each file is injected once', (t) => {
  const { memory, add, pack } = fixture(t);
  add(group, '附件', user, { msgId: 'file1', media: [{ type: 'file', name: '甲.pdf' }, { type: 'file', name: '乙.csv' }] });
  add(other, '无关附件', peer, { msgId: 'file2', media: [{ type: 'file', name: '禁止访问.pdf' }] });
  for (let i = 0; i < 125; i++) add(group, '照片' + i, peer, { media: [{ type: 'image', name: i + '.jpg' }] });
  assert.deepEqual(memory.getRecentMediaIndex([group]).map((f) => f.name), ['甲.pdf', '乙.csv']);
  assert.equal(memory.getRecentMediaIndex([group], { types: ['image'], limit: 1 })[0].name, '124.jpg');
  add(dm, '附件');
  const first = pack(dm);
  assert.match(first.text, /甲.pdf/);
  assert.match(first.text, /乙.csv/);
  assert.doesNotMatch(first.text, /禁止访问/);
  add(dm, '继续');
  assert.doesNotMatch(pack(dm, first).text, /SharedGroupFiles/);
});

test('Detail omits transport-only media data and follows a changed whitelist immediately', async (t) => {
  const { memory, add } = fixture(t);
  const hub = createQqHubMcpServer({ config: cfg, memoryEngine: memory, controlToken: 'isolated_test_only' });
  add(group, '新附件', user, {
    msgId: 'm1', media: [{ type: 'file', name: '文件.pdf', localPath: '/private/document', url: 'https://example.invalid/local' }],
  });
  const detail = async () => JSON.parse((await hub.server.callToolDirect('qq_context', {
    chat_key: dm, action: 'message_detail', msg_id: 'm1',
  })).content[0].text);
  assert.deepEqual((await detail()).message.media, [{ type: 'file', name: '文件.pdf' }]);
  hub.updateConfig(deepMerge(cfg, { deny: { groups: ['200000001'] } }));
  assert.equal((await detail()).ok, false);
  assert.equal(memory.getMessageByMsgId(group, 'm1').media[0].localPath, '/private/document');
});

test('Shared affinity uses chat-local names and clears a retracted profile on the next turn', (t) => {
  const { memory, add, pack } = fixture(t);
  add(group, '你好', user, { senderName: '群中称呼' });
  memory.upsertMemberCard(group, user, { cardText: '曾经的兴趣' });
  add(dm, '晚上好', user, { senderName: '私聊称呼' });
  const first = pack(group);
  assert.match(first.text, /群中称呼/);
  assert.doesNotMatch(first.text, /私聊称呼/);
  assert.match(pack(dm).text, /私聊称呼/);
  memory.upsertMemberCard(group, user, { cardText: '' });
  add(group, '现在呢', user, { senderName: '群中新称呼' });
  const delta = pack(group, first);
  assert.match(delta.text, /No longer valid: speaker card u100000001/);
  assert.doesNotMatch(delta.text, /私聊称呼|曾经的兴趣/);
  assert.match(delta.text, /群中新称呼/);
});
