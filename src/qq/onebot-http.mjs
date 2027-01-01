import { auditOutboundText, mdToPlain, splitForQQ } from './text-utils.mjs';
import { rateWindow } from './rate-window.mjs';
import { containsSticker } from './sticker-command.mjs';
import { faceBubble, MAX_QQ_FACES, parseFaceMarkers } from './qq-faces.mjs';

export function parseChatKey(chatKey) {
  const m = /^(group|private):(\d+)$/.exec(String(chatKey ?? '').trim());
  if (!m) return null;
  return { kind: m[1], id: m[2], key: `${m[1]}:${m[2]}` };
}

export function isUserDenied(config, userId) {
  const uid = String(userId ?? '').trim();
  if (!uid) return false;
  const deniedUsers = config?.deny?.users || [];
  return Array.isArray(deniedUsers) && deniedUsers.includes(uid);
}

export function isChatAllowed(config, chatKey) {
  const parsed = parseChatKey(chatKey);
  if (!parsed) return false;
  const denyList = parsed.kind === 'group' ? (config?.deny?.groups || []) : (config?.deny?.private || []);
  const allowList = parsed.kind === 'group' ? (config?.allow?.groups || []) : (config?.allow?.private || []);
  if (denyList.includes(parsed.id)) return false;
  if (parsed.kind === 'private' && isUserDenied(config, parsed.id)) return false;
  if (parsed.kind === 'private') {
    const ownerQQ = String(config?.ownerQQ ?? '').trim();
    if (ownerQQ && parsed.id === ownerQQ) return true;
  }
  if (allowList.length > 0) return allowList.includes(parsed.id);
  return config?.allowAllWhenEmpty === true;
}

export class SafeOneBotHttpClient {
  constructor({
    config,
    httpUrl = 'http://127.0.0.1:3000',
    httpToken = '',
    knownSecrets = [],
    paceMs = 650,
    fetchImpl = globalThis.fetch,
    wsActionCaller = null,
  }) {
    this.config = config;
    this.httpUrl = String(httpUrl).replace(/\/+$/, '');
    this.httpToken = String(httpToken || '');
    this.knownSecrets = new Set(knownSecrets.filter(Boolean));
    if (this.httpToken) this.knownSecrets.add(this.httpToken);
    this.paceMs = paceMs;
    this.fetchImpl = fetchImpl;
    this.wsActionCaller = wsActionCaller;
    this.sendTimestamps = [];
  }

  setWsActionCaller(fn) {
    this.wsActionCaller = fn;
  }

  updateEndpoint({ httpUrl, httpToken, wsToken } = {}) {
    if (httpUrl) this.httpUrl = String(httpUrl).replace(/\/+$/, '');
    if (httpToken !== undefined) {
      this.httpToken = String(httpToken || '');
      if (this.httpToken) this.knownSecrets.add(this.httpToken);
    }
    if (wsToken) this.knownSecrets.add(String(wsToken));
  }

  addSecret(secret) {
    if (secret && String(secret).length >= 8) this.knownSecrets.add(String(secret));
  }

  sendBudget(nowMs = Date.now()) {
    const limits = this.config.social?.rateLimit ?? {};
    return {
      minute: rateWindow(this.sendTimestamps, nowMs, 60_000, Number(limits.maxSendsPerMinute) || 32),
      hour: rateWindow(this.sendTimestamps, nowMs, 3_600_000, Number(limits.maxSendsPerHour) || 480),
    };
  }

  _checkSendRateLimit(nowMs = Date.now()) {
    const limits = this.config.social?.rateLimit ?? {};
    const maxMin = Number(limits.maxSendsPerMinute) || 32;
    const maxHr = Number(limits.maxSendsPerHour) || 480;
    this.sendTimestamps = this.sendTimestamps.filter((t) => nowMs - t < 3_600_000);
    const inLastMin = this.sendTimestamps.filter((t) => nowMs - t < 60_000).length;
    if (inLastMin >= maxMin) {
      return { ok: false, error: `Rate limit exceeded: >= ${maxMin} sends in the last minute.` };
    }
    if (this.sendTimestamps.length >= maxHr) {
      return { ok: false, error: `Rate limit exceeded: >= ${maxHr} sends in the last hour.` };
    }
    return { ok: true };
  }

  async call(action, params = {}, { timeoutMs = 10_000 } = {}) {
    // Prefer active Reverse WS action RPC (Lagrange.OneBot / NapCat on macOS) when available!
    if (typeof this.wsActionCaller === 'function') {
      const wsRes = await this.wsActionCaller(action, params, { timeoutMs });
      if (wsRes && wsRes.handled) return wsRes.data;
    }
    const res = await this.fetchImpl(`${this.httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.httpToken ? { authorization: `Bearer ${this.httpToken}` } : {}),
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`OneBot HTTP ${res.status} on ${action}`);
    }
    const body = await res.json();
    if (body.status !== 'ok' || body.retcode !== 0) {
      throw new Error(`OneBot ${action} failed: retcode=${body.retcode} ${body.wording ?? ''}`);
    }
    return body.data;
  }

  async getStatus() {
    const login = await this.call('get_login_info');
    let status = {};
    try { status = await this.call('get_status'); } catch {}
    return {
      userId: String(login?.user_id ?? ''),
      nickname: String(login?.nickname ?? ''),
      online: status?.online ?? true,
      good: status?.good ?? true,
    };
  }

  async getGroupMembers(chatKey, limit = 50) {
    const parsed = parseChatKey(chatKey);
    if (!parsed || parsed.kind !== 'group' || !isChatAllowed(this.config, chatKey)) {
      throw new Error(`Access denied for chatKey: ${chatKey}`);
    }
    const list = await this.call('get_group_member_list', { group_id: Number(parsed.id) });
    const arr = Array.isArray(list) ? list : [];
    return arr.slice(0, Math.min(100, Math.max(1, Number(limit) || 50))).map((m) => ({
      userId: String(m.user_id),
      nickname: m.card || m.nickname || '',
      role: m.role || 'member',
    }));
  }

  async getForwardMessage(chatKey, forwardId) {
    if (!isChatAllowed(this.config, chatKey)) {
      throw new Error(`Access denied for chatKey: ${chatKey}`);
    }
    return this.call('get_forward_msg', { id: String(forwardId) });
  }

  async sendPoke(chatKey, targetUserId) {
    const parsed = parseChatKey(chatKey);
    if (!parsed || !isChatAllowed(this.config, chatKey)) {
      return { ok: false, error: `Chat ${chatKey} is not in allowlist.` };
    }
    try {
      if (parsed.kind === 'group') {
        await this.call('group_poke', { group_id: Number(parsed.id), user_id: Number(targetUserId) });
      } else {
        await this.call('friend_poke', { user_id: Number(targetUserId || parsed.id) });
      }
      return { ok: true, poked: String(targetUserId || parsed.id) };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  /**
   * Unified safe message sender:
   * - Validates fail-closed whitelist
   * - Enforces rate limits
   * - Strips Markdown -> QQ plain text
   * - Audits outbound text against known secrets & local paths
   * - Splits long lines without breaking UTF-16 pairs or native QQ faces
   * - Supports optional quote-reply and @mention on first bubble
   */
  async sendMessages({
    chatKey,
    messages,
    replyToMsgId = null,
    atUserId = null,
    imagePath = null,
    isSticker = false,
    nowMs = Date.now(),
  }) {
    const parsed = parseChatKey(chatKey);
    if (!parsed) return { ok: false, error: `Invalid chat_key: ${chatKey}` };
    if (!isChatAllowed(this.config, chatKey)) {
      return { ok: false, error: `Refused: ${chatKey} is not allowed by whitelist policy.` };
    }

    const rawList = messages == null ? [] : (Array.isArray(messages) ? messages : [messages]);
    const cleanBubbles = [];
    const secrets = [...this.knownSecrets];
    const visibleTexts = [];
    let remaining = MAX_QQ_FACES;
    for (const item of rawList) {
      if (item != null && typeof item !== 'string') return { ok: false, error: 'Use text bubbles in messages.' };
      const plain = mdToPlain(String(item ?? ''));
      if (!plain) continue;
      if (containsSticker(plain)) return { ok: false, error: 'Invalid sticker reference.' };
      const plan = parseFaceMarkers(plain, remaining);
      if (plan.error) return { ok: false, error: plan.error };
      if (isSticker && plan.faces.length) return { ok: false, error: 'Choose either QQ faces or a sticker.' };
      remaining -= plan.faces.length;
      const fragments = [];
      let start = 0;
      for (const chunk of splitForQQ(plan.text, 3800)) {
        const bubble = faceBubble(chunk, plan.faces, start);
        cleanBubbles.push(bubble);
        if (plan.faces.length) {
          for (const seg of bubble.segments) if (seg.type === 'text') fragments.push(seg.data.text);
        }
        start += chunk.length;
      }
      // Keep the original audit and also check each text segment, the
      // face-free message, and text divided across separate bubbles.
      const visible = plan.faces.length ? fragments.join('') : plain;
      visibleTexts.push(visible);
      for (const text of plan.faces.length ? [plain, ...fragments, visible] : [plain]) {
        const audit = auditOutboundText(text, secrets);
        if (!audit.ok) return { ok: false, error: audit.reason, blockedBySecurity: true };
      }
    }
    if (remaining < MAX_QQ_FACES && visibleTexts.length > 1) {
      const audit = auditOutboundText(visibleTexts.join(''), secrets);
      if (!audit.ok) return { ok: false, error: audit.reason, blockedBySecurity: true };
    }

    const cleanImagePath = imagePath ? String(imagePath).trim() : '';
    if (cleanBubbles.length === 0 && !cleanImagePath) {
      return { ok: false, error: 'Nothing to send after plain-text sanitization.' };
    }

    const sentIds = [];
    const sentTexts = [];
    const action = parsed.kind === 'group' ? 'send_group_msg' : 'send_private_msg';

    for (let i = 0; i < cleanBubbles.length; i += 1) {
      const rl = this._checkSendRateLimit(nowMs + i * 100);
      if (!rl.ok) {
        return { ok: sentIds.length > 0, partial: sentIds.length > 0, sentIds, sentTexts, error: rl.error };
      }

      if (i > 0 && this.paceMs > 0) {
        const delay = Math.min(1400, Math.max(300, Math.round(this.paceMs + cleanBubbles[i].content.length * 18)));
        await new Promise((r) => setTimeout(r, delay));
      }

      const segments = [];
      if (i === 0 && replyToMsgId != null && String(replyToMsgId).trim() !== '') {
        segments.push({ type: 'reply', data: { id: String(replyToMsgId).trim() } });
      }
      if (i === 0 && parsed.kind === 'group' && atUserId != null && String(atUserId).trim() !== '') {
        segments.push({ type: 'at', data: { qq: String(atUserId).trim() } });
        segments.push({ type: 'text', data: { text: ' ' } });
      }
      segments.push(...cleanBubbles[i].segments);

      const payload = parsed.kind === 'group'
        ? { group_id: Number(parsed.id), message: segments }
        : { user_id: Number(parsed.id), message: segments };

      let data;
      try {
        data = await this.call(action, payload);
      } catch (err) {
        return {
          ok: sentIds.length > 0,
          partial: sentIds.length > 0,
          sentIds,
          sentTexts,
          error: err?.message ?? String(err),
        };
      }
      this.sendTimestamps.push(Date.now());
      sentIds.push(data?.message_id != null ? String(data.message_id) : null);
      sentTexts.push(cleanBubbles[i].content);
    }

    let sentImage = false;
    if (cleanImagePath) {
      const rl = this._checkSendRateLimit(nowMs + cleanBubbles.length * 100);
      if (!rl.ok) {
        return { ok: sentIds.length > 0, partial: sentIds.length > 0, sentIds, sentTexts, sentImage: false, error: rl.error };
      }
      if (cleanBubbles.length > 0 && this.paceMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(600, this.paceMs)));
      }
      const imgSegments = [];
      if (isSticker && !cleanBubbles.length) {
        if (String(replyToMsgId ?? '').trim()) imgSegments.push({ type: 'reply', data: { id: String(replyToMsgId).trim() } });
        if (parsed.kind === 'group' && String(atUserId ?? '').trim()) imgSegments.push({ type: 'at', data: { qq: String(atUserId).trim() } });
      }
      imgSegments.push({ type: 'image', data: { file: 'file://' + cleanImagePath, path: cleanImagePath,
        ...(isSticker ? { summary: '[动画表情]' } : {}) } });
      const imgPayload = parsed.kind === 'group'
        ? { group_id: Number(parsed.id), message: imgSegments }
        : { user_id: Number(parsed.id), message: imgSegments };
      try {
        const imgData = await this.call(action, imgPayload, { timeoutMs: 30_000 });
        this.sendTimestamps.push(Date.now());
        sentIds.push(imgData?.message_id != null ? String(imgData.message_id) : null);
        sentTexts.push(isSticker ? '[表情包]' : '[图片:桌面截图]');
        sentImage = true;
      } catch (err) {
        return {
          ok: sentIds.length > 0,
          partial: sentIds.length > 0,
          sentIds,
          sentTexts,
          sentImage: false,
          error: isSticker ? 'Sticker delivery unconfirmed. Check history before retrying.' : `Image send failed: ${err?.message ?? String(err)}`,
        };
      }
    }

    return { ok: true, chatKey: parsed.key, count: sentIds.length, sentIds, sentTexts, ...(sentImage ? { sentImage: true } : {}) };
  }
}
