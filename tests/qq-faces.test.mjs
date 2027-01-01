import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { buildDeltaPrompt, buildEpisodeFrame } from '../src/memory/prompt-packer.mjs';
import { SafeOneBotHttpClient } from '../src/qq/onebot-http.mjs';
import { oneBotSegmentsToNtElements } from '../src/qq/native-ntqq/onebot-converter.mjs';
import { QQ_FACE_IDS } from '../src/qq/qq-faces.mjs';
import { parseOneBotMessage } from '../src/qq/text-utils.mjs';

const group = 'group:200000001';
const dm = 'private:100000001';
const allow = { groups: [group.slice(6)], private: [dm.slice(8)] };
const text = (text) => ({ type: 'text', data: { text } });
const face = (id) => ({ type: 'face', data: { id } });

function mockClient(options = {}) {
  const calls = [];
  const client = new SafeOneBotHttpClient({
    config: { allow }, paceMs: 0,
    fetchImpl: async (url, init) => {
      calls.push([url.split('/').pop(), JSON.parse(init.body)]);
      return Response.json({ status: 'ok', retcode: 0, data: { message_id: calls.length } });
    },
    ...options,
  });
  return { calls, send: (messages, opts) => client.sendMessages({ chatKey: dm, messages, ...opts }), client };
}

test('common names, aliases and CQ IDs map to standard face segments and readable receipts', async () => {
  const { send, calls } = mockClient();
  const examples = {
    微笑: '14', 偷笑: '20', 撇嘴: '1', 委屈: '106', 傲娇: '103', 哭泣: '9',
    流泪: '5', 疑问: '32', 震惊: '0', 爱心: '66', 再见: '39',
  };
  const aliases = { 哭泣: '大哭', 傲娇: '右哼哼', 震惊: '惊讶' };
  for (const [name, id] of Object.entries({ ...QQ_FACE_IDS, ...examples })) {
    const marker = '[表情:' + name + ']';
    const res = await send(marker + '[CQ:face,id=' + id + ']');
    assert.equal(res.ok, true, name);
    assert.deepEqual(calls.at(-1), ['send_private_msg', { user_id: 100000001, message: [face(id), face(id)] }]);
    const canonical = '[表情:' + (aliases[name] ?? name) + ']';
    assert.deepEqual(res.sentTexts, [canonical.repeat(2)]);
    const [element] = oneBotSegmentsToNtElements(calls.at(-1)[1].message);
    assert.equal(element.elementType, 6);
    assert.deepEqual(element.faceElement, { faceIndex: Number(id), faceType: 1 });
  }
});

test('group reply and @ stay on the first bubble, native faces keep their exact inline order', async () => {
  const { calls, send } = mockClient();
  const res = await send(['**还行**[表情:偷笑]嘛', '[CQ:face,id=123]'], {
    chatKey: group, replyToMsgId: '42', atUserId: '100000001',
  });
  assert.deepEqual(calls, [
    ['send_group_msg', { group_id: 200000001, message: [
      { type: 'reply', data: { id: '42' } }, { type: 'at', data: { qq: '100000001' } },
      text(' '), text('还行'), face('20'), text('嘛'),
    ] }],
    ['send_group_msg', { group_id: 200000001, message: [face('123')] }],
  ]);
  assert.deepEqual(res.sentTexts, ['还行[表情:偷笑]嘛', '[表情:NO]']);
  assert.deepEqual(res.sentIds, ['1', '2']);
});

test('ordinary words, Unicode emoji, image captions and unrelated brackets stay text', async () => {
  const { send, calls } = mockClient();
  const plain = '偷笑 [微笑] 🙂 [图片] [表情包] [动画表情] 123';
  assert.equal((await send(plain, { atUserId: '100000001' })).ok, true);
  assert.deepEqual(calls[0][1].message, [text(plain)]);
});

test('parenthetical asides after a face are not Markdown links or image syntax', async () => {
  const { send, calls } = mockClient();
  const res = await send('哎![表情:偷笑](小声)[CQ:face,id=0](咦)');
  assert.deepEqual(calls[0][1].message, [text('哎!'), face('20'), text('(小声)'), face('0'), text('(咦)')]);
  assert.deepEqual(res.sentTexts, ['哎![表情:偷笑](小声)[表情:惊讶](咦)']);
});

test('invalid markers, non-face CQ commands and excess faces fail before any bubble or image leaves', async () => {
  const { send, calls } = mockClient();
  for (const bad of [
    '[表情:未知]', '[表情:constructor]', '[表情:]', '[表情:微笑', '[[表情:微笑]]', '[表情:999]',
    '[CQ:face,id=123,extra=1]', '[CQ:face,id=-1]', '[CQ:face,id=]', '[CQ:face,id=999]',
    '[CQ:face,id=0', '[CQ:image,file=x]', '[CQ:at,qq=all]', '[CQ:reply,id=7]', face('20'),
    '[表情:微笑]'.repeat(3), '[表情:偷笑][CQ:face,id=14][表情:流泪]',
  ]) {
    const res = await send(['第一句', bad], { imagePath: 'fake.png' });
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.doesNotMatch(res.error, /constructor|999|extra/);
  }
  assert.equal((await send(['[表情:20]', '啊[表情:0]', '[CQ:face,id=123]'])).ok, false);
  assert.equal((await send('[表情:赞]', { isSticker: true, imagePath: 'fake.png' })).ok, false);
  assert.equal((await send('[表情:赞]', { chatKey: 'private:100000002' })).ok, false);
  assert.equal(calls.length, 0);
});

test('the outbound audit also checks text joined across faces, chunks and bubbles', async () => {
  const { calls, send } = mockClient({ knownSecrets: ['isolated_target'] });
  for (const messages of [
    ['无关', 'isolated_target[表情:偷笑]'],
    'isolated[表情:调皮]_target',
    ['isolated[表情:调皮]', '_target'],
    '字'.repeat(3795) + 'isolated[表情:微笑]_target',
    '密[表情:微笑]码=abc', '/et[表情:偷笑]c/test', ['a', '/et[表情:偷笑]c/test'],
  ]) {
    const result = await send(messages);
    assert.equal(result.blockedBySecurity, true);
    assert.doesNotMatch(result.error, /isolated_target/);
  }
  assert.equal(calls.length, 0);
});

test('long bubbles keep face markers intact, preserve literal U+FFFC, newlines and UTF-16 pairs', async () => {
  for (const prefix of ['字'.repeat(3798), '文'.repeat(3799), '🙂'.repeat(1900), '头\n' + 'a'.repeat(3797)]) {
    const { calls, send } = mockClient();
    const value = prefix + '[CQ:face,id=0]🙂\ufffc[表情:偷笑]尾';
    const res = await send(value);
    assert.equal(res.ok, true);
    assert.equal(res.sentTexts.join(''), value.replace('[CQ:face,id=0]', '[表情:惊讶]'));
    const segs = calls.flatMap(([, params]) => params.message);
    assert.deepEqual(segs.filter((s) => s.type === 'face'), [face('0'), face('20')]);
    const parts = segs.filter((s) => s.type === 'text').map((s) => s.data.text);
    assert.equal(parts.join(''), prefix + '🙂\ufffc尾');
    assert.ok(parts.every((s) => s && s.isWellFormed() && s.length <= 3800));
  }
});

test('incoming face names are readable in arrays and CQ strings while media retain numeric IDs', () => {
  for (const message of [
    [text('啊'), face('0'), face('183'), face('264'), face('999')],
    '啊[CQ:face,id=0][CQ:face,id=183][CQ:face,id=264][CQ:face,id=999]',
  ]) {
    const result = parseOneBotMessage({ message });
    assert.equal(result.content, '啊[表情:惊讶][表情:我最美][表情:捂脸][表情:999]');
    assert.deepEqual(result.media, ['0', '183', '264', '999'].map((id) => ({ type: 'face', id })));
  }
  assert.equal(parseOneBotMessage({ message: [face(0)] }).content, '[表情:惊讶]');
});

test('qq_send through the isolated gateway archives only acknowledged bubbles on partial WS delivery', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-face-gw-'));
  const config = deepMerge(DEFAULT_CONFIG, {
    allow, control: { token: 'isolated_test_only', port: 0 },
    _meta: { dbPath: ':memory:', dataDir: dir, personaPath: '' },
  });
  const gw = new QqBotGateway({ config, logger: () => {} });
  t.after(async () => { await gw.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  gw.onebotHttp.paceMs = 0;
  gw.onebotHttp.fetchImpl = async () => assert.fail('Never retry over HTTP');
  const sent = [];
  gw.onebotHttp.setWsActionCaller(async (action, params) => {
    sent.push([action, params.message]);
    if (sent.length === 2) throw Error('unconfirmed');
    return { handled: true, data: { message_id: 'receipt' } };
  });
  const { port } = await gw.controlServer.start();
  config.control.port = port;
  const { server, schemaTokensEst } = gw.mcpBundle;
  assert.ok(schemaTokensEst < 1000);
  assert.equal(server.listToolsPayload().length, 5);
  assert.match(server.listToolsPayload().find((m) => m.name === 'qq_send').description, /\[表情:偷笑\].*max 2/);
  const send = async (messages) => {
    const res = await server.callToolDirect('qq_send', { chat_key: group, messages });
    return JSON.parse(res.content[0].text);
  };
  assert.equal((await send(['不可送出', '[表情:微笑]'.repeat(3)])).ok, false);
  const result = await send(['咦[CQ:face,id=0]', '[表情:疑问]']);
  assert.equal(result.partial, true);
  assert.deepEqual(sent, [
    ['send_group_msg', [text('咦'), face('0')]],
    ['send_group_msg', [face('32')]],
  ]);
  assert.deepEqual(result.sentIds, ['receipt']);
  assert.deepEqual(result.sentTexts, ['咦[表情:惊讶]']);
  assert.deepEqual(gw.memory.getRecentMessages(group).map((m) => m.content), result.sentTexts);
  assert.equal(gw.memory.getMessageByMsgId(group, 'receipt').isSelf, true);
  assert.equal(gw.memory.stickers.list().length, 0);
});

test('MCP fallback keeps face translation and rate limits, never repeats an ambiguous delivery', async () => {
  const { calls, client } = mockClient();
  const archived = [];
  let failure = 'ECONNREFUSED';
  const { server } = createQqHubMcpServer({
    config: deepMerge(DEFAULT_CONFIG, { allow, social: { rateLimit: { maxSendsPerMinute: 1 } } }),
    memoryEngine: { ingestMessage: (row) => archived.push(row) },
    onebotClient: client, controlToken: 'isolated_test_only',
    controlFetch: async () => { throw Error(failure); },
  });
  const send = async (messages) => {
    const res = await server.callToolDirect('qq_send', { chat_key: dm, messages });
    return JSON.parse(res.content[0].text);
  };
  const result = await send(['[表情：傲娇]', '再说']);
  assert.equal(result.partial, true);
  assert.match(result.error, /Rate limit/);
  assert.deepEqual(calls[0][1].message, [face('103')]);
  assert.deepEqual(archived.map((x) => x.content), ['[表情:右哼哼]']);
  failure = 'ECONNRESET';
  client.sendTimestamps.length = 0;
  assert.match((await send('[表情:偷笑]')).error, /unconfirmed/);
  assert.equal(calls.length, 1);
});

test('name guidance and the cap are in the first frame only, without a numeric lookup in the prompt', () => {
  const { text: frame } = buildEpisodeFrame({ chatKey: group });
  const tip = frame.split('\n').find((line) => line.includes('[表情:偷笑]'));
  assert.match(tip, /通常0–1个.*合计最多2个.*别连发/);
  for (const name of Object.keys(QQ_FACE_IDS)) assert.ok(tip.includes(name));
  assert.ok(!tip.includes('[CQ:'));
  assert.ok(!buildDeltaPrompt({ chatKey: group }).text.includes(tip));
});
