import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isUserDenied } from '../qq/onebot-http.mjs';
import { readImageInfo } from '../qq/native-ntqq/onebot-converter.mjs';
import { canUseCollection, transaction } from './collection-db.mjs';
import { stickerSheet } from './collection-python.mjs';
import { STICKER_TAGS, MIN_CHAT_GAP, reactionIntent, pickReactions } from './sticker-reactions.mjs';

const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_BYTES = 96 * 1024 * 1024;
const MAX_ITEMS = 120;
const MAX_SOURCES = 16;
const mime = { gif: 'image/gif', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

export function markedSticker(m) {
  return m?.type === 'image' && /^(?:动画表情|表情包|贴纸)$/.test(
    String(m.summary || '').trim().replace(/^\[([^\]]+)\]$/, '$1')
  ) && /^[a-f0-9]{32}$/i.test(String(m.md5 || ''));
}

// Only an archived QQ Emoji original inside this bot's NTQQ cache can
// become a shared sticker. An image summary alone isn't proof of origin.
async function original(dataDir, item) {
  const base = path.resolve(dataDir, 'ntqq', 'Accounts');
  if (typeof item.localPath !== 'string' || !path.isAbsolute(item.localPath)) return null;
  const target = path.resolve(item.localPath);
  const relative = path.relative(base, target).replaceAll('\\', '/');
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
      !relative.includes('/nt_data/Emoji/') || !relative.includes('/Ori/')) return null;
  const realBase = path.join(await fs.realpath(dataDir), 'ntqq', 'Accounts');
  if (await fs.realpath(target) !== path.join(realBase, relative)) return null;
  const stat = await fs.stat(target);
  if (!stat.isFile() || stat.size < 24 || stat.size > MAX_IMAGE) return null;
  const bytes = await fs.readFile(target);
  if (bytes.length !== stat.size || !/^(?:GIF8[79]a|\x89PNG\r\n\x1a\n|\xff\xd8\xff|RIFF....WEBP)/s.test(bytes.toString('latin1', 0, 12))) return null;
  const info = readImageInfo(bytes);
  if (info.md5HexStr !== String(item.md5).toLowerCase() ||
      info.picWidth > 1024 || info.picHeight > 1024 || !mime[info.ext]) return null;
  return { ext: info.ext, digest: createHash('sha256').update(bytes).digest('hex'), bytes };
}

function validateTags(input) {
  const tags = [...new Set((Array.isArray(input) ? input : String(input || '').split(/[\s,，、/]+/)).filter(Boolean))];
  if (!tags.length || tags.length > 3 || tags.some((tag) => !STICKER_TAGS.includes(tag))) return null;
  return tags;
}

export class StickerAlbum {
  constructor(db, { dataDir, config }) {
    this.db = db;
    this.dataDir = dataDir;
    this.config = config;
    this.turns = new Map();
    this.collecting = new Map();
    db.exec(
      'CREATE TABLE IF NOT EXISTS album_settings(id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL, collect INTEGER NOT NULL);' +
      'INSERT OR IGNORE INTO album_settings VALUES (1,1,0);' +
      'CREATE TABLE IF NOT EXISTS stickers(' +
      'id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, ext TEXT NOT NULL, image BLOB,' +
      "label TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, created_ms INTEGER NOT NULL);" +
      'CREATE TABLE IF NOT EXISTS sticker_origins(id TEXT REFERENCES stickers ON DELETE CASCADE, chat TEXT NOT NULL,' +
      'uid TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(id,chat,uid));' +
      'CREATE TABLE IF NOT EXISTS sticker_usage(id TEXT REFERENCES stickers ON DELETE CASCADE, chat TEXT NOT NULL,' +
      'sent_ms INTEGER NOT NULL, uses INTEGER NOT NULL, PRIMARY KEY(id,chat));'
    );
  }

  settings() {
    const r = this.db.prepare('SELECT enabled, collect FROM album_settings WHERE id=1').get();
    return { enabled: Boolean(r.enabled), collect: Boolean(r.collect) };
  }

  configure({ enabled, collect }) {
    const prev = this.settings();
    this.db.prepare('UPDATE album_settings SET enabled=?, collect=? WHERE id=1')
      .run(Number(typeof enabled === 'boolean' ? enabled : prev.enabled),
        Number(typeof collect === 'boolean' ? collect : prev.collect));
    return this.settings();
  }

  validSource(chatKey, userId) {
    return canUseCollection(this.config(), chatKey) && Boolean(userId) && !isUserDenied(this.config(), userId);
  }

  async collect(message, item, { manual = false } = {}) {
    if (!markedSticker(item) || message.isSelf || !Number.isSafeInteger(message.seq) || message.seq <= 0 ||
        !this.validSource(message.chatKey, message.userId) || (!manual && !this.settings().collect)) return null;
    const key = message.seq + ':' + item.md5;
    if (this.collecting.has(key)) return this.collecting.get(key);
    if (this.collecting.size >= 5) return null;
    const work = (async () => {
      const image = await original(this.dataDir, item).catch(() => null);
      if (!image || (!manual && !this.settings().collect) || !this.validSource(message.chatKey, message.userId)) return null;
      const { chatKey, userId, seq } = message;
      return transaction(this.db, () => {
        const current = this.db.prepare('SELECT id,image IS NULL AS removed FROM stickers WHERE digest=?').get(image.digest);
        if (current?.removed) return null;
        let id = current?.id;
        if (!id) {
          const size = this.db.prepare('SELECT count(*) n,coalesce(sum(length(image)),0) bytes FROM stickers WHERE image IS NOT NULL').get();
          if (size.n >= MAX_ITEMS || size.bytes + image.bytes.length > MAX_BYTES) return null;
          id = 's_' + randomBytes(6).toString('hex');
          this.db.prepare('INSERT INTO stickers(id,digest,ext,image,created_ms) VALUES (?,?,?,?,?)')
            .run(id, image.digest, image.ext, image.bytes, Date.now());
        }
        this.db.prepare('INSERT INTO sticker_origins(id,chat,uid,seq) VALUES (?,?,?,?) ' +
          'ON CONFLICT(id,chat,uid) DO UPDATE SET seq=max(seq,excluded.seq)').run(id, chatKey, String(userId), seq);
        this.db.prepare('DELETE FROM sticker_origins WHERE rowid IN (' +
          'SELECT rowid FROM sticker_origins WHERE id=? ORDER BY seq DESC LIMIT -1 OFFSET ?)').run(id, MAX_SOURCES);
        return id;
      });
    })();
    this.collecting.set(key, work);
    try { return await work; } finally { this.collecting.delete(key); }
  }

  async scan(memory) {
    if (this.scanning) return { ok: false, error: '已有一次扫描在进行' };
    this.scanning = true;
    try {
      const before = this.list().length;
      let checked = 0;
      const matched = new Set();
      const messages = memory.db.prepare("SELECT seq, chat_key, user_id, media_json FROM messages WHERE is_self=0 " +
        "AND (media_json LIKE '%动画表情%' OR media_json LIKE '%表情包%' OR media_json LIKE '%贴纸%') ORDER BY seq DESC LIMIT 2000").all();
      const visited = new Set();
      for (const r of messages) {
        if (!this.validSource(r.chat_key, r.user_id)) continue;
        let media;
        try { media = JSON.parse(r.media_json); } catch { continue; }
        if (!Array.isArray(media)) continue;
        for (const item of media.filter(markedSticker)) {
          const key = JSON.stringify([r.chat_key, r.user_id, item.md5, item.localPath]);
          if (visited.has(key)) continue;
          visited.add(key);
          checked++;
          const id = await this.collect({ chatKey: r.chat_key, userId: r.user_id, seq: r.seq }, item, { manual: true });
          if (id) matched.add(id);
        }
      }
      return { ok: true, checked, found: matched.size, added: this.list().length - before };
    } finally { this.scanning = false; }
  }

  list(chatKey = '') {
    const allowed = new Set();
    for (const s of this.db.prepare('SELECT id,chat,uid FROM sticker_origins').all()) {
      if (this.validSource(s.chat, s.uid)) allowed.add(s.id);
    }
    return this.db.prepare(
      'SELECT s.id,ext,label,tags,enabled,length(image) bytes, ' +
      'coalesce(sum(u.uses),0) uses,max(CASE WHEN u.chat=? THEN u.sent_ms END) sentMs ' +
      'FROM stickers s LEFT JOIN sticker_usage u ON s.id=u.id WHERE image IS NOT NULL GROUP BY s.id ORDER BY created_ms DESC'
    ).all(chatKey).map((r) => ({
      ...r, tags: JSON.parse(r.tags), enabled: Boolean(r.enabled), available: allowed.has(r.id),
    }));
  }

  // Only the local management API can set a caption, re-enable, or delete.
  edit({ id, label, tags, enabled }) {
    const row = this.db.prepare('SELECT id,label,tags,enabled FROM stickers WHERE id=? AND image IS NOT NULL').get(String(id));
    if (!row) return { ok: false, error: '表情不存在' };
    const name = String(label ?? row.label).trim();
    if (!/^[\p{L}\p{N} ·，、]{0,24}$/u.test(name) || /\d{5,}/.test(name)) return { ok: false, error: '标题只用文字，最多 24 字' };
    const checked = tags === undefined ? JSON.parse(row.tags) : validateTags(tags);
    if (!checked) return { ok: false, error: '请选择一至三个标签' };
    this.db.prepare('UPDATE stickers SET label=?,tags=?,enabled=? WHERE id=?')
      .run(name, JSON.stringify(checked), typeof enabled === 'boolean' ? Number(enabled) : row.enabled, row.id);
    return { ok: true };
  }

  remove(id) {
    return transaction(this.db, () => {
      this.db.prepare('DELETE FROM sticker_origins WHERE id=?').run(String(id));
      this.db.prepare('DELETE FROM sticker_usage WHERE id=?').run(String(id));
      const result = this.db.prepare("UPDATE stickers SET image=NULL,enabled=0,label='',tags='[]' WHERE id=? AND image IS NOT NULL").run(String(id));
      return { ok: result.changes === 1 };
    });
  }

  image(id) {
    const row = this.db.prepare('SELECT image,ext FROM stickers WHERE id=? AND image IS NOT NULL').get(String(id));
    return row && { bytes: Buffer.from(row.image.buffer, row.image.byteOffset, row.image.byteLength), ext: row.ext, mimeType: mime[row.ext] };
  }

  begin(chatKey, human) {
    this.turns.set(chatKey, { seqs: new Set(human.map((m) => m.seq)), viewed: new Set(), offered: new Set(), used: false });
  }

  end(chatKey) {
    this.turns.delete(chatKey);
  }

  hint(chatKey, human, { nowMs = Date.now(), preview = false } = {}) {
    if (!canUseCollection(this.config(), chatKey) || !human.length || !this.settings().enabled) return '';
    const intent = reactionIntent(human);
    if (!intent) return '';
    const turn = this.turns.get(chatKey);
    if (!preview && (!turn || !human.every((m) => turn.seqs.has(m.seq)))) return '';
    const rows = this.list(chatKey);
    if (!intent.explicit && rows.some((r) => r.sentMs && nowMs - r.sentMs < MIN_CHAT_GAP)) return '';
    const selected = pickReactions(rows, intent, nowMs);
    if (!selected.length) return '';
    if (!preview) turn.offered = new Set(selected.map((r) => r.id));
    const choices = selected.map((r) => '[[sticker:' + r.id + ']] ' + r.label + ' ' + r.tags.join('、'));
    return '本轮可选表情，贴合语境才用，不必每次发。qq_send 的 messages 最后一条单独填一个完整双括号标记，勿写标签。' + choices.join(' / ');
  }

  async view(message, item) {
    const turn = this.turns.get(message?.chatKey);
    if (!turn || !turn.seqs.has(message.seq) || !this.settings().enabled) return null;
    const id = await this.collect(message, item);
    if (!id || this.turns.get(message.chatKey) !== turn) return null;
    const row = this.list().find((s) => s.id === id);
    if (!row?.enabled || !row.available || row.tags.length || row.ext !== 'gif') return null;
    const preview = await stickerSheet(this.image(id).bytes).catch(() => null);
    if (!preview || this.turns.get(message.chatKey) !== turn || !this.settings().collect) return null;
    turn.viewed.add(id);
    return { ...preview, fileName: 'reaction.jpg', stickerHint: '按顺序看动图关键帧。仅安全、非私人、无敏感信息的通用表情可用 memory_mutate(action=tag_sticker,term=' +
      id + ',meaning=一至三个顿号分隔标签)。不确定就跳过。可选 ' + STICKER_TAGS.join('、') };
  }

  learn(chatKey, id, meaning) {
    const tags = validateTags(meaning);
    if (!id || !tags || !this.settings().enabled || !this.settings().collect ||
        !canUseCollection(this.config(), chatKey) || !this.turns.get(chatKey)?.viewed.has(id) ||
        !this.list().some((s) => s.id === id && s.available && s.enabled && !s.tags.length)) {
      return { ok: false, error: 'Only tag a new sticker just viewed in this turn, using the offered tags.' };
    }
    this.turns.get(chatKey).viewed.delete(id);
    return this.edit({ id, tags });
  }

  async deliver(chatKey, id, send) {
    const turn = this.turns.get(chatKey);
    if (!turn || turn.used || !turn.offered.has(id) || !this.settings().enabled ||
        !canUseCollection(this.config(), chatKey) || !this.list().some((r) => r.id === id && r.available && r.enabled && r.tags.length)) {
      return { ok: false, error: 'Sticker unavailable in this turn. Reply naturally without a sticker.' };
    }
    turn.used = true;
    const image = this.image(id);
    let dir;
    try {
      dir = await fs.mkdtemp(path.join(this.dataDir, '.qq-send-'));
      const file = path.join(dir, id + '.' + image.ext);
      await fs.writeFile(file, image.bytes, { mode: 0o600, flag: 'wx' });
      if (this.turns.get(chatKey) !== turn || !this.settings().enabled || !canUseCollection(this.config(), chatKey) ||
          !this.list().some((r) => r.id === id && r.available && r.enabled)) return { ok: false, error: 'Sticker withdrawn.' };
      const res = await send(file);
      if (res.ok && res.sentImage) {
        try {
          this.db.prepare('INSERT INTO sticker_usage(id,chat,sent_ms,uses) VALUES (?,?,?,1) ' +
            'ON CONFLICT(id,chat) DO UPDATE SET sent_ms=excluded.sent_ms,uses=uses+1').run(id, chatKey, Date.now());
        } catch { /* A failed usage counter must not trigger a duplicate send. */ }
      }
      return res;
    } catch {
      return { ok: false, error: 'Sticker delivery unconfirmed. Check history before retrying.' };
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
