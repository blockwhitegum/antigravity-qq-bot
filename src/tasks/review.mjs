import { randomUUID } from 'node:crypto';
import { stillAuthorized } from './policy.mjs';

// Private, bounded, in-memory handoff. Decisions never become general grants
// and cannot be made by following a link or replying "yes" in a chat.
export class ReviewQueue {
  pending = new Map();
  constructor(config) {
    this.config = config;
  }

  list(now = Date.now()) {
    for (const [id, item] of this.pending) {
      if (item.expiresAtMs <= now || !stillAuthorized(this.config(), item)) this.pending.delete(id);
    }
    return [...this.pending.values()];
  }

  add(plan, now = Date.now()) {
    if (this.list(now).length >= 12 || !stillAuthorized(this.config(), plan)) return false;
    const id = randomUUID();
    this.pending.set(id, {
      id, chatKey: plan.chatKey, userId: plan.userId,
      request: plan.request, expiresAtMs: now + 600_000,
    });
    return true;
  }

  decide({ id, decision } = {}) {
    this.list();
    if (!['takeover', 'deny'].includes(decision) || !this.pending.delete(id)) {
      return { ok: false, error: '请求无效、已处理或已过期。' };
    }
    return { ok: true, decision };
  }
}
