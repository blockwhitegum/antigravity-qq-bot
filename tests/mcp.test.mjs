import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { SafeOneBotHttpClient } from '../src/qq/onebot-http.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { deepMerge, DEFAULT_CONFIG, loadConfig, saveUserConfigPatch } from '../src/config.mjs';

test('Lean MCP server exposes exactly 5 tools under 1000 tokens total schema footprint', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['123456789'], private: [] },
    _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const { server, schemaTokensEst } = createQqHubMcpServer({
    config: cfg,
    memoryEngine: mem,
    controlToken: 'test_token_1234567890',
  });

  const list = server.listToolsPayload();
  assert.equal(list.length, 5);
  assert.deepEqual(
    list.map((t) => t.name),
    ['qq_send', 'qq_context', 'memory_recall', 'memory_mutate', 'qq_sleep_hint']
  );
  assert.equal(schemaTokensEst < 1000, true, `Expected <1000 schema tokens, got ${schemaTokensEst}`);

  // Round-trip memory_mutate + memory_recall through JSON-RPC handler
  const initResp = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(initResp.result.serverInfo.name, 'qq-hub');

  const mutResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'memory_mutate',
      arguments: {
        chat_key: 'group:123456789',
        action: 'upsert_fact',
        entity_id: 'user:1001',
        kind: 'preference',
        content: '小明喜欢抹茶冰激凌',
        salience: 0.8,
      },
    },
  });
  const mutJson = JSON.parse(mutResp.result.content[0].text);
  assert.equal(mutJson.ok, true);

  const recResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'memory_recall',
      arguments: { chat_key: 'group:123456789', query: '抹茶', user_id: '1001' },
    },
  });
  const recJson = JSON.parse(recResp.result.content[0].text);
  assert.equal(recJson.ok, true);
  assert.match(recJson.facts[0].content, /抹茶/);

  mem.close();
});

test('MCP stdio subprocess speaks JSON-RPC 2.0 cleanly over stdin/stdout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-mcp-test-'));
  const dbPath = path.join(tmpDir, 'memory.db');
  const child = spawn(process.execPath, [path.resolve('src/mcp/server.mjs')], {
    env: { ...process.env, QQ_BOT_DB_PATH: dbPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }) + '\n');

  const deadline = Date.now() + 4000;
  while (responses.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }

  const exited = new Promise((resolve) => child.once('close', resolve));
  child.kill();
  await exited;
  fs.rmSync(tmpDir, { recursive: true, force: true });

  assert.equal(responses.length, 2);
  assert.equal(responses[0].id, 10);
  assert.equal(responses[1].result.tools.length, 5);
});

test('qq_send does not fall back to local client when Gateway RPC times out', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: [], private: [] },
    _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  let localCalled = false;
  const fakeOneBot = {
    async sendMessages() {
      localCalled = true;
      return { ok: false, error: 'Refused: should never be called on timeout' };
    },
  };
  const { server } = createQqHubMcpServer({
    config: cfg,
    memoryEngine: mem,
    onebotClient: fakeOneBot,
    controlToken: 'test_token_1234567890',
    controlFetch: async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    },
  });

  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: {
      name: 'qq_send',
      arguments: { chat_key: 'group:200000001', messages: ['hello'] },
    },
  });
  const parsed = JSON.parse(resp.result.content[0].text);
  assert.equal(localCalled, false);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /timed out/i);
  mem.close();
});

test('SafeOneBotHttpClient.sendMessages returns structured error instead of throwing on RPC failure', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: [] },
  });
  const client = new SafeOneBotHttpClient({
    config: cfg,
    wsActionCaller: async () => {
      throw new Error('OneBot WS action failed: retcode=500 Invalid argument');
    },
  });
  const res = await client.sendMessages({
    chatKey: 'group:200000001',
    messages: ['测试'],
    replyToMsgId: '100001',
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /Invalid argument/);
});

test('qq_context action=image returns native MCP multimodal image content block', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: [] },
    _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const fakeB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
  const { server } = createQqHubMcpServer({
    config: cfg,
    memoryEngine: mem,
    controlToken: 'test_token_1234567890',
    controlFetch: async () => ({
      ok: true,
      async json() {
        return { ok: true, mimeType: 'image/jpeg', base64: fakeB64, bytes: 6, fileName: 'test.jpg' };
      },
    }),
  });

  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: {
      name: 'qq_context',
      arguments: { chat_key: 'group:200000001', action: 'image', msg_id: '100031' },
    },
  });
  assert.equal(resp.result.isError, false);
  assert.equal(resp.result.content.length, 2);
  assert.equal(resp.result.content[0].type, 'text');
  assert.equal(resp.result.content[1].type, 'image');
  assert.equal(resp.result.content[1].mimeType, 'image/jpeg');
  assert.equal(resp.result.content[1].data, fakeB64);
  mem.close();
});

test('Gateway strictly ignores non-whitelisted group messages before DB ingestion', () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['200000001'], private: [] },
    _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '', configPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem });

  gw.reverseWs.emit('message', {
    chatKey: 'group:900000009',
    msgId: '999',
    userId: '10001',
    senderName: '路人',
    isSelf: false,
    content: '不该被入库的消息',
    tsMs: Date.now(),
  });
  gw.reverseWs.emit('message', {
    chatKey: 'group:200000001',
    msgId: '1000',
    userId: '100000001',
    senderName: 'OwnerUser',
    isSelf: false,
    content: '白名单群消息',
    tsMs: Date.now(),
  });

  assert.equal(mem.getRecentMessages('group:900000009').length, 0);
  assert.equal(mem.getRecentMessages('group:200000001').length, 1);
  gw.router.stopAll();
  mem.close();
});

test('modelPinned prevents QQ_BOT_MODEL env var from reverting config.json model', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cfg-pin-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ runtime: { model: 'gemini-helium-high' } }), 'utf8');
  const prevEnv = process.env.QQ_BOT_MODEL;
  process.env.QQ_BOT_MODEL = 'gemini-helium-high';
  try {
    const initial = loadConfig(cfgPath);
    const updated = saveUserConfigPatch(initial, { runtime: { model: 'gemini-helium-low' } });
    assert.equal(updated.runtime.model, 'gemini-helium-low');
    assert.equal(updated.runtime.modelPinned, true);
    const reloaded = loadConfig(cfgPath);
    assert.equal(reloaded.runtime.model, 'gemini-helium-low');
  } finally {
    if (prevEnv === undefined) delete process.env.QQ_BOT_MODEL;
    else process.env.QQ_BOT_MODEL = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP qq_context and memory_recall enforce whitelist while bridging DM to shared whitelisted groups', async () => {
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: ['100000001'] },
    allowAllWhenEmpty: false,
    _meta: { dbPath: ':memory:', dataDir: os.tmpdir(), personaPath: '' },
  });
  const mem = new CognitiveMemoryEngine(':memory:');
  try {
    mem.ingestMessage({
      chatKey: 'group:200000001',
      msgId: '7000000000000000001',
      userId: '100000002',
      senderName: 'FriendUser',
      content: '[文件:示例课程表.xlsx]',
      media: [{ type: 'file', name: '示例课程表.xlsx' }],
    });
    mem.upsertFact({
      scope: 'group:200000001',
      entityId: 'user:100000002',
      kind: 'event',
      content: 'FriendUser在群里发了示例课程表格',
      salience: 0.85,
    });

    const { server } = createQqHubMcpServer({
      config: cfg,
      memoryEngine: mem,
      controlToken: 'test_token_1234567890',
    });

    // Non-whitelisted group is strictly denied
    const denied = await server.handleMessage({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'qq_context', arguments: { chat_key: 'group:999999999', action: 'history' } },
    });
    assert.equal(JSON.parse(denied.result.content[0].text).ok, false);

    // Owner DM recall automatically searches shared group:200000001
    const dmRecall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'memory_recall', arguments: { chat_key: 'private:100000001', query: '示例课程', include_raw_messages: true } },
    });
    const recData = JSON.parse(dmRecall.result.content[0].text);
    assert.equal(recData.ok, true);
    assert.equal(recData.facts.some((f) => /示例课程/.test(f.content) && f.scope === 'group:200000001'), true);
    assert.equal(recData.rawMessages.some((m) => m.msgId === '7000000000000000001' && m.chatKey === 'group:200000001'), true);

    // Owner DM message_detail resolves a group msg_id cleanly
    const dmDetail = await server.handleMessage({
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: { name: 'qq_context', arguments: { chat_key: 'private:100000001', action: 'message_detail', msg_id: '7000000000000000001' } },
    });
    const detData = JSON.parse(dmDetail.result.content[0].text);
    assert.equal(detData.ok, true);
    assert.equal(detData.message.chatKey, 'group:200000001');
  } finally {
    mem.close();
  }
});

test('MCP server hot-reloads config.json on mtimeMs change without restart while keeping schema < 1000 tokens', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-mcp-hotreload-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const dbPath = path.join(tmpDir, 'memory.db');
  const prevEnv = process.env.QQ_BOT_CONFIG;
  process.env.QQ_BOT_CONFIG = cfgPath;

  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      allow: { groups: ['111111'], private: [] },
      allowAllWhenEmpty: false,
      memory: { dbPath },
    }, null, 2),
    'utf8'
  );

  const { server, memory, schemaTokensEst } = createQqHubMcpServer({
    controlToken: 'hotreload_token_123456',
  });

  try {
    assert.equal(schemaTokensEst < 1000, true, `Schema must stay under 1000 tokens, got ${schemaTokensEst}`);

    // Initially group:222222 is NOT in whitelist -> refused
    const before = await server.callToolDirect('qq_context', {
      chat_key: 'group:222222',
      action: 'history',
    });
    assert.equal(JSON.parse(before.content[0].text).ok, false);

    // Update config.json on disk to add group 222222 and bump mtime explicitly
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        allow: { groups: ['111111', '222222'], private: [] },
        allowAllWhenEmpty: false,
        memory: { dbPath },
      }, null, 2),
      'utf8'
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(cfgPath, future, future);

    // Without restarting MCP server, group:222222 is now allowed!
    const after = await server.callToolDirect('qq_context', {
      chat_key: 'group:222222',
      action: 'history',
    });
    assert.equal(JSON.parse(after.content[0].text).ok, true);
  } finally {
    memory.close();
    if (prevEnv === undefined) delete process.env.QQ_BOT_CONFIG;
    else process.env.QQ_BOT_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
