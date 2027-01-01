import { randomUUID } from 'node:crypto';
import { isChatAllowed, parseChatKey } from '../qq/onebot-http.mjs';
import { auditOutboundText, mdToPlain } from '../qq/text-utils.mjs';
import { containsSticker } from '../qq/sticker-command.mjs';
import { stillAuthorized } from './policy.mjs';

// A OneBot action can return success without a message ID. Both task
// replies and confirmed drafts are single bubbles, never retry either.
export function confirmedTaskSend(receipt) {
  return receipt?.ok === true && !receipt.partial && Array.isArray(receipt.sentIds) &&
    receipt.sentIds.length === 1 && Boolean(String(receipt.sentIds[0] ?? '').trim()) &&
    Array.isArray(receipt.sentTexts) && receipt.sentTexts.length === 1 &&
    typeof receipt.sentTexts[0] === 'string' && Boolean(receipt.sentTexts[0].trim());
}

// Only a directly addressed plain-text instruction can offer a Send
// button. No display-name lookup, LLM rewrite, copied quote or CQ segment.
export function exactDraft(config, request, source, secrets = []) {
  const input = request.replace(/^(?:(?:请|麻烦|帮我|帮忙|你|替我|一下)\s*)*/, '');
  const m = /^(?:转发给|发给|发送给|发到|发送到|转告给?)\s*(QQ好友|好友|私聊|QQ|QQ群|群聊|群|@u)\s*([1-9]\d{4,14})\s*[:：]\s*([^\n\r]+)$/i.exec(input)
    || /^给\s*(QQ好友|好友|私聊|QQ|QQ群|群聊|群|@u)\s*([1-9]\d{4,14})\s*发(?:一条|个)?(?:消息|私信)\s*[:：]\s*([^\n\r]+)$/i.exec(input);
  if (!m) return null;
  const target = (/群/.test(m[1]) ? 'group:' : 'private:') + m[2];
  const text = m[3].trim();
  const { kind, id } = parseChatKey(target);
  if (source === target || !config.allow?.[kind === 'group' ? 'groups' : 'private']?.includes(id) ||
      !isChatAllowed(config, target) || !text || text.length > 1200 ||
      /[\p{Cc}\p{Cf}\u2028\u2029]|\[\s*(?:CQ|表情)\s*[:：]|@(?:ME|u\d+|全体成员)/iu.test(text) ||
      containsSticker(text) || mdToPlain(text) !== text || !auditOutboundText(text, secrets).ok) return null;
  return { target, text };
}

// Private, bounded, in-memory handoff. Decisions never become general grants
// and cannot be made by following a link or replying "yes" in a chat.
export class ReviewQueue {
  pending = new Map();
  constructor(gateway) {
    this.gateway = gateway;
  }

  draft(item) {
    const g = this.gateway;
    return exactDraft(g.config, item.request, item.chatKey, [...(g.onebotHttp.knownSecrets || [])]);
  }

  list(now = Date.now()) {
    for (const [id, item] of this.pending) {
      if (item.expiresAtMs <= now || !stillAuthorized(this.gateway.config, item) || (item.draft && !this.draft(item))) this.pending.delete(id);
    }
    return [...this.pending.values()];
  }

  add(plan, now = Date.now()) {
    if (this.list(now).length >= 12 || !stillAuthorized(this.gateway.config, plan)) return false;
    const id = randomUUID();
    const draft = this.draft(plan);
    this.pending.set(id, {
      draft,
      id, chatKey: plan.chatKey, userId: plan.userId,
      request: plan.request, expiresAtMs: now + 600_000,
    });
    return true;
  }

  decide({ id, decision, target, text } = {}) {
    this.list();
    if (decision === 'send') {
      const item = this.pending.get(id);
      const draft = item?.draft && this.draft(item);
      if (!draft || draft.target !== target || draft.text !== text ||
          item.draft.text !== text || item.draft.target !== target ||
          this.gateway.router.globalMuteUntilMs > Date.now()) {
        return { ok: false, error: '收件人或原文不匹配，或当前无法发送。' };
      }
      // Consume before the first await, including uncertain deliveries.
      this.pending.delete(id);
      return this.deliver(draft);
    }
    if (!['takeover', 'deny'].includes(decision) || !this.pending.delete(id)) {
      return { ok: false, error: '请求无效、已处理或已过期。' };
    }
    return { ok: true, decision };
  }

  async deliver({ target, text }) {
    try {
      const sent = await this.gateway.handleMcpSend({ chat_key: target, messages: [text] });
      if (confirmedTaskSend(sent) && sent.sentTexts[0] === text) {
        return { ok: true, decision: 'send' };
      }
    } catch {}
    return { ok: false, error: '未确认送达，已停止。请核对 QQ 记录，不会自动重发。' };
  }
}
