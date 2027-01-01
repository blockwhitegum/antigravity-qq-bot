import { randomUUID } from 'node:crypto';
import { estimateTokens } from '../memory/tokenizer.mjs';
import { rateWindow } from '../qq/rate-window.mjs';
import { runTaskSession } from '../runtime/task-session.mjs';
import { withDeadline } from '../runtime/antigravity-client.mjs';
import { DesktopJob } from './desktop.mjs';
import { prepareTask } from './materials.mjs';
import { taskAccess, stillAuthorized } from './policy.mjs';
import { buildTaskPrompt, clarify, taskAnswer } from './prompt.mjs';
import { confirmedTaskSend, ReviewQueue } from './review.mjs';
import { planTask, describePlan } from './routing.mjs';
import { bindTask } from './session-guard.mjs';

const bounded = (value, fallback, min, max) => Math.min(max, Math.max(min, Math.trunc(Number(value)) || fallback));
const ttl = 180_000;

export class TaskRunner {
  active = new Map();
  previous = new Map();
  starts = [];
  last = null;
  desktop = null;
  stopped = false;

  constructor(gateway, { session = runTaskSession, makeDesktop = (plan, opts) => new DesktopJob(plan, opts) } = {}) {
    this.gateway = gateway;
    this.session = session;
    this.makeDesktop = makeDesktop;
    this.reviews = new ReviewQueue(gateway);
  }

  start() {
    // Interrupted tasks are never resumed or replayed on restart.
    this.stopped = false;
    const db = this.gateway.memory.db;
    db.prepare("UPDATE episodes SET status='archived', retired_ms=? WHERE status='active' AND chat_key LIKE 'task:%'").run(Date.now());
    db.prepare("DELETE FROM meta WHERE key LIKE 'task:%'").run();
  }

  stop() {
    this.stopped = true;
    this.invalidate();
    this.reviews.pending.clear();
  }

  invalidate() {
    this.previous.clear();
    this.reviews.list();
    for (const job of this.active.values()) {
      if (this.stopped || !stillAuthorized(this.gateway.config, job.plan)) {
        job.cancelled = true;
        job.desktop?.close();
        job.revoke?.();
      }
    }
  }

  plan(chatKey, incoming, reasons) {
    for (const [key, p] of this.previous) if (p.expiresAtMs <= Date.now()) this.previous.delete(key);
    const previous = this.previous.get(chatKey);
    return planTask(this.gateway.config, { chatKey, incoming, reasons, previous });
  }

  // Split only when a task and another explicit request overlap. Leave
  // ambient chatter and ordinary conversational bursts on the old path.
  // The social router rechecks authorization and quota for each later wake.
  batchSize(chatKey, batch) {
    if (batch.length < 2) return batch.length;
    const dm = chatKey.startsWith('private:');
    let direct = null;
    let task = false;
    for (const [i, m] of batch.entries()) {
      if (!m.wakeReason || m.addressedToPeer || m.isPoke || !(m.atSelf ||
          (dm && m.wakeReason === 'private_message') || m.wakeReason === 'reply_to_bot' ||
          m.wakeReason === 'task_command' || m.wakeReason.startsWith('name:'))) continue;
      const next = Boolean(this.plan(chatKey, [m], [m.wakeReason]));
      if (direct && (next || task) && (next && task || direct !== m.userId)) return i;
      direct = m.userId;
      task = next;
    }
    return batch.length;
  }

  budget(now = Date.now()) {
    const max = bounded(this.gateway.config.runtime?.tasks?.maxPerHour, 24, 1, 120);
    this.starts = this.starts.filter(at => now - at < 3_600_000);
    return rateWindow(this.starts, now, 3_600_000, max);
  }

  snapshot() {
    return {
      access: taskAccess(this.gateway.config), budget: this.budget(),
      pending: this.reviews.list().length,
      active: [...this.active.values()].map(j => describePlan(j.plan)), last: this.last,
    };
  }

  allowed(job) {
    return !this.stopped && !job.cancelled && this.active.get(job.plan.chatKey) === job &&
      !(this.gateway.router.globalMuteUntilMs > Date.now()) &&
      stillAuthorized(this.gateway.config, job.plan);
  }

  appRequest({ chat_key, msg_id, query } = {}) {
    const job = this.desktop;
    if (!job?.bound || !msg_id || msg_id !== job.ticket || chat_key !== job.plan.chatKey ||
        !this.allowed(job) || Date.now() >= job.deadline) return { ok: false, reason: 'denied' };
    return job.desktop.request(query);
  }

  async perform(job) {
    const { plan: p, started, deadline } = job;
    const g = this.gateway;
    if (p.kind === 'clarify') return clarify[p.reason] || clarify.failure;
    if (p.kind === 'approval') {
      if (!this.reviews.add(p)) return clarify.busy;
      g.controlServer.publishEvent('task_review', '有新的请求需要主人确认');
      return clarify.approval;
    }
    if (p.app && this.desktop) return clarify.busy;
    if (p.model && this.budget().remaining === 0) return clarify.limit;
    if (p.app) {
      this.desktop = job;
      job.ticket = randomUUID();
      job.desktop = this.makeDesktop(p, {
        helperBin: g.cuaHelperPath(),
        authorized: () => job.bound && Date.now() < deadline && this.allowed(job),
      });
      if (!job.desktop.action || (job.desktop.action.kind === 'browse' && !g.config.runtime.allowWebSearch)) {
        return clarify.action;
      }
    }
    const prepared = await withDeadline(prepareTask(g, p, started), Math.max(1, deadline - Date.now()));
    if (prepared.answer) return prepared.answer;
    if (!this.allowed(job) || Date.now() >= deadline) return clarify.failure;
    if (this.budget().remaining === 0) return clarify.limit;
    const prompt = buildTaskPrompt(p, prepared.evidence, job.ticket, started);
    job.tokens = estimateTokens(prompt);
    this.starts.push(Date.now());
    job.result = await this.session(g.runtime, {
      prompt, model: p.model, title: 'QQ · ' + p.kind, timeoutMs: deadline - Date.now(),
      bind: (id, expires) => {
        if (!this.allowed(job)) throw Error('Task cancelled');
        const revoke = bindTask(g.memory, p, id, Math.min(deadline, expires), job.ticket);
        job.episodeId = revoke.episodeId;
        job.bound = true;
        job.revoke = () => {
          if (!job.bound) return;
          job.bound = false;
          job.desktop?.close();
          revoke();
        };
        return job.revoke;
      },
    });
    if (prepared.fallback && !job.result.ok) return prepared.fallback;
    return taskAnswer(p, job.result, job.desktop?.receipt, job.ticket);
  }

  record(job, receipt, state, delivered) {
    const { plan: p, result, started, tokens, episodeId } = job;
    const t = result?.transcript;
    this.last = {
      kind: p.kind, requestedModel: p.model || '', actualModel: result?.actualModel || '',
      state, tsMs: Date.now(), elapsedMs: Date.now() - started,
      delivered, archived: result?.archived ?? null,
    };
    // No desktop ticket, file bodies, scraped pages, tool arguments or
    // unrelated context in the management feed and the durable trace.
    return this.gateway.memory.saveTurnTrace({
      chatKey: p.chatKey, episodeId, conversationId: result?.conversationId,
      triggerSummary: '[TASK ' + p.kind + '] ' + (p.model || 'local') + ' · ' + state,
      model: result?.actualModel || 'local',
      promptSent: '[QQ_TASK] ' + p.kind, estPromptTokens: tokens,
      toolCalls: t?.toolCalls.map(c => ({ name: c.name, status: c.status, args: {} })),
      actualInputTokens: t?.totals?.inputTokens, actualOutputTokens: t?.totals?.outputTokens,
      actualCacheReadTokens: t?.totals?.cacheReadTokens, latencyMs: this.last.elapsedMs,
      sentMessages: delivered ? receipt.sentTexts : [],
    });
  }

  async run(p) {
    const g = this.gateway;
    const started = Date.now();
    const timeout = Math.min(bounded(g.config.runtime.tasks?.timeoutMs, 90_000, 10_000, 150_000),
      Math.max(1000, (Number(g.config.runtime.turnTimeoutMs) || 180_000) - 6500));
    const job = { plan: p, started, deadline: started + timeout, tokens: 0 };
    if (this.active.has(p.chatKey) || this.stopped) return;
    const busy = this.active.size >= 2;
    this.active.set(p.chatKey, job);
    this.previous.delete(p.chatKey);
    let receipt;
    try {
      if (!this.allowed(job)) return;
      const label = p.kind + ' · ' + (p.model || 'local');
      g.controlServer.publishEvent('task_start', '开始任务 ' + label);
      let answer;
      try {
        answer = busy ? clarify.busy : await this.perform(job);
      } catch {
        answer = p.app ? clarify.desktopFailure : clarify.failure;
      }
      if (!this.allowed(job)) return;
      let state = job.result?.state || 'LOCAL';
      const reason = Object.keys(clarify).find(key => clarify[key] === answer);
      if (reason && (!job.result || job.result.ok)) state = reason.toUpperCase();
      try {
        receipt = await g.handleMcpSend({
          chat_key: p.chatKey, messages: [answer],
          ...(p.chatKey.startsWith('group:') && p.msgId ? { reply_to_msg_id: p.msgId } : {}),
        });
      } catch {} // Delivery is ambiguous. Never retry or fall through to chat.
      if (this.stopped) return;
      const delivered = confirmedTaskSend(receipt);
      if (!delivered) state = receipt?.partial ? 'PARTIAL_SEND' : 'DELIVERY_UNCONFIRMED';
      const traceId = this.record(job, receipt, state, delivered);
      if (!delivered || job.result?.ok === false || [clarify.search, clarify.failure, clarify.desktopFailure].includes(answer)) {
        return g._reportTurnFailure(p.chatKey, state, traceId);
      }
      if (!reason && ['stats', 'search', 'analysis'].includes(p.kind)) {
        this.previous.set(p.chatKey, {
          chatKey: p.chatKey, userId: p.userId, kind: p.kind, query: (p.previous?.query || p.query).slice(0, 440),
          answer: p.kind === 'stats' ? '' : answer.slice(0, 520),
          expiresAtMs: Date.now() + ttl,
        });
      }
      g.lastTurnSuccessMs = Date.now();
      g.controlServer.publishEvent('turn_done', '任务结束 ' + label + ' · ' + state, { traceId });
    } finally {
      if (this.desktop === job) this.desktop = null;
      this.active.delete(p.chatKey);
      job.revoke?.();
      job.desktop?.close();
    }
  }
}
