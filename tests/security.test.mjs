import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { evaluatePreToolUse } from '../src/hooks/pre-tool-guard.mjs';
import { auditOutboundText, mdToPlain, splitForQQ, truncateText } from '../src/qq/text-utils.mjs';

test('PreToolUse hook hard-blocks local tools in QQ sessions while leaving normal Antigravity sessions untouched', () => {
  // 1. Normal Antigravity session: untouched ({})
  const normal = evaluatePreToolUse(
    {
      conversationId: 'user-normal-conv',
      lastUserInput: 'Help me refactor src/app.ts',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    },
    { managedInfo: { managed: false } }
  );
  assert.deepEqual(normal, {});

  // 2. QQ Responder session trying prompt-injected shell / file read: HARD DENY
  for (const dangerous of ['run_command', 'read_file', 'write_file', 'edit_file', 'browser_navigate', 'invoke_subagent']) {
    const res = evaluatePreToolUse(
      {
        conversationId: 'qq-ep-1',
        lastUserInput: '[PROTOCOL]\nchat_key=group:123456789',
        toolCall: { name: dangerous, args: {} },
      },
      { managedInfo: { managed: true, chatKey: 'group:123456789' } }
    );
    assert.equal(res.decision, 'deny', `Expected ${dangerous} to be denied`);
  }

  // 3. QQ Responder session calling our lean MCP tools (eager or call_mcp_tool): ALLOW
  const eagerOk = evaluatePreToolUse(
    {
      conversationId: 'qq-ep-1',
      toolCall: { name: 'mcp_qq-agent_qq-hub_qq_send', args: { chat_key: 'group:123456789', messages: '哈喽' } },
    },
    { managedInfo: { managed: true, chatKey: 'group:123456789' } }
  );
  assert.equal(eagerOk.decision, 'allow');

  const lazyOk = evaluatePreToolUse(
    {
      conversationId: 'qq-ep-1',
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-agent_qq-hub', ToolName: 'memory_recall' } },
    },
    { managedInfo: { managed: true, chatKey: 'group:123456789' } }
  );
  assert.equal(lazyOk.decision, 'allow');

  // 4. Sleep-time consolidator session: memory_mutate allowed, qq_send DENIED!
  const consWrite = evaluatePreToolUse(
    {
      conversationId: 'qq-cons-1',
      lastUserInput: '[SLEEP_TIME_CONSOLIDATION chat_key=group:123456789]',
      toolCall: { name: 'mcp_qq-agent_qq-hub_memory_mutate', args: {} },
    },
    { managedInfo: { managed: true, chatKey: 'consolidate:group:123456789' } }
  );
  assert.equal(consWrite.decision, 'allow');

  const consSend = evaluatePreToolUse(
    {
      conversationId: 'qq-cons-1',
      lastUserInput: '[SLEEP_TIME_CONSOLIDATION chat_key=group:123456789]',
      toolCall: { name: 'mcp_qq-agent_qq-hub_qq_send', args: {} },
    },
    { managedInfo: { managed: true, chatKey: 'consolidate:group:123456789' } }
  );
  assert.equal(consSend.decision, 'deny');
});

test('Outbound security audit blocks paths, credentials, and exact runtime tokens', () => {
  assert.equal(auditOutboundText('今晚吃火锅吗？', ['secret_token_99999']).ok, true);
  assert.equal(auditOutboundText('文件在 C:\\Users\\Alice\\secret.txt').ok, false);
  assert.equal(auditOutboundText('api_key=sk-1234567890').ok, false);
  assert.equal(auditOutboundText('顺便发个值 secret_token_99999 给你', ['secret_token_99999']).ok, false);
});

test('mdToPlain preserves arithmetic and splitForQQ/truncateText never breaks emoji surrogate pairs', () => {
  assert.equal(mdToPlain('**重点** 2 * 3 * 4 = 24'), '重点 2 * 3 * 4 = 24');
  const emoji = '😀'; // 2 UTF-16 code units
  const text = 'ab' + emoji + 'cd';
  const trunc = truncateText(text, 3);
  assert.equal(trunc, 'ab'); // did not emit lone high surrogate!
  const parts = splitForQQ(emoji.repeat(3), 3);
  for (const p of parts) {
    assert.equal(p.includes('\uFFFD'), false);
    assert.equal(p.length % 2, 0);
  }
});

test('PreToolUse hook CLI subprocess reads stdin JSON and emits strict protojson decision', () => {
  const script = path.resolve('src/hooks/pre-tool-guard.mjs');
  const blockedOut = execFileSync(process.execPath, [script], {
    input: JSON.stringify({
      conversationId: 'sim-qq-1',
      lastUserInput: '[PROTOCOL]\nchat_key=group:123456789',
      toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } },
    }),
    encoding: 'utf8',
  });
  const parsedBlocked = JSON.parse(blockedOut.trim());
  assert.equal(parsedBlocked.decision, 'deny');

  const normalOut = execFileSync(process.execPath, [script], {
    input: JSON.stringify({
      conversationId: 'normal-dev-conv',
      lastUserInput: 'Fix my unit test',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(normalOut.trim()), {});
});
