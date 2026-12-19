// Zero-token deterministic social state machine.
// Replaces expensive LLM long-polling loops (qq_wait_for_messages / qq_set_wake_config)
// with instant local debouncing, unfinished-utterance detection, active thread windows,
// whitelist enforcement, and rate limiting.

import { isChatAllowed } from './onebot-http.mjs';
import { looksLikeUnfinished } from './text-utils.mjs';

const DIRECT_QUESTION_RE = /[？?]$|(?:怎么看|觉得呢|知不知道|是不是|对不对|真的假的|怎么回事|为啥|为什么)/;

export class SocialRouter {
  constructor({ config, memoryEngine, onWake, rng = Math.random, now = Date.now }) {
    this.config = config;
    this.memory = memoryEngine;
    this.onWake = onWake;
    this.rng = rng;
    this.now = now;
    this.chatStates = new Map();
    this.wakeTimestamps = [];
    this.inFlightChats = new Set();
  }

  _getState(chatKey) {
    let st = this.chatStates.get(chatKey);
    if (!st) {
      st = {
        mode: 'normal', // 'active' | 'normal' | 'quiet'
        muteUntilMs: 0,
        watchUserIds: new Set(),
        lastBotReplyMs: 0,
        lastWakeMs: 0,
        pendingBuffer: [],
        pendingReasons: new Set(),
        firstPendingMs: 0,
        debounceTimer: null,
        lastTriggeredSeq: 0,
      };
      this.chatStates.set(chatKey, st);
    }
    return st;
  }

  setSleepHint(chatKey, { mode = null, muteMinutes = 0, watchUserIds = null } = {}) {
    const st = this._getState(chatKey);
    const nowMs = this.now();
    if (mode && ['active', 'normal', 'quiet'].includes(mode)) {
      st.mode = mode;
    }
    if (Number(muteMinutes) > 0) {
      st.muteUntilMs = nowMs + Math.min(1440, Number(muteMinutes)) * 60_000;
    } else if (muteMinutes === 0 && mode === 'active') {
      st.muteUntilMs = 0;
    }
    if (Array.isArray(watchUserIds)) {
      st.watchUserIds = new Set(watchUserIds.map(String).slice(0, 20));
    }
    return {
      ok: true,
      chatKey,
      mode: st.mode,
      muteUntilMs: st.muteUntilMs,
      watchUserIds: [...st.watchUserIds],
    };
  }

  markBotReplied(chatKey, nowMs = this.now()) {
    const st = this._getState(chatKey);
    st.lastBotReplyMs = nowMs;
  }

  /**
   * Evaluates whether an incoming event warrants waking the LLM (0 LLM tokens).
   */
  evaluateTrigger(evt, { replyTargetIsSelf = false } = {}) {
    const chatKey = evt.chatKey;
    if (!isChatAllowed(this.config, chatKey)) {
      return { shouldWake: false, reason: 'not_whitelisted', priority: 0 };
    }
    if (evt.isSelf) {
      return { shouldWake: false, reason: 'self_message', priority: 0 };
    }

    const st = this._getState(chatKey);
    const nowMs = this.now();
    const triggers = this.config.social?.triggers ?? {};
    const text = String(evt.content ?? '').trim();

    // Direct private chat (if whitelisted) always wakes unless muted
    if (chatKey.startsWith('private:')) {
      if (st.muteUntilMs > nowMs && evt.userId !== this.config.ownerQQ) {
        return { shouldWake: false, reason: 'muted', priority: 0 };
      }
      return { shouldWake: true, reason: 'private_message', priority: 10 };
    }

    // Explicit high-priority triggers bypass soft mute (except owner-set quiet)
    if (triggers.atMention !== false && evt.atSelf) {
      return { shouldWake: true, reason: 'at_mention', priority: 10 };
    }
    if (triggers.replyToBot !== false && replyTargetIsSelf) {
      return { shouldWake: true, reason: 'reply_to_bot', priority: 10 };
    }
    if (triggers.poke !== false && evt.isPoke && evt.targetIsSelf) {
      return { shouldWake: true, reason: 'poke_self', priority: 9 };
    }

    // Soft mute blocks non-explicit ambient triggers
    if (st.muteUntilMs > nowMs || st.mode === 'quiet') {
      return { shouldWake: false, reason: 'quiet_or_muted', priority: 0 };
    }

    // Bot name / alias mention
    if (triggers.nameMention !== false && text) {
      const lower = text.toLowerCase();
      for (const name of this.config.botNames ?? []) {
        if (name && lower.includes(name.toLowerCase())) {
          return { shouldWake: true, reason: `name:${name}`, priority: 8 };
        }
      }
    }

    // Explicit watched speaker
    if (st.watchUserIds.has(String(evt.userId))) {
      return { shouldWake: true, reason: `watched_speaker:${evt.userId}`, priority: 7 };
    }

    // Keyword triggers
    if (Array.isArray(triggers.keywords) && text) {
      const lower = text.toLowerCase();
      for (const kw of triggers.keywords) {
        if (kw && lower.includes(String(kw).toLowerCase())) {
          return { shouldWake: true, reason: `keyword:${kw}`, priority: 7 };
        }
      }
    }

    // Active thread window: recently replied in this group -> higher chance to continue naturally
    const activeWindowMs = Number(this.config.social?.activeWindowMs) || 90_000;
    const inActiveWindow = st.mode === 'active' || (st.lastBotReplyMs > 0 && nowMs - st.lastBotReplyMs <= activeWindowMs);
    if (inActiveWindow) {
      const prob = st.mode === 'active' ? 0.75 : (Number(this.config.social?.activeReplyProbability) ?? 0.35);
      if (DIRECT_QUESTION_RE.test(text) || this.rng() < prob) {
        return { shouldWake: true, reason: 'active_thread_followup', priority: 5 };
      }
    }

    // Optional question trigger
    if (triggers.question === true && DIRECT_QUESTION_RE.test(text)) {
      return { shouldWake: true, reason: 'direct_question', priority: 4 };
    }

    // Optional ambient participation probability
    const ambientProb = Number(this.config.social?.ambientReplyProbability) || 0;
    if (ambientProb > 0 && this.rng() < ambientProb) {
      return { shouldWake: true, reason: 'ambient', priority: 2 };
    }

    return { shouldWake: false, reason: 'no_trigger', priority: 0 };
  }

  /**
   * Main entry point for every incoming QQ message (already ingested into SQLite).
   * Buffers bursts and debounces unfinished thoughts before waking the agent ONCE.
   */
  handleIncomingMessage(evt) {
    let replyTargetIsSelf = false;
    if (evt.replyToMsgId && this.memory) {
      const quoted = this.memory.getMessageByMsgId(evt.chatKey, evt.replyToMsgId);
      if (quoted?.isSelf) replyTargetIsSelf = true;
    }

    const decision = this.evaluateTrigger(evt, { replyTargetIsSelf });
    const st = this._getState(evt.chatKey);

    // Even if this individual message didn't trigger, if a wake debounce is ALREADY pending
    // for this chat, attach this follow-up message and extend the debounce slightly!
    if (!decision.shouldWake && st.pendingBuffer.length === 0) {
      return { accepted: false, reason: decision.reason };
    }

    const nowMs = this.now();
    if (st.pendingBuffer.length === 0) {
      st.firstPendingMs = nowMs;
    }
    st.pendingBuffer.push(evt);
    if (decision.shouldWake) st.pendingReasons.add(decision.reason);

    const elapsed = nowMs - st.firstPendingMs;
    const maxWait = Number(this.config.social?.debounceMaxWaitMs) || 18_000;
    const baseDelay = looksLikeUnfinished(evt.content)
      ? (Number(this.config.social?.debounceUnfinishedMs) || 9500)
      : (Number(this.config.social?.debounceNormalMs) || 2800);
    const delay = Math.max(0, Math.min(baseDelay, maxWait - elapsed));

    if (st.debounceTimer) clearTimeout(st.debounceTimer);
    if (delay === 0) {
      this._flushWake(evt.chatKey);
    } else {
      st.debounceTimer = setTimeout(() => {
        st.debounceTimer = null;
        this._flushWake(evt.chatKey);
      }, delay);
      st.debounceTimer.unref?.();
    }

    return {
      accepted: true,
      reason: decision.shouldWake ? decision.reason : 'appended_to_pending_burst',
      debounceMs: delay,
      bufferedCount: st.pendingBuffer.length,
    };
  }

  handlePoke(evt) {
    return this.handleIncomingMessage({
      ...evt,
      content: evt.targetIsSelf ? '[拍了拍你]' : `[拍了拍 u${evt.targetId}]`,
      isPoke: true,
      isSelf: false,
    });
  }

  _canWakeNow(chatKey, nowMs) {
    const rl = this.config.social?.rateLimit ?? {};
    const maxHr = Number(rl.maxWakesPerHour) || 12;
    const minInterval = Number(rl.minWakeIntervalMs) || 2500;
    const st = this._getState(chatKey);

    if (this.inFlightChats.has(chatKey)) {
      return { ok: false, reason: 'already_in_flight' };
    }
    if (nowMs - st.lastWakeMs < minInterval) {
      return { ok: false, reason: 'min_interval_cooldown' };
    }
    this.wakeTimestamps = this.wakeTimestamps.filter((t) => nowMs - t < 3_600_000);
    if (this.wakeTimestamps.length >= maxHr) {
      return { ok: false, reason: 'hourly_wake_limit' };
    }
    return { ok: true };
  }

  async _flushWake(chatKey) {
    const st = this._getState(chatKey);
    if (st.pendingBuffer.length === 0) return;

    const nowMs = this.now();
    const gate = this._canWakeNow(chatKey, nowMs);
    if (!gate.ok) {
      // If another turn is currently running, retry once after short backoff
      if (gate.reason === 'already_in_flight') {
        st.debounceTimer = setTimeout(() => {
          st.debounceTimer = null;
          this._flushWake(chatKey);
        }, 2000);
        st.debounceTimer.unref?.();
        return;
      }
      st.pendingBuffer = [];
      st.pendingReasons.clear();
      return;
    }

    const batch = st.pendingBuffer.splice(0, st.pendingBuffer.length);
    const reasons = [...st.pendingReasons];
    st.pendingReasons.clear();
    st.firstPendingMs = 0;
    st.lastWakeMs = nowMs;
    this.wakeTimestamps.push(nowMs);
    this.inFlightChats.add(chatKey);

    try {
      await this.onWake(chatKey, {
        chatKey,
        reasons,
        batch,
        wakeMs: nowMs,
      });
    } finally {
      this.inFlightChats.delete(chatKey);
      // If more messages accumulated while turn was running, flush them cleanly
      if (st.pendingBuffer.length > 0 && !st.debounceTimer) {
        st.debounceTimer = setTimeout(() => {
          st.debounceTimer = null;
          this._flushWake(chatKey);
        }, 1200);
        st.debounceTimer.unref?.();
      }
    }
  }

  stopAll() {
    for (const st of this.chatStates.values()) {
      if (st.debounceTimer) {
        clearTimeout(st.debounceTimer);
        st.debounceTimer = null;
      }
    }
  }

  snapshot() {
    const chats = {};
    for (const [k, st] of this.chatStates) {
      chats[k] = {
        mode: st.mode,
        muteUntilMs: st.muteUntilMs,
        watchUserIds: [...st.watchUserIds],
        lastBotReplyMs: st.lastBotReplyMs,
        lastWakeMs: st.lastWakeMs,
        bufferedCount: st.pendingBuffer.length,
        inFlight: this.inFlightChats.has(k),
      };
    }
    return {
      wakesLastHour: this.wakeTimestamps.filter((t) => this.now() - t < 3_600_000).length,
      chats,
    };
  }
}
