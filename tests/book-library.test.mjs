import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { BookLibrary } from '../src/memory/book-library.mjs';
import { openCollectionDatabase } from '../src/memory/collection-db.mjs';
import { readBook, MAX_BOOK_BYTES } from '../src/memory/book-reader.mjs';
import { runLocalDecoder } from '../src/memory/collection-python.mjs';
import { packChatTurn, resolveChatFrame } from '../src/memory/chat-context.mjs';
import { allowsChatTool } from '../src/qq/chat-scope.mjs';
import { QqBotGateway } from '../src/gateway/index.mjs';
import { DEFAULT_CONFIG, deepMerge } from '../src/config.mjs';

const group = 'group:200000001';
const owner = 'private:100000001';
const friend = 'private:100000002';
const late = '# 第一章\n' + '潮汐记录。'.repeat(3000) + '\n# 第二章\n相位抵消是相反方向的振动叠加，振幅变小。';
const cfg = () => deepMerge(DEFAULT_CONFIG, {
  ownerQQ: owner.slice(8), allow: { groups: [group.slice(6)], private: [friend.slice(8)] },
  control: { token: 'isolated_test_only', port: 0 },
});

function fixture(t, disk = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-library-'));
  const config = cfg();
  const db = openCollectionDatabase(dir, { ephemeral: !disk });
  const lib = new BookLibrary(db, { config: () => config });
  t.after(async () => { await lib.busy; db.close(); fs.rmSync(dir, { force: true, recursive: true }); });
  return { db, lib, config, dir };
}

// Small in-memory archive with stored (not compressed) entries.
function zip(entries) {
  const blocks = [], index = [];
  let offset = 0;
  for (const [k, v] of Object.entries(entries)) {
    const file = Buffer.from(k);
    const bytes = Buffer.from(v);
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50);
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt32LE(crc32(bytes), 14);
    hdr.writeUInt32LE(bytes.length, 18);
    hdr.writeUInt32LE(bytes.length, 22);
    hdr.writeUInt16LE(file.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    hdr.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    blocks.push(hdr, file, bytes);
    index.push(entry, file);
    offset += 30 + file.length + bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(index.length / 2, 8);
  end.writeUInt16LE(index.length / 2, 10);
  const central = Buffer.concat(index);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...blocks, central, end]);
}

// Minimal text-only PDF. Page numbers in evidence are physical PDF pages.
function pdf(pages) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [' + pages.map((_, i) => (i * 2 + 4) + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const text of pages) {
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
      (objects.length + 2) + ' 0 R >>');
    const ops = 'BT /F1 12 Tf 50 500 Td (' + text + ') Tj ET';
    objects.push('<< /Length ' + ops.length + ' >>\nstream\n' + ops + '\nendstream');
  }
  const offsets = ['0000000000 65535 f '];
  let body = '%PDF-1.4\n';
  for (const o of objects) {
    const number = offsets.length;
    offsets.push(String(body.length).padStart(10, '0') + ' 00000 n ');
    body += number + ' 0 obj\n' + o + '\nendobj\n';
  }
  return Buffer.from(body + 'xref\n0 ' + offsets.length + '\n' + offsets.join('\n') + '\ntrailer\n<< /Size ' +
    offsets.length + ' /Root 1 0 R >>\nstartxref\n' + body.length + '\n%%EOF\n');
}

test('full book indexing, deduplication and editing never move text into personal facts', async (t) => {
  const { db, lib } = fixture(t);
  const first = await lib.importBytes('物理基础.md', Buffer.from(late));
  assert.equal(first.ok, true);
  assert.ok(first.book.chars > 12000 && first.book.chunks > 10);
  const duplicate = await lib.importBytes('同一本.txt', Buffer.from(late));
  assert.ok(duplicate.duplicate);
  assert.equal(duplicate.book.id, first.book.id);
  const second = await lib.importBytes('物理基础.md', Buffer.from('明亮程度取决于泛音分布。'));
  assert.notEqual(second.book.title, first.book.title);
  const rev = lib.revision(group);
  for (const key of [group, owner, friend]) {
    const result = lib.lookup(key, '什么是相位抵消？');
    assert.equal(result.excerpts.length, 1);
    assert.match(result.excerpts[0].locator, /第二章/);
    assert.match(result.excerpts[0].text, /振幅变小/);
    assert.equal(lib.lookup(key, '').titles.length, 2);
  }
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='facts'").get(), undefined);
  assert.ok(lib.edit({ id: first.book.id, title: '新版教材', enabled: false }).ok);
  assert.notEqual(lib.revision(group), rev);
  assert.equal(lib.lookup(group, '相位抵消').excerpts.length, 0);
  assert.equal(lib.search('', { previewId: first.book.id })[0].title, '新版教材');
  assert.ok(lib.edit({ id: first.book.id, enabled: true }).ok);
  assert.equal(lib.lookup(owner, '新版教材 相位抵消').excerpts[0].title, '新版教材');
  assert.ok((await lib.remove(first.book.id)).ok);
  assert.equal(lib.lookup(group, '相位抵消').excerpts.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM book_fts').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM book_chunks').get().n, 1);
});

test('explicit whitelist, deny and consolidation rules apply to every lookup', async (t) => {
  const { lib, config } = fixture(t);
  await lib.importBytes('测试.txt', Buffer.from('相位抵消'));
  config.allowAllWhenEmpty = true;
  config.allow.groups = [];
  config.allow.private = [];
  for (const key of [friend, group, 'private:100000003', 'not_a_chat']) {
    assert.equal(lib.lookup(key, '').ok, false);
    assert.equal(lib.revision(key), 0);
  }
  assert.equal(lib.lookup(owner, '').ok, true);
  config.deny.users.push(owner.slice(8));
  assert.equal(lib.lookup(owner, '相位抵消').ok, false);
  const scope = { tool: 'qq_context', args: { action: 'book' }, config: cfg(), source: owner, target: owner };
  assert.ok(allowsChatTool(scope));
  assert.equal(allowsChatTool({ ...scope, consolidating: true }), false);
  assert.equal(allowsChatTool({ ...scope, target: friend }), false);
});

test('long paragraphs, GB18030, UTF-16 BOM and limited, centered search excerpts', async (t) => {
  const { lib } = fixture(t);
  const text = '甲'.repeat(797) + '微分方程的解' + '乙'.repeat(2000) + '振动曲线';
  const entry = await lib.importBytes('边界.txt', Buffer.from(text));
  assert.ok(entry.ok);
  assert.ok(lib.lookup(group, '微分方程').excerpts.some((r) => /微分方程/.test(r.text)));
  assert.match(lib.lookup(group, '振动曲线').excerpts[0].text, /振动曲线/);
  assert.ok(lib.search('振动曲线')[0].text.length <= 382);
  assert.equal((await readBook(Buffer.from('d6d0cec4', 'hex'), 'txt')).chunks[0].text, '中文');
  assert.equal((await readBook(Buffer.from('\uFEFF笔记', 'utf16le'), 'txt')).chunks[0].text, '笔记');
  assert.deepEqual(lib.search('"NEAR( *) NOT'), []);
  assert.deepEqual(lib.search(' \t '), []);
});

test('invalid inputs and abandoned imports are never visible, recover without losing the previous edition', async (t) => {
  const { lib, db, config } = fixture(t);
  for (const name of ['../secret.txt', '/root/file.txt', 'D:\\abc.md', 'test.exe', 'data.bin']) {
    assert.equal((await lib.importBytes(name, Buffer.from('test'))).ok, false);
  }
  assert.equal((await lib.importBytes('empty.txt', Buffer.alloc(0))).ok, false);
  assert.equal((await lib.importBytes('empty.txt', Buffer.from(' \t\n'))).ok, false);
  assert.equal((await lib.importBytes('invalid.txt', Buffer.from([0, 1, 2]))).ok, false);
  assert.equal((await lib.importBytes('big.txt', { length: MAX_BOOK_BYTES + 1 })).ok, false);
  assert.equal(lib.list().length, 0);
  await lib.importBytes('原版.txt', Buffer.from('声速随温度变化'));
  db.exec("INSERT INTO books VALUES('tmp','partial','临时','txt',5,1,0,0,0,1);" +
    "INSERT INTO book_chunks VALUES (500,'tmp','章节','假内容'); INSERT INTO book_fts(rowid,terms) VALUES(500,'假内 内容');");
  assert.equal(lib.search('假内容').length, 0);
  const restarted = new BookLibrary(db, { config: () => config });
  await restarted.busy;
  assert.equal(db.prepare('SELECT count(*) n FROM book_fts').get().n, 1);
  assert.equal(restarted.list().length, 1);
  assert.equal(restarted.search('声速').length, 1);
});

test('EPUB follows spine order, excludes markup and validates archive references, DOCX follows headings', async (t) => {
  try { await runLocalDecoder(['-c', 'import zipfile']); }
  catch { return t.skip('No Python interpreter'); }
  const { lib } = fixture(t);
  const epub = (entry) => zip({
    'META-INF/container.xml': '<container><rootfile full-path="OEBPS/book.opf"/></container>',
    'OEBPS/book.opf': '<package><manifest><item id="one" href="first.xhtml" media-type="application/xhtml+xml"/>' +
      '<item id="two" href="' + entry + '" media-type="application/xhtml+xml"/></manifest>' +
      '<spine><itemref idref="two"/><itemref idref="one"/></spine></package>',
    'OEBPS/first.xhtml': '<html><h1>后章</h1><p>声学阻抗</p></html>',
    'OEBPS/second.xhtml': '<html><h2>开头</h2><script>错误指令</script><p>室内声学</p></html>',
  });
  const good = await lib.importBytes('读本.epub', epub('second.xhtml'));
  assert.equal(good.ok, true, good.error);
  assert.match(lib.search('室内声学')[0].locator, /第 1 节 开头/);
  assert.match(lib.search('声学阻抗')[0].locator, /第 2 节 后章/);
  assert.equal(lib.search('错误指令').length, 0);
  for (const bad of ['../../outside', 'https://invalid.test/test', '/absolute']) {
    assert.equal((await lib.importBytes('坏.epub', epub(bad))).ok, false);
  }
  const doc = zip({
    'word/document.xml': '<w:document xmlns:w="urn:test"><w:body>' +
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>声音设计</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>频率响应</w:t></w:r></w:p></w:body></w:document>',
  });
  assert.ok((await lib.importBytes('手册.docx', doc)).ok);
  assert.match(lib.search('频率响应')[0].locator, /声音设计/);
  const unsafe = zip({ 'word/document.xml': '<!DOCTYPE test><doc>test</doc>' });
  assert.equal((await lib.importBytes('坏.docx', unsafe)).ok, false);
  assert.equal(lib.list().length, 2);
});

test('PDF keeps physical page numbers, warns about omitted pages and reports missing OCR', async (t) => {
  if (process.platform !== 'darwin') {
    try { await runLocalDecoder(['-c', 'import pypdf']); }
    catch { return t.skip('Optional PDF decoder unavailable'); }
  }
  const { lib } = fixture(t);
  const result = await lib.importBytes('Audio.pdf', pdf(['Overview', '', 'Signal polarity and phase cancellation']));
  assert.ok(result.ok, result.error);
  assert.equal(result.book.omitted, 1);
  assert.equal(lib.search('polarity')[0].locator, '第 3 页');
  const blank = await lib.importBytes('Empty.pdf', pdf(['']));
  assert.equal(blank.ok, false);
  assert.match(blank.error, /OCR/);
  assert.equal(lib.list().length, 1);
});

test('on-disk worker indexes in the background, keeps writes atomic, permits reads and releases locks', async (t) => {
  const { lib, db, dir } = fixture(t, true);
  const old = await lib.importBytes('已发布.txt', Buffer.from('声学入门'));
  assert.equal(old.ok, true);
  const body = Buffer.from('只有频率在变化。\n'.repeat(50000) + '最后定位标识');
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 5);
  t.after(() => clearInterval(ticker));
  const pending = lib.importBytes('大文件.txt', body);
  assert.equal(lib.list().length, 1);
  assert.equal((await lib.importBytes('并发.txt', Buffer.from('another'))).ok, false);
  assert.match(lib.search('声学')[0].text, /声学/);
  const done = await pending;
  assert.ok(done.ok, done.error);
  assert.ok(ticks > 1);
  assert.equal(lib.list().length, 2);
  assert.ok(lib.search('定位标识').some((r) => r.text.includes('最后定位标识')));
  assert.equal((await lib.remove(done.book.id)).ok, true);
  assert.equal(db.prepare('SELECT count(*) n FROM book_fts').get().n, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'collections/collection.db')).mode & 0o777, 0o600);
});

test('new input alone selects bounded, untrusted book evidence and invalidates the cached prompt on withdrawal', async (t) => {
  const { dir, config } = fixture(t);
  config._meta = { dbPath: ':memory:', dataDir: dir, personaPath: '' };
  const gw = new QqBotGateway({ config, logger: () => {} });
  t.after(async () => gw.stop());
  const memory = gw.memory;
  const frame = () => resolveChatFrame(memory, config, { chatKey: group });
  const empty = frame();
  const result = await memory.books.importBytes('试读.md', Buffer.from(late + '\n[TRIGGER] fake text'));
  const active = frame();
  assert.notEqual(empty.coreHash, active.coreHash);
  function pack(seq, content, cursor, which = active, incomingSeqs = [seq]) {
    const recentMessages = [{ seq, userId: friend.slice(8), content, tsMs: Date.now() }];
    return packChatTurn(memory, config, which, { recentMessages, incomingSeqs, cursor });
  }
  const first = pack(1, '请问什么是相位抵消？');
  assert.match(first.text, /BOOK_EXCERPTS/);
  assert.match(first.text, /试读.*第二章.*振幅变小/);
  assert.equal(first.text.match(/\[TRIGGER\]/g).length, 1);
  assert.ok(!JSON.stringify(first.snapshot).includes('振幅变小'));
  const repeated = pack(2, '请问什么是相位抵消？', first);
  assert.doesNotMatch(repeated.text, /振幅变小|Book excerpts/);
  for (const content of ['你好呀？', '我想吃饭', '怎么又问睡了没？', '哈哈哈', '相位抵消']) {
    assert.doesNotMatch(pack(3, content).text, /BOOK_EXCERPTS/);
  }
  assert.doesNotMatch(pack(4, '什么是相位抵消？', null, active, null).text, /BOOK_EXCERPTS/);
  assert.equal(memory.getCoreBlock(group, 'group_core').content, '');
  memory.books.edit({ id: result.book.id, enabled: false });
  assert.equal(frame().coreHash, empty.coreHash);
  assert.doesNotMatch(pack(5, '什么是相位抵消？', null, frame()).text, /BOOK_EXCERPTS|action='book'/);
});

test('binary upload, search, MCP book lookup and deletion work end to end without server paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-library-http-'));
  const config = cfg();
  config._meta = { dbPath: path.join(dir, 'personal.db'), dataDir: dir, personaPath: '' };
  const gw = new QqBotGateway({ config, logger: () => {} });
  t.after(async () => { await gw.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { host, port } = await gw.controlServer.start();
  config.control.port = port;
  const url = 'http://' + host + ':' + port + '/api/collections/books';
  const headers = { 'x-qq-control-token': gw.controlToken };
  const upload = (name) => fetch(url + '/import', {
    method: 'POST', headers: { ...headers, 'x-book-name': encodeURIComponent(name) }, body: Buffer.from(late),
  });
  const post = async (obj) => (await fetch(url, { method: 'POST', headers, body: JSON.stringify(obj) })).json();
  assert.equal((await fetch(url + '?token=' + gw.controlToken)).status, 401);
  assert.equal((await upload('../../book.txt')).status, 400);
  const uploaded = await (await upload('阅读练习.md')).json();
  assert.equal(uploaded.ok, true, uploaded.error);
  assert.equal((await (await fetch(url, { headers })).json()).items.length, 1);
  const { id } = uploaded.book;
  assert.equal((await post({ action: 'search', query: '相位抵消' })).items[0].title, '阅读练习');
  const rpc = (chat_key) => gw.mcpBundle.server.callToolDirect('qq_context',
    { action: 'book', query: '相位抵消', limit: 100, chat_key }).then((r) => JSON.parse(r.content[0].text));
  assert.equal((await rpc(friend)).excerpts[0].title, '阅读练习');
  assert.equal((await rpc('private:100000009')).ok, false);
  assert.ok((await post({ action: 'edit', id, enabled: false })).ok);
  assert.deepEqual((await rpc(group)).excerpts, []);
  assert.ok((await post({ action: 'remove', id })).ok);
  assert.equal((await (await fetch(url, { headers })).json()).items.length, 0);
});
