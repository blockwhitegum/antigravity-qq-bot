export const taskPanel = `
<div class="card" id="taskCenter">
  <div class="row">
    <h3 style="margin:0">独立任务</h3>
    <span class="muted" id="taskUsage"></span>
  </div>
  <div class="row mt12">
    <label style="flex:1">谁可以发起
      <select id="cfgTaskScope" class="mt8">
        <option value="owner">仅主人</option>
        <option value="allowlist">所有白名单群成员和好友</option>
        <option value="off">关闭独立任务</option>
      </select>
    </label>
    <label style="flex:1">每小时新建对话上限
      <input type="number" min="1" max="120" value="24" class="mt8" id="cfgTaskLimit"/>
    </label>
  </div>
  <p class="muted" style="line-height:1.7">普通聊天沿用主模型。检索和分析可用 Neon 或 Carbon 的 Low、Medium。简单计数直接查本机归档。<br/>
  白名单模式包含群内每位成员。群内操作电脑须本人 @ 机器人并点名应用。任务只执行已绑定的动作，不开放全部桌面工具。</p>
  <div class="mt8" id="lastTask"></div>
  <div class="row mt12">
    <strong id="reviewHeading">需主人确认</strong>
    <button class="btn sec" type="button" id="refreshReviews">刷新</button>
  </div>
  <p class="muted">只有明确号码和原文的白名单请求可以确认代发，例如“发给 QQ 号码：原文”。付款、删改、设置由你接手。10 分钟后过期。</p>
  <div id="taskReviews"></div>
</div>`;

export function installTaskCenter(api, toast, refresh) {
  const el = id => document.getElementById(id);
  const kind = { chat: '普通聊天', summary: '聊天摘要', numbers: '数字统计', search: '联网检索', url: '网页阅读', analysis: '分析', desktop: '指定应用',
    stats: '消息统计', document: '指定资料', approval: '交给主人确认', clarify: '需要补充或权限不足' };
  const desc = p => [kind[p?.kind] || p?.kind, p?.app, p?.model].filter(Boolean).join(' · ');
  let version = 0;

  async function reviews() {
    const id = ++version;
    const box = el('taskReviews');
    try {
      const data = await api('/api/tasks/reviews');
      if (id !== version) return;
      if (!data.ok) throw Error();
      box.replaceChildren();
      const add = (parent, tag, text, cls = '') => {
        const node = document.createElement(tag);
        node.className = cls;
        node.textContent = text;
        parent.append(node);
        return node;
      };
      if (!data.pending.length) add(box, 'div', '暂无需要处理的请求', 'muted');
      for (const item of data.pending) {
        const row = add(box, 'div', '', 'ctx-section');
        row.style.padding = '12px';
        row.style.overflowWrap = 'anywhere';
        const expiry = new Date(item.expiresAtMs).toLocaleTimeString('zh-CN');
        add(row, 'div', item.chatKey + ' · 发起人 ' + item.userId + ' · ' + expiry + ' 截止', 'muted');
        add(row, 'div', item.request, 'ctx-body');
        const buttons = add(row, 'div', '', 'row mt8');
        const choose = (caption, decision) => {
          const button = add(buttons, 'button', caption, decision === 'send' ? 'btn' : 'btn sec');
          button.onclick = async () => {
            const body = { id: item.id, decision };
            if (decision === 'send') {
              if (!window.confirm('确认发送到 ' + item.draft.target + '？\n\n原文\n' + item.draft.text)) return;
              Object.assign(body, item.draft);
            }
            for (const b of buttons.children) b.disabled = true;
            try {
              const r = await api('/api/tasks/reviews', { method: 'POST', body: JSON.stringify(body) });
              toast(r.ok ? (decision === 'send' ? '已确认送达' : '已处理，未发送') : r.error);
            } catch { toast('状态未确认，请先核对记录'); }
            await reviews();
            refresh();
          };
        };
        if (item.draft) {
          add(row, 'strong', '收件人 ' + item.draft.target);
          add(row, 'div', item.draft.text, 'ctx-body');
          row.append(buttons);
          choose('核对并发送', 'send');
        }
        choose('我来接手', 'takeover');
        choose('拒绝', 'deny');
      }
    } catch { if (id === version) box.textContent = '无法读取待确认请求，请刷新。'; }
  }

  el('refreshReviews').onclick = reviews;
  let pending = null;
  return {
    desc,
    load(tasks) {
      el('cfgTaskScope').value = tasks?.access ?? 'owner';
      el('cfgTaskLimit').value = tasks?.maxPerHour ?? 24;
      reviews();
    },
    patch() {
      return { access: el('cfgTaskScope').value || 'off',
        maxPerHour: Math.max(1, Math.min(120, Math.floor(Number(el('cfgTaskLimit').value)) || 24)) };
    },
    render(tasks) {
      if (!tasks) return;
      const { active, budget, last } = tasks;
      el('taskUsage').textContent = '近一小时 ' + budget.used + ' / ' + budget.limit + ' · 运行中 ' + active.length;
      el('lastTask').textContent = active.length ? active.map(desc).join('，') : last
        ? ['最近一次', desc(last), last.requestedModel || '本机', last.actualModel ? '实际 ' + last.actualModel : '',
          last.state, (last.elapsedMs / 1000).toFixed(1) + ' 秒', last.delivered ? '已送达' : '未确认送达'].filter(Boolean).join(' · ')
        : '还没有执行独立任务';
      el('reviewHeading').textContent = '需主人确认 · ' + tasks.pending;
      el('taskCount').textContent = tasks.pending ? ' (' + tasks.pending + ' 待处理)' : '';
      if (pending !== tasks.pending && el('tab-settings').classList.contains('active')) reviews();
      pending = tasks.pending;
    },
  };
}
