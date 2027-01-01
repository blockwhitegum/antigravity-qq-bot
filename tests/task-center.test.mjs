import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { installTaskCenter } from '../src/gateway/tasks-ui.mjs';
import { renderManagementWebUi } from '../src/gateway/webui.mjs';

test('standalone task settings render without a build step and keep confirmation text inert', async t => {
  const html = renderManagementWebUi();
  assert.match(html, /cfgTaskScope/);
  assert.match(html, /simAt/);
  for (const script of html.matchAll(/<script>([^]*?)<\/script>/g)) new Script(script[1]);
  const nodes = new Map();
  const node = () => ({
    children: [], style: {}, classList: { contains: () => false },
    append(child) { this.children = this.children.filter(x => x !== child); this.children.push(child); },
    replaceChildren() { this.children.length = 0; },
  });
  const byId = id => {
    assert.ok(html.includes('id="' + id + '"'));
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  globalThis.document = { getElementById: byId, createElement: node };
  globalThis.window = { confirm: () => false };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const posts = [];
  const item = { id: 'testing', chatKey: 'group:200000001', userId: '100000001', expiresAtMs: Date.now() + 60000,
    request: '<b>raw</b>', draft: { target: 'private:100000002', text: '<img src=x>' } };
  const center = installTaskCenter(async (_, opts) => {
    if (opts) posts.push(JSON.parse(opts.body));
    return { ok: true, pending: [item] };
  }, () => {}, () => {});
  center.load({ access: 'allowlist', maxPerHour: 25 });
  assert.deepEqual(center.patch(), { access: 'allowlist', maxPerHour: 25 });
  center.render({ active: [], budget: { used: 1, limit: 25 }, pending: 1 });
  await byId('refreshReviews').onclick();
  const row = byId('taskReviews').children[0];
  assert.ok(row.children.some(n => n.textContent === item.draft.text));
  assert.ok(row.children.every(n => n.innerHTML === undefined));
  const send = row.children.at(-1).children[0];
  await send.onclick();
  assert.equal(posts.length, 0);
  window.confirm = text => text.includes(item.draft.text) && text.includes(item.draft.target);
  await send.onclick();
  assert.deepEqual(posts, [{ id: item.id, decision: 'send', ...item.draft }]);
});
