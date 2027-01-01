import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { evaluatePreToolUse } from '../src/hooks/pre-tool-guard.mjs';
import { parseStickerSend } from '../src/qq/sticker-command.mjs';
import { oneBotSegmentsToNtElements } from '../src/qq/native-ntqq/onebot-converter.mjs';
import { packChatTurn, resolveChatFrame } from '../src/memory/chat-context.mjs';
import { reactionIntent, MIN_CHAT_GAP, MIN_REPEAT_GAP } from '../src/memory/sticker-reactions.mjs';
import { runLocalDecoder } from '../src/memory/collection-python.mjs';

const group = 'group:200000001';
const dm = 'private:100000001';
const userId = dm.slice(8);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const md5 = (b) => createHash('md5').update(b).digest('hex');
const nowMs = Date.now();

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-reaction-'));
  const config = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: userId, allow: { groups: [group.slice(6)], private: [userId] },
    control: { token: 'isolated_test_only', port: 0 },
    _meta: { dbPath: ':memory:', dataDir: dir, personaPath: '' },
  });
  const gw = new QqBotGateway({ config, logger: () => {} });
  gw.onebotHttp.paceMs = 0;
  gw.onebotHttp.call = async () => { throw Error('No real QQ traffic'); };
  const { memory, memory: { stickers: album } } = gw;
  const localPath = path.join(dir, 'ntqq/Accounts/test/nt_data/Emoji/test/Ori/test.gif');
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, gif);
  const item = { type: 'image', summary: '[动画表情]', localPath, md5: md5(gif) };
  const msg = { chatKey: group, msgId: 'fake', userId, content: '哈哈哈哈', tsMs: nowMs };
  msg.seq = memory.ingestMessage({ ...msg, media: [item] }).seq;
  const root = async () => {
    const { host, port } = await gw.controlServer.start();
    config.control.port = port;
    const base = 'http://' + host + ':' + port;
    const headers = { 'x-qq-control-token': gw.controlToken };
    const api = (suffix, body) => fetch(base + '/api/collections/stickers' + suffix,
      { headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    return { base, api };
  };
  t.after(async () => { await gw.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { gw, config, dir, album, memory, item, msg, root };
}

async function ready(f) {
  f.album.configure({ collect: true });
  const id = await f.album.collect(f.msg, f.item);
  assert.match(id, /^s_[\da-f]{12}$/);
  assert.equal(f.album.edit({ id, label: '小小星', tags: ['好笑'] }).ok, true);
  f.album.begin(group, [f.msg]);
  const marker = '[[sticker:' + id + ']]';
  assert.ok(f.album.hint(group, [f.msg], { nowMs }).includes(marker));
  return { id, marker };
}

test('collect only marked, verified whitelisted Emoji originals and never ordinary photos, self echoes or symlinks', async (t) => {
  const { album, dir, msg, item, config } = fixture(t);
  assert.equal(await album.collect(msg, item), null);
  album.configure({ collect: true });
  for (const overrides of [{ isSelf: true }, { chatKey: 'group:200000002' }, { seq: undefined }]) {
    assert.equal(await album.collect({ ...msg, ...overrides }, item), null);
  }
  config.deny.users.push(userId);
  assert.equal(await album.collect(msg, item), null);
  config.deny.users.pop();
  const outside = path.join(dir, 'other.gif');
  fs.writeFileSync(outside, gif);
  const link = item.localPath + '.link';
  if (process.platform !== 'win32') fs.symlinkSync(outside, link);
  for (const overrides of [{ type: 'file' }, { summary: '[图片]' }, { summary: '这是表情包' },
    { localPath: outside }, { localPath: link }, { md5: 'f'.repeat(32) }]) {
    assert.equal(await album.collect(msg, { ...item, ...overrides }), null);
  }
  const bad = Buffer.alloc(50);
  fs.writeFileSync(item.localPath, bad);
  assert.equal(await album.collect(msg, { ...item, md5: md5(bad) }), null);
  const large = Buffer.from(gif);
  large.writeUInt16LE(2048, 6);
  fs.writeFileSync(item.localPath, large);
  assert.equal(await album.collect(msg, { ...item, md5: md5(large) }), null);
  assert.equal(album.list().length, 0);
});

test('deduplication, current eligibility, explicit deletion and never inheriting private metadata', async (t) => {
  const { album, config, msg, item } = fixture(t);
  album.configure({ collect: true });
  const [id, same] = await Promise.all([album.collect(msg, item), album.collect(msg, item)]);
  assert.equal(id, same);
  assert.equal(album.list().length, 1);
  assert.equal(album.hint(dm, [msg], { preview: true }), '');
  assert.equal(album.edit({ id, tags: ['person'] }).ok, false);
  assert.equal(album.edit({ id, label: userId, tags: ['好笑'] }).ok, false);
  assert.ok(album.edit({ id, tags: ['好笑'] }).ok);
  const hint = () => album.hint(dm, [msg], { preview: true });
  assert.ok(hint().includes(id));
  for (const token of [group, msg.content, userId, item.localPath]) assert.ok(!hint().includes(token));
  config.allow.groups = [];
  config.allowAllWhenEmpty = true;
  assert.equal(hint(), '');
  assert.equal(await album.collect({ ...msg, chatKey: dm, seq: 2 }, item), id);
  assert.ok(hint().includes(id));
  assert.equal(album.hint(group, [msg], { preview: true }), '');
  assert.ok(album.remove(id).ok);
  assert.ok(!album.image(id));
  assert.equal(await album.collect({ ...msg, chatKey: dm }, item), null);
});

test('local control only, scan and explicit image preview do not grant a turn', async (t) => {
  const { root, album, gw } = fixture(t);
  const { base, api } = await root();
  assert.equal((await fetch(base + '/api/collections/stickers?token=' + gw.controlToken)).status, 401);
  const scan = await (await api('', { action: 'scan' })).json();
  assert.deepEqual(scan, { ok: true, checked: 1, found: 1, added: 1 });
  assert.equal((await (await api('', { action: 'scan' })).json()).added, 0);
  const state = await (await api('')).json();
  const { id } = state.items[0];
  assert.ok(state.tags.includes('好笑'));
  assert.equal(JSON.stringify(state).includes(userId), false);
  assert.deepEqual(Buffer.from(await (await api('/image?id=' + id)).arrayBuffer()), gif);
  assert.equal((await api('/image?id=../../config.json')).status, 404);
  assert.ok((await (await api('', { action: 'edit', id, tags: ['好笑'] })).json()).ok);
  assert.equal((await album.deliver(group, id, () => assert.fail())).ok, false);
  assert.ok((await (await api('', { action: 'remove', id })).json()).ok);
  assert.equal((await api('/image?id=' + id)).status, 404);
});

test('new tag is bound to an inspected matching GIF in this turn, never an arbitrary caption or overwrite', async (t) => {
  const { gw, root, album, msg, item } = fixture(t);
  await root();
  album.configure({ collect: true });
  const id = await album.collect(msg, item);
  assert.equal(album.learn(group, id, '好笑').ok, false);
  assert.equal(await album.view(msg, item), null);
  album.begin(group, [msg]);
  assert.equal(await album.view({ ...msg, seq: msg.seq + 1 }, item), null);
  assert.equal(album.learn(group, id, '好笑').ok, false);
  try { await runLocalDecoder(['-c', 'from PIL import Image']); }
  catch { return t.skip('Optional local GIF decoder unavailable'); }
  gw.onebotHttp.call = async () => ({ ok: true, mimeType: 'image/png', base64: 'not-the-verified-image' });
  const mcp = gw.mcpBundle.server;
  const media = await mcp.callToolDirect('qq_context', { chat_key: group, action: 'image', msg_id: msg.msgId });
  assert.ok(JSON.parse(media.content[0].text).stickerHint.includes(id));
  assert.equal(media.content[1].mimeType, 'image/jpeg');
  assert.equal(Buffer.from(media.content[1].data, 'base64').readUInt16BE(0), 0xffd8);
  assert.equal(album.learn(dm, id, '好笑').ok, false);
  assert.equal(album.learn(group, id, '好笑、其他').ok, false);
  const tagged = await mcp.callToolDirect('memory_mutate', { chat_key: group, action: 'tag_sticker', term: id, meaning: '调皮、好笑' });
  assert.equal(JSON.parse(tagged.content[0].text).ok, true);
  assert.deepEqual(album.list()[0].tags, ['调皮', '好笑']);
  assert.equal(album.learn(group, id, '好笑').ok, false);
  album.end(group);
  assert.equal(await album.view(msg, item), null);
});

test('no offer for serious contexts, ordinary chatter, proactive or simulation grants', async (t) => {
  const f = fixture(t);
  const { id } = await ready(f);
  const { album, msg, memory, config } = f;
  album.end(group);
  for (const content of ['哈哈我住院了', '笑死了帮我查报错', '别再发搞笑表情包', '好嘞，认真一点', '今天天气真好',
    '斗图够了', '不斗图了', '为什么发这张搞笑表情包', '哈哈哈这段副歌音准如何', '嘿嘿帮我查书']) {
    assert.equal(reactionIntent([{ content }]), null);
  }
  assert.equal(reactionIntent([{ content: '哈哈哈哈', media: [f.item] }]), null);
  assert.equal(reactionIntent([{ userId, content: '笑死' }, { userId: '100000002', content: '嗯嗯' }]), null);
  assert.ok(reactionIntent([{ content: '能不能给我发个哭泣的表情包' }]).explicit);
  const frame = resolveChatFrame(memory, config, { chatKey: group });
  const pack = (extra) => packChatTurn(memory, config, frame, { recentMessages: [msg], nowMs, ...extra }).text;
  assert.ok(!pack({}).includes(id));
  assert.ok(!pack({ incomingSeqs: [msg.seq] }).includes(id));
  assert.ok(pack({ incomingSeqs: [msg.seq], preview: true }).includes(id));
  assert.equal((await album.deliver(group, id, () => assert.fail())).ok, false);
  album.begin(group, [msg]);
  assert.ok(pack({ incomingSeqs: [msg.seq] }).includes(id));
  album.edit({ id, enabled: false });
  assert.equal((await album.deliver(group, id, () => assert.fail())).ok, false);
});

test('a single authorized reaction passes through the native image path, is rate limited and fully cleaned up', async (t) => {
  const f = fixture(t);
  const { id, marker } = await ready(f);
  const { gw, album, memory, msg } = f;
  let tempFile;
  gw.onebotHttp.call = async (action, payload) => {
    assert.equal(action, 'send_group_msg');
    assert.equal(payload.message[0].type, 'reply');
    const image = payload.message.at(-1);
    tempFile = image.data.path;
    assert.deepEqual(fs.readFileSync(tempFile), gif);
    const el = oneBotSegmentsToNtElements([image])[0];
    assert.equal(el.picElement.picType, 2000);
    assert.equal(el.picElement.summary, '[动画表情]');
    return { message_id: 'receipt' };
  };
  const send = (chat_key) => gw.handleMcpSend({ chat_key, messages: marker, reply_to_msg_id: 'fake' });
  assert.equal((await send(dm)).ok, false);
  const results = await Promise.all([send(group), send(group)]);
  assert.deepEqual(results.find((r) => r.ok)?.sentTexts, ['[表情包]']);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(fs.existsSync(tempFile), false);
  assert.equal(memory.getMessageByMsgId(group, 'receipt').content, '[表情包]');
  assert.equal(album.list()[0].uses, 1);
  const sent = album.list(group)[0].sentMs;
  for (const gap of [1, MIN_CHAT_GAP + 1, MIN_REPEAT_GAP - 1]) {
    assert.equal(album.hint(group, [msg], { nowMs: sent + gap, preview: true }), '');
  }
  assert.ok(album.hint(group, [msg], { nowMs: sent + MIN_REPEAT_GAP, preview: true }).includes(id));
  assert.ok(album.hint(group, [{ ...msg, content: '发个小小星的表情包吧' }], { nowMs: sent + 1, preview: true }).includes(id));
  assert.ok(album.hint(dm, [msg], { nowMs: sent + 1, preview: true }).includes(id));
});

test('partial delivery reports only confirmed bubbles, never retries or counts the missing sticker', async (t) => {
  const f = fixture(t);
  const { marker } = await ready(f);
  const { gw, album } = f;
  const deliveries = [];
  gw.onebotHttp.call = async (_, payload) => {
    const seg = payload.message[0];
    deliveries.push(seg.type);
    if (seg.type === 'image') throw Error(seg.data.path);
    return { message_id: 'fake2' };
  };
  const r = await gw.handleMcpSend({ chat_key: group, messages: ['好呀', marker] });
  assert.deepEqual(deliveries, ['text', 'image']);
  assert.equal(r.partial, true);
  assert.deepEqual(r.sentTexts, ['好呀']);
  assert.equal(r.sentImage, false);
  assert.ok(!r.error.includes(f.dir));
  assert.equal(album.list()[0].uses, 0);
});

test('malformed sticker controls, MCP fallback, cross-chat hook and consolidation are fail-closed', async (t) => {
  const f = fixture(t);
  const { marker } = await ready(f);
  for (const args of [{ messages: 'hi' + marker }, { messages: [marker, marker] }, { messages: marker, image_shot: 'x' },
    { messages: marker, poke_user_id: userId }, { messages: '[[sticker:../file]]' }]) {
    assert.ok(parseStickerSend(args).error);
  }
  const mcp = createQqHubMcpServer({
    config: f.config, controlToken: 'test', memoryEngine: f.memory,
    controlFetch: async () => { throw Error('ECONNREFUSED'); },
    onebotClient: { sendMessages: () => assert.fail('No marker fallback') },
  });
  const res = await mcp.server.callToolDirect('qq_send', { chat_key: group, messages: marker });
  assert.match(JSON.parse(res.content[0].text).error, /Gateway/);
  const guard = (source, name, args) => evaluatePreToolUse({ toolCall: { name: 'call_mcp_tool',
    args: { ServerName: 'qq-agent_qq-hub', ToolName: name, Arguments: JSON.stringify(args) } } },
    { managedInfo: { managed: true, chatKey: source }, config: f.config, allowedSharedGroups: [group] }).decision;
  assert.equal(guard(group, 'qq_send', { chat_key: dm, messages: '单独说' }), 'deny');
  assert.equal(guard(group, 'qq_send', { chat_key: group, messages: '一起说' }), 'allow');
  assert.equal(guard(group, 'qq_send', { chat_key: dm, messages: marker }), 'deny');
  assert.equal(guard(dm, 'memory_mutate', { chat_key: group, action: 'tag_sticker' }), 'deny');
  assert.equal(guard('consolidate:' + group, 'memory_mutate', { chat_key: group, action: 'tag_sticker' }), 'deny');
  assert.equal(guard(group, 'qq_send', { chat_key: group, messages: marker }), 'allow');
});

test('background receipt collection and wake lifetime survive failed model turns', async (t) => {
  const { gw, album, config, memory, msg } = fixture(t);
  album.configure({ collect: true });
  gw.router.handleIncomingMessage = () => ({ accepted: false });
  gw.onebotHttp.call = async () => ({});
  gw.onebotWs.emit('message', { ...msg, msgId: 'new', media: memory.getMessageByMsgId(group, 'fake').media });
  for (let n = 0; n < 60 && !album.list().length; n++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(album.list().length, 1);
  const { id } = album.list()[0];
  album.edit({ id, tags: ['好笑'] });
  gw.runtime.runChatTurn = async (args) => {
    const frame = resolveChatFrame(memory, config, args);
    assert.ok(packChatTurn(memory, config, frame, args).text.includes(id));
    throw Error('Stopped for test');
  };
  memory.ingestMessage({ chatKey: group, userId, msgId: 'later', content: '哈哈哈' });
  const incoming = memory.getMessageByMsgId(group, 'later');
  await assert.rejects(gw._runWake(group, { reasons: ['at'], batch: [incoming], wakeMs: nowMs }), /Stopped for test/);
  assert.equal(album.turns.has(group), false);
  assert.equal((await album.deliver(group, id, () => assert.fail())).ok, false);
});
