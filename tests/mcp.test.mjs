import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createQqHubMcpServer } from '../src/mcp/server.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';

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
