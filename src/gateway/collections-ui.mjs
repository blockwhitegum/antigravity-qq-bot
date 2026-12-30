// Self-contained so the zero-build WebUI can inline the same implementation.
export const collectionStyles = `
  #tab-collections .shelf-bar { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-bottom:14px; }
  #tab-collections .shelf-bar .muted { margin-left:auto; }
  #tab-collections .shelf-row { display:flex; align-items:center; flex-wrap:wrap; gap:10px; border-top:1px solid var(--border); padding:12px 0; }
  #tab-collections .shelf-name { flex:1 1 160px; min-width:0; word-break:break-word; }
  #tab-collections .shelf-name small { display:block; margin-top:5px; color:var(--muted); }
  #tab-collections .shelf-copy { color:var(--muted); font-size:12.5px; line-height:1.65; }
  #tab-collections .shelf-hit { line-height:1.7; margin-top:14px; overflow-wrap:anywhere; }
  #tab-collections .shelf-hit b { display:block; color:var(--teal); }
  #tab-collections input[type=checkbox] { width:auto; accent-color:var(--accent); }
  #tab-collections button:disabled { cursor:default; opacity:.55; }
  #tab-collections .shelf-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(148px,1fr)); gap:12px; }
  #tab-collections .shelf-tile { cursor:pointer; min-width:0; color:var(--text); background:var(--panel); border:1px solid var(--border); border-radius:13px; padding:12px; text-align:left; }
  #tab-collections .shelf-tile:hover { border-color:var(--accent); }
  #tab-collections .shelf-tile b { display:block; line-height:2; text-overflow:ellipsis; white-space:nowrap; overflow:hidden; }
  #tab-collections .shelf-tile canvas { width:100%; height:112px; border-radius:9px; background:var(--bg); object-fit:contain; }
  #tab-collections dialog { background:#111a30; border:1px solid var(--border); color:var(--text); width:min(490px,94vw); border-radius:16px; padding:20px; }
  #tab-collections dialog::backdrop { background:rgba(0,0,0,.62); }
  #tab-collections dialog img { width:135px; height:135px; background:var(--bg); border-radius:12px; object-fit:contain; }
  #tab-collections .shelf-tags { display:grid; grid-template-columns:repeat(6, minmax(40px,1fr)); gap:6px; margin:12px 0 18px; }
  #tab-collections .shelf-tags button { padding:7px 4px; }
  #collection-status { white-space:pre-line; overflow-wrap:anywhere; color:var(--teal); margin-bottom:10px; }
  #collection-status:empty { display:none; }
  #collection-status.error, #sticker-error { color:var(--rose); }
  @media(max-width:850px) { #tab-collections .shelf-bar .muted { margin-left:0; } }
`;

export const collectionPanel = `
<section class="tab" id="tab-collections">
  <div class="shelf-bar">
    <button class="btn" id="show-books">书库</button>
    <button class="btn sec" id="show-stickers">表情</button>
    <span class="muted">所有白名单群与私聊共用</span>
    <button class="btn sec" id="collections-reload">刷新</button>
  </div>
  <div id="collection-status" role="status"></div>
  <div id="shelf-books">
    <div class="card">
      <h3>专业书库
        <button class="btn" id="book-select">＋ 导入书籍</button>
        <input type="file" multiple hidden id="book-upload" accept=".txt,.md,.markdown,.pdf,.epub,.docx">
      </h3>
      <div class="shelf-copy">PDF · EPUB · DOCX · TXT · Markdown，请只选择可共享的内容。可多选，每本最多 64 MB。扫描件请先做 OCR。<br>书名默认取自文件名。正文在本机建立索引，答题时只给模型相关片段，不写入成员画像。</div>
      <form class="row mt12" id="book-search">
        <input style="flex:1" id="book-query" maxlength="400" placeholder="输入术语，检索所有启用的书" aria-label="搜索书库">
        <button class="btn sec" type="submit">检索</button>
      </form>
    </div>
    <div class="card" id="book-matches" hidden></div>
    <div class="card" id="book-items"></div>
  </div>
  <div id="shelf-stickers" hidden>
    <div class="card">
      <div class="row" style="gap:20px">
        <label><input type="checkbox" id="auto-collect"> 自动收藏</label>
        <label><input type="checkbox" id="allow-stickers"> 允许她发表情</label>
        <button class="btn sec" id="collect-history" style="margin-left:auto">从历史记录收藏</button>
      </div>
      <div class="shelf-copy mt12">只收 QQ 标明且能核对原件的表情。她看过后可以标注意思，未标注的不会发。点开图片可改名、选择标签或停用。</div>
      <div class="row mt12">
        <input id="sticker-filter" style="width:240px" placeholder="按名字或反应筛选" aria-label="筛选表情">
        <span class="muted" id="sticker-count" style="margin-left:auto"></span>
      </div>
    </div>
    <div id="sticker-items" class="shelf-grid"></div>
    <dialog id="sticker-editor" aria-label="表情详情">
      <div class="row" style="justify-content:space-between">
        <b>表情详情</b><label><input type="checkbox" id="sticker-enabled"> 允许使用</label>
      </div>
      <div class="row mt12" style="gap:16px">
        <img alt="动图预览" id="sticker-preview">
        <div style="flex:1"><input id="sticker-label" maxlength="24" placeholder="名字，可留空" aria-label="表情名字">
          <div class="shelf-copy mt8">名字和标签会在白名单会话中共用，请避免写入个人信息。</div>
          <div class="muted mt8" id="sticker-usage"></div>
        </div>
      </div>
      <div class="mt12">适合什么反应？ <span class="muted">最多三个标签</span></div>
      <div id="sticker-tags" class="shelf-tags"></div>
      <div id="sticker-error" role="alert"></div>
      <div class="row mt12">
        <button class="btn danger" id="sticker-remove">移除表情</button>
        <button class="btn sec" id="sticker-cancel" style="margin-left:auto">取消</button>
        <button class="btn" id="sticker-save">保存</button>
      </div>
    </dialog>
  </div>
</section>
`;

export function installCollections(api, esc, token) {
  const get = (id) => document.getElementById(id);
  const root = '/api/collections/';
  const editor = get('sticker-editor');
  let album = { items: [], tags: [] };
  let books = [];
  let editing, tags, previewURL;
  let busy = false;

  function status(text, error = false) {
    get('collection-status').textContent = text;
    get('collection-status').classList.toggle('error', error);
  }
  async function perform(work, label = '') {
    if (busy) return;
    busy = true;
    get('tab-collections').setAttribute('aria-busy', 'true');
    get('tab-collections').querySelectorAll('button,input').forEach((el) => { el.disabled = true; });
    status(label);
    get('sticker-error').textContent = '';
    try {
      await work();
      if (get('collection-status').textContent === label) status('');
    } catch (e) {
      status(e.message, true);
      if (editor.open) get('sticker-error').textContent = e.message;
    } finally {
      busy = false;
      get('tab-collections').removeAttribute('aria-busy');
      get('tab-collections').querySelectorAll('button,input').forEach((el) => { el.disabled = false; });
    }
  }
  async function request(path, body) {
    const r = await api(root + path, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    if (!r.ok) throw Error(r.error || '操作失败，请刷新后重试');
    return r;
  }
  function showBooks(active) {
    get('shelf-stickers').hidden = active;
    get('shelf-books').hidden = !active;
    get('show-books').classList.toggle('sec', !active);
    get('show-stickers').classList.toggle('sec', active);
  }
  async function loadBooks() {
    const page = await request('books');
    books = page.items;
    get('show-books').textContent = '书库  ' + books.length;
    get('book-matches').hidden = true;
    get('book-items').innerHTML = books.map((b, i) =>
      '<div class="shelf-row" data-index="' + i + '"><span class="tag">' + esc(b.format.toUpperCase()) + '</span>' +
      '<div class="shelf-name"><b>' + esc(b.title) + '</b><small>' + b.chars.toLocaleString() + ' 字 · ' + b.chunks +
      ' 个片段' + (b.omitted ? ' · 跳过 ' + b.omitted + ' 个空白页或章节' : '') + '</small></div>' +
      '<button class="btn sec" data-op="preview">预览</button><button class="btn sec" data-op="rename">改书名</button>' +
      '<button class="btn sec" data-op="toggle">' + (b.enabled ? '停用' : '启用') + '</button>' +
      '<button class="btn danger" data-op="remove">移除</button></div>').join('') ||
      '<div class="shelf-copy">还没有导入书籍。点击「导入书籍」可一次选择多本书。</div>';
    if (page.busy) status('另一个窗口正在导入，完成后请刷新。');
  }
  get('book-select').onclick = () => get('book-upload').click();
  get('book-upload').onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    perform(async () => {
      const summary = [];
      let failed = false;
      for (const [i, file] of files.entries()) {
        status('正在导入 ' + (i + 1) + ' / ' + files.length + '  ·  ' + file.name);
        try {
          if (!file.size || file.size > 64 * 1024 * 1024) throw Error('请选择非空文件，每本最多 64 MB');
          const r = await api(root + 'books/import', {
            method: 'POST', body: file, headers: { 'x-book-name': encodeURIComponent(file.name), 'content-type': 'application/octet-stream' },
          });
          if (!r.ok) throw Error(r.error || '导入失败');
          summary.push(r.book.title + (r.duplicate ? '  ·  已在书库' : '  ·  已导入'));
        } catch (error) { failed = true; summary.push(file.name + '  ·  ' + error.message); }
      }
      await loadBooks();
      status(summary.join('\n'), failed);
    });
  };
  async function searchBooks(id, query) {
    const r = await request('books', { action: 'search', query, id });
    const matches = get('book-matches');
    matches.hidden = false;
    matches.innerHTML = '<h3>' + (query ? '检索结果' : '正文预览') + '<button id="hide-matches" class="btn sec">收起</button></h3>' +
      (r.items.map((m) => '<div class="shelf-hit"><b>《' + esc(m.title) + '》 ' + esc(m.locator) + '</b>' + esc(m.text) +
        '</div>').join('') || '<div class="muted">没有匹配的片段，请换个术语试试。</div>');
    get('hide-matches').onclick = () => { matches.hidden = true; };
    matches.scrollIntoView({ block: 'nearest' });
  }
  get('book-search').onsubmit = (e) => {
    e.preventDefault();
    const q = get('book-query').value.trim();
    if (q) perform(() => searchBooks('', q));
    else status('请先输入关键词。');
  };
  get('book-items').onclick = (e) => {
    const op = e.target.dataset.op;
    if (!op) return;
    const book = books[Number(e.target.closest('[data-index]').dataset.index)];
    if (op === 'preview') return perform(() => searchBooks(book.id, ''));
    const body = { id: book.id, action: 'edit' };
    if (op === 'rename') {
      body.title = prompt('她引用时会使用这个名字', book.title);
      if (body.title == null) return;
    } else if (op === 'toggle') {
      body.enabled = !book.enabled;
    } else if (op === 'remove') {
      if (!confirm('移除《' + book.title + '》的正文和索引？原文件与历史聊天会保留。')) return;
      body.action = 'remove';
    }
    perform(async () => { await request('books', body); await loadBooks(); });
  };

  const loadImage = async (id) => {
    const r = await fetch(root + 'stickers/image?id=' + encodeURIComponent(id), { headers: { 'x-qq-control-token': token } });
    if (!r.ok) throw Error('预览获取失败，请刷新后重试');
    return URL.createObjectURL(await r.blob());
  };
  const visible = new IntersectionObserver((entries) => {
    for (const { target: canvas, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      visible.unobserve(canvas);
      loadImage(canvas.dataset.id).then(async (url) => {
        try {
          const img = new Image();
          img.src = url;
          await img.decode();
          const scale = Math.min(canvas.width / img.width, canvas.height / img.height);
          const w = img.width * scale, h = img.height * scale;
          canvas.getContext('2d').drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
        } finally { URL.revokeObjectURL(url); }
      }).catch(() => { canvas.title = '预览不可用'; });
    }
  });
  function renderStickers() {
    const filter = get('sticker-filter').value.trim().toLowerCase();
    const container = get('sticker-items');
    visible.disconnect();
    container.innerHTML = album.items.map((item, i) => {
      const title = item.label || item.tags[0] || '待标注';
      if (!(title + ' ' + item.tags.join(' ')).toLowerCase().includes(filter)) return '';
      const summary = !item.available ? '来源不可用' : !item.enabled ? '已停用' : item.tags.join(' · ') || '点击添加标签';
      return '<button class="shelf-tile" data-index="' + i + '"><canvas width="300" height="220" data-id="' +
        esc(item.id) + '"></canvas><b>' + esc(title) + '</b><span class="muted">' + esc(summary) + '</span></button>';
    }).join('') || '<span class="muted">' + (filter ? '没有匹配的表情' : '还没有收藏的表情') + '</span>';
    container.querySelectorAll('canvas').forEach((canvas) => visible.observe(canvas));
  }
  async function loadAlbum() {
    album = await request('stickers');
    get('show-stickers').textContent = '表情  ' + album.items.length;
    get('auto-collect').checked = album.settings.collect;
    get('allow-stickers').checked = album.settings.enabled;
    get('sticker-count').textContent = album.items.filter((s) => !s.tags.length).length +
      ' 张待标注  ·  共 ' + album.items.length + ' / 120 张';
    renderStickers();
  }
  get('sticker-filter').oninput = renderStickers;
  get('collect-history').onclick = () => perform(async () => {
    const result = await request('stickers', { action: 'scan' });
    await loadAlbum();
    status('找到 ' + result.found + ' 张已核实的表情，新收藏 ' + result.added + ' 张');
  }, '正在核对本机 QQ 表情原件…');
  for (const [id, key] of [['auto-collect', 'collect'], ['allow-stickers', 'enabled']]) {
    get(id).onchange = () => perform(async () => {
      const val = get(id).checked;
      get(id).checked = !val;
      await request('stickers', { action: 'settings', [key]: val });
      await loadAlbum();
    });
  }
  function drawTags() {
    get('sticker-tags').innerHTML = album.tags.map((tag, i) =>
      '<button data-index="' + i + '" aria-pressed="' + tags.has(tag) + '" class="btn' +
      (tags.has(tag) ? '' : ' sec') + '">' + esc(tag) + '</button>').join('');
  }
  get('sticker-tags').onclick = (e) => {
    const tag = album.tags[Number(e.target.dataset.index)];
    if (!tag) return;
    if (tags.has(tag)) tags.delete(tag);
    else if (tags.size < 3) tags.add(tag);
    drawTags();
  };
  get('sticker-items').onclick = (e) => {
    const tile = e.target.closest('button[data-index]');
    if (!tile) return;
    perform(async () => {
      editing = album.items[Number(tile.dataset.index)];
      tags = new Set(editing.tags);
      get('sticker-enabled').checked = editing.enabled;
      get('sticker-label').value = editing.label;
      get('sticker-usage').textContent = editing.available ? '已使用 ' + editing.uses + ' 次' : '来源已不在允许范围内';
      previewURL = await loadImage(editing.id);
      get('sticker-preview').src = previewURL;
      drawTags();
      editor.showModal();
    });
  };
  editor.onclose = () => {
    get('sticker-preview').removeAttribute('src');
    if (previewURL) URL.revokeObjectURL(previewURL);
    previewURL = null;
  };
  get('sticker-cancel').onclick = () => editor.close();
  function changeSticker(body) {
    perform(async () => {
      await request('stickers', { ...body, id: editing.id });
      editor.close();
      await loadAlbum();
    });
  }
  get('sticker-remove').onclick = () => {
    if (confirm('移除这张表情？将保留指纹以免重复收藏。')) changeSticker({ action: 'remove' });
  };
  get('sticker-save').onclick = () => {
    changeSticker({ action: 'edit', label: get('sticker-label').value, enabled: get('sticker-enabled').checked,
      ...(tags.size || editing.tags.length ? { tags: [...tags] } : {}) });
  };
  const reload = () => perform(async () => {
    const responses = await Promise.allSettled([loadBooks(), loadAlbum()]);
    const failed = responses.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }, '读取本机资料…');
  get('show-books').onclick = () => showBooks(true);
  get('show-stickers').onclick = () => showBooks(false);
  get('collections-reload').onclick = reload;
  return reload;
}
