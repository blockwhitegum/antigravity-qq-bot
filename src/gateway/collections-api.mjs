import { STICKER_TAGS } from '../memory/sticker-reactions.mjs';

// Control plane only. No host paths, source chats or member identifiers
// are accepted from (or exposed to) the collection management screens.
export async function serveCollections({ memory, req, res, url, readBody, sendJson }) {
  const reply = (data, status = 200) => sendJson(res, status, data);
  const { stickers } = memory;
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
