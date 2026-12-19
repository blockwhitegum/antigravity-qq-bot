import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { SafeOneBotHttpClient } from '../src/qq/onebot-http.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';

class MockOneBotWs extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.selfId = '100000001';
    this.lastHeartbeatMs = Date.now();
    this.wsUrl = 'ws://mock';
  }
  start() {}
  stop() { this.connected = false; }
  updateEndpoint() {}
}

test('End-to-end simulation: SnowLuma -> Gateway -> Bounded Antigravity Episodes -> MCP Send -> Auto-Archive -> Consolidation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-e2e-'));
  const personaPath = path.join(tmpDir, 'persona.md');
  fs.writeFileSync(personaPath, '# 测试人设\n轻松短句聊天。', 'utf8');

  // 1) Spin up Mock OneBot HTTP Server (simulates SnowLuma HTTP API)
  const onebotSent = [];
  const onebotServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const action = req.url.replace(/^\//, '');
      if (action === 'send_group_msg') {
        onebotSent.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 7000 + onebotSent.length } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 100000001, nickname: '小鲸' } }));
    });
  });
  await new Promise((r) => onebotServer.listen(0, '127.0.0.1', r));
  const onebotPort = onebotServer.address().port;

  // 2) Spin up Mock Antigravity ConversationService HTTP Server
  const archivedConvIds = [];
  const lsServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url.endsWith('/GetConversation')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: body.conversationId, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      if (req.url.endsWith('/UpdateConversation')) {
        if (body?.annotations?.archived) archivedConvIds.push(body.conversationId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: body.conversationId, annotations: body.annotations }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsPort = lsServer.address().port;

  // 3) Wire Gateway with Mock agentapi that triggers real Control API qq_send!
  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '200000001',
    allow: { groups: ['123456789'], private: [] },
    allowAllWhenEmpty: false,
    control: { host: '127.0.0.1', port: 0, token: 'e2e_control_token_123456' },
    runtime: {
      mode: 'antigravity',
      model: 'flash',
      consolidatorModel: 'flash_lite',
      maxEpisodeTurns: 2, // Rotate after 2 turns to verify auto-archiving!
      episodeIdleMs: 600_000,
      archiveRetiredEpisodes: true,
    },
    social: {
      debounceNormalMs: 25,
      debounceUnfinishedMs: 40,
      debounceMaxWaitMs: 80,
      activeWindowMs: 60_000,
      activeReplyProbability: 1.0,
      rateLimit: { maxWakesPerHour: 20, maxSendsPerMinute: 10, maxSendsPerHour: 50, minWakeIntervalMs: 5 },
    },
    memory: {
      dbPath: path.join(tmpDir, 'memory.db'),
      consolidation: { enabled: true, useLlm: true, minNewMessages: 2, idleTriggerMs: 1000, checkIntervalMs: 999_999 },
    },
    _meta: {
      configPath: path.join(tmpDir, 'config.json'),
      projectRoot: tmpDir,
      dbPath: path.join(tmpDir, 'memory.db'),
      dataDir: tmpDir,
      personaPath,
    },
  });

  const mem = new CognitiveMemoryEngine(cfg._meta.dbPath);
  const onebotHttp = new SafeOneBotHttpClient({
    config: cfg,
    httpUrl: `http://127.0.0.1:${onebotPort}`,
    paceMs: 0,
  });
  const mockWs = new MockOneBotWs();

  const agentapiCalls = [];
  let convSeq = 0;
  let gatewayRef = null;

  const adapter = new AntigravityRuntimeAdapter({
    config: cfg,
    memoryEngine: mem,
    lsAddress: `127.0.0.1:${lsPort}`,
    csrfToken: 'mock-csrf-token',
    pollMs: 15,
    initialGraceMs: 5,
    execImpl: async (_bin, args) => {
      agentapiCalls.push(args);
      const sub = args[0];
      const prompt = args[args.length - 1];
      if (sub === 'new-conversation') {
        convSeq += 1;
        const convId = `00000000-0000-4000-8000-${String(convSeq).padStart(12, '0')}`;
        // Simulate agent calling qq_send or memory_mutate via the gateway
        if (prompt.includes('[SLEEP_TIME_CONSOLIDATION')) {
          await gatewayRef.handleMemoryMutate({
            chat_key: 'group:123456789',
            action: 'upsert_fact',
            entity_id: 'user:101',
            kind: 'preference',
            content: '小明喜欢重庆火锅',
            salience: 0.9,
          });
        } else {
          await gatewayRef.handleMcpSend({
            chat_key: 'group:123456789',
            messages: ['收到，火锅安排上'],
          });
        }
        return { stdout: `${convId}\n`, stderr: '' };
      }
      if (sub === 'send-message') {
        await gatewayRef.handleMcpSend({
          chat_key: 'group:123456789',
          messages: ['七点半老地方没问题'],
        });
        return { stdout: 'ok\n', stderr: '' };
      }
      return { stdout: '{"state":{"runState":"RUN_STATE_IDLE"}}', stderr: '' };
    },
  });

  const gw = new QqBotGateway({
    config: cfg,
    memoryEngine: mem,
    onebotHttp,
    onebotWs: mockWs,
    runtimeAdapter: adapter,
    logger: () => {},
  });
  gatewayRef = gw;

  try {
    await gw.start({ skipSnowLumaDiscovery: true, startWs: false, startReverseWs: false, startControl: true });
    const ctrlPort = gw.controlEndpoint.port;

    // Turn 1: Incoming @mention triggers Episode #1 (new-conversation)
    mockWs.emit('message', {
      chatKey: 'group:123456789',
      msgId: '1001',
      userId: '101',
      senderName: '小明',
      isSelf: false,
      content: '@ME 明天去吃重庆火锅不？',
      atSelf: true,
      tsMs: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(onebotSent.length, 1);
    assert.equal(agentapiCalls[0][0], 'new-conversation');
    assert.equal(agentapiCalls[0].includes('--profile=qq-responder'), true);

    // Turn 2: Active follow-up REUSES Episode #1 via send-message --as-user (cache-hot DELTA!)
    mockWs.emit('message', {
      chatKey: 'group:123456789',
      msgId: '1002',
      userId: '101',
      senderName: '小明',
      isSelf: false,
      content: '七点半老地方见行不？',
      atSelf: false,
      tsMs: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(onebotSent.length, 2);
    assert.equal(agentapiCalls[1][0], 'send-message');
    assert.equal(agentapiCalls[1].includes('--as-user'), true);
    assert.match(agentapiCalls[1][agentapiCalls[1].length - 1], /^\[DELTA chat=group:123456789/);

    // Turn 3: Hits maxEpisodeTurns=2 -> rotates to Episode #2 & archives Episode #1!
    mockWs.emit('message', {
      chatKey: 'group:123456789',
      msgId: '1003',
      userId: '101',
      senderName: '小明',
      isSelf: false,
      content: '@ME 记得带伞明天可能下雨',
      atSelf: true,
      tsMs: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(onebotSent.length, 3);
    assert.equal(agentapiCalls[2][0], 'new-conversation');
    assert.equal(archivedConvIds.includes('00000000-0000-4000-8000-000000000001'), true);

    // Trigger Sleep-Time Consolidation -> uses flash_lite consolidator profile & archives itself!
    const consRes = await gw.triggerConsolidation('group:123456789', { force: true });
    assert.equal(consRes.ok, true);
    assert.equal(consRes.runs[0].mode, 'llm');
    assert.equal(agentapiCalls[3].includes('--model=flash_lite'), true);
    assert.equal(agentapiCalls[3].includes('--profile=qq-consolidator'), true);
    assert.equal(archivedConvIds.includes('00000000-0000-4000-8000-000000000003'), true);

    // Verify Control API auth & persona hot-reload endpoint
    const unauth = await fetch(`http://127.0.0.1:${ctrlPort}/api/status`);
    assert.equal(unauth.status, 401);

    const authStatus = await fetch(`http://127.0.0.1:${ctrlPort}/api/status?chatKey=group:123456789`, {
      headers: { 'x-qq-control-token': 'e2e_control_token_123456' },
    });
    assert.equal(authStatus.status, 200);
    const stJson = await authStatus.json();
    assert.equal(stJson.memory.telemetry.turns, 4);
    assert.equal(stJson.memory.telemetry.totalCachedTokensEst > 0, true);
    assert.equal(stJson.memory.memories.valid >= 1, true);
  } finally {
    await gw.stop();
    onebotServer.closeAllConnections?.();
    lsServer.closeAllConnections?.();
    await new Promise((r) => onebotServer.close(r));
    await new Promise((r) => lsServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
