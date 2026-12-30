import { STICKER_TAGS } from '../memory/sticker-reactions.mjs';
import { MAX_BOOK_BYTES, BOOK_FORMATS, describeBook, BookError } from '../memory/book-reader.mjs';

async function upload(req, books, reply) {
  if (books.busy || books.uploading) return reply({ ok: false, error: '已有书库任务，请稍后重试' }, 409);
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BOOK_BYTES) {
    return reply({ ok: false, error: '请选择非空文件，每本最多 64 MB' }, 413);
  }
  const name = decodeURIComponent(String(req.headers['x-book-name'] || ''));
  try { describeBook(name); }
  catch (err) { return reply({ ok: false, error: err instanceof BookError ? err.message : '书名无效' }, 400); }
  books.uploading = true;
  try {
    const bytes = Buffer.allocUnsafeSlow(size);
    let offset = 0;
    for await (const chunk of req) {
      if (offset + chunk.length > size) throw Error('Invalid size');
      offset += chunk.copy(bytes, offset);
    }
    if (offset !== size) throw Error('Incomplete upload');
    return reply(await books.importBytes(name, bytes, { transfer: true }));
  } finally { books.uploading = false; }
}

// Control plane only. No host paths, source chats or member identifiers
// are accepted from (or exposed to) the collection management screens.
export async function serveCollections({ memory, req, res, url, readBody, sendJson }) {
  const reply = (data, status = 200) => sendJson(res, status, data);
  const { stickers, books } = memory;
  if (url.pathname.startsWith('/api/collections/books')) {
    if (!books) return reply({ ok: false, error: '书库暂不可用' }, 503);
    if (url.pathname === '/api/collections/books/import' && req.method === 'POST') {
      return upload(req, books, reply);
    }
    if (url.pathname === '/api/collections/books') {
      if (req.method === 'GET') return reply({
        ok: true, items: books.list(), formats: BOOK_FORMATS, maxBytes: MAX_BOOK_BYTES,
        busy: Boolean(books.busy || books.uploading),
      });
      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req, 8192));
        if (body.action === 'edit') return reply(books.edit(body));
        if (body.action === 'remove') return reply(await books.remove(body.id));
        if (body.action === 'search') return reply({
          ok: true, items: books.search(body.query, { limit: 5, previewId: String(body.id || '') }),
        });
      }
    }
  }
  if (url.pathname.startsWith('/api/collections/stickers')) {
    if (!stickers) return reply({ ok: false, error: '表情收藏暂不可用' }, 503);
    if (req.method === 'GET' && url.pathname === '/api/collections/stickers/image') {
      const image = stickers.image(url.searchParams.get('id'));
      if (!image) return reply({ ok: false, error: '表情不存在' }, 404);
      res.writeHead(200, {
        'content-type': image.mimeType, 'content-length': image.bytes.length, 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'",
      });
      return res.end(image.bytes);
    }
    if (url.pathname === '/api/collections/stickers') {
      if (req.method === 'GET') {
        return reply({ ok: true, settings: stickers.settings(), items: stickers.list(), tags: STICKER_TAGS });
      }
      if (req.method === 'POST') {
        const body = JSON.parse(await readBody(req, 8192));
        if (body.action === 'settings') return reply({ ok: true, settings: stickers.configure(body) });
        if (body.action === 'scan') return reply(await stickers.scan(memory));
        if (body.action === 'edit') return reply(stickers.edit(body));
        if (body.action === 'remove') return reply(stickers.remove(body.id));
      }
    }
  }
  return reply({ ok: false, error: '无此操作' }, 400);
}
