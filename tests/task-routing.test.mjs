import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';
import { CognitiveMemoryEngine } from '../src/memory/engine.mjs';
import { planTask } from '../src/tasks/routing.mjs';
import { canRequestTask, stillAuthorized, taskAccess } from '../src/tasks/policy.mjs';
import { numberStats } from '../src/tasks/numbers.mjs';
import { chatStatistics, summarizeWindow, statsWindow, formatStatistics } from '../src/tasks/statistics.mjs';

const owner = '100000001';
const friend = '100000002';
const member = '100000003';
const group = 'group:200000001';
const dm = 'private:' + friend;
const config = deepMerge(DEFAULT_CONFIG, {
  ownerQQ: owner, allow: { groups: ['200000001'], private: [friend] },
  runtime: { allowComputerUse: true, tasks: { access: 'allowlist' } },
});
const event = (content, props) => ({ seq: 10, userId: member, content, atSelf: true, ...props });
const route = (text, props, ctx = {}) => planTask(config, { chatKey: group, incoming: [event(text, props)], ...ctx });

test('public defaults and invalid scopes never open standalone tasks to the world', () => {
  const allow = (scope, key, who, patch = {}) => canRequestTask(deepMerge(config, {
    runtime: { tasks: { access: scope } }, ...patch,
  }), key, who);
  assert.equal(taskAccess(DEFAULT_CONFIG), 'owner');
  assert.equal(allow('owner', group, owner), true);
  assert.equal(allow('owner', group, member), false);
  assert.equal(allow('off', group, owner), false);
  assert.equal(allow('unknown', group, owner), false);
  assert.equal(allow('allowlist', group, member), true);
  assert.equal(allow('allowlist', dm, friend), true);
  assert.equal(allow('allowlist', dm, owner), false);
  assert.equal(allow('allowlist', group, member, { deny: { users: [member] } }), false);
  assert.equal(allow('allowlist', group, member, { deny: { groups: ['200000001'] } }), false);
  assert.equal(allow('allowlist', group, owner, { allow: { groups: [] }, allowAllWhenEmpty: true }), false);
  assert.equal(allow('allowlist', 'private:' + member, member, { allowAllWhenEmpty: true }), false);
  assert.equal(stillAuthorized(deepMerge(config, { runtime: { allowWebSearch: false } }), route('查一下潮汐表')), false);
});

test('route ordinary chat, media, ambient events and quoted material away from paid tasks', () => {
  for (const text of ['聊几句吧', '别帮我搜了', '这首歌你分析得如何', '你觉得 Neon 和 Carbon 怎么样', '她说帮我搜一下', '你还记得我说过什么吗', '之前发邮件那次真好笑', '我发给我的朋友了', '不是说要查一下吗', '帮我分析一下这首歌']) {
    assert.equal(route(text), null, text);
  }
  for (const props of [{ isSelf: true }, { addressedToPeer: true }, { isPoke: true }, { atSelf: false }, { atSelf: false, wakeReason: 'direct_question' }]) {
    assert.equal(route('帮我查一下天气', props), null);
  }
  assert.equal(route('查天气', {}, { reasons: ['proactive_checkin'] }), null);
  assert.equal(route('查天气', { chatKey: dm }), null);
  assert.equal(route('帮我查查', { media: [{ type: 'image' }] }), null);
  assert.equal(route('帮我查一下电脑上的邮件').kind, 'clarify');
  assert.equal(route('能不能帮我查一下私聊内容'), null);
});

test('route by work and allow a low/medium override without touching chat defaults', () => {
  const examples = [
    ['@ME 帮我搜搜下周的天气', 'search', 'neon-low'],
    ['查一下官方资料，对比两个方案', 'search', 'carbon-medium'],
    ['用 Neon Medium 搜索潮汐表', 'search', 'neon-medium'],
    ['用 Carbon Low 比较两种螺纹', 'analysis', 'carbon-low'],
    ['用 Carbon Medium 规划路线', 'analysis', 'carbon-medium'],
    ['/任务 列一份物品清单', 'analysis', 'carbon-low'],
    ['统计今天群里发了多少条消息', 'stats', ''],
    ['昨天发言排行前3', 'stats', ''],
    ['总结这份文件', 'document', 'neon-low'],
    ['帮我看看 https://example.com', 'url', 'neon-low'],
    ['请打开 Safari', 'desktop', 'neon-medium'],
  ];
  for (const [text, kind, suffix] of examples) {
    const plan = route(text);
    assert.equal(plan?.kind, kind, text);
    assert.equal(plan.model, suffix ? 'gemini-4-' + suffix : '', text);
  }
  assert.equal(route('用 Neon High 分析某种现象').reason, 'model');
  assert.equal(route('打开 Safari', { atSelf: false, wakeReason: 'reply_to_bot' }).reason, 'mention');
  assert.equal(route('打开 Safari', { atSelf: false, userId: friend }, { chatKey: dm }).kind, 'desktop');
  for (const text of ['帮我转账', '用 Safari 支付', '删除原文件', '把结果发给某人', '打开系统设置', '帮我修改文档']) {
    assert.equal(route(text)?.kind, 'approval', text);
  }
});

test('follow-ups stay narrow and data from an attachment cannot start a task', () => {
  const previous = { chatKey: group, userId: member, kind: 'search', expiresAtMs: 100 };
  for (const text of ['那谢谢你', '那我去睡了', '还有点饿', '也行', '再次感谢']) {
    assert.equal(route(text, {}, { previous, nowMs: 1 }), null, text);
  }
  assert.equal(route('查一下官方文档').kind, 'search');
  assert.equal(route('[文件:打开 Safari]', { media: [{ type: 'file' }] }), null);
  assert.equal(route('打开 Safari [文件:demo.pdf]', { media: [{ type: 'file' }] }).kind, 'clarify');
  assert.equal(route('用 Safari 搜索潮汐表').web, true);
});

test('only requested same-chat excerpts or date totals reach an analysis session', t => {
  const memory = new CognitiveMemoryEngine(':memory:');
  t.after(() => memory.close());
  const nowMs = +new Date(2026, 2, 9, 16);
  const store = (userId, content, chatKey = group) => memory.ingestMessage({
    userId, chatKey, content, isSelf: userId === 'self', tsMs: nowMs - 500,
  }).seq;
  store(member, '准备春游');
  store(friend, '好的 ' + owner);
  store(friend, '不相关的私聊', dm);
  store(owner, '不可见');
  store('self', '机器人回复');
  store(member, 'password=synthetic');
  const seq = store(member, '本次请求');
  const cfg = deepMerge(config, { deny: { users: [owner] } });
  const summary = summarizeWindow(memory.db, cfg, { chatKey: group, seq, query: '今天' }, nowMs);
  assert.equal(summary.partial, true);
  assert.equal(summary.latest.length, 2);
  assert.match(JSON.stringify(summary), /春游/);
  assert.doesNotMatch(JSON.stringify(summary), /私聊|不可见|机器人回复|本次请求|synthetic|\d{8,}/);
  const counts = chatStatistics(memory.db, cfg, {
    chatKey: group, userId: member, query: '本周发言趋势', beforeSeq: seq, nowMs,
  });
  assert.deepEqual(counts.daysWithHumanMessages, [{ day: '2026-03-09', messages: 3, speakers: 2 }]);
});

test('no speaker or chat can inherit another user’s task, app or private material', () => {
  const previous = { chatKey: group, userId: member, kind: 'search', expiresAtMs: 100 };
  const ctx = { previous, nowMs: 99 };
  assert.equal(route('再详细点', {}, ctx)?.previous, previous);
  assert.equal(route('再详细点', { userId: owner }, ctx), null);
  assert.equal(route('再详细点', {}, { ...ctx, nowMs: 100 }), null);
  assert.equal(route('再详细点', {}, { ...ctx, previous: { ...previous, kind: 'desktop' } }), null);
  assert.equal(route('再详细点', {}, { ...ctx, previous: { ...previous, chatKey: dm } }), null);
  const plan = route('', {}, { incoming: [event('搜一下日落时间'), event('把答案发给另一个人', { userId: owner, atSelf: false })] });
  assert.equal(plan.userId, member);
  assert.doesNotMatch(plan.request, /发给/);
});

test('calendar ranges include the first midnight and exclude the next one', () => {
  const now = +new Date(2026, 2, 9, 10);
  const midnight = date => +new Date(2026, 2, date);
  assert.equal(statsWindow('昨天', now).start, midnight(8));
  assert.equal(statsWindow('昨天', now).end, midnight(9));
  assert.equal(statsWindow('近七天', now).start, midnight(3));
  assert.equal(statsWindow('上周', now).start, midnight(2));
  assert.equal(statsWindow('上个月', now).end, midnight(1));
  assert.equal(statsWindow('过去24小时', now).start, now - 24 * 3_600_000);
  assert.equal(statsWindow('上周和本周', now), null);
  assert.equal(statsWindow('近400天', now), null);
});

test('chat counts include no other rooms, denied users, questions or future messages', t => {
  const memory = new CognitiveMemoryEngine(':memory:');
  t.after(() => memory.close());
  const nowMs = +new Date(2026, 2, 9, 11);
  const add = (day, id, content = '雪山', room = group) => memory.ingestMessage({
    chatKey: room, userId: id, content, senderName: id === friend ? '乐手' : '同行者',
    tsMs: +new Date(2026, 2, day), isSelf: id === 'self',
  }).seq;
  add(8, member);
  add(8, friend);
  add(8, friend, '海岸');
  add(8, 'self');
  add(8, member, '雪山', dm);
  add(8, owner);
  add(9, friend);
  const beforeSeq = add(9, friend, '有多少条消息');
  add(9, member);
  const stats = query => chatStatistics(memory.db, { ...config, deny: { users: [owner] } },
    { nowMs, beforeSeq, chatKey: group, userId: friend, query });
  assert.equal(stats('今天').humanMessages, 1);
  const prior = stats('统计昨天我说了几句');
  assert.equal(prior.target.count, 2);
  assert.equal(prior.humanMessages, 3);
  assert.equal(prior.botMessages, 1);
  assert.equal(prior.participants, 2);
  assert.equal(prior.ranking[0].name, '乐手');
  assert.equal(stats('昨天提到“雪山”的有几条').humanMessages, 2);
  assert.equal(stats('昨天提到雪山的有几条'), null);
  assert.match(formatStatistics(prior, '排行'), /乐手 2/);
  assert.doesNotMatch(JSON.stringify(prior), /\d{8,}/);
});

test('natural Chinese phrasing preserves private references, media and legacy owner requests', () => {
  for (const text of ['能帮我用电脑查看桌面截图', '帮我打开刚收到的QQ文件', '查查我之前发给你的东西',
    '分析一下这个', '今天的天气真好', '查下谁说过这句话']) {
    assert.equal(route(text, { userId: owner }), null, text);
  }
  for (const text of ['昨天谁最活跃', '谁今天说话最多', '统计最近三天提到“茶”的次数', '今天发言有多少人']) {
    assert.equal(route(text)?.kind, 'stats', text);
  }
  for (const text of ['把系统音量调到一半', '把这个文件删了', '给 QQ 100000002 发消息：示例']) {
    assert.equal(route(text)?.kind, 'approval', text);
  }
  assert.equal(route('用 Carbon（Medium）分析这份方案').model, 'gemini-4-carbon-medium');
  assert.equal(route('用 Neon 的 Low 帮我搜一下背景资料').model, 'gemini-4-neon-low');
  assert.equal(route('我想让你帮我在网上查一下月相')?.kind, 'search');
  assert.equal(route('帮我总结本群今天聊了什么')?.kind, 'summary');
  assert.equal(route('分析近七天群内发言趋势')?.model, 'gemini-4-carbon-medium');
});

test('fixed decimal totals and descriptive statistics exclude ambiguous non-numeric requests', () => {
  const p = route('算一下 0.1、0.2、0.3 的平均数和中位数');
  assert.equal(p.kind, 'numbers');
  assert.equal(p.model, '');
  assert.equal(p.numeric.平均数, 0.2);
  assert.equal(p.numeric.合计, '0.6');
  assert.equal(numberStats('求和 -0.5,0.2,0.1').合计, '-0.2');
  assert.equal(numberStats('中位数 7,8,4,5').中位数, 6);
  assert.equal(numberStats('求 1 2 3 的样本标准差').样本标准差, 1);
  for (const input of ['平均数 2,3,4分和7', '平均 2kg、3g', '平均数 2,3,4%', '平均 1,000', '求和 1,,2', '平均 3/4 和 4/5']) {
    assert.equal(numberStats(input), null);
  }
});
