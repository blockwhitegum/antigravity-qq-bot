import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { evaluatePreToolUse, loadGuardDbStateReadOnly } from '../src/hooks/pre-tool-guard.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { openMemoryDatabaseReadOnly } from '../src/memory/schema.mjs';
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

test('PreToolUse allows search_web and browser subagent when enabled, while blocking shell/files/other subagents', () => {
  const ctx = { managedInfo: { managed: true, chatKey: 'group:200000001' }, allowWebSearch: true, allowBrowser: true };

  assert.equal(
    evaluatePreToolUse({ conversationId: 'qq-1', toolCall: { name: 'search_web', args: { query: '示例城市旅游攻略' } } }, ctx).decision,
    'allow'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'qq-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Prompt: 'open site' } } }, ctx).decision,
    'allow'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'qq-1', toolCall: { name: 'send_message', args: { Recipient: 'sub-1', Message: 'continue' } } }, ctx).decision,
    'allow'
  );
  // Still hard-blocks non-browser subagents and local file/shell tools
  assert.equal(
    evaluatePreToolUse({ conversationId: 'qq-1', toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'shell' } } }, ctx).decision,
    'deny'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'qq-1', toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, ctx).decision,
    'deny'
  );
  assert.equal(
    evaluatePreToolUse({ conversationId: 'qq-1', toolCall: { name: 'read_file', args: { Path: '/etc/passwd' } } }, ctx).decision,
    'deny'
  );
});

test('Hook read-only DB helper safely reads episodes, cua_grant, and shared groups without DDL or write access', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-hook-ro-'));
  const missingDb = path.join(tmpDir, 'does-not-exist.db');
  const emptyDb = path.join(tmpDir, 'empty.db');
  const realDb = path.join(tmpDir, 'memory.db');

  try {
    // 1. Non-existent path & :memory: return null cleanly
    assert.equal(openMemoryDatabaseReadOnly(missingDb), null);
    assert.equal(openMemoryDatabaseReadOnly(':memory:'), null);
    assert.deepEqual(loadGuardDbStateReadOnly(missingDb, { conversationId: 'c1' }), {
      managedInfo: { managed: false },
      cuaGrant: null,
      allowedSharedGroups: null,
    });

    // 2. Empty SQLite DB (0 tables) degrades safely without throwing
    const rawEmpty = new DatabaseSync(emptyDb);
    rawEmpty.close();
    const emptyRes = loadGuardDbStateReadOnly(emptyDb, {
      conversationId: 'c1',
      lastUserInput: '[PROTOCOL]\nchat_key=private:100000002',
      allowGroups: ['200000001'],
      ownerQQ: '100000001',
    });
    assert.equal(emptyRes.managedInfo.managed, false);
    assert.equal(emptyRes.cuaGrant, null);
    assert.deepEqual(emptyRes.allowedSharedGroups, []);

    // 3. Real WAL DB: reads episodes, active/expired cua_grant, and non-owner shared groups
    const mem = new CognitiveMemoryEngine(realDb);
    try {
      const now = Date.now();
      mem.createEpisode({
        chatKey: 'group:200000001',
        conversationId: 'conv-group-1',
        frozenCoreHash: 'h1',
        promptTokensEst: 100,
        nowMs: now,
      });
      mem.setComputerUseGrant('group:200000001', {
        grantedBy: '100000001',
        mode: 'owner_group_at',
        ttlMs: 60_000,
        nowMs: now,
      });
      // Expired grant on another chat (must NOT throw or DELETE on read-only connection)
      mem.setComputerUseGrant('group:999999', {
        grantedBy: '100000001',
        mode: 'owner_group_at',
        ttlMs: 10_000,
        nowMs: now - 30_000,
      });
      mem.ingestMessage({
        chatKey: 'group:200000001',
        msgId: 'm1',
        userId: '100000002',
        senderName: 'FriendUser',
        content: 'hello',
      });

      const grpState = loadGuardDbStateReadOnly(realDb, {
        conversationId: 'conv-group-1',
        allowGroups: ['200000001', '999999'],
        ownerQQ: '100000001',
        nowMs: now,
      });
      assert.equal(grpState.managedInfo.managed, true);
      assert.equal(grpState.managedInfo.chatKey, 'group:200000001');
      assert.equal(grpState.cuaGrant?.mode, 'owner_group_at');

      const expiredState = loadGuardDbStateReadOnly(realDb, {
        conversationId: 'unmanaged',
        lastUserInput: '[PROTOCOL]\nchat_key=group:999999',
        allowGroups: ['999999'],
        ownerQQ: '100000001',
        nowMs: now,
      });
      assert.equal(expiredState.cuaGrant, null);

      const nonOwnerDm = loadGuardDbStateReadOnly(realDb, {
        conversationId: 'unmanaged-dm',
        lastUserInput: '[PROTOCOL]\nchat_key=private:100000002',
        allowGroups: ['200000001', '888888'],
        ownerQQ: '100000001',
        nowMs: now,
      });
      assert.deepEqual(nonOwnerDm.allowedSharedGroups, ['group:200000001']);

      // Verify read-only connection strictly refuses writes
      const roDb = openMemoryDatabaseReadOnly(realDb);
      assert.ok(roDb);
      try {
        assert.throws(() => {
          roDb.prepare(`DELETE FROM meta WHERE key = 'cua_grant:group:999999'`).run();
        });
      } finally {
        roDb.close();
      }
    } finally {
      mem.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
