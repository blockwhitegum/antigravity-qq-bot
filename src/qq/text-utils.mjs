// Text sanitization, surrogate-safe chunking, unfinished-utterance detection,
// OneBot v11 segment parsing, and outbound sensitive-data leak prevention.
import { faceMarker } from './qq-faces.mjs';

export const SENSITIVE_RE = /((?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]+|\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9])(?:\/home\/|\/Users\/|\/etc\/|\/var\/|\/root\/)[^\s"'<>|]*|(?:token|密码|密钥|口令|password|passwd|secret|api[_-]?key|authorization|bearer|access[_-]?key|credential)["']?(?:\s*(?:[:=：]|是|为)\s*["']?[^\s，。；、"']{3,}|\s+[A-Za-z0-9_\-./]{3,}))/i;

const UNFINISHED_TAIL_RE = /(?:你知道|等一下|我跟你讲|其实吧|但是|所以说|然后|那个|就是|我想说|对了|等我|等等|我看看|还有|再说|主要是|毕竟|因为|所以|但是吧|回头说|待会|等会)$/;
const UNFINISHED_PUNCT_RE = /[，、；：,;:]$/;
const FINISHED_TAIL_RE = /[。！？!?…～~]+$/;

export function looksLikeUnfinished(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (FINISHED_TAIL_RE.test(s)) return false;
  if (UNFINISHED_TAIL_RE.test(s)) return true;
  if (UNFINISHED_PUNCT_RE.test(s)) return true;
  return false;
}

export function mdToPlain(md) {
  let s = String(md ?? '');
  s = s.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_, body) => body.replace(/\n+$/, ''));
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // A face followed by a parenthetical aside is still a QQ marker.
  s = s.replace(/!\[(?!\s*(?:表情|CQ)\s*[:：])([^\]\n]{0,500})\]\(([^)\s]{1,2000})\)/gi, (_, alt, url) => alt || url);
  s = s.replace(/\[(?!\s*(?:表情|CQ)\s*[:：])([^\]\n]{1,500})\]\(([^)\s]{1,2000})\)/gi, '$1 ($2)');
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/\*(?!\s)([^*\n]*?[^\s*])\*/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/^>\s?/gm, '');
  s = s.replace(/^\s*[-*+]\s+/gm, '• ');
  s = s.replace(/^\s*\d+\.\s+/gm, (m) => m.trim() + ' ');
  s = s
    .split('\n')
    .filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || !line.includes('|') || /\S/.test(line.replace(/[\s:|-]/g, '')))
    .join('\n');
  s = s.replace(/^\s*\|/gm, '').replace(/\|\s*$/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

export function truncateText(value, max) {
  const s = String(value ?? '');
  const limit = Number.isFinite(Number(max)) ? Math.max(0, Math.floor(Number(max))) : 0;
  if (limit === 0) return '';
  if (s.length <= limit) return s;
  let cut = limit;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  if (cut <= 0) {
    const first = s.charCodeAt(0);
    const second = s.charCodeAt(1);
    cut = first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff ? 2 : 1;
  }
  return s.slice(0, cut);
}

export function splitForQQ(text, max = 4000) {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 4000;
  const parts = [];
  let rest = String(text ?? '');
  while (rest.length > safeMax) {
    let cut = rest.lastIndexOf('\n', safeMax - 1);
    let eat = 0;
    if (cut <= 0) {
      cut = safeMax;
    } else {
      eat = 1;
    }
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) {
      const first = rest.charCodeAt(0);
      const second = rest.charCodeAt(1);
      cut = first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff ? 2 : 1;
      eat = 0;
    }
    parts.push(rest.slice(0, cut + eat));
    rest = rest.slice(cut + eat);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}

/**
 * Dual-layer outbound security audit:
 * 1) Exact match against any known runtime secret/token
 * 2) Heuristic regex for local OS paths & credential assignments
 */
export function auditOutboundText(text, knownSecrets = []) {
  const s = String(text ?? '');
  for (const secret of knownSecrets) {
    const clean = String(secret ?? '').trim();
    if (clean.length >= 8 && s.includes(clean)) {
      return { ok: false, reason: 'Outbound text contains a known runtime secret/token (blocked).' };
    }
  }
  if (SENSITIVE_RE.test(s)) {
    return { ok: false, reason: 'Outbound text matches local path or credential pattern (blocked).' };
  }
  return { ok: true };
}

/**
 * Parses OneBot v11 message array or CQ string into normalized text, mentions, reply id, and media hints.
 */
export function parseOneBotMessage(event, selfId = '') {
  const selfStr = String(selfId || event?.self_id || '');
  const parts = [];
  const atUserIds = [];
  const media = [];
  const forwardIds = [];
  let replyToMsgId = null;
  let atSelf = false;

  if (Array.isArray(event?.message)) {
    for (const seg of event.message) {
      if (!seg || typeof seg !== 'object') continue;
      const type = String(seg.type || '');
      const data = seg.data ?? {};
      if (type === 'text') {
        parts.push(String(data.text ?? ''));
      } else if (type === 'at') {
        const qq = String(data.qq ?? '');
        if (qq) {
          atUserIds.push(qq);
          if (selfStr && qq === selfStr) atSelf = true;
          if (qq === 'all') parts.push('@全体成员 ');
          else parts.push(qq === selfStr ? '@ME ' : `@u${qq} `);
        }
      } else if (type === 'reply') {
        if (data.id != null) replyToMsgId = String(data.id);
      } else if (type === 'image') {
        media.push({
          type: 'image',
          summary: data.summary || '',
          file: data.file || '',
          url: data.url || '',
          localPath: data.sourcePath || data.thumbPath || data.localPath || '',
          md5: data.md5 || '',
          elementId: data.elementId || '',
          ntMsgId: String(data.ntMsgId || ''),
        });
        parts.push(data.summary ? `[图片:${data.summary}]` : '[图片]');
      } else if (type === 'face') {
        media.push({ type: 'face', id: data.id });
        parts.push(faceMarker(data.id));
      } else if (type === 'forward') {
        const fid = String(data.id ?? '');
        if (fid) forwardIds.push(fid);
        parts.push(`[转发消息 id=${fid}]`);
      } else if (type === 'record') {
        const dur = Number(data.duration || 0) || 0;
        const pttTxt = String(data.text || '').trim();
        media.push({
          type: 'audio',
          kind: 'voice',
          file: String(data.file || ''),
          localPath: String(data.localPath || data.path || ''),
          url: String(data.url || ''),
          md5: String(data.md5 || ''),
          duration: dur,
          fileSize: Number(data.fileSize || 0) || 0,
          text: pttTxt,
          fileUuid: String(data.fileUuid || ''),
          elementId: String(data.elementId || ''),
          ntMsgId: String(data.ntMsgId || ''),
        });
        parts.push(`[语音${dur > 0 ? ` ${dur}s` : ''}]`);
      } else if (type === 'video') {
        media.push({ type: 'video', file: data.file || '' });
        parts.push('[视频]');
      } else if (type === 'file') {
        const fname = String(data.name || data.file || '').trim();
        media.push({
          type: 'file',
          name: fname,
          fileSize: Number(data.fileSize || 0) || 0,
          localPath: String(data.localPath || ''),
          fileUuid: String(data.fileUuid || ''),
          elementId: String(data.elementId || ''),
          ntMsgId: String(data.ntMsgId || ''),
        });
        parts.push(`[文件:${fname}]`);
      }
    }
  } else {
    let raw = String(event?.raw_message ?? event?.message ?? '');
    const replyMatch = /\[CQ:reply,id=([^\],]+)\]/.exec(raw);
    if (replyMatch) replyToMsgId = replyMatch[1];
    for (const m of raw.matchAll(/\[CQ:at,qq=([^\],]+)\]/g)) {
      atUserIds.push(m[1]);
      if (selfStr && m[1] === selfStr) atSelf = true;
    }
    raw = raw
      .replace(/\[CQ:reply,[^\]]*\]/g, '')
      .replace(/\[CQ:at,qq=([^\],]+)(?:,[^\]]*)?\]/g, (_, q) => (q === selfStr ? '@ME ' : `@u${q} `))
      .replace(/\[CQ:image,[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:face,id=([^\],]+)[^\]]*\]/g, (_, id) => {
        media.push({ type: 'face', id });
        return faceMarker(id);
      })
      .replace(/\[CQ:forward,id=([^\],]+)[^\]]*\]/g, (_, id) => {
        forwardIds.push(id);
        return `[转发消息 id=${id}]`;
      })
      .replace(/\[CQ:record,([^\]]*)\]/g, (_, kvStr) => {
        const fileM = /(?:^|,)file=([^,]+)/.exec(kvStr);
        const urlM = /(?:^|,)url=([^,]+)/.exec(kvStr);
        const pathM = /(?:^|,)path=([^,]+)/.exec(kvStr);
        media.push({
          type: 'audio',
          kind: 'voice',
          file: fileM ? fileM[1] : '',
          url: urlM ? urlM[1] : '',
          localPath: pathM ? pathM[1] : '',
        });
        return '[语音]';
      })
      .replace(/\[CQ:[^\]]+\]/g, '');
    parts.push(raw);
  }

  return {
    content: parts.join('').replace(/\s+/g, ' ').trim(),
    atUserIds,
    atSelf,
    replyToMsgId,
    media: media.length > 0 ? media : null,
    forwardIds,
  };
}
