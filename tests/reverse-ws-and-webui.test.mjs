import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OneBotReverseWsServer } from '../src/qq/onebot-reverse-ws.mjs';
import { extractTurnTranscript, parsePromptSections } from '../src/runtime/transcript-reader.mjs';
import { deepMerge, DEFAULT_CONFIG } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';

test('OneBotReverseWsServer supports token auth, event ingest, and bidirectional Action RPC', async () => {
  const srv = new OneBotReverseWsServer({
    host: '127.0.0.1',
    port: 0,
    path: '/onebot/v11/ws',
    accessToken: 'mac_native_secret_token',
  });
  const bound = await srv.start();

  const receivedMsgs = [];
  srv.on('message', (m) => receivedMsgs.push(m));

  // Connect real Node WebSocket client simulating native macOS Lagrange.OneBot
  const ws = new WebSocket(`ws://127.0.0.1:${bound.port}/onebot/v11/ws?access_token=mac_native_secret_token`);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  // Respond to OneBot v11 Action RPC coming from the server
  const seenActions = [];
  ws.addEventListener('message', (evt) => {
    const req = JSON.parse(String(evt.data));
    seenActions.push(req);
    ws.send(JSON.stringify({
      status: 'ok',
      retcode: 0,
      echo: req.echo,
      data: { message_id: 88801 },
    }));
  });

  // Simulate Lagrange pushing an incoming QQ group message
  ws.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    self_id: 100000001,
    group_id: 123456789,
    user_id: 10001,
    message_id: 55001,
    time: Math.floor(Date.now() / 1000),
    sender: { nickname: '阿杰', card: '阿杰' },
    message: [
      { type: 'at', data: { qq: '100000001' } },
      { type: 'text', data: { text: '在 Mac 原生跑起来了吗？' } },
    ],
  }));

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(receivedMsgs.length, 1);
  assert.equal(receivedMsgs[0].chatKey, 'group:123456789');
  assert.equal(receivedMsgs[0].atSelf, true);
  assert.match(receivedMsgs[0].content, /Mac 原生/);

  // Server invokes bidirectional send_group_msg RPC over the exact same Reverse WS!
  const rpcRes = await srv.callAction('send_group_msg', {
    group_id: 123456789,
    message: [{ type: 'text', data: { text: '已经原生跑起来了，没开 Docker！' } }],
  });
  assert.equal(rpcRes.message_id, 88801);
  assert.equal(seenActions[0].action, 'send_group_msg');

  ws.close();
  await srv.stop();
});

test('Transcript reader extracts exact Gemini Helium thinking blocks, tool calls, and real server tokens', () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-'));
  const convId = '11111111-2222-4333-8444-555555555555';
  const logsDir = path.join(tmpApp, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const lines = [
    { step_index: 0, type: 'USER_INPUT', content: '[PROTOCOL]\nchat_key=group:123456789\n[PERSONA]\n独立理性\n[RECENT_CHAT]\n小明: 问个事' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-high',
      input_tokens: 1850,
      cache_read_tokens: 1200,
      output_tokens: 145,
      thinking: '先核对记忆里有没有小明之前提过的偏好，不要凭空编造。',
      tool_calls: [{ name: 'mcp_qq-agent_qq-hub_qq_send', args: { chat_key: 'group:123456789', messages: ['说吧，啥事'] } }],
    },
  ];
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  const extracted = extractTurnTranscript(convId, 1, { appDataDir: tmpApp });
  assert.equal(extracted.found, true);
  assert.equal(extracted.model, 'gemini-helium-high');
  assert.equal(extracted.thinkingSteps.length, 1);
  assert.match(extracted.thinkingSteps[0].thinking, /不要凭空编造/);
  assert.equal(extracted.totals.inputTokens, 1850);
  assert.equal(extracted.totals.cacheReadTokens, 1200);
  assert.equal(extracted.totals.outputTokens, 145);
  assert.equal(extracted.toolCalls.length, 1);

  const secs = parsePromptSections(lines[0].content);
  assert.deepEqual(secs.map((s) => s.name), ['PROTOCOL', 'PERSONA', 'RECENT_CHAT']);

  fs.rmSync(tmpApp, { recursive: true, force: true });
});

test('Management WebUI serves 6-tab Studio, Traces, Persona versioning, Live Config, and 0-Token Simulator', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-webui-'));
  const personaPath = path.join(tmpDir, 'persona.md');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(personaPath, '# 初始人格\n理性真诚。', 'utf8');
  fs.writeFileSync(configPath, JSON.stringify({ allow: { groups: ['123456789'], private: [] } }), 'utf8');

  const cfg = deepMerge(DEFAULT_CONFIG, {
    allow: { groups: ['123456789'], private: [] },
    control: { host: '127.0.0.1', port: 0, token: 'webui_test_token_123456' },
    onebot: { transport: 'reverse-ws', reverseWs: { port: 0 } },
    _meta: {
      configPath,
      projectRoot: tmpDir,
      dbPath: path.join(tmpDir, 'memory.db'),
      dataDir: tmpDir,
      personaPath,
    },
  });

  const mem = new CognitiveMemoryEngine(cfg._meta.dbPath);
  const traceId = mem.saveTurnTrace({
    chatKey: 'group:123456789',
    conversationId: 'conv-trace-1',
    model: 'gemini-helium-high',
    triggerSummary: 'at_mention',
    promptSent: '[PROTOCOL]\nchat_key=group:123456789\n[PERSONA]\n理性真诚',
    promptSections: parsePromptSections('[PROTOCOL]\nchat_key=group:123456789\n[PERSONA]\n理性真诚'),
    thinking: [{ stepIndex: 1, thinking: '确认语气自然克制。', model: 'gemini-helium-high', inputTokens: 1200, cacheReadTokens: 800, outputTokens: 60 }],
    toolCalls: [{ stepIndex: 1, name: 'qq_send', args: { messages: ['收到'] } }],
    actualInputTokens: 1200,
    actualCacheReadTokens: 800,
    actualOutputTokens: 60,
  });

  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, logger: () => {} });
  await gw.start({ skipSnowLumaDiscovery: true, startWs: false, startReverseWs: false, startControl: true });

  try {
    const base = `http://127.0.0.1:${gw.controlEndpoint.port}`;
    const headers = { 'content-type': 'application/json', 'x-qq-control-token': 'webui_test_token_123456' };

    // 1. HTML WebUI & inline script syntax check (and verify legacy Lagrange UI is removed)
    const htmlRes = await fetch(`${base}/?token=webui_test_token_123456`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /思考过程与上下文/);
    assert.match(html, /人格设定工作室/);
    assert.match(html, /书库与表情/);
    assert.match(html, /multiple hidden id="book-upload"/);
    assert.match(html, /id="sticker-editor"/);
    assert.doesNotMatch(html, /Lagrange\.OneBot/);
    assert.doesNotMatch(html, /lagrangecore\.org/);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, 'WebUI should contain inline script');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'WebUI inline script must parse cleanly');

    // 1b. GET /api/config no longer returns legacy lagrange block
    const cfgGet = await (await fetch(`${base}/api/config`, { headers })).json();
    assert.equal(cfgGet.ok, true);
    assert.equal('lagrange' in cfgGet, false);

    // 2. Traces list & detail
    const trRes = await (await fetch(`${base}/api/traces/${traceId}`, { headers })).json();
    assert.equal(trRes.ok, true);
    assert.equal(trRes.trace.model, 'gemini-helium-high');
    assert.match(trRes.trace.thinking[0].thinking, /自然克制/);
    assert.equal(trRes.trace.promptSections.length, 2);

    // 3. Persona hot-save + automatic backup history
    await fetch(`${base}/api/persona`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: '# 更新后人格\n独立、敏感、好奇。' }),
    });
    const pRes = await (await fetch(`${base}/api/persona`, { headers })).json();
    assert.match(pRes.content, /独立、敏感、好奇/);
    assert.equal(pRes.backups.length, 1);

    // 4. Live config update
    const cfgSave = await (await fetch(`${base}/api/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ runtime: { model: 'gemini-helium-medium' } }),
    })).json();
    assert.equal(cfgSave.ok, true);
    assert.equal(gw.config.runtime.model, 'gemini-helium-medium');

    // 5. Dry-run simulator preview (0 LLM tokens)
    const sim = await (await fetch(`${base}/api/simulator/preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ chatKey: 'group:123456789', userId: '101', senderName: '小明', content: '聊聊电子工程', persist: false }),
    })).json();
    assert.equal(sim.ok, true);
    assert.equal(sim.frame.tokensEst > 0, true);
    assert.match(sim.frame.text, /本轮接#999999/);
    assert.equal(sim.sections.some((s) => s.name === 'PERSONA'), true);
  } finally {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
