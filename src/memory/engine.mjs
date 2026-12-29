import crypto from 'node:crypto';
import { openMemoryDatabase } from './schema.mjs';
import {
  buildFtsQuery,
  buildSparseVector,
  estimateTokens,
  indexTextForFts,
  sparseCosine,
} from './tokenizer.mjs';

export const MEMORY_KINDS = Object.freeze([
  'fact',
  'preference',
  'event',
  'relationship',
  'impression',
  'episode',
  'slang',
]);

export const DEFAULT_BUDGETS = Object.freeze({
  groupCoreChars: 1200,
  workingNotesChars: 500,
  speakerCardChars: 240,
  speakerCardsTotalChars: 1000,
  autoRecallMaxItems: 4,
  autoRecallMaxChars: 600,
});

// A single common bigram can otherwise score a recent, high-salience fact
// above the automatic threshold. Keep complete terms for explicit searches.
const WEAK_CHAT_TERMS = new Set([
  '今天', '昨天', '明天', '今晚', '昨晚', '明晚', '每晚', '晚上', '晚点', '傍晚', '早上', '中午', '下午',
  '现在', '刚才', '刚刚', '之前', '以前', '最近', '时候', '一下', '以后', '已经', '怎么', '什么', '为什',
  '这个', '那个', '这样', '那样', '还是', '但是', '然后', '就是', '其实', '觉得', '真的', '原来', '可以',
]);

export const AFFINITY_STAGES = Object.freeze([
  { min: 0, max: 19.999, label: '疏离' },
  { min: 20, max: 39.999, label: '熟悉' },
  { min: 40, max: 59.999, label: '亲近' },
  { min: 60, max: 79.999, label: '信赖' },
  { min: 80, max: 100, label: '羁绊' },
]);

export function computeAffinityStage(score) {
  const s = clamp(score, 0, 100);
  for (const st of AFFINITY_STAGES) {
    if (s >= st.min && s <= st.max) return st.label;
  }
  return s >= 80 ? '羁绊' : '亲近';
}

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function safeTruncate(text, maxChars) {
  const s = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (s.length <= limit) return s;
  let cut = limit;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return s.slice(0, Math.max(0, cut));
}

export function fingerprintText(scope, entityId, kind, content) {
  const norm = String(content ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return crypto
    .createHash('sha1')
    .update(`${scope}|${entityId}|${kind}|${norm}`)
    .digest('hex')
    .slice(0, 16);
}

function makeId(prefix = 'mem') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function normalizeSpeakerId(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim().replace(/^(?:user:|u)(?=\d+$)/i, '');
  if (!s || s === '0' || s === 'self' || s === 'undefined' || s === 'null' || s === 'NaN') return '';
  return s;
}

// Read all historical spellings without rewriting the user's fact history.
export function canonicalEntityId(raw) {
  const id = String(raw ?? '').trim();
  return /^(?:user:|u)?\d+$/i.test(id) ? 'user:' + normalizeSpeakerId(id) : id;
}

function entityAliases(id) {
  const entity = canonicalEntityId(id);
  if (!/^user:\d+$/.test(entity)) return [entity];
  const uid = normalizeSpeakerId(entity);
  return [entity, 'u' + uid, uid];
}

function placeholders(values) {
  return values.map(() => '?').join(', ');
}

// Only explicit alternatives are aliases. Splitting on everyday Chinese
// conjunctions would turn unrelated words into triggers.
function slangMatch(term, text) {
  const key = term.normalize('NFKC').toLowerCase().trim();
  const candidates = new Set([key]);
  for (const part of key.split(/[/|、,()]+/)) {
    const alias = part.trim();
    if (alias.length < 2) continue;
    candidates.add(alias);
    const chain = /^(\d{2,})\s*(?:接|->|→)\s*(\d{2,})$/.exec(alias);
    if (chain) candidates.add(chain[1]).add(chain[2]);
  }
  for (const value of candidates) {
    if (!value || !text.includes(value)) continue;
    if (!/^[a-z0-9_]+$/.test(value)) return value;
    // Do not trigger numeric or Latin memes inside a longer ID or word.
    if (new RegExp('(?:^|[^a-z0-9_])' + value + '(?![a-z0-9_])').test(text)) return value;
  }
  return '';
}

// High n-gram similarity alone cannot tell "喜欢" and "不喜欢" apart,
// or distinguish a changed date, quantity or time from a paraphrase.
function factQualifiers(content) {
  return (content.match(/\d+(?:[.:/-]\d+)*|取消|改为|不|没|无|别|禁止|从未|\b(?:not|never|no)\b/gi) || []).join('|');
}

export class CognitiveMemoryEngine {
  constructor(dbPath, { budgets = {} } = {}) {
    this.dbPath = dbPath;
    this.db = openMemoryDatabase(dbPath);
    this.budgets = { ...DEFAULT_BUDGETS, ...budgets };
    this._write(() => this._repairLegacyMemberCards());
  }

  _write(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      // isTransaction is absent on early releases of node:sqlite.
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  _repairLegacyMemberCards() {
    this.db
      .prepare(`DELETE FROM member_cards WHERE user_id IN ('', '0', 'self', 'undefined', 'null', 'NaN')`)
      .run();

    const legacyRows = this.db
      .prepare(
        `SELECT chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms
         FROM member_cards
         WHERE user_id GLOB 'u[0-9]*' OR user_id LIKE 'user:%'`
      )
      .all();

    for (const r of legacyRows) {
      const uid = normalizeSpeakerId(r.user_id);
      if (!uid) {
        this.db.prepare(`DELETE FROM member_cards WHERE chat_key = ? AND user_id = ?`).run(r.chat_key, r.user_id);
        continue;
      }
      if (uid === r.user_id) continue;

      const canon = this.db
        .prepare(
          `SELECT chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms
           FROM member_cards
           WHERE chat_key = ? AND user_id = ?`
        )
        .get(r.chat_key, uid);

      if (canon) {
        const legacyCard = String(r.card_text || '').trim();
        const canonCard = String(canon.card_text || '').trim();
        const mergedCard =
          legacyCard && (!canonCard || Number(r.updated_ms) >= Number(canon.updated_ms))
            ? legacyCard
            : canonCard;

        let canonAliases = [];
        let legacyAliases = [];
        try { canonAliases = JSON.parse(canon.aliases_json || '[]'); } catch {}
        try { legacyAliases = JSON.parse(r.aliases_json || '[]'); } catch {}
        const mergedAliases = [...new Set([...canonAliases, ...legacyAliases].filter(Boolean))].slice(0, 6);

        const displayName = canon.display_name || r.display_name || '';
        const maxChars = Math.max(Number(canon.max_chars) || 0, Number(r.max_chars) || 0) || this.budgets.speakerCardChars;
        const msgCount = Number(canon.msg_count) + Number(r.msg_count);
        const lastSeenMs = Math.max(Number(canon.last_seen_ms) || 0, Number(r.last_seen_ms) || 0);
        const updatedMs = Math.max(Number(canon.updated_ms) || 0, Number(r.updated_ms) || 0);

        this.db
          .prepare(
            `UPDATE member_cards
             SET display_name = ?, aliases_json = ?, card_text = ?, max_chars = ?,
                 msg_count = ?, last_seen_ms = ?, updated_ms = ?
             WHERE chat_key = ? AND user_id = ?`
          )
          .run(displayName, JSON.stringify(mergedAliases), mergedCard, maxChars, msgCount, lastSeenMs, updatedMs, r.chat_key, uid);
        this.db.prepare(`DELETE FROM member_cards WHERE chat_key = ? AND user_id = ?`).run(r.chat_key, r.user_id);
      } else {
        this.db
          .prepare(`UPDATE member_cards SET user_id = ? WHERE chat_key = ? AND user_id = ?`)
          .run(uid, r.chat_key, r.user_id);
      }
    }
  }

  close() {
    this.db?.close();
  }

  // ── Tier 0 & 2A: Raw Message Ingestion (0 LLM tokens) ─────────────────────

  ingestMessage(message) {
    return this._write(() => this._ingestMessage(message));
  }

  _ingestMessage({
    chatKey,
    msgId = null,
    userId,
    senderName = '',
    isSelf = false,
    replyToMsgId = null,
    content = '',
    media = null,
    tsMs = Date.now(),
  }) {
    const key = String(chatKey);
    const normalizedUid = isSelf ? '' : normalizeSpeakerId(userId);
    const uid = isSelf ? String(userId) : (normalizedUid || String(userId || ''));
    const name = String(senderName || '').trim();
    const text = String(content ?? '');
    const msgIdStr = msgId != null && String(msgId) !== '' ? String(msgId) : null;
    const replyStr = replyToMsgId != null && String(replyToMsgId) !== '' ? String(replyToMsgId) : null;
    const mediaJson = media ? JSON.stringify(media) : null;
    const now = Number(tsMs) || Date.now();

    // Deduplicate only true duplicates (same chat_key + msg_id + sender + content within 5 min).
    // Recycled short msg_ids across worker restarts with different sender/content/time must NEVER be dropped.
    if (msgIdStr) {
      const existing = this.db
        .prepare(`SELECT seq, user_id, content, ts_ms FROM messages WHERE chat_key = ? AND msg_id = ? ORDER BY seq DESC LIMIT 1`)
        .get(key, msgIdStr);
      if (
        existing &&
        Math.abs(Number(existing.ts_ms) - now) <= 300_000 &&
        String(existing.user_id) === uid &&
        String(existing.content) === text
      ) {
        return { seq: Number(existing.seq), deduplicated: true };
      }
    }

    const res = this.db
      .prepare(
        `INSERT INTO messages (chat_key, msg_id, user_id, sender_name, is_self, reply_to_msg_id, content, media_json, ts_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(key, msgIdStr, uid, name, isSelf ? 1 : 0, replyStr, text, mediaJson, now);

    const seq = Number(res.lastInsertRowid);
    const ftsTokens = indexTextForFts(text);
    this.db
      .prepare(
        `INSERT INTO messages_fts (seq, chat_key, user_id, sender_name, fts_tokens)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(seq, key, uid, indexTextForFts(name) || name, ftsTokens);

    // Update speaker presence & aliases without spending any tokens
    if (!isSelf && normalizedUid) {
      this._touchMember(key, normalizedUid, name, now);
      this.touchAffinityInteraction(normalizedUid, name, now);
    }

    return { seq, deduplicated: false };
  }

  _touchMember(chatKey, userId, displayName, tsMs) {
    const existing = this.db
      .prepare(`SELECT display_name, aliases_json, msg_count FROM member_cards WHERE chat_key = ? AND user_id = ?`)
      .get(chatKey, userId);

    if (!existing) {
      const aliases = displayName ? [displayName] : [];
      this.db
        .prepare(
          `INSERT INTO member_cards (chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms)
           VALUES (?, ?, ?, ?, '', ?, 1, ?, ?)`
        )
        .run(chatKey, userId, displayName, JSON.stringify(aliases), this.budgets.speakerCardChars, tsMs, tsMs);
      return;
    }

    let aliases = [];
    try { aliases = JSON.parse(existing.aliases_json || '[]'); } catch {}
    if (displayName && !aliases.includes(displayName)) {
      aliases = [displayName, ...aliases].slice(0, 6);
    }
    const nextName = displayName || existing.display_name || '';
    this.db
      .prepare(
        `UPDATE member_cards
         SET display_name = ?, aliases_json = ?, msg_count = msg_count + 1, last_seen_ms = ?
         WHERE chat_key = ? AND user_id = ?`
      )
      .run(nextName, JSON.stringify(aliases), tsMs, chatKey, userId);
  }

  getRecentMessages(chatKey, { limit = 14, afterSeq = null, beforeSeq = null } = {}) {
    const lim = clamp(limit, 1, 200);
    if (afterSeq != null) {
      return this.db
        .prepare(
          `SELECT * FROM messages WHERE chat_key = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
        )
        .all(String(chatKey), Number(afterSeq), lim)
        .map(this._hydrateMessage);
    }
    if (beforeSeq != null) {
      const rows = this.db
        .prepare(
          `SELECT * FROM messages WHERE chat_key = ? AND seq < ? ORDER BY seq DESC LIMIT ?`
        )
        .all(String(chatKey), Number(beforeSeq), lim);
      return rows.reverse().map(this._hydrateMessage);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE chat_key = ? ORDER BY seq DESC LIMIT ?`
      )
      .all(String(chatKey), lim);
    return rows.reverse().map(this._hydrateMessage);
  }

  getMessageByMsgId(chatKey, msgId) {
    const row = this.db
      .prepare(`SELECT * FROM messages WHERE chat_key = ? AND msg_id = ? ORDER BY seq DESC LIMIT 1`)
      .get(String(chatKey), String(msgId));
    return row ? this._hydrateMessage(row) : null;
  }

  resolveMessageAcrossChats(primaryChatKey, msgId, fallbackChatKeys = []) {
    const idStr = String(msgId ?? '').trim();
    if (!idStr) return null;
    const primary = this.getMessageByMsgId(primaryChatKey, idStr);
    if (primary) return primary;
    for (const ck of fallbackChatKeys || []) {
      const key = String(ck ?? '').trim();
      if (!key || key === String(primaryChatKey)) continue;
      const found = this.getMessageByMsgId(key, idStr);
      if (found) return found;
    }
    return null;
  }

  resolveSharedGroupsForUser(userId, allowedGroupIds = [], { ownerQQ = '' } = {}) {
    const uid = normalizeSpeakerId(userId);
    const allowedKeys = [...new Set(
      (allowedGroupIds || [])
        .map((g) => {
          const s = String(g ?? '').trim();
          if (!s) return '';
          return s.startsWith('group:') ? s : `group:${s}`;
        })
        .filter((k) => /^group:\d+$/.test(k))
    )];
    if (!uid || allowedKeys.length === 0) return [];

    const placeholders = allowedKeys.map(() => '?').join(', ');
    const presence = new Map();
    try {
      const cardRows = this.db
        .prepare(
          `SELECT chat_key, MAX(last_seen_ms) AS seen_ms, SUM(msg_count) AS cnt
           FROM member_cards
           WHERE chat_key IN (${placeholders}) AND user_id IN (?, ?, ?) AND msg_count > 0
           GROUP BY chat_key`
        )
        .all(...allowedKeys, uid, 'u' + uid, 'user:' + uid);
      for (const r of cardRows) {
        presence.set(String(r.chat_key), Math.max(presence.get(String(r.chat_key)) || 0, Number(r.seen_ms) || 1));
      }
    } catch {}
    try {
      const msgRows = this.db
        .prepare(
          `SELECT chat_key, MAX(ts_ms) AS seen_ms
           FROM messages
           WHERE chat_key IN (${placeholders}) AND user_id IN (?, ?, ?) AND is_self = 0
           GROUP BY chat_key`
        )
        .all(...allowedKeys, uid, 'u' + uid, 'user:' + uid);
      for (const r of msgRows) {
        presence.set(String(r.chat_key), Math.max(presence.get(String(r.chat_key)) || 0, Number(r.seen_ms) || 1));
      }
    } catch {}

    const cleanOwner = String(ownerQQ ?? '').trim();
    const isOwner = Boolean(cleanOwner) && uid === cleanOwner;
    const eligible = isOwner
      ? [...allowedKeys]
      : allowedKeys.filter((k) => presence.has(k));

    eligible.sort((a, b) => (presence.get(b) || 0) - (presence.get(a) || 0));
    return eligible;
  }

  getRecentMediaIndex(chatKeys = [], { types = ['file'], limit = 5 } = {}) {
    const keys = [...new Set((chatKeys || []).map((k) => String(k ?? '').trim()).filter(Boolean))];
    if (keys.length === 0) return [];
    const typeSet = new Set((types || ['file']).map((t) => String(t).toLowerCase()));
    if (!typeSet.size) return [];
    // Do not let a burst of pictures hide all previously shared files.
    // The partial index narrows the default search. Parsed types below
    // still decide whether an attachment is really a file.
    const fileOnly = typeSet.size === 1 && typeSet.has('file');
    const lim = clamp(limit, 1, 20);
    const placeholders = keys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT seq, chat_key, msg_id, user_id, sender_name, media_json, ts_ms
         FROM messages
         WHERE chat_key IN (${placeholders}) AND ${fileOnly ? `instr(lower(media_json), '"file"') > 0` : 'media_json IS NOT NULL'}
         ORDER BY seq DESC`
      )
      .iterate(...keys);

    const out = [];
    const seen = new Set();
    for (const r of rows) {
      if (out.length >= lim) break;
      let media = [];
      try { media = JSON.parse(r.media_json || '[]'); } catch { continue; }
      if (!Array.isArray(media)) continue;
      for (const m of media) {
        if (out.length >= lim) break;
        const mType = String(m?.type || '').toLowerCase();
        if (!typeSet.has(mType)) continue;
        const name = String(m?.name || m?.file || '').trim();
        const dedupKey = `${r.chat_key}:${mType}:${name || r.msg_id || r.seq}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push({
          chatKey: String(r.chat_key),
          seq: Number(r.seq),
          msgId: r.msg_id ? String(r.msg_id) : '',
          userId: String(r.user_id || ''),
          senderName: String(r.sender_name || ''),
          type: mType,
          name: name || (mType === 'file' ? '未命名文件' : '图片'),
          fileSize: Number(m?.fileSize || 0) || 0,
          tsMs: Number(r.ts_ms) || 0,
        });
      }
    }
    return out;
  }

  getUnconsolidatedMessages(chatKey, limit = 40) {
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE chat_key = ? AND consolidated = 0 ORDER BY seq ASC LIMIT ?`
      )
      .all(String(chatKey), clamp(limit, 1, 200))
      .map(this._hydrateMessage);
  }

  markMessagesConsolidated(chatKey, throughSeq, nowMs = Date.now()) {
    return this._write(() => this._markMessagesConsolidated(chatKey, throughSeq, nowMs));
  }

  _markMessagesConsolidated(chatKey, throughSeq, nowMs) {
    const key = String(chatKey);
    const seq = Number(throughSeq) || 0;
    this.db
      .prepare(`UPDATE messages SET consolidated = 1 WHERE chat_key = ? AND seq <= ? AND consolidated = 0`)
      .run(key, seq);
    this.db
      .prepare(
        `INSERT INTO consolidation_state (chat_key, last_consolidated_seq, last_consolidated_ms, total_runs)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(chat_key) DO UPDATE SET
           last_consolidated_seq = MAX(last_consolidated_seq, excluded.last_consolidated_seq),
           last_consolidated_ms = excluded.last_consolidated_ms,
           total_runs = total_runs + 1`
      )
      .run(key, seq, nowMs);
  }

  listChatsNeedingConsolidation({
    minNewMessages = 16,
    idleTriggerMs = 480_000,
    activeQuietMs = 90_000,
    forceMaxPending = 80,
    nowMs = Date.now(),
  } = {}) {
    const rows = this.db
      .prepare(
        `SELECT chat_key, COUNT(*) AS pending_count, MAX(ts_ms) AS latest_ts
         FROM messages
         WHERE consolidated = 0
         GROUP BY chat_key`
      )
      .all();

    const minNew = Number(minNewMessages) || 16;
    const quietMs = Number.isFinite(Number(activeQuietMs)) ? Math.max(0, Number(activeQuietMs)) : 90_000;
    const maxBacklog = Math.max(minNew, Number(forceMaxPending) || 80);

    return rows
      .filter((r) => {
        const pending = Number(r.pending_count);
        const idleMs = nowMs - Number(r.latest_ts);
        return (
          pending >= maxBacklog ||
          (pending >= minNew && idleMs >= quietMs) ||
          (pending >= 1 && idleMs >= idleTriggerMs)
        );
      })
      .map((r) => ({
        chatKey: r.chat_key,
        pendingCount: Number(r.pending_count),
        idleMs: Math.max(0, nowMs - Number(r.latest_ts)),
      }));
  }

  _hydrateMessage(row) {
    let media = null;
    if (row.media_json) {
      try { media = JSON.parse(row.media_json); } catch {}
    }
    return {
      seq: Number(row.seq),
      chatKey: row.chat_key,
      msgId: row.msg_id,
      userId: row.user_id,
      senderName: row.sender_name,
      isSelf: Boolean(row.is_self),
      replyToMsgId: row.reply_to_msg_id,
      content: row.content,
      media,
      tsMs: Number(row.ts_ms),
      consolidated: Boolean(row.consolidated),
    };
  }

  // ── Tier 1A: Hermes-Style Hard-Capped Core Blocks ─────────────────────────

  getBlockBudget(blockName) {
    if (blockName === 'group_core') return this.budgets.groupCoreChars;
    if (blockName === 'working_notes') return this.budgets.workingNotesChars;
    return 600;
  }

  getCoreBlock(chatKey, blockName) {
    const key = String(chatKey);
    const name = String(blockName);
    const row = this.db
      .prepare(`SELECT * FROM core_blocks WHERE chat_key = ? AND block_name = ?`)
      .get(key, name);
    const maxChars = row ? Number(row.max_chars) : this.getBlockBudget(name);
    if (!row) {
      return {
        chatKey: key,
        blockName: name,
        content: '',
        chars: 0,
        maxChars,
        version: 0,
        updatedMs: 0,
      };
    }
    return {
      chatKey: row.chat_key,
      blockName: row.block_name,
      content: row.content,
      chars: row.content.length,
      maxChars,
      version: Number(row.version),
      updatedMs: Number(row.updated_ms),
    };
  }

  /**
   * Hermes-style strict cap enforcement:
   * - By default (`forceTrim: false`), refuses writes exceeding `maxChars` so the
   *   agent is forced to refine/prune old core memory rather than letting it bloat.
   * - Background consolidation may pass `forceTrim: true` to keep newest lines safely.
   */
  setCoreBlock(chatKey, blockName, content, { mode = 'replace', forceTrim = false, nowMs = Date.now() } = {}) {
    const key = String(chatKey);
    const name = String(blockName);
    const existing = this.getCoreBlock(key, name);
    const maxChars = existing.maxChars || this.getBlockBudget(name);
    const cleanIncoming = String(content ?? '').trim();

    let nextContent = cleanIncoming;
    if (mode === 'append' && existing.content) {
      nextContent = `${existing.content}\n${cleanIncoming}`.trim();
    }

    if (nextContent.length > maxChars) {
      if (!forceTrim) {
        return {
          ok: false,
          code: 'BUDGET_EXCEEDED',
          blockName: name,
          attemptedChars: nextContent.length,
          maxChars,
          overflowChars: nextContent.length - maxChars,
          message: `Core block '${name}' cap is ${maxChars} chars (got ${nextContent.length}). Prune or condense existing text before saving.`,
        };
      }
      // Trim oldest lines first to preserve freshest memory
      const lines = nextContent.split('\n').filter((l) => l.trim().length > 0);
      while (lines.length > 1 && lines.join('\n').length > maxChars) {
        lines.shift();
      }
      nextContent = safeTruncate(lines.join('\n'), maxChars);
    }

    const nextVersion = existing.version + 1;
    this.db
      .prepare(
        `INSERT INTO core_blocks (chat_key, block_name, content, max_chars, updated_ms, version)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_key, block_name) DO UPDATE SET
           content = excluded.content,
           max_chars = excluded.max_chars,
           updated_ms = excluded.updated_ms,
           version = excluded.version`
      )
      .run(key, name, nextContent, maxChars, nowMs, nextVersion);

    return {
      ok: true,
      chatKey: key,
      blockName: name,
      chars: nextContent.length,
      maxChars,
      version: nextVersion,
      content: nextContent,
    };
  }

  // ── Tier 1B: Active Speaker Profile Cards ─────────────────────────────────

  upsertMemberCard(chatKey, userId, { displayName = null, cardText = '', forceTrim = false, nowMs = Date.now() } = {}) {
    const key = String(chatKey);
    const uid = normalizeSpeakerId(userId);
    if (!uid) {
      return { ok: false, code: 'INVALID_USER_ID', error: 'Valid user_id is required' };
    }
    const maxChars = this.budgets.speakerCardChars;
    let clean = String(cardText ?? '').replace(/\s+/g, ' ').trim();

    if (clean.length > maxChars) {
      if (!forceTrim) {
        return {
          ok: false,
          code: 'BUDGET_EXCEEDED',
          userId: uid,
          attemptedChars: clean.length,
          maxChars,
          message: `Speaker card for user:${uid} exceeds ${maxChars} chars (got ${clean.length}). Condense into dense tags/facts.`,
        };
      }
      clean = safeTruncate(clean, maxChars);
    }

    const existing = this.db
      .prepare(`SELECT display_name, aliases_json, msg_count, last_seen_ms FROM member_cards WHERE chat_key = ? AND user_id = ?`)
      .get(key, uid);

    const name = displayName || existing?.display_name || '';
    let aliases = [];
    try { aliases = JSON.parse(existing?.aliases_json || '[]'); } catch {}
    if (name && !aliases.includes(name)) aliases = [name, ...aliases].slice(0, 6);

    this.db
      .prepare(
        `INSERT INTO member_cards (chat_key, user_id, display_name, aliases_json, card_text, max_chars, msg_count, last_seen_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_key, user_id) DO UPDATE SET
           display_name = COALESCE(NULLIF(excluded.display_name, ''), member_cards.display_name),
           aliases_json = excluded.aliases_json,
           card_text = excluded.card_text,
           max_chars = excluded.max_chars,
           updated_ms = excluded.updated_ms`
      )
      .run(
        key,
        uid,
        name,
        JSON.stringify(aliases),
        clean,
        maxChars,
        existing ? Number(existing.msg_count) : 0,
        existing ? Number(existing.last_seen_ms) : nowMs,
        nowMs
      );

    return {
      ok: true,
      chatKey: key,
      userId: uid,
      displayName: name,
      chars: clean.length,
      maxChars,
      cardText: clean,
    };
  }

  /**
   * Selective Speaker Card Injection: fetches ONLY cards for the active speakers
   * in the current working window, packed strictly within `speakerCardsTotalChars`.
   */
  getActiveSpeakerCards(chatKey, userIds = [], totalBudget = this.budgets.speakerCardsTotalChars) {
    const unique = [...new Set((userIds || []).map(normalizeSpeakerId).filter(Boolean))];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT user_id, display_name, card_text, msg_count, last_seen_ms
         FROM member_cards
         WHERE chat_key = ? AND user_id IN (${placeholders}) AND LENGTH(TRIM(card_text)) > 0
         ORDER BY last_seen_ms DESC`
      )
      .all(String(chatKey), ...unique);

    const out = [];
    let used = 0;
    for (const r of rows) {
      const line = `${r.display_name || r.user_id}(u${r.user_id}): ${r.card_text}`;
      if (used + line.length + 1 > totalBudget) continue;
      used += line.length + 1;
      out.push({
        userId: r.user_id,
        displayName: r.display_name,
        cardText: r.card_text,
        msgCount: Number(r.msg_count),
      });
    }
    out.sort((a, b) => String(a.userId).localeCompare(String(b.userId)));
    return out;
  }

  getRecentParticipantIds(chatKey, { windowMs = 30 * 60_000, limit = 8, nowMs = Date.now() } = {}) {
    const cutoff = Math.max(0, Number(nowMs) - Math.max(60_000, Number(windowMs) || 30 * 60_000));
    const rows = this.db
      .prepare(
        `SELECT user_id
         FROM member_cards
         WHERE chat_key = ? AND msg_count > 0 AND last_seen_ms >= ?
         ORDER BY last_seen_ms DESC
         LIMIT ?`
      )
      .all(String(chatKey), cutoff, clamp(limit, 1, 30));
    return rows.map((r) => normalizeSpeakerId(r.user_id)).filter(Boolean);
  }

  listMemberCards(chatKey, limit = 50) {
    return this.db
      .prepare(
        `SELECT user_id, display_name, aliases_json, card_text, msg_count, last_seen_ms, updated_ms
         FROM member_cards
         WHERE chat_key = ?
         ORDER BY last_seen_ms DESC
         LIMIT ?`
      )
      .all(String(chatKey), clamp(limit, 1, 200))
      .map((r) => ({
        userId: r.user_id,
        displayName: r.display_name,
        aliases: JSON.parse(r.aliases_json || '[]'),
        cardText: r.card_text,
        msgCount: Number(r.msg_count),
        lastSeenMs: Number(r.last_seen_ms),
        updatedMs: Number(r.updated_ms),
      }));
  }

  getCoreSnapshotHash(chatKey, activeSpeakerIds = [], { includeSpeakerCards = true } = {}) {
    const g = this.getCoreBlock(chatKey, 'group_core');
    const w = this.getCoreBlock(chatKey, 'working_notes');
    if (includeSpeakerCards === false) {
      const payload = JSON.stringify({
        g: g.content,
        w: w.content,
      });
      return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
    }
    const cards = this.getActiveSpeakerCards(chatKey, activeSpeakerIds);
    const payload = JSON.stringify({
      g: g.content,
      w: w.content,
      c: cards
        .slice()
        .sort((a, b) => String(a.userId).localeCompare(String(b.userId)))
        .map((c) => `${c.userId}:${c.cardText}`),
    });
    return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
  }

  // ── Extensible Global Per-User Affinity System ─────────────────────────────

  _hydrateAffinity(row) {
    if (!row) return null;
    let tags = {};
    try { tags = JSON.parse(row.tags_json || '{}'); } catch {}
    return {
      userId: row.user_id,
      displayName: row.display_name || '',
      score: Math.round(Number(row.score) * 10) / 10,
      stage: row.stage || computeAffinityStage(row.score),
      mood: row.mood || '平静',
      relationLabel: row.relation_label || '',
      tags,
      lastReason: row.last_reason || '',
      interactionCount: Number(row.interaction_count) || 0,
      updatedMs: Number(row.updated_ms) || 0,
    };
  }

  touchAffinityInteraction(userId, displayName = '', nowMs = Date.now()) {
    const uid = normalizeSpeakerId(userId);
    if (!uid) return;
    const name = String(displayName || '').trim();
    const existing = this.db
      .prepare(`SELECT user_id, display_name FROM user_affinities WHERE user_id = ?`)
      .get(uid);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO user_affinities (user_id, display_name, score, stage, mood, relation_label, tags_json, last_reason, interaction_count, updated_ms)
           VALUES (?, ?, 50, '亲近', '平静', '', '{}', '', 1, ?)`
        )
        .run(uid, name, nowMs);
      return;
    }
    this.db
      .prepare(
        `UPDATE user_affinities
         SET display_name = CASE WHEN ? != '' THEN ? ELSE display_name END,
             interaction_count = interaction_count + 1
         WHERE user_id = ?`
      )
      .run(name, name, uid);
  }

  getAffinity(userId) {
    const uid = normalizeSpeakerId(userId);
    if (!uid) return null;
    const row = this.db.prepare(`SELECT * FROM user_affinities WHERE user_id = ?`).get(uid);
    return this._hydrateAffinity(row);
  }

  getAffinitiesForUsers(userIds = [], { chatKey = null } = {}) {
    const ids = [...new Set((userIds || []).map(normalizeSpeakerId).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
    if (ids.length === 0) return [];
    const rows = this.db.prepare(
      'SELECT a.*, c.display_name AS chat_name FROM user_affinities a ' +
      'LEFT JOIN member_cards c ON c.user_id = a.user_id AND c.chat_key = ? ' +
      'WHERE a.user_id IN (' + placeholders(ids) + ')'
    ).all(chatKey, ...ids);
    const byId = new Map(rows.map((r) => {
      const affinity = this._hydrateAffinity(r);
      if (chatKey) affinity.displayName = r.chat_name || '';
      return [r.user_id, affinity];
    }));
    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  listAffinities(limit = 50) {
    return this.db
      .prepare(`SELECT * FROM user_affinities ORDER BY score DESC, updated_ms DESC LIMIT ?`)
      .all(clamp(limit, 1, 200))
      .map((r) => this._hydrateAffinity(r));
  }

  listAffinityEvents(userId = null, limit = 30) {
    const lim = clamp(limit, 1, 100);
    if (userId) {
      const uid = normalizeSpeakerId(userId);
      if (!uid) return [];
      return this.db
        .prepare(`SELECT * FROM affinity_events WHERE user_id = ? ORDER BY ts_ms DESC LIMIT ?`)
        .all(uid, lim);
    }
    return this.db
      .prepare(`SELECT * FROM affinity_events ORDER BY ts_ms DESC LIMIT ?`)
      .all(lim);
  }

  updateAffinity({
    userId,
    displayName = null,
    delta = 0,
    setScore = null,
    mood = null,
    relationLabel = null,
    reason = '',
    source = 'llm',
    tagsPatch = null,
    maxAbsDelta = 5,
    nowMs = Date.now(),
  }) {
    const uid = normalizeSpeakerId(userId);
    if (!uid) {
      return { ok: false, error: 'Valid numeric user_id is required' };
    }
    const existing = this.getAffinity(uid);
    const prevScore = existing ? existing.score : 50;
    const hasSet = setScore !== null && setScore !== undefined && Number.isFinite(Number(setScore));
    const clampedDelta = hasSet
      ? 0
      : clamp(Number(delta) || 0, -Math.abs(Number(maxAbsDelta) || 5), Math.abs(Number(maxAbsDelta) || 5));
    const nextScore = Math.round(clamp(hasSet ? Number(setScore) : (prevScore + clampedDelta), 0, 100) * 10) / 10;
    const effectiveDelta = Math.round((nextScore - prevScore) * 10) / 10;
    const nextStage = computeAffinityStage(nextScore);
    const nextName = displayName != null && String(displayName).trim()
      ? String(displayName).trim()
      : (existing?.displayName || '');
    const nextMood = mood != null && String(mood).trim()
      ? safeTruncate(String(mood).trim(), 24)
      : (existing?.mood || '平静');
    const nextRel = relationLabel != null
      ? safeTruncate(String(relationLabel).trim(), 24)
      : (existing?.relationLabel || '');
    const nextTags = { ...(existing?.tags || {}), ...(tagsPatch && typeof tagsPatch === 'object' ? tagsPatch : {}) };
    const cleanReason = safeTruncate(String(reason || '').trim(), 140);
    const nextLastReason = cleanReason || existing?.lastReason || '';

    this.db
      .prepare(
        `INSERT INTO user_affinities (user_id, display_name, score, stage, mood, relation_label, tags_json, last_reason, interaction_count, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           display_name = excluded.display_name,
           score = excluded.score,
           stage = excluded.stage,
           mood = excluded.mood,
           relation_label = excluded.relation_label,
           tags_json = excluded.tags_json,
           last_reason = excluded.last_reason,
           updated_ms = excluded.updated_ms`
      )
      .run(uid, nextName, nextScore, nextStage, nextMood, nextRel, JSON.stringify(nextTags), nextLastReason, nowMs);

    if (effectiveDelta !== 0 || cleanReason) {
      this.db
        .prepare(
          `INSERT INTO affinity_events (user_id, delta, score_after, reason, source, ts_ms)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(uid, effectiveDelta, nextScore, cleanReason, String(source || 'llm'), nowMs);
    }

    return {
      ok: true,
      affinity: this.getAffinity(uid),
      deltaApplied: effectiveDelta,
    };
  }

  // ── Tier 2B: Mem0 + Graphiti Bi-Temporal Fact Store ───────────────────────

  upsertFact(fact) {
    return this._write(() => this._upsertFact(fact));
  }

  _upsertFact({
    scope,
    entityId = '',
    kind = 'fact',
    content,
    salience = 0.6,
    confidence = 0.85,
    evidenceSeqs = [],
    supersedeId = null,
    validFromMs = null,
    nowMs = Date.now(),
  }) {
    const scopeStr = String(scope || 'global');
    const entityStr = canonicalEntityId(entityId);
    const aliases = entityAliases(entityStr);
    const kindStr = MEMORY_KINDS.includes(kind) ? kind : 'fact';
    const text = String(content ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return { ok: false, error: 'Fact content cannot be empty' };
    if (supersedeId) {
      const prior = this.db.prepare(
        'SELECT entity_id FROM memories WHERE id = ? AND scope = ? AND valid_until_ms IS NULL'
      ).get(String(supersedeId), scopeStr);
      if (!prior) return { ok: false, error: 'The previous fact must still be active in this chat.' };
      const person = canonicalEntityId(prior.entity_id);
      if (/^user:\d+$/.test(person) && person !== entityStr) {
        return { ok: false, error: 'A correction must keep the original person as entity_id.' };
      }
    }

    const sal = clamp(salience, 0.05, 1.0);
    const conf = clamp(confidence, 0.1, 1.0);
    const fp = fingerprintText(scopeStr, entityStr, kindStr, text);
    const ev = Array.isArray(evidenceSeqs) ? [...new Set(evidenceSeqs.map(Number).filter(Number.isSafeInteger))].slice(-12) : [];
    const fingerprints = aliases.map((alias) => fingerprintText(scopeStr, alias, kindStr, text));

    // 1) Exact fingerprint dedup among currently valid facts
    const exact = this.db
      .prepare(
        `SELECT id, salience, confidence, evidence_seqs_json
         FROM memories
         WHERE scope = ? AND fingerprint IN (${placeholders(fingerprints)}) AND valid_until_ms IS NULL
         LIMIT 1`
      )
      .get(scopeStr, ...fingerprints);

    if (exact && !supersedeId) {
      const mergedEv = [...new Set([...JSON.parse(exact.evidence_seqs_json || '[]'), ...ev])].slice(-12);
      const nextSal = Math.max(Number(exact.salience), sal);
      const nextConf = Math.max(Number(exact.confidence), conf);
      this.db
        .prepare(
          `UPDATE memories
           SET salience = ?, confidence = ?, updated_ms = ?, last_accessed_ms = ?, evidence_seqs_json = ?
           WHERE id = ?`
        )
        .run(nextSal, nextConf, nowMs, nowMs, JSON.stringify(mergedEv), exact.id);
      return { ok: true, action: 'dedup_reinforced', id: exact.id };
    }

    // 2) Near-duplicate in-place merge (Mem0 pattern) when not explicitly superseding
    if (!supersedeId && entityStr) {
      const peers = this.db
        .prepare(
          `SELECT id, content, entity_id, salience, confidence, evidence_seqs_json
           FROM memories
           WHERE scope = ? AND entity_id IN (${placeholders(aliases)}) AND kind = ? AND valid_until_ms IS NULL
           ORDER BY updated_ms DESC LIMIT 25`
        )
        .all(scopeStr, ...aliases, kindStr);
      const incomingVec = buildSparseVector(text);
      for (const p of peers) {
        const sim = sparseCosine(incomingVec, buildSparseVector(p.content));
        if (sim >= 0.84 && factQualifiers(text) === factQualifiers(p.content)) {
          // Keep the richer / newer phrasing in-place
          const chosen = text.length >= p.content.length ? text : p.content;
          const mergedEv = [...new Set([...JSON.parse(p.evidence_seqs_json || '[]'), ...ev])].slice(-12);
          this.db
            .prepare(
              `UPDATE memories
               SET content = ?, salience = ?, confidence = ?, updated_ms = ?, last_accessed_ms = ?, evidence_seqs_json = ?, fingerprint = ?
               WHERE id = ?`
            )
            .run(
              chosen,
              Math.max(Number(p.salience), sal),
              Math.max(Number(p.confidence), conf),
              nowMs,
              nowMs,
              JSON.stringify(mergedEv),
              fingerprintText(scopeStr, p.entity_id, kindStr, chosen),
              p.id
            );
          this.db.prepare(`DELETE FROM memories_fts WHERE memory_id = ?`).run(p.id);
          this.db
            .prepare(`INSERT INTO memories_fts (memory_id, scope, entity_id, kind, fts_tokens) VALUES (?, ?, ?, ?, ?)`)
            .run(p.id, scopeStr, p.entity_id, kindStr, indexTextForFts(chosen));
          return { ok: true, action: 'merged_in_place', id: p.id, similarity: Number(sim.toFixed(3)) };
        }
      }
    }

    // 3) Insert new atomic memory
    const id = makeId('mem');
    const vf = Number(validFromMs) || nowMs;
    this.db
      .prepare(
        `INSERT INTO memories (
           id, scope, entity_id, kind, content, salience, confidence,
           access_count, last_accessed_ms, created_ms, updated_ms,
           valid_from_ms, valid_until_ms, superseded_by, evidence_seqs_json, fingerprint
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(id, scopeStr, entityStr, kindStr, text, sal, conf, nowMs, nowMs, nowMs, vf, JSON.stringify(ev), fp);

    this.db
      .prepare(
        `INSERT INTO memories_fts (memory_id, scope, entity_id, kind, fts_tokens)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, scopeStr, entityStr, kindStr, indexTextForFts(text));

    // 4) Graphiti-style bi-temporal invalidation if superseding an older fact
    let superseded = null;
    if (supersedeId) {
      const upd = this.db
        .prepare(
          `UPDATE memories
           SET valid_until_ms = ?, superseded_by = ?, updated_ms = ?
           WHERE id = ? AND scope = ? AND valid_until_ms IS NULL`
        )
        .run(nowMs, id, nowMs, String(supersedeId), scopeStr);
      if (upd.changes > 0) superseded = String(supersedeId);
    }

    return { ok: true, action: superseded ? 'superseded' : 'created', id, superseded };
  }

  forgetFact(scope, memoryId, nowMs = Date.now()) {
    const upd = this.db
      .prepare(
        `UPDATE memories
         SET valid_until_ms = ?, updated_ms = ?
         WHERE id = ? AND scope = ? AND valid_until_ms IS NULL`
      )
      .run(nowMs, nowMs, String(memoryId), String(scope));
    return { ok: upd.changes > 0, id: String(memoryId), invalidated: upd.changes > 0 };
  }

  listValidFacts(scope, { entityId = null, kind = null, limit = 30 } = {}) {
    const conds = ['scope = ?', 'valid_until_ms IS NULL'];
    const params = [String(scope)];
    if (entityId) {
      const aliases = entityAliases(entityId);
      conds.push('entity_id IN (' + placeholders(aliases) + ')');
      params.push(...aliases);
    }
    if (kind) { conds.push('kind = ?'); params.push(String(kind)); }
    params.push(clamp(limit, 1, 200));
    return this.db
      .prepare(
        `SELECT * FROM memories WHERE ${conds.join(' AND ')} ORDER BY salience DESC, updated_ms DESC LIMIT ?`
      )
      .all(...params)
      .map(this._hydrateFact);
  }

  _hydrateFact(r) {
    return {
      id: r.id,
      scope: r.scope,
      entityId: canonicalEntityId(r.entity_id),
      kind: r.kind,
      content: r.content,
      salience: Number(r.salience),
      confidence: Number(r.confidence),
      accessCount: Number(r.access_count),
      lastAccessedMs: Number(r.last_accessed_ms),
      createdMs: Number(r.created_ms),
      updatedMs: Number(r.updated_ms),
      validFromMs: Number(r.valid_from_ms),
      validUntilMs: r.valid_until_ms == null ? null : Number(r.valid_until_ms),
      supersededBy: r.superseded_by,
      evidenceSeqs: JSON.parse(r.evidence_seqs_json || '[]'),
    };
  }

  // ── Hybrid Cognitive Recall (FTS5 BM25 + Sparse Cosine + Entity + Decay) ──

  invalidatedFacts(ids, scopes) {
    if (!ids.length || !scopes.length) return [];
    return this.db.prepare(
      `SELECT id FROM memories WHERE id IN (${placeholders(ids)}) AND scope IN (${placeholders(scopes)}) AND valid_until_ms IS NOT NULL`
    ).all(...ids, ...scopes).map((r) => r.id);
  }

  recall({
    chatKey,
    extraScopes = [],
    query = '',
    userId = null,
    kinds = null,
    includeRawMessages = false,
    includeHistorical = false,
    automatic = false,
    skipTerms = null,
    preferredSpeaker = null,
    reinforce = !automatic,
    limit = 6,
    maxChars = 1400,
    nowMs = Date.now(),
  }) {
    const scope = String(chatKey);
    const shared = scope.startsWith('private:') && Array.isArray(extraScopes)
      ? extraScopes.map(String).filter((s) => /^group:\d+$/.test(s)) : [];
    const scopes = [...new Set([scope, ...shared])];
    const scopePlaceholders = scopes.map(() => '?').join(', ');
    const lim = clamp(limit, 1, 20);
    const kindSet = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;
    const uid = normalizeSpeakerId(userId);
    const entityFilter = uid ? entityAliases(uid) : [];
    const entityClause = uid ? 'AND m.entity_id IN (' + placeholders(entityFilter) + ')' : '';
    const boostedEntity = canonicalEntityId(uid || preferredSpeaker);
    const kindFilter = kindSet ? [...kindSet].filter((k) => MEMORY_KINDS.includes(k)) : [];
    const kindClause = kindFilter.length ? 'AND m.kind IN (' + placeholders(kindFilter) + ')' : '';
    const ftsQuery = buildFtsQuery(query, { skipTerms });

    const candidateMap = new Map();

    // 1) FTS5 BM25 candidates
    if (ftsQuery) {
      try {
        const ftsRows = this.db
          .prepare(
            `SELECT m.*, bm25(memories_fts) AS bm25_score
             FROM memories_fts f
             JOIN memories m ON m.id = f.memory_id
             WHERE m.scope IN (${scopePlaceholders}) AND memories_fts MATCH ?
               ${entityClause} ${kindClause}
               ${includeHistorical ? '' : 'AND m.valid_until_ms IS NULL'}
             ORDER BY bm25_score ASC
             LIMIT 35`
          )
          .all(...scopes, ftsQuery, ...entityFilter, ...kindFilter);
        ftsRows.forEach((r, idx) => {
          candidateMap.set(r.id, { row: r, bm25Rank: idx + 1 });
        });
      } catch {
        // Malformed FTS query falls back gracefully to scan
      }
    }

    // 2) Entity / recent high-salience candidates (ensures recall even with indirect phrasing)
    const fallbackRows = automatic ? [] : this.db
      .prepare(
        `SELECT * FROM memories m
         WHERE scope IN (${scopePlaceholders})
           ${includeHistorical ? '' : 'AND valid_until_ms IS NULL'}
           ${entityClause} ${kindClause}
         ORDER BY salience DESC, updated_ms DESC
         LIMIT 40`
      )
      .all(...scopes, ...entityFilter, ...kindFilter);

    for (const r of fallbackRows) {
      if (!candidateMap.has(r.id)) {
        candidateMap.set(r.id, { row: r, bm25Rank: null });
      }
    }

    // 3) Score via Reciprocal Rank Fusion + Sparse Cosine + Recency + Salience + Entity Boost
    const queryVec = query && candidateMap.size ? buildSparseVector(query) : null;
    const scored = [];
    for (const { row, bm25Rank } of candidateMap.values()) {
      if (kindSet && !kindSet.has(row.kind)) continue;
      const semSim = query ? sparseCosine(queryVec, buildSparseVector(row.content)) : 0;
      const ageDays = Math.max(0, (nowMs - Number(row.updated_ms)) / 86_400_000);
      const recency = Math.exp(-ageDays / 30);
      const salience = Number(row.salience);
      const accessBoost = automatic ? 0 : Math.min(0.12, Math.log1p(Number(row.access_count)) * 0.03);
      const entityBoost = boostedEntity && canonicalEntityId(row.entity_id) === boostedEntity ? 0.14 : 0;
      const scopeBoost = shared.length > 0 && row.scope === scope ? 0.16 : 0;
      const rrfBm25 = bm25Rank ? 1 / (20 + bm25Rank) : 0; // normalized ~0.047 max
      const lexicalNorm = bm25Rank ? Math.min(1, rrfBm25 * 22) : 0;
      const historicalPenalty = row.valid_until_ms != null ? -0.18 : 0;

      // Combined relevance score
      const score = query
        ? lexicalNorm * 0.36 + semSim * 0.34 + salience * 0.16 + recency * 0.10 + accessBoost + entityBoost + historicalPenalty
        : salience * 0.45 + recency * 0.35 + accessBoost + entityBoost + historicalPenalty;

      scored.push({
        fact: this._hydrateFact(row),
        score: Number((score + scopeBoost).toFixed(4)),
        lexical: Number(lexicalNorm.toFixed(3)),
        semantic: Number(semSim.toFixed(3)),
      });
    }

    scored.sort((a, b) => b.score - a.score);

    // Budgeted packing + spaced-repetition reinforcement
    const facts = [];
    let usedChars = 0;
    const reinforceStmt = reinforce && this.db.prepare(
      `UPDATE memories SET access_count = access_count + 1, last_accessed_ms = ? WHERE id = ?`
    );

    for (const item of scored) {
      if (facts.length >= lim) break;
      const lineLen = item.fact.content.length + item.fact.id.length + item.fact.scope.length +
        item.fact.entityId.length + item.fact.kind.length + 12;
      if (usedChars + lineLen > maxChars) continue;
      usedChars += lineLen;
      if (reinforceStmt) reinforceStmt.run(nowMs, item.fact.id);
      facts.push({
        id: item.fact.id,
        scope: item.fact.scope !== scope ? item.fact.scope : undefined,
        entity: item.fact.entityId || undefined,
        kind: item.fact.kind,
        content: item.fact.content,
        salience: item.fact.salience,
        score: item.score,
        historical: item.fact.validUntilMs != null ? true : undefined,
        supersededBy: item.fact.supersededBy || undefined,
      });
    }

    // Optional Tier 2A: Verbatim raw message search (Hermes session_search equivalent)
    let rawMessages = [];
    if (includeRawMessages && ftsQuery) {
      try {
        const msgRows = this.db
          .prepare(
            `SELECT m.seq, m.chat_key, m.msg_id, m.user_id, m.sender_name, m.content, m.ts_ms
             FROM messages_fts f
             JOIN messages m ON m.seq = f.seq
             WHERE m.chat_key IN (${scopePlaceholders}) AND messages_fts MATCH ?
               ${uid ? 'AND m.user_id = ?' : ''}
             ORDER BY bm25(messages_fts) ASC, m.ts_ms DESC
             LIMIT ?`
          )
          .all(...scopes, ftsQuery, ...(uid ? [uid] : []), Math.min(8, lim));

        rawMessages = msgRows.map((m) => ({
          seq: Number(m.seq),
          chatKey: String(m.chat_key),
          msgId: m.msg_id,
          userId: m.user_id,
          sender: m.sender_name,
          content: safeTruncate(m.content, 160),
          tsMs: Number(m.ts_ms),
        }));
      } catch {}
    }

    return { chatKey: scope, ...(scopes.length > 1 ? { searchedScopes: scopes } : {}), query, facts, rawMessages };
  }

  /**
   * Zero-LLM selective pre-recall run by the Gateway before waking the model.
   * Only returns high-confidence matches to eliminate unnecessary tool round-trips.
   */
  autoRecallForWindow(chatKey, recentMessages = [], { extraScopes = [], nowMs = Date.now() } = {}) {
    const tail = recentMessages.filter((m) => !m.isSelf).slice(-3);
    if (tail.length === 0) return [];
    // Newest terms first: a long earlier message otherwise exhausts the
    // tokenizer's term budget before the user's actual question is seen.
    const queryText = tail.slice().reverse().map((m) => String(m.content || '')
      .replace(/@(?:ME|u\d+)\b|\[(?:图片|语音|表情|动画表情|视频)(?::[^\]]*)?\]/gi, ' ')
      .trim().slice(0, 240)).join(' ').trim();
    if (queryText.length < 2) return [];
    const latestSpeaker = tail[tail.length - 1]?.userId || null;
    const res = this.recall({
      chatKey,
      extraScopes,
      query: queryText,
      preferredSpeaker: latestSpeaker,
      automatic: true,
      skipTerms: WEAK_CHAT_TERMS,
      limit: this.budgets.autoRecallMaxItems,
      maxChars: this.budgets.autoRecallMaxChars,
      nowMs,
    });
    // Strict threshold so irrelevant noise never pollutes the prompt
    return res.facts.filter((f) => f.score >= 0.34);
  }

  // ── Slang / Procedural Shorthand Memory ───────────────────────────────────

  upsertSlang(chatKey, term, meaning, { usageHint = '', confidence = 0.7, nowMs = Date.now() } = {}) {
    const cleanTerm = String(term ?? '').trim();
    const cleanMeaning = String(meaning ?? '').trim();
    if (!cleanTerm || !cleanMeaning) return { ok: false, error: 'term and meaning required' };
    const id = makeId('slg');
    this.db
      .prepare(
        `INSERT INTO slang (id, chat_key, term, meaning, usage_hint, confidence, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_key, term) DO UPDATE SET
           meaning = excluded.meaning,
           usage_hint = excluded.usage_hint,
           confidence = MAX(slang.confidence, excluded.confidence),
           updated_ms = excluded.updated_ms`
      )
      .run(id, String(chatKey), cleanTerm, cleanMeaning, String(usageHint ?? ''), clamp(confidence, 0.1, 1.0), nowMs);
    return { ok: true, term: cleanTerm, meaning: cleanMeaning };
  }

  matchSlangInText(chatKey, text, limit = 4) {
    const keys = Array.isArray(chatKey)
      ? [...new Set(chatKey.map((k) => String(k ?? '').trim()).filter(Boolean))]
      : [String(chatKey)];
    if (keys.length === 0) return [];
    const placeholders = keys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT chat_key, term, meaning, usage_hint FROM slang WHERE chat_key IN (${placeholders}) ORDER BY chat_key = ? DESC, confidence DESC LIMIT 80`)
      .all(...keys, keys[0]);
    const lower = String(text ?? '').normalize('NFKC').toLowerCase();
    if (!lower.trim()) return [];
    const out = [];
    const seen = new Set();
    for (const r of rows) {
      const term = String(r.term || '');
      const key = slangMatch(term, lower);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }

  listSlang(chatKey, limit = 100) {
    return this.db
      .prepare(`SELECT id, term, meaning, usage_hint, confidence, updated_ms FROM slang WHERE chat_key = ? ORDER BY updated_ms DESC LIMIT ?`)
      .all(String(chatKey), clamp(limit, 1, 200));
  }

  deleteSlang(chatKey, term) {
    const r = this.db
      .prepare(`DELETE FROM slang WHERE chat_key = ? AND term = ?`)
      .run(String(chatKey), String(term));
    return { ok: r.changes > 0 };
  }

  listMemories({ scope, includeHistorical = true, kind = null, limit = 80 } = {}) {
    const conds = ['scope = ?'];
    const params = [String(scope)];
    if (!includeHistorical) conds.push('valid_until_ms IS NULL');
    if (kind) { conds.push('kind = ?'); params.push(String(kind)); }
    params.push(clamp(limit, 1, 300));
    return this.db
      .prepare(`SELECT * FROM memories WHERE ${conds.join(' AND ')} ORDER BY valid_until_ms IS NOT NULL ASC, updated_ms DESC LIMIT ?`)
      .all(...params)
      .map(this._hydrateFact);
  }

  listKnownChats() {
    const rows = this.db
      .prepare(
        `SELECT chat_key FROM messages
         UNION SELECT scope AS chat_key FROM memories
         UNION SELECT chat_key FROM core_blocks
         UNION SELECT chat_key FROM turn_traces`
      )
      .all();
    return rows.map((r) => String(r.chat_key)).filter((k) => /^(group|private):\d+$/.test(k)).sort();
  }

  // ── Full Turn Traces (Context + Thinking Process + Tool Calls) ────────────

  saveTurnTrace({
    id = makeId('tr'),
    chatKey,
    episodeId = null,
    conversationId = null,
    kind = 'reply',
    turnIndex = 1,
    reusedEpisode = false,
    model = '',
    triggerSummary = '',
    promptSent = '',
    promptSections = [],
    thinking = [],
    toolCalls = [],
    sentMessages = [],
    actualInputTokens = null,
    actualCacheReadTokens = null,
    actualOutputTokens = null,
    estPromptTokens = 0,
    estCachedTokens = 0,
    latencyMs = 0,
    tsMs = Date.now(),
  }) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turn_traces (
           id, chat_key, episode_id, conversation_id, kind, turn_index, reused_episode,
           model, trigger_summary, prompt_sent, prompt_sections_json, thinking_json,
           tool_calls_json, sent_messages_json, actual_input_tokens, actual_cache_read_tokens,
           actual_output_tokens, est_prompt_tokens, est_cached_tokens, latency_ms, ts_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(id),
        String(chatKey),
        episodeId ? String(episodeId) : null,
        conversationId ? String(conversationId) : null,
        String(kind),
        Number(turnIndex) || 1,
        reusedEpisode ? 1 : 0,
        String(model || ''),
        String(triggerSummary || ''),
        String(promptSent || ''),
        JSON.stringify(promptSections || []),
        JSON.stringify(thinking || []),
        JSON.stringify(toolCalls || []),
        JSON.stringify(sentMessages || []),
        actualInputTokens == null ? null : Number(actualInputTokens),
        actualCacheReadTokens == null ? null : Number(actualCacheReadTokens),
        actualOutputTokens == null ? null : Number(actualOutputTokens),
        Number(estPromptTokens) || 0,
        Number(estCachedTokens) || 0,
        Number(latencyMs) || 0,
        Number(tsMs) || Date.now()
      );
    return id;
  }

  listTurnTraces({ chatKey = null, kind = null, limit = 40 } = {}) {
    const conds = [];
    const params = [];
    if (chatKey) { conds.push('chat_key = ?'); params.push(String(chatKey)); }
    if (kind) { conds.push('kind = ?'); params.push(String(kind)); }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    params.push(clamp(limit, 1, 200));
    return this.db
      .prepare(
        `SELECT id, chat_key, episode_id, conversation_id, kind, turn_index, reused_episode,
                model, trigger_summary, thinking_json, tool_calls_json, sent_messages_json,
                actual_input_tokens, actual_cache_read_tokens, actual_output_tokens,
                est_prompt_tokens, est_cached_tokens, latency_ms, ts_ms
         FROM turn_traces ${where}
         ORDER BY ts_ms DESC
         LIMIT ?`
      )
      .all(...params)
      .map((r) => {
        const thinking = JSON.parse(r.thinking_json || '[]');
        const toolCalls = JSON.parse(r.tool_calls_json || '[]');
        const sentMessages = JSON.parse(r.sent_messages_json || '[]');
        return {
          id: r.id,
          chatKey: r.chat_key,
          episodeId: r.episode_id,
          conversationId: r.conversation_id,
          kind: r.kind,
          turnIndex: Number(r.turn_index),
          reusedEpisode: Boolean(r.reused_episode),
          model: r.model,
          triggerSummary: r.trigger_summary,
          thinkingCount: thinking.length,
          toolCallCount: toolCalls.length,
          sentMessages,
          actualInputTokens: r.actual_input_tokens == null ? null : Number(r.actual_input_tokens),
          actualCacheReadTokens: r.actual_cache_read_tokens == null ? null : Number(r.actual_cache_read_tokens),
          actualOutputTokens: r.actual_output_tokens == null ? null : Number(r.actual_output_tokens),
          estPromptTokens: Number(r.est_prompt_tokens),
          estCachedTokens: Number(r.est_cached_tokens),
          latencyMs: Number(r.latency_ms),
          tsMs: Number(r.ts_ms),
        };
      });
  }

  getTurnTrace(id) {
    const r = this.db.prepare(`SELECT * FROM turn_traces WHERE id = ? LIMIT 1`).get(String(id));
    if (!r) return null;
    return {
      id: r.id,
      chatKey: r.chat_key,
      episodeId: r.episode_id,
      conversationId: r.conversation_id,
      kind: r.kind,
      turnIndex: Number(r.turn_index),
      reusedEpisode: Boolean(r.reused_episode),
      model: r.model,
      triggerSummary: r.trigger_summary,
      promptSent: r.prompt_sent,
      promptSections: JSON.parse(r.prompt_sections_json || '[]'),
      thinking: JSON.parse(r.thinking_json || '[]'),
      toolCalls: JSON.parse(r.tool_calls_json || '[]'),
      sentMessages: JSON.parse(r.sent_messages_json || '[]'),
      actualInputTokens: r.actual_input_tokens == null ? null : Number(r.actual_input_tokens),
      actualCacheReadTokens: r.actual_cache_read_tokens == null ? null : Number(r.actual_cache_read_tokens),
      actualOutputTokens: r.actual_output_tokens == null ? null : Number(r.actual_output_tokens),
      estPromptTokens: Number(r.est_prompt_tokens),
      estCachedTokens: Number(r.est_cached_tokens),
      latencyMs: Number(r.latency_ms),
      tsMs: Number(r.ts_ms),
    };
  }

  // ── Bounded Episode Tracking & Token Telemetry ────────────────────────────

  getActiveEpisode(chatKey) {
    const row = this.db
      .prepare(`SELECT * FROM episodes WHERE chat_key = ? AND status = 'active' ORDER BY last_active_ms DESC LIMIT 1`)
      .get(String(chatKey));
    return row ? this._hydrateEpisode(row) : null;
  }

  // One compact cursor per chat, bound to the exact episode and completed
  // turn. Never infer delivery from wall-clock time or a bot's later echo.
  getEpisodeCursor(episode) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('cursor:' + episode.chatKey);
    if (!row) return null;
    try {
      const cursor = JSON.parse(row.value);
      if (cursor.id === episode.id && cursor.turn === episode.turnCount && Number.isSafeInteger(cursor.seq)) return cursor;
    } catch {}
    return null;
  }

  saveEpisodeCursor(episode, { seq, turn, snapshot }) {
    this.db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)')
      .run('cursor:' + episode.chatKey, JSON.stringify({ id: episode.id, seq, turn, snapshot }));
  }

  clearEpisodeCursor(chatKey) {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run('cursor:' + chatKey);
  }

  isManagedConversation(conversationId) {
    if (!conversationId) return false;
    const row = this.db
      .prepare(`SELECT id, chat_key, status FROM episodes WHERE conversation_id = ? LIMIT 1`)
      .get(String(conversationId));
    return row ? { managed: true, episodeId: row.id, chatKey: row.chat_key, status: row.status } : { managed: false };
  }

  setComputerUseGrant(chatKey, { grantedBy, mode = 'owner_dm', ttlMs = 240_000, nowMs = Date.now() } = {}) {
    const ck = String(chatKey ?? '').trim();
    const uid = String(grantedBy ?? '').trim();
    if (!ck || !uid) return null;
    const grant = {
      chatKey: ck,
      grantedBy: uid,
      mode: String(mode || 'owner_dm'),
      grantedAtMs: Number(nowMs) || Date.now(),
      expiresAtMs: (Number(nowMs) || Date.now()) + Math.max(10_000, Number(ttlMs) || 240_000),
    };
    this.db
      .prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`)
      .run(`cua_grant:${ck}`, JSON.stringify(grant));
    return grant;
  }

  clearComputerUseGrant(chatKey) {
    const ck = String(chatKey ?? '').trim();
    if (!ck) return;
    this.db.prepare(`DELETE FROM meta WHERE key = ?`).run(`cua_grant:${ck}`);
  }

  getComputerUseGrant(chatKey, nowMs = Date.now()) {
    const ck = String(chatKey ?? '').trim();
    if (!ck) return null;
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ? LIMIT 1`).get(`cua_grant:${ck}`);
    if (!row?.value) return null;
    try {
      const grant = JSON.parse(String(row.value));
      if (!grant || typeof grant !== 'object') return null;
      if (Number(grant.expiresAtMs || 0) <= Number(nowMs)) {
        this.clearComputerUseGrant(ck);
        return null;
      }
      return grant;
    } catch {
      return null;
    }
  }

  createEpisode({ chatKey, conversationId, frozenCoreHash = '', promptTokensEst = 0, nowMs = Date.now() }) {
    const id = makeId('ep');
    this.db
      .prepare(
        `INSERT INTO episodes (id, chat_key, conversation_id, status, turn_count, frozen_core_hash, prompt_tokens_est, created_ms, last_active_ms)
         VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?)`
      )
      .run(id, String(chatKey), String(conversationId), String(frozenCoreHash), Number(promptTokensEst) || 0, nowMs, nowMs);
    return this.getActiveEpisode(chatKey);
  }

  bumpEpisodeTurn(episodeId, { deltaTokensEst = 0, nowMs = Date.now() } = {}) {
    this.db
      .prepare(
        `UPDATE episodes
         SET turn_count = turn_count + 1,
             prompt_tokens_est = prompt_tokens_est + ?,
             last_active_ms = ?
         WHERE id = ?`
      )
      .run(Number(deltaTokensEst) || 0, nowMs, String(episodeId));
  }

  retireEpisode(episodeId, { status = 'retired', nowMs = Date.now() } = {}) {
    this.db
      .prepare(`UPDATE episodes SET status = ?, retired_ms = ? WHERE id = ?`)
      .run(status, nowMs, String(episodeId));
  }

  _hydrateEpisode(r) {
    return {
      id: r.id,
      chatKey: r.chat_key,
      conversationId: r.conversation_id,
      status: r.status,
      turnCount: Number(r.turn_count),
      frozenCoreHash: r.frozen_core_hash,
      promptTokensEst: Number(r.prompt_tokens_est),
      createdMs: Number(r.created_ms),
      lastActiveMs: Number(r.last_active_ms),
      retiredMs: r.retired_ms == null ? null : Number(r.retired_ms),
    };
  }

  recordTelemetry({
    chatKey,
    kind = 'reply',
    episodeId = null,
    turnIndex = 1,
    model = '',
    promptTokensEst = 0,
    deltaTokensEst = 0,
    cachedPrefixTokensEst = 0,
    toolSchemaTokensEst = 0,
    replyChars = 0,
    latencyMs = 0,
    tsMs = Date.now(),
  }) {
    this.db
      .prepare(
        `INSERT INTO token_telemetry (
           chat_key, kind, episode_id, turn_index, model,
           prompt_tokens_est, delta_tokens_est, cached_prefix_tokens_est,
           tool_schema_tokens_est, reply_chars, latency_ms, ts_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(chatKey),
        String(kind),
        episodeId ? String(episodeId) : null,
        Number(turnIndex) || 0,
        String(model || ''),
        Number(promptTokensEst) || 0,
        Number(deltaTokensEst) || 0,
        Number(cachedPrefixTokensEst) || 0,
        Number(toolSchemaTokensEst) || 0,
        Number(replyChars) || 0,
        Number(latencyMs) || 0,
        Number(tsMs) || Date.now()
      );
  }

  getStats(chatKey = null) {
    const whereChat = chatKey ? 'WHERE chat_key = ?' : '';
    const whereScope = chatKey ? 'WHERE scope = ?' : '';
    const args = chatKey ? [String(chatKey)] : [];

    const msgs = this.db
      .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN consolidated = 0 THEN 1 ELSE 0 END) AS unconsolidated FROM messages ${whereChat}`)
      .get(...args);
    const mems = this.db
      .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN valid_until_ms IS NULL THEN 1 ELSE 0 END) AS valid_count, SUM(CASE WHEN valid_until_ms IS NOT NULL THEN 1 ELSE 0 END) AS historical_count FROM memories ${whereScope}`)
      .get(...args);
    const members = this.db
      .prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN LENGTH(TRIM(card_text)) > 0 THEN 1 ELSE 0 END) AS profiled FROM member_cards ${whereChat}`)
      .get(...args);
    const telem = this.db
      .prepare(
        `SELECT COUNT(*) AS turns,
                COALESCE(SUM(prompt_tokens_est), 0) AS total_prompt_tokens,
                COALESCE(SUM(delta_tokens_est), 0) AS total_delta_tokens,
                COALESCE(SUM(cached_prefix_tokens_est), 0) AS total_cached_tokens,
                COALESCE(AVG(prompt_tokens_est), 0) AS avg_prompt_tokens
         FROM token_telemetry ${whereChat}`
      )
      .get(...args);

    const coreBlocks = chatKey
      ? {
          group_core: this.getCoreBlock(chatKey, 'group_core'),
          working_notes: this.getCoreBlock(chatKey, 'working_notes'),
        }
      : undefined;

    const totalUncached = Number(telem.total_prompt_tokens || 0);
    const totalCached = Number(telem.total_cached_tokens || 0);
    const totalContext = totalUncached + totalCached;
    const cacheHitRatePct = totalContext > 0
      ? Math.min(100, Math.max(0, Math.round((totalCached / totalContext) * 100)))
      : 0;

    return {
      chatKey: chatKey || 'ALL',
      messages: {
        total: Number(msgs.total || 0),
        unconsolidated: Number(msgs.unconsolidated || 0),
      },
      memories: {
        total: Number(mems.total || 0),
        valid: Number(mems.valid_count || 0),
        historical: Number(mems.historical_count || 0),
      },
      members: {
        seen: Number(members.total || 0),
        profiled: Number(members.profiled || 0),
      },
      telemetry: {
        turns: Number(telem.turns || 0),
        totalPromptTokensEst: totalUncached,
        totalDeltaTokensEst: Number(telem.total_delta_tokens || 0),
        totalCachedTokensEst: totalCached,
        avgPromptTokensEst: Math.round(Number(telem.avg_prompt_tokens || 0)),
        cacheHitRatePct,
      },
      coreBlocks,
    };
  }

  estimateCoreTokens(chatKey, activeSpeakerIds = []) {
    const g = this.getCoreBlock(chatKey, 'group_core').content;
    const w = this.getCoreBlock(chatKey, 'working_notes').content;
    const cards = this.getActiveSpeakerCards(chatKey, activeSpeakerIds)
      .map((c) => `${c.displayName}(u${c.userId}): ${c.cardText}`)
      .join('\n');
    return estimateTokens(`${g}\n${w}\n${cards}`);
  }
}
