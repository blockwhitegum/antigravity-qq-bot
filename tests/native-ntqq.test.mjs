import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MsgCache,
  UinUidMap,
  ntRecordToOneBotEvent,
  oneBotSegmentsToNtElements,
} from '../src/qq/native-ntqq/onebot-converter.mjs';
import { detectInstalledMacQQ, ensureMagicShimDylib } from '../src/qq/native-ntqq/build-shim.mjs';
import { NativeNtqqDaemon } from '../src/qq/native-ntqq/daemon.mjs';

test('UinUidMap and MsgCache preserve 19-digit int64 NTQQ message IDs accurately', () => {
  const map = new UinUidMap();
  map.remember('100000001', 'u_admin_abc');
  assert.equal(map.getUid('100000001'), 'u_admin_abc');
  assert.equal(map.getUin('u_admin_abc'), '100000001');

  const cache = new MsgCache({ capacity: 3, startId: 100001 });
  const bigId1 = '7412345678901234567';
  const bigId2 = '7412345678901234568';
  const e1 = cache.put({ ntMsgId: bigId1, chatType: 2, peerUid: '200000001', msgSeq: '42', senderUin: '100000001', senderUid: 'u_admin_abc', msgTime: '1700000001' });
  const e2 = cache.put({ ntMsgId: bigId2, chatType: 2, peerUid: '200000001', msgSeq: '43', senderUin: '100000001', senderUid: 'u_admin_abc', msgTime: '1700000002' });

  assert.equal(e1.shortId, 100001);
  assert.equal(e2.shortId, 100002);
  assert.equal(cache.resolve(100001).ntMsgId, bigId1);
  assert.equal(cache.resolve(bigId2).shortId, 100002);
  assert.equal(cache.getByPeerSeq('200000001', '42').ntMsgId, bigId1);

  // Eviction test
  cache.put({ ntMsgId: '7412345678901234569', chatType: 2, peerUid: '200000001', msgSeq: '44', senderUin: '1', senderUid: 'u1', msgTime: '1700000003' });
  cache.put({ ntMsgId: '7412345678901234570', chatType: 2, peerUid: '200000001', msgSeq: '45', senderUin: '1', senderUid: 'u1', msgTime: '1700000004' });
  assert.equal(cache.getByNtMsgId(bigId1), null);
});

test('ntRecordToOneBotEvent converts group text, @mention, reply, image, and private messages', () => {
  const uinUidMap = new UinUidMap();
  const msgCache = new MsgCache({ startId: 200001 });
  uinUidMap.remember('100000001', 'u_bot');

  const first = ntRecordToOneBotEvent({
    msgId: '7490000000000000001',
    msgSeq: '10',
    chatType: 2,
    peerUid: '200000001',
    senderUin: '100000003',
    senderUid: 'u_owner',
    sendNickName: '主人',
    sendMemberName: '管理员',
    msgTime: 1700000100,
    elements: [
      { elementType: 1, textElement: { content: '第一条消息', atType: 0 } },
    ],
  }, { selfUin: '100000001', uinUidMap, msgCache });

  assert.equal(first.post_type, 'message');
  assert.equal(first.message_type, 'group');
  assert.equal(first.group_id, 200000001);
  assert.equal(first.message_id, 200001);

  const replyEvt = ntRecordToOneBotEvent({
    msgId: '7490000000000000002',
    msgSeq: '11',
    chatType: 2,
    peerUid: '200000001',
    senderUin: '100000003',
    senderUid: 'u_owner',
    sendNickName: '主人',
    msgTime: 1700000105,
    elements: [
      { elementType: 7, replyElement: { replayMsgId: '7490000000000000001', replayMsgSeq: '10' } },
      { elementType: 1, textElement: { content: '@Bot', atType: 2, atNtUid: 'u_bot' } },
      { elementType: 1, textElement: { content: ' 在吗？', atType: 0 } },
      { elementType: 2, picElement: { fileName: 'pic.png', originImageUrl: '/gchatpic_new/test' } },
    ],
  }, { selfUin: '100000001', uinUidMap, msgCache });

  assert.equal(replyEvt.message[0].type, 'reply');
  assert.equal(replyEvt.message[0].data.id, '200001');
  assert.equal(replyEvt.message[1].type, 'at');
  assert.equal(replyEvt.message[1].data.qq, '100000001');
  assert.equal(replyEvt.message[3].type, 'image');
  assert.equal(replyEvt.message[3].data.url, 'https://gchat.qpic.cn/gchatpic_new/test');

  const privEvt = ntRecordToOneBotEvent({
    msgId: '7490000000000000003',
    msgSeq: '1',
    chatType: 1,
    peerUid: 'u_owner',
    peerUin: '100000003',
    senderUin: '100000003',
    senderUid: 'u_owner',
    msgTime: 1700000110,
    elements: [{ elementType: 1, textElement: { content: '私聊测试', atType: 0 } }],
  }, { selfUin: '100000001', uinUidMap, msgCache });

  assert.equal(privEvt.message_type, 'private');
  assert.equal(privEvt.user_id, 100000003);
});

test('oneBotSegmentsToNtElements handles reply lookup, known/unknown @mention fallback, face, and text', () => {
  const uinUidMap = new UinUidMap();
  const msgCache = new MsgCache({ startId: 300001 });
  const names = new Map([['100000001', '主人']]);
  uinUidMap.remember('100000001', 'u_owner');
  msgCache.put({
    ntMsgId: '7499999999999999999',
    chatType: 2,
    peerUid: '200000001',
    msgSeq: '88',
    senderUin: '100000001',
    senderUid: 'u_owner',
    msgTime: '1700000200',
  });

  const elems = oneBotSegmentsToNtElements([
    { type: 'reply', data: { id: '300001' } },
    { type: 'at', data: { qq: '100000001' } },
    { type: 'at', data: { qq: '777777' } },
    { type: 'text', data: { text: '收到' } },
    { type: 'face', data: { id: '14' } },
  ], { uinUidMap, msgCache, memberNameMap: names });

  assert.equal(elems.length, 5);
  assert.equal(elems[0].elementType, 7);
  const re = elems[0].replyElement;
  assert.equal(re.replayMsgId, '7499999999999999999');
  assert.equal(re.replayMsgSeq, '88');
  assert.equal(re.replayMsgRootSeq, '0');
  assert.equal(re.replayMsgRootMsgId, '0');
  assert.equal(re.replayMsgRootCommentCnt, '0');
  assert.equal(re.sourceMsgIdInRecords, '7499999999999999999');
  assert.equal(re.sourceMsgText, '');
  assert.deepEqual(re.sourceMsgTextElems, []);
  assert.equal(re.senderUid, '100000001');
  assert.equal(re.senderUidStr, 'u_owner');
  assert.equal(re.replyMsgClientSeq, '0');
  assert.equal(re.replyMsgTime, '1700000200');
  assert.equal(re.replyMsgRevokeType, 0);
  assert.equal(re.sourceMsgIsIncPic, false);
  assert.equal(re.sourceMsgExpired, false);
  assert.equal(re.anonymousNickName, '');
  assert.equal(re.originalMsgState, 0);
  assert.equal(elems[1].textElement.atType, 2);
  assert.equal(elems[1].textElement.atNtUid, 'u_owner');
  assert.equal(elems[2].textElement.atType, 0);
  assert.equal(elems[2].textElement.content, '@777777');
  assert.equal(elems[3].textElement.content, '收到');
  assert.equal(elems[4].elementType, 6);
  assert.equal(elems[4].faceElement.faceIndex, 14);
});

test('build-shim compiles libqq_magic.dylib and detects installed macOS QQ.app', { skip: process.platform !== 'darwin' }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-shim-test-'));
  try {
    const dylib = ensureMagicShimDylib(tmpDir);
    assert.equal(fs.existsSync(dylib), true);
    const info = detectInstalledMacQQ();
    if (fs.existsSync('/Applications/QQ.app/Contents/Resources/app/wrapper.node')) {
      assert.equal(info.available, true);
      assert.match(info.version, /^\d+\.\d+\.\d+/);
      assert.match(info.appid, /^537\d{6}$/);
      assert.match(info.qua, /^V1_MAC_NQ_/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NativeNtqqDaemon enforces token auth and serves /api/ntqq/status on ephemeral port', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-daemon-test-'));
  const cfg = {
    onebot: { reverseWs: { host: '127.0.0.1', port: 3021, path: '/onebot/v11/ws', accessToken: 'tok' }, nativeNtqq: { controlHost: '127.0.0.1', controlPort: 0 } },
    _meta: { dataDir: tmpDir, configPath: path.join(tmpDir, 'config.json') },
  };
  const daemon = new NativeNtqqDaemon({ config: cfg, host: '127.0.0.1', port: 0, token: 'daemon_secret_token_1234' });
  const ep = await daemon.start();
  try {
    const base = `http://127.0.0.1:${ep.port}`;
    const hz = await fetch(`${base}/healthz`);
    assert.equal(hz.status, 200);

    const unauth = await fetch(`${base}/api/ntqq/status`);
    assert.equal(unauth.status, 401);

    const authRes = await fetch(`${base}/api/ntqq/status`, {
      headers: { 'x-qq-control-token': 'daemon_secret_token_1234' },
    });
    assert.equal(authRes.status, 200);
    const json = await authRes.json();
    assert.equal(json.ok, true);
    assert.equal(json.reverseWsUrl, 'ws://127.0.0.1:3021/onebot/v11/ws');
  } finally {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
