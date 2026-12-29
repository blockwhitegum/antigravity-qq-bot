import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { evaluatePreToolUse } from '../src/hooks/pre-tool-guard.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { DirectLlmRuntimeAdapter } from '../src/runtime/direct-llm-adapter.mjs';

const owner = '100000001';
const friend = '100000002';
const ownerDm = 'private:' + owner;
const dm = 'private:' + friend;
const group = 'group:200000001';
const other = 'group:200000002';
const config = deepMerge(DEFAULT_CONFIG, {
  ownerQQ: owner, allow: { groups: ['200000001', '200000002'], private: [friend] },
  runtime: { ownerReadOtherDms: false, mode: 'direct', directLlm: { baseUrl: 'https://example.invalid' } },
});

function check(source, target, name, opts = {}) {
  return evaluatePreToolUse({
    toolCall: { name: 'mcp_qq-agent_qq-hub_' + name, args: { chat_key: JSON.stringify(target) } },
  }, {
    managedInfo: { managed: true, status: 'active', chatKey: source },
    config, ownerQQ: owner, allowedSharedGroups: [group], ...opts,
  }).decision;
}

test('Read boundaries are separate from outbound QQ permissions', () => {
  for (const tool of ['memory_recall', 'qq_context']) {
    assert.equal(check(group, dm, tool), 'deny');
    assert.equal(check(group, other, tool), 'deny');
    assert.equal(check(dm, ownerDm, tool), 'deny');
    assert.equal(check(dm, group, tool), 'allow');
    assert.equal(check(dm, other, tool), 'deny');
    assert.equal(check(dm, group, tool, { allowedSharedGroups: null }), 'deny');
    assert.equal(check(ownerDm, dm, tool), 'deny');
    const enabled = deepMerge(config, { runtime: { ownerReadOtherDms: true } });
    assert.equal(check(ownerDm, dm, tool, { config: enabled }), 'allow');
    assert.equal(check(dm, ownerDm, tool, { config: enabled }), 'deny');
    assert.equal(check(group, dm, tool, { config: enabled }), 'deny');
  }
  assert.equal(check(group, dm, 'qq_send'), 'allow');
  assert.equal(check(group, 'private:100000003', 'qq_send'), 'deny');
  assert.equal(check(dm, group, 'memory_mutate'), 'deny');
  assert.equal(check(dm, dm, 'memory_mutate'), 'allow');
  assert.equal(check(ownerDm, group, 'qq_context'), 'allow');
  assert.equal(check(dm, group, 'qq_context', { config: deepMerge(config, { deny: { groups: ['200000001'] } }) }), 'deny');
});

test('Archived episodes, cross-chat consolidation and malformed nested arguments are blocked', () => {
  for (const state of ['archived', 'retired']) {
    const managedInfo = { managed: true, status: state, chatKey: group };
    assert.equal(check(group, group, 'qq_send', { managedInfo }), 'deny');
    assert.equal(check(group, group, 'memory_mutate', { managedInfo }), 'deny');
  }
  const run = (args) => evaluatePreToolUse({
    lastUserInput: '[SLEEP_TIME_CONSOLIDATION chat_key=' + dm + ']',
    toolCall: { name: 'call_mcp_tool', args: {
      ServerName: '"qq-agent_qq-hub"', ToolName: '"memory_recall"', Arguments: args,
    } },
  }, { config, allowedSharedGroups: [group] }).decision;
  assert.equal(run(JSON.stringify({ chat_key: dm })), 'allow');
  assert.equal(run(JSON.stringify({ chat_key: group })), 'deny');
  assert.equal(run('malformed'), 'deny');
  assert.equal(check('consolidate:' + dm, dm, 'qq_send'), 'deny');
});

test('Alternate LLM adapter enforces the same scope and suppresses sending from consolidation', async (t) => {
  const mem = new CognitiveMemoryEngine(':memory:');
  t.after(() => mem.close());
  const invoked = [];
  let steps = 0;
  const call = (name, target) => ({ id: name, function: { name, arguments: JSON.stringify({ chat_key: target }) } });
  const runtime = new DirectLlmRuntimeAdapter({
    config, memoryEngine: mem, mcpServer: {
      listToolsPayload: () => ['qq_send', 'qq_context', 'memory_mutate'].map((name) => ({ name, inputSchema: {} })),
      callToolDirect: async (name) => { invoked.push(name); return { content: [{ text: '{"ok":true}' }] }; },
    },
    fetchImpl: async (_, { body }) => {
      const { tools } = JSON.parse(body);
      if (steps >= 2) assert.equal(tools.some((x) => x.function.name === 'qq_send'), false);
      const message = steps++ % 2 ? { role: 'assistant', content: 'OK' } : {
        role: 'assistant', tool_calls: [call('qq_context', dm), call('qq_send', group), call('memory_mutate', group)],
      };
      return { ok: true, json: async () => ({ choices: [{ message }] }) };
    },
  });
  assert.ok((await runtime.runChatTurn({ chatKey: group })).ok);
  assert.deepEqual(invoked, ['qq_send', 'memory_mutate']);
  assert.ok((await runtime.runConsolidationTurn({ chatKey: group, prompt: '整理', tokensEst: 20 })).ok);
  assert.deepEqual(invoked, ['qq_send', 'memory_mutate', 'memory_mutate']);
});

test('Permission to send a DM alone cannot authorize sharing a screenshot', () => {
  const result = evaluatePreToolUse({
    toolCall: {
      name: 'mcp_qq-agent_qq-hub_qq_send',
      args: { chat_key: ownerDm, image_shot: 'shot-test.jpg' },
    },
  }, { config, managedInfo: { managed: true, status: 'active', chatKey: dm }, ownerQQ: owner, allowComputerUse: true });
  assert.equal(result.decision, 'deny');
});
