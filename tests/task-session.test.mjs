import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelChecks, runTaskSession, TASK_MODELS } from '../src/runtime/task-session.mjs';
import { evaluatePreToolUse } from '../src/hooks/pre-tool-guard.mjs';
import { ControlApiServer } from '../src/gateway/control-api.mjs';

const model = TASK_MODELS[1];
const final = { type: 'PLANNER_RESPONSE', status: 'DONE', model, content: '91', step_index: 2 };
function fixture(t, steps = [final]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logs = path.join(dir, 'brain', 'synthetic-test', '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), steps.map(s => JSON.stringify(s)).join('\n'));
  const history = [];
  const client = {
    async _createConversation(args) {
      assert.equal(args.profile, undefined);
      history.push('create');
      return { conversationId: 'synthetic-test' };
    },
    async waitForIdle(id, opts) {
      assert.equal(opts.turnIndex, 1);
      return { completed: true, state: 'RUN_STATE_IDLE' };
    },
    async archiveConversation(id, opts) {
      assert.equal(id, 'synthetic-test');
      assert.equal(opts.force, true);
      history.push('archive');
      return { archived: true };
    },
  };
  const opts = { model, prompt: 'test', appDataDir: dir, bind() { history.push('bind'); return () => history.push('revoke'); } };
  return { client, opts, history, logs };
}

test('standalone model checks enforce the requested tier and revoke before archiving', async t => {
  for (const [steps, expected] of [
    [[final], 'RUN_STATE_IDLE'],
    [[{ ...final, model: 'flash' }], 'MODEL_MISMATCH'],
    [[{ ...final, model: 'flash' }, final], 'MODEL_MISMATCH'],
    [[{ ...final, content: 'checking', tool_calls: [{ name: 'search_web' }] }], 'NO_FINAL_ANSWER'],
    [[final, { type: 'ERROR_MESSAGE' }], 'NO_FINAL_ANSWER'],
    [[{ ...final, truncated_fields: ['content'] }], 'NO_FINAL_ANSWER'],
  ]) {
    const { client, opts, history } = fixture(t, steps);
    const result = await runTaskSession(client, opts);
    assert.equal(result.state, expected);
    assert.equal(result.ok, expected === 'RUN_STATE_IDLE');
    assert.deepEqual(history, ['create', 'bind', 'revoke', 'archive']);
    assert.equal(result.archived, true);
  }
});

test('a lost wait cannot trigger duplicate tasks or unredacted errors', async t => {
  const { client, opts, history } = fixture(t);
  client.waitForIdle = async () => { throw Error('private input'); };
  const out = await runTaskSession(client, opts);
  assert.equal(out.ok, false);
  assert.equal(out.archived, true);
  assert.doesNotMatch(JSON.stringify(out), /private input/);
  await assert.rejects(runTaskSession(client, { ...opts, model: 'high' }));
  assert.deepEqual(history, ['create', 'bind', 'revoke', 'archive']);
});

test('model checks run only fixed input with a loopback control header, once', async t => {
  const { client, history } = fixture(t);
  const runtime = Object.assign(client, { lsAddress: 'local', csrfToken: 'fake', config: { runtime: {} } });
  let input;
  runtime._createConversation = async args => {
    input = args.prompt;
    return { conversationId: 'synthetic-test' };
  };
  runtime.waitForIdle = async () => ({ completed: false, state: 'TIMEOUT' });
  const api = new ControlApiServer({ config: { control: { port: 0 } }, gateway: { runtime }, token: 'local' });
  const { port } = await api.start();
  t.after(() => api.stop());
  const post = (body, headers = {}) => fetch('http://127.0.0.1:' + port + '/api/tasks/probe?token=local', {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const headers = { 'x-qq-control-token': 'local' };
  assert.equal((await post({ model })).status, 401);
  assert.equal((await (await post({ model, prompt: 'untrusted' }, headers)).json()).state, 'INVALID_CHECK');
  assert.equal((await new ModelChecks().check(runtime, { model: 'high' })).ok, false);
  assert.equal(input, undefined);
  assert.equal((await (await post({ model }, headers)).json()).state, 'TIMEOUT');
  assert.equal((await (await post({ model }, headers)).json()).cached, true);
  assert.match(input, /^\[QQ_TASK_CHECK math\]/);
  assert.deepEqual(history, ['archive']);
});

test('model check marker allows only web search on the search ticket', () => {
  const guard = (kind, name, allowWebSearch = true) => evaluatePreToolUse({
    lastUserInput: '[QQ_TASK_CHECK ' + kind + ']\n', toolCall: { name },
  }, { allowWebSearch, allowComputerUse: true }).decision;
  assert.equal(guard('search', 'search_web'), 'allow');
  assert.equal(guard('search', 'search_web', false), 'deny');
  assert.equal(guard('math', 'search_web'), 'deny');
  for (const name of ['mcp_qq-agent_qq-hub_qq_send', 'read_file', 'invoke_subagent', 'run_command']) {
    assert.equal(guard('search', name), 'deny');
  }
});
