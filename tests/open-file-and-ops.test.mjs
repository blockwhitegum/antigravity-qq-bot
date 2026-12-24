import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { renderManagementWebUi } from '../src/gateway/webui.mjs';

test('handleMcpOpenFile enforces authorization, dataDir realpath boundary, safe extension allowlist, and zero localPath leakage', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-open-file-'));
  const dataDir = path.join(tmpRoot, 'data');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const safeXlsx = path.join(dataDir, '期末考试安排.xlsx');
  fs.writeFileSync(safeXlsx, 'PK\x03\x04fake-xlsx-content');

  const outsidePdf = path.join(outsideDir, 'outside.pdf');
  fs.writeFileSync(outsidePdf, '%PDF-1.4 fake');

  const dangerousFiles = ['.command', '.sh', '.app', '.pkg', '.scpt'].map((ext) => {
    const p = path.join(dataDir, `evil${ext}`);
    fs.writeFileSync(p, '#!/bin/sh\necho nope\n');
    return { ext, p };
  });

  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: ['100000001', '100000002'] },
    control: { host: '127.0.0.1', port: 0, token: 'open_file_test_token_12345' },
    runtime: { allowComputerUse: true, computerUseAllowOwnerGroupAt: true, keepDisplayAwake: false },
    _meta: {
      configPath: path.join(tmpRoot, 'config.json'),
      projectRoot: tmpRoot,
      dbPath: path.join(dataDir, 'memory.db'),
      dataDir,
      personaPath: path.join(tmpRoot, 'persona.md'),
    },
  });

  const mem = new CognitiveMemoryEngine(cfg._meta.dbPath);
  const openCalls = [];
  const gw = new QqBotGateway({
    config: cfg,
    memoryEngine: mem,
    openFileExecutor: async (bin, args, opts) => {
      openCalls.push({ bin, args, opts });
    },
    logger: () => {},
  });

  try {
    // Seed a group file + outside file + dangerous files
    mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: 'msg-xlsx-1',
      userId: '100000002',
      senderName: 'FriendUser',
      content: '[文件:期末考试安排.xlsx]',
      media: [{ type: 'file', name: '期末考试安排.xlsx', localPath: safeXlsx }],
    });
    mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: 'msg-outside-1',
      userId: '100000002',
      senderName: 'FriendUser',
      content: '[文件:outside.pdf]',
      media: [{ type: 'file', name: 'outside.pdf', localPath: outsidePdf }],
    });
    dangerousFiles.forEach(({ ext, p }, idx) => {
      mem.ingestMessage({
        chatKey: 'group:200000001',
        msgId: `msg-evil-${idx}`,
        userId: '100000002',
        senderName: 'FriendUser',
        content: `[文件:evil${ext}]`,
        media: [{ type: 'file', name: `evil${ext}`, localPath: p }],
      });
    });

    // 1. Unauthorized chat (no active grant on group & not owner DM) -> blockedBySecurity
    const unauth = await gw.handleMcpOpenFile({ chat_key: 'group:200000001', msg_id: 'msg-xlsx-1' });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.blockedBySecurity, true);

    // 2. Owner DM cross-group direct open of safe .xlsx -> allowed, zero localPath leaked
    const okRes = await gw.handleMcpOpenFile({
      chat_key: 'private:100000001',
      msg_id: 'msg-xlsx-1',
      app: 'Microsoft Excel',
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.opened, true);
    assert.equal(okRes.sourceChatKey, 'group:200000001');
    assert.equal(okRes.fileName, '期末考试安排.xlsx');
    assert.equal(okRes.app, 'Microsoft Excel');
    assert.equal('localPath' in okRes, false);
    assert.equal(JSON.stringify(okRes).includes(tmpRoot), false);
    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].bin, '/usr/bin/open');
    assert.equal(openCalls[0].args[0], '-a');
    assert.equal(openCalls[0].args[1], 'Microsoft Excel');

    // 3. Path escaping dataDir -> blockedBySecurity
    const escaped = await gw.handleMcpOpenFile({ chat_key: 'private:100000001', msg_id: 'msg-outside-1' });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.blockedBySecurity, true);

    // 4. Dangerous executable extensions -> 100% blockedBySecurity
    for (let idx = 0; idx < dangerousFiles.length; idx += 1) {
      const bad = await gw.handleMcpOpenFile({ chat_key: 'private:100000001', msg_id: `msg-evil-${idx}` });
      assert.equal(bad.ok, false);
      assert.equal(bad.blockedBySecurity, true, `Extension ${dangerousFiles[idx].ext} must be blocked`);
    }

    // 5. Blocked sensitive app name or path injection in app -> blockedBySecurity
    for (const badApp of ['Terminal', 'Keychain Access', '/Applications/Terminal.app']) {
      const res = await gw.handleMcpOpenFile({
        chat_key: 'private:100000001',
        msg_id: 'msg-xlsx-1',
        app: badApp,
      });
      assert.equal(res.ok, false);
      assert.equal(res.blockedBySecurity, true);
    }

    assert.equal(openCalls.length, 1, 'Blocked calls must never invoke /usr/bin/open');
  } finally {
    gw.router.stopAll();
    mem.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Global mute API, slang CRUD, default keepDisplayAwake=false, qq-hub schema < 1000, and WebUI script syntax', async () => {
  assert.equal(DEFAULT_CONFIG.runtime.keepDisplayAwake, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ops-stage-e-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ allow: { groups: ['200000001'], private: [] } }), 'utf8');

  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: [] },
    control: { host: '127.0.0.1', port: 0, token: 'stage_e_ops_token_12345' },
    runtime: { keepDisplayAwake: false },
    _meta: {
      configPath: cfgPath,
      projectRoot: tmpDir,
      dbPath: path.join(tmpDir, 'memory.db'),
      dataDir: tmpDir,
      personaPath: path.join(tmpDir, 'persona.md'),
    },
  });

  const mem = new CognitiveMemoryEngine(cfg._meta.dbPath);
  const { schemaTokensEst } = createQqHubMcpServer({ config: cfg, memoryEngine: mem, controlToken: cfg.control.token });
  assert.equal(schemaTokensEst < 1000, true, `qq-hub schema must stay < 1000 tokens, got ${schemaTokensEst}`);

  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, logger: () => {} });
  await gw.start({ skipSnowLumaDiscovery: true, startWs: false, startReverseWs: false, startControl: true });

  try {
    const base = `http://127.0.0.1:${gw.controlEndpoint.port}`;
    const headers = { 'content-type': 'application/json', 'x-qq-control-token': cfg.control.token };

    // 1. Global mute 30m suppresses even direct @ME wakes, then 0 restores
    const muteOn = await (await fetch(`${base}/api/router/global-mute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ muteMinutes: 30 }),
    })).json();
    assert.equal(muteOn.ok, true);
    assert.equal(muteOn.globalMuted, true);

    const blocked = gw.router.evaluateTrigger({
      chatKey: 'group:200000001',
      userId: '100000001',
      content: '@ME 你好',
      atSelf: true,
      isSelf: false,
    });
    assert.equal(blocked.shouldWake, false);
    assert.equal(blocked.reason, 'global_muted');

    const muteOff = await (await fetch(`${base}/api/router/global-mute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ muteMinutes: 0 }),
    })).json();
    assert.equal(muteOff.ok, true);
    assert.equal(muteOff.globalMuted, false);

    const unblocked = gw.router.evaluateTrigger({
      chatKey: 'group:200000001',
      userId: '100000001',
      content: '@ME 你好',
      atSelf: true,
      isSelf: false,
    });
    assert.equal(unblocked.shouldWake, true);

    // 2. Slang upsert + list + delete round-trip via /api/memory/mutate
    const up = await (await fetch(`${base}/api/memory/mutate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        chat_key: 'group:200000001',
        action: 'upsert_slang',
        term: '摸鱼',
        meaning: '上班划水休息',
      }),
    })).json();
    assert.equal(up.ok, true);

    const ov1 = await (await fetch(`${base}/api/memory/overview?chatKey=group:200000001`, { headers })).json();
    assert.equal(ov1.slang.some((s) => s.term === '摸鱼'), true);

    const del = await (await fetch(`${base}/api/memory/mutate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        chat_key: 'group:200000001',
        action: 'delete_slang',
        term: '摸鱼',
      }),
    })).json();
    assert.equal(del.ok, true);

    const ov2 = await (await fetch(`${base}/api/memory/overview?chatKey=group:200000001`, { headers })).json();
    assert.equal(ov2.slang.some((s) => s.term === '摸鱼'), false);

    // 3. WebUI inline script parses cleanly with new slang & CUA health functions
    const html = renderManagementWebUi('group:200000001');
    assert.match(html, /群黑话与圈内梗词典/);
    assert.match(html, /cfgKeepDisplayAwake/);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
  } finally {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
