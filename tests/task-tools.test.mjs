import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { loadGuardDbStateReadOnly, evaluatePreToolUse } from '../src/hooks/pre-tool-guard.mjs';
import { planTask } from '../src/tasks/routing.mjs';
import { bindTask } from '../src/tasks/session-guard.mjs';
import { DesktopJob } from '../src/tasks/desktop.mjs';
import { prepareTask } from '../src/tasks/materials.mjs';

const chatKey = 'group:200000001';
const userId = '100000001';
const config = deepMerge(DEFAULT_CONFIG, {
  ownerQQ: userId, allow: { groups: ['200000001'] }, runtime: { allowComputerUse: true },
});
const plan = content => planTask(config, { chatKey, incoming: [{ seq: 9, userId, content, atSelf: true }] });

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-permissions-'));
  const memory = new CognitiveMemoryEngine(path.join(dir, 'test.db'));
  t.after(() => { memory.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return memory;
}

test('per-task grants are checked against active conversation, room, scope and expiration', t => {
  const memory = sandbox(t);
  const conversationId = 'task-conv-id';
  const call = (name, args, change) => {
    const state = loadGuardDbStateReadOnly(memory.dbPath, { conversationId });
    return evaluatePreToolUse({ conversationId, toolCall: { name, args },
      lastUserInput: '<USER_REQUEST>\n[QQ_TASK]\n' }, { ...state, nowMs: 1, config, ...change }).decision;
  };
  const tool = 'mcp_qq-agent_qq-hub_qq_context';
  const args = { action: 'app', chat_key: chatKey, msg_id: 'task-instance' };
  assert.equal(call(tool, args), 'deny');
  const revoke = bindTask(memory, plan('打开 Safari'), conversationId, 50, args.msg_id);
  assert.equal(call(tool, args), 'allow');
  assert.equal(call('call_mcp_tool', {
    ServerName: 'qq-agent_qq-hub', ToolName: 'qq_context', Arguments: JSON.stringify(args),
  }), 'allow');
  for (const patch of [{ action: 'history' }, { msg_id: 'different' }, { chat_key: 'private:' + userId }]) {
    assert.equal(call(tool, { ...args, ...patch }), 'deny');
  }
  for (const name of ['run_command', 'mcp_computer-use_cua_cua_mouse', 'invoke_subagent',
    'mcp_qq-agent_qq-hub_qq_send', 'read_file', 'search_web', 'mcp_qq-agent_qq-hub_memory_recall']) {
    assert.equal(call(name, args), 'deny');
  }
  assert.equal(call(tool, args, { nowMs: 50 }), 'deny');
  assert.equal(call(tool, args, { config: { ...config, deny: { users: [userId] } } }), 'deny');
  revoke();
  assert.equal(call(tool, args), 'deny');
  assert.equal(memory.getActiveEpisode('task:' + chatKey), null);
});

test('only search jobs may send public search terms to the native tool', t => {
  const memory = sandbox(t);
  const conversationId = 'search-conv-id';
  const revoke = bindTask(memory, plan('查一下日出时间'), conversationId, Date.now() + 60_000);
  const state = loadGuardDbStateReadOnly(memory.dbPath, { conversationId });
  const query = q => evaluatePreToolUse({ conversationId, toolCall: { name: 'search_web', args: { query: q } } },
    { ...state, config }).decision;
  assert.equal(query('"sunset in spring"'), 'allow');
  assert.equal(query('private:' + userId), 'deny');
  assert.equal(query('我的聊天记录'), 'deny');
  revoke();
});

function desktop(text, { status, nodes, pid = 17, authorized = () => true } = {}) {
  const p = plan(text);
  const calls = [];
  const target = { pid: 17, name: 'player', bundleId: p.app.bundleId };
  const bridge = {
    close() {},
    async call(method, args) {
      calls.push({ method, args });
      if (method === 'status') return {
        ok: true, escKillSwitch: { cancelled: false },
        display: { asleep: false, screenLocked: false }, permissions: { accessibility: true, secureInputActive: false },
        runningApps: [{ pid: 42, name: 'different', bundleId: 'other' }, target], ...status,
      };
      if (method === 'ax_tree') return { ok: true, ...target, pid, nodes: nodes || [
        { ref: 'e4', role: 'AXButton', desc: '暂停' },
        { ref: 'e5', role: 'AXButton', desc: '删除' },
      ] };
      return { ok: true, ...target };
    },
  };
  const job = new DesktopJob(p, {
    makeBridge: () => bridge, authorized, platform: 'darwin',
    launchApp: async (...args) => calls.push({ method: 'launch', args }),
    checkUrl: async url => ({ ok: url.startsWith('https://www.google.com/'), url }),
  });
  return { job, calls };
}

test('native app control is idempotent and targets a single validated AX control, never screen coordinates', async () => {
  const { job, calls } = desktop('暂停 Spotify');
  assert.equal((await job.request('delete')).ok, false);
  assert.equal((await job.request('status')).running, true);
  const [one, two] = await Promise.all([job.request('run'), job.request('run')]);
  assert.equal(one, two);
  assert.equal(one.label, '暂停');
  assert.deepEqual(calls.filter(c => c.method === 'act'), [
    { method: 'act', args: { ref: 'e4', action: 'press', fallback_click: false } },
  ]);
  assert.equal(calls.find(c => c.method === 'ax_tree').args.pid, 17);
  job.close();
  assert.equal((await job.request('run')).ok, false);
});

test('never fall through to a different app, locked Mac, ambiguous control or stale grant', async () => {
  for (const opts of [
    { pid: 42 }, { status: { runningApps: [] } }, { nodes: [] },
    { status: { permissions: { accessibility: true, secureInputActive: true } } },
    { status: { display: { asleep: false, screenLocked: true } } },
    { status: { escKillSwitch: { cancelled: true } } },
    { authorized: () => false },
  ]) {
    const { job, calls } = desktop('暂停 Spotify', opts);
    assert.equal((await job.request('run')).ok, false);
    assert.equal(calls.some(c => ['app', 'act', 'launch'].includes(c.method)), false);
  }
});

test('named browser search and launch cannot change their target or open a local URL', async () => {
  const browser = desktop('用 Safari 搜索山地植被');
  assert.equal((await browser.job.request('run')).submitted, true);
  assert.deepEqual(browser.calls.at(-1).args, ['com.apple.Safari', 'https://www.google.com/search?q=' + encodeURIComponent('山地植被')]);
  const denied = desktop('用 Chrome 打开 http://localhost/');
  assert.equal((await denied.job.request('run')).ok, false);
  assert.equal(denied.calls.length, 0);
  const view = desktop('查看 Safari 当前页面', { nodes: [{ role: 'AXSecureTextField', value: 'sensitive' }] });
  assert.equal((await view.job.request('run')).reason, 'private');
});

test('only explicitly selected same-room files are resolved and host paths are never packed', async t => {
  const memory = sandbox(t);
  const add = (room, msgId, name) => memory.ingestMessage({
    chatKey: room, userId, msgId, content: 'file', media: [{ type: 'file', name }],
  });
  add(chatKey, 'a', 'flowers.pdf');
  add(chatKey, 'b', 'trees.pdf');
  add('group:200000002', 'c', 'outside.pdf');
  const seen = [];
  const gateway = { config, memory, handleMcpFile: async args => {
    seen.push(args.msg_id);
    return { ok: true, sourceChatKey: chatKey, content: 'excerpt', localPath: 'sensitive', truncated: true };
  } };
  const p = plan('总结这份文件');
  const first = await prepareTask(gateway, { ...p, replyToMsgId: 'a' });
  assert.equal(first.evidence.content, 'excerpt');
  assert.equal(first.evidence.truncated, true);
  assert.doesNotMatch(JSON.stringify(first), /sensitive/);
  assert.ok((await prepareTask(gateway, { ...p, replyToMsgId: 'c' })).answer);
  await prepareTask(gateway, plan('分析一下 trees.pdf'));
  assert.deepEqual(seen, ['a', 'b']);
});
