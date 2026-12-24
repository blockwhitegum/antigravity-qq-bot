import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { AntigravityRuntimeAdapter } from '../src/runtime/antigravity-adapter.mjs';
import {
  extractTurnTranscript,
  inspectTurnSubagentState,
  resolveTranscriptPaths,
} from '../src/runtime/transcript-reader.mjs';

function writeTranscript(appDataDir, convId, steps) {
  const { compact } = resolveTranscriptPaths(convId, appDataDir);
  fs.mkdirSync(path.dirname(compact), { recursive: true });
  fs.writeFileSync(compact, steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
}

test('waitForIdle returns immediately on normal turn without subagents', async () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sub-none-'));
  const mem = new CognitiveMemoryEngine(':memory:');
  const convId = '11111111-1111-4111-8111-111111111111';
  writeTranscript(tmpApp, convId, [
    { step_index: 0, type: 'USER_INPUT', content: '[PROTOCOL]\nchat_key=group:123' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-low',
      input_tokens: 900,
      cache_read_tokens: 0,
      output_tokens: 40,
      thinking: '普通回复即可',
      tool_calls: [{ name: 'qq_send', args: { chat_key: 'group:123', messages: ['收到'] } }],
    },
  ]);

  let pollCalls = 0;
  let waitEvents = 0;
  const adapter = new AntigravityRuntimeAdapter({
    config: deepMerge(DEFAULT_CONFIG, { runtime: { archiveRetiredEpisodes: false } }),
    memoryEngine: mem,
    execImpl: async () => {
      pollCalls += 1;
      return { stdout: JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }), stderr: '' };
    },
    pollMs: 10,
    initialGraceMs: 0,
  });

  try {
    const res = await adapter.waitForIdle(convId, {
      timeoutMs: 2000,
      pollMs: 10,
      turnIndex: 1,
      appDataDir: tmpApp,
      onSubagentWait: () => { waitEvents += 1; },
    });
    assert.equal(res.completed, true);
    assert.equal(res.state, 'RUN_STATE_IDLE');
    assert.deepEqual(res.subagentIds, []);
    assert.equal(pollCalls, 1);
    assert.equal(waitEvents, 0);
  } finally {
    mem.close();
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test('waitForIdle waits for parallel dual subagents + post-wake planner and extractTurnTranscript captures full trace without polluting totals', async () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sub-dual-'));
  const mem = new CognitiveMemoryEngine(':memory:');
  const parentId = '22222222-2222-4222-8222-222222222222';
  const subA = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const subB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

  // Subagent transcripts (their token usage must NOT pollute parent totals)
  writeTranscript(tmpApp, subA, [
    { step_index: 0, type: 'USER_INPUT', content: 'Take desktop screenshot' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-medium',
      input_tokens: 4500,
      cache_read_tokens: 1000,
      output_tokens: 180,
      tool_calls: [
        { name: 'cua_screenshot', args: {} },
        { name: 'send_message', args: { Recipient: parentId, Message: 'shot-123.jpg' } },
      ],
    },
  ]);
  writeTranscript(tmpApp, subB, [
    { step_index: 0, type: 'USER_INPUT', content: 'Check weather' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-low',
      input_tokens: 3200,
      cache_read_tokens: 500,
      output_tokens: 90,
      tool_calls: [{ name: 'search_web', args: { query: '示例城市天气' } }],
    },
  ]);

  // Stage 1: Parent spawned two subagents and went IDLE
  const baseSteps = [
    { step_index: 0, type: 'USER_INPUT', content: '[PROTOCOL]\nchat_key=group:123' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-low',
      input_tokens: 1200,
      cache_read_tokens: 800,
      output_tokens: 70,
      thinking: '第一阶段：同时派发桌面截图与查天气两个子代理。',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: 'computer-use', Role: 'Desktop Operator', Prompt: 'screenshot' } },
        { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Web Checker', Prompt: 'weather' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created the following subagent: {"conversationId": "${subA}", "role": "Desktop Operator"}`,
    },
    {
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created the following subagent: {"conversationId": "${subB}", "role": "Web Checker"}`,
    },
  ];
  writeTranscript(tmpApp, parentId, baseSteps);

  const waitSnapshots = [];
  let pollCount = 0;

  const adapter = new AntigravityRuntimeAdapter({
    config: deepMerge(DEFAULT_CONFIG, { runtime: { archiveRetiredEpisodes: false } }),
    memoryEngine: mem,
    execImpl: async (_bin, args) => {
      const targetId = args[1];
      if (targetId === subA || targetId === subB) {
        return { stdout: JSON.stringify({ state: { runState: 'RUN_STATE_RUNNING' } }), stderr: '' };
      }
      pollCount += 1;
      if (pollCount === 2) {
        // Subagent A wakes parent, but Subagent B is still running
        writeTranscript(tmpApp, parentId, [
          ...baseSteps,
          { step_index: 4, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${subA} content=shot-123.jpg` },
        ]);
      } else if (pollCount === 3) {
        // Subagent B wakes parent, but parent hasn't run post-wake PLANNER_RESPONSE yet
        writeTranscript(tmpApp, parentId, [
          ...baseSteps,
          { step_index: 4, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${subA} content=shot-123.jpg` },
          { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${subB} content=晴22度` },
        ]);
      } else if (pollCount === 4) {
        // Parent runs post-wake PLANNER_RESPONSE and sends screenshot + caption
        writeTranscript(tmpApp, parentId, [
          ...baseSteps,
          { step_index: 4, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${subA} content=shot-123.jpg` },
          { step_index: 5, type: 'SYSTEM_MESSAGE', content: `[Message] sender=${subB} content=晴22度` },
          {
            step_index: 6,
            type: 'PLANNER_RESPONSE',
            model: 'gemini-helium-low',
            input_tokens: 400,
            cache_read_tokens: 1800,
            output_tokens: 55,
            thinking: '第二阶段：两个子代理都回来了，把截图和天气发到群里。',
            tool_calls: [
              { name: 'mcp_qq-agent_qq-hub_qq_send', args: { chat_key: 'group:123', messages: ['截好了，今天晴22度'], image_shot: 'shot-123.jpg' } },
              { name: 'mcp_qq-agent_qq-hub_qq_send', args: { chat_key: 'group:123', image_shot: 'shot-only.jpg' } },
            ],
          },
        ]);
      }
      return { stdout: JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }), stderr: '' };
    },
    pollMs: 8,
    initialGraceMs: 0,
  });

  try {
    const res = await adapter.waitForIdle(parentId, {
      timeoutMs: 3000,
      pollMs: 8,
      turnIndex: 1,
      appDataDir: tmpApp,
      onSubagentWait: (info) => waitSnapshots.push(info),
    });

    assert.equal(res.completed, true);
    assert.equal(res.state, 'RUN_STATE_IDLE');
    assert.deepEqual(res.subagentIds, [subA, subB]);
    assert.equal(pollCount, 4);
    assert.equal(waitSnapshots.length, 3);
    assert.deepEqual(waitSnapshots[0].pendingSubagentIds, [subA, subB]);
    assert.deepEqual(waitSnapshots[1].pendingSubagentIds, [subB]);
    assert.deepEqual(waitSnapshots[2].pendingSubagentIds, []); // awaitingPostWakePlanner

    const stateAfter = inspectTurnSubagentState(parentId, 1, { appDataDir: tmpApp });
    assert.equal(stateAfter.allSettled, true);
    assert.equal(stateAfter.awaitingPostWakePlanner, false);

    // Full transcript extraction covers both stages + image_shot + subagent_summary without polluting totals
    const tr = extractTurnTranscript(parentId, 1, { appDataDir: tmpApp });
    assert.equal(tr.found, true);
    assert.equal(tr.thinkingSteps.length, 2);
    assert.match(tr.thinkingSteps[0].thinking, /第一阶段/);
    assert.match(tr.thinkingSteps[1].thinking, /第二阶段/);
    assert.deepEqual(tr.sentMessages, [
      { messages: ['截好了，今天晴22度'], image_shot: 'shot-123.jpg' },
      '[image_shot:shot-only.jpg]',
    ]);
    // Parent totals = (1200+400) input, (800+1800) cache, (70+55) output — NOT including subA/subB!
    assert.equal(tr.totals.inputTokens, 1600);
    assert.equal(tr.totals.cacheReadTokens, 2600);
    assert.equal(tr.totals.outputTokens, 125);

    const summaries = tr.toolCalls.filter((tc) => tc.name === 'subagent_summary');
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].args.subagentId, subA);
    assert.deepEqual(summaries[0].args.tools, ['cua_screenshot', 'send_message']);
    assert.equal(summaries[0].args.inputTokens, 4500);
    assert.equal(summaries[1].args.subagentId, subB);
    assert.deepEqual(summaries[1].args.tools, ['search_web']);
  } finally {
    mem.close();
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test('waitForIdle detects dead subagent stuck in IDLE without waking parent and returns SUBAGENT_IDLE_NO_WAKE', async () => {
  const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sub-dead-'));
  const mem = new CognitiveMemoryEngine(':memory:');
  const parentId = '33333333-3333-4333-8333-333333333333';
  const deadSubId = 'dddddddd-4444-4444-8444-dddddddddddd';

  writeTranscript(tmpApp, parentId, [
    { step_index: 0, type: 'USER_INPUT', content: '[PROTOCOL]\nchat_key=group:123' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'computer-use', Prompt: 'hi' } }],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created the following subagent: {"conversationId": "${deadSubId}"}`,
    },
  ]);

  const logs = [];
  const adapter = new AntigravityRuntimeAdapter({
    config: deepMerge(DEFAULT_CONFIG, { runtime: { archiveRetiredEpisodes: false } }),
    memoryEngine: mem,
    execImpl: async () => ({
      stdout: JSON.stringify({ state: { runState: 'RUN_STATE_IDLE' } }),
      stderr: '',
    }),
    pollMs: 5,
    initialGraceMs: 0,
    logger: (m) => logs.push(m),
  });

  try {
    const res = await adapter.waitForIdle(parentId, {
      timeoutMs: 5000,
      pollMs: 5,
      turnIndex: 1,
      appDataDir: tmpApp,
      subagentCheckEveryPolls: 1,
      deadSubagentMaxStrikes: 3,
    });
    assert.equal(res.completed, true);
    assert.equal(res.state, 'SUBAGENT_IDLE_NO_WAKE');
    assert.deepEqual(res.subagentIds, [deadSubId]);
    assert.equal(logs.some((l) => l.includes('[SUBAGENT_IDLE_NO_WAKE]')), true);
  } finally {
    mem.close();
    fs.rmSync(tmpApp, { recursive: true, force: true });
  }
});

test('Gateway _handleWake renews cua_grant during owner_group_at subagent wait and clears it in finally', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cua-keepalive-'));
  const personaPath = path.join(tmpDir, 'persona.md');
  fs.writeFileSync(personaPath, '测试人设', 'utf8');

  const cfg = deepMerge(DEFAULT_CONFIG, {
    ownerQQ: '100000001',
    allow: { groups: ['200000001'], private: ['100000001'] },
    runtime: {
      allowComputerUse: true,
      computerUseAllowOwnerGroupAt: true,
      turnTimeoutMs: 60_000,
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
  let grantBeforeWait = null;
  let grantAfterRenew = null;
  const fakeRuntime = {
    async runChatTurn({ chatKey, onSubagentWait }) {
      grantBeforeWait = mem.getComputerUseGrant(chatKey);
      // Wait slightly longer than test renew interval so onSubagentWait triggers renewal
      await new Promise((r) => setTimeout(r, 25));
      onSubagentWait?.({ pendingSubagentIds: ['eeeeeeee-5555-4555-8555-eeeeeeeeeeee'], spawnedIds: ['eeeeeeee-5555-4555-8555-eeeeeeeeeeee'] });
      grantAfterRenew = mem.getComputerUseGrant(chatKey);
      return { ok: true, reusedEpisode: false, turnIndex: 1, frameTokensEst: 300, traceId: 'tr-1' };
    },
  };

  const gw = new QqBotGateway({ config: cfg, memoryEngine: mem, runtimeAdapter: fakeRuntime, logger: () => {} });
  gw.cuaGrantRenewIntervalMs = 10;

  try {
    await gw._handleWake('group:200000001', {
      reasons: ['at_mention'],
      batch: [{ userId: '100000001', senderName: 'OwnerUser', isSelf: false, atSelf: true, content: '帮我截个图' }],
      wakeMs: Date.now(),
    });

    assert.ok(grantBeforeWait, 'cua_grant should be active before subagent wait');
    assert.equal(grantBeforeWait.mode, 'owner_group_at');
    assert.equal(grantBeforeWait.grantedBy, '100000001');

    assert.ok(grantAfterRenew, 'cua_grant should stay alive during subagent wait');
    assert.equal(grantAfterRenew.mode, 'owner_group_at');
    assert.equal(grantAfterRenew.grantedAtMs > grantBeforeWait.grantedAtMs, true);
    assert.equal(grantAfterRenew.expiresAtMs > grantAfterRenew.grantedAtMs, true);

    // Deterministically cleared in finally
    assert.equal(mem.getComputerUseGrant('group:200000001'), null);

    // subagent_wait SSE event published
    assert.equal(
      gw.controlServer.recentEvents.some((e) => e.type === 'subagent_wait'),
      true
    );
  } finally {
    mem.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
