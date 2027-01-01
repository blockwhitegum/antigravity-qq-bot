// Zero-token deterministic social state machine.
// Replaces expensive LLM long-polling loops (qq_wait_for_messages / qq_set_wake_config)
// with instant local debouncing, unfinished-utterance detection, active thread windows,
// whitelist enforcement, and rate limiting.

import { isChatAllowed, isUserDenied } from './onebot-http.mjs';
import { looksLikeUnfinished } from './text-utils.mjs';
import { rateWindow } from './rate-window.mjs';

const DIRECT_QUESTION_RE = /[？?]$|(?:怎么看|觉得呢|知不知道|是不是|对不对|真的假的|怎么回事|为啥|为什么)/;

export class SocialRouter {
  constructor({ config, memoryEngine, onWake, onThrottled = null, batchSize = null, personaProfile = null, rng = Math.random, now = Date.now }) {
    this.config = config;
    this.memory = memoryEngine;
    this.onWake = onWake;
    this.onThrottled = onThrottled;
    this.batchSize = batchSize;
    this.personaProfile = personaProfile;
    this.rng = rng;
    this.now = now;
    this.chatStates = new Map();
    this.wakeTimestamps = [];
    this.inFlightChats = new Set();
    this.globalMuteUntilMs = 0;
  }

  setGlobalMute({ muteMinutes = 0 } = {}) {
    const nowMs = this.now();
    const mins = Number(muteMinutes) || 0;
    this.globalMuteUntilMs = mins > 0 ? nowMs + Math.min(1440, mins) * 60_000 : 0;
    return {
      ok: true,
      globalMuted: this.globalMuteUntilMs > nowMs,
      globalMuteUntilMs: this.globalMuteUntilMs,
    };
  }

  setPersonaProfile(profile) {
    this.personaProfile = profile || null;
  }

  _effectiveSocialParams() {
    const social = this.config.social ?? {};
    const triggers = social.triggers ?? {};
    const usePersona = social.personaDrivenEngagement !== false && Boolean(this.personaProfile);
    const p = this.personaProfile;

    const mergedNames = [...new Set([
      ...(this.config.botNames ?? []),
      ...(p?.extractedNames ?? []),
    ].map((x) => String(x || '').trim()).filter(Boolean))];

    if (!usePersona) {
      return {
        botNames: mergedNames,
        activeWindowMs: Number(social.activeWindowMs) || 90_000,
        activeReplyProbability: Number(social.activeReplyProbability ?? 0.35),
        ambientReplyProbability: Number(social.ambientReplyProbability ?? 0),
        questionTrigger: triggers.question === true,
        chatterBoostThreshold: 4,
        proactiveIdleMinutes: Number(social.proactiveIdleMinutes) || 45,
        proactiveAllowedByPersona: true,
      };
    }

    return {
      botNames: mergedNames,
      activeWindowMs: p.activeWindowMs,
      activeReplyProbability: !p.hasExplicitOverride && social.activeReplyProbability === 0 ? 0 : p.activeReplyProbability,
      ambientReplyProbability: !p.hasExplicitOverride && social.ambientReplyProbability === 0 ? 0 : p.ambientReplyProbability,
      questionTrigger: p.hasExplicitOverride ? p.questionTrigger : (triggers.question === true || p.questionTrigger),
      chatterBoostThreshold: p.chatterBoostThreshold,
      proactiveIdleMinutes: p.proactiveIdleMinutes,
      proactiveAllowedByPersona: p.level !== 'low' || p.proactiveRecommended,
    };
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
        lastPeerMsgMs: 0,
        lastChimeInMs: 0,
        consecutivePeerMsgs: 0,
        lastProactiveMs: 0,
        proactiveDayKey: '',
        proactiveCountToday: 0,
        awaitingProactiveReply: false,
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
    st.consecutivePeerMsgs = 0;
  }

  /**
   * Evaluates whether an incoming event warrants waking the LLM (0 LLM tokens).
   */
  evaluateTrigger(evt, { replyTargetIsSelf = false, replyTargetIsOther = false } = {}) {
    const chatKey = evt.chatKey;
    if (!isChatAllowed(this.config, chatKey)) {
      return { shouldWake: false, reason: 'not_whitelisted', priority: 0 };
    }
    if (evt.isSelf) {
      return { shouldWake: false, reason: 'self_message', priority: 0 };
    }
    if (isUserDenied(this.config, evt.userId)) {
      return { shouldWake: false, reason: 'blacklisted_user', priority: 0 };
    }

    const nowMs = this.now();
    if (this.globalMuteUntilMs > nowMs) {
      return { shouldWake: false, reason: 'global_muted', priority: 0 };
    }

    const st = this._getState(chatKey);
    const triggers = this.config.social?.triggers ?? {};
    const eff = this._effectiveSocialParams();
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

    if (/^\/(?:任务|task)(?:[\s:：]|$)/i.test(text) && !replyTargetIsOther && !evt.atUserIds?.length &&
        this.config.runtime?.mode === 'antigravity' && this.config.runtime?.tasks?.access !== 'off') {
      return { shouldWake: true, reason: 'task_command', priority: 9 };
    }

    // Bot name / alias mention (includes auto-extracted persona character names)
    if (triggers.nameMention !== false && text) {
      const lower = text.toLowerCase();
      for (const name of eff.botNames) {
        if (name && lower.includes(name.toLowerCase())) {
          return { shouldWake: true, reason: `name:${name}`, priority: 8 };
        }
      }
    }

    // Group messages explicitly directed at another member (via @other or replying to another member)
    const atOtherUsers = (Array.isArray(evt.atUserIds) ? evt.atUserIds : [])
      .filter((id) => id && id !== 'all' && !evt.atSelf);
    const textHasOtherAt = !evt.atSelf && /(?:^|\s)@u[A-Za-z0-9_:]+\b/.test(text);
    if (atOtherUsers.length > 0 || textHasOtherAt || (replyTargetIsOther && !replyTargetIsSelf)) {
      return { shouldWake: false, reason: 'directed_at_other', priority: 0 };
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

    // Active thread window: recently replied in this group -> high chance to continue naturally
    const inActiveWindow = st.mode === 'active' || (st.lastBotReplyMs > 0 && nowMs - st.lastBotReplyMs <= eff.activeWindowMs);
    if (inActiveWindow) {
      const prob = st.mode === 'active' ? Math.max(0.85, eff.activeReplyProbability) : eff.activeReplyProbability;
      if (DIRECT_QUESTION_RE.test(text) || this.rng() < prob) {
        return { shouldWake: true, reason: 'active_thread_followup', priority: 5 };
      }
    }

    // Direct question trigger
    if (eff.questionTrigger && DIRECT_QUESTION_RE.test(text)) {
      return { shouldWake: true, reason: 'direct_question', priority: 4 };
    }

    // Only unsolicited group interjections share this soft budget. Never
    // delay a DM, a direct question or a reply to the ongoing conversation.
    const { normal } = this._wakeLimits();
    if (eff.ambientReplyProbability > 0 && normal >= 8 &&
        this.wakeTimestamps.filter((at) => nowMs - at < 3_600_000).length >= Math.floor(normal * 0.75)) {
      return { shouldWake: false, reason: 'ambient_budget_reserved', priority: 0 };
    }
    const cooldown = Number(this.config.social?.chatterCooldownMs ?? 45_000);
    if (st.lastChimeInMs && nowMs - st.lastChimeInMs < cooldown) {
      return { shouldWake: false, reason: 'chatter_cooldown', priority: 0 };
    }

    // Lively peer chatter boost (when others chat back-and-forth without including the bot)
    const chatterRecent = st.lastPeerMsgMs > 0 && nowMs - st.lastPeerMsgMs <= 180_000;
    if (eff.ambientReplyProbability > 0 && chatterRecent && st.consecutivePeerMsgs >= eff.chatterBoostThreshold) {
      const boostedProb = Math.min(0.85, eff.ambientReplyProbability * 1.8);
      if (this.rng() < boostedProb) {
        return { shouldWake: true, reason: 'peer_chatter_chimein', priority: 3 };
      }
    }

    // Ambient participation probability
    if (eff.ambientReplyProbability > 0 && this.rng() < eff.ambientReplyProbability) {
      return { shouldWake: true, reason: 'ambient', priority: 2 };
    }

    return { shouldWake: false, reason: 'no_trigger', priority: 0 };
  }

  _computeBaseDebounceMs(evt) {
    const social = this.config.social ?? {};
    const normalMs = Number(social.debounceNormalMs) || 2800;
    const unfinishedMs = Number(social.debounceUnfinishedMs) || 9500;
    const rawText = String(evt?.content ?? '');
    if (looksLikeUnfinished(rawText)) {
      return unfinishedMs;
    }
    if (String(evt?.chatKey || '').startsWith('private:')) {
      const explicit = Number(social.debouncePrivateMs);
      return Number.isFinite(explicit) && explicit > 0
        ? explicit
        : Math.min(unfinishedMs, Math.round(normalMs * 2.15));
    }
    const spoken = rawText.replace(/^(?:@ME\s+)+/i, '').trim();
    if (spoken.length > 0 && spoken.length < 10 && !/[。！？!?…～~.)）\]】"'”’]$/.test(spoken)) {
      const explicit = Number(social.debounceShortMs);
      return Number.isFinite(explicit) && explicit > 0
        ? explicit
        : Math.min(unfinishedMs, Math.round(normalMs * 2.05));
    }
    return normalMs;
  }

  /**
   * Main entry point for every incoming QQ message (already ingested into SQLite).
   * Buffers bursts and debounces unfinished thoughts before waking the agent ONCE.
   */
  handleIncomingMessage(evt) {
    if (evt.isSelf) return { accepted: false, reason: 'self_message' };
    if (!isChatAllowed(this.config, evt.chatKey)) return { accepted: false, reason: 'not_whitelisted' };
    if (!evt.isSelf && isUserDenied(this.config, evt.userId)) {
      return { accepted: false, reason: 'blacklisted_user' };
    }
    const st = this._getState(evt.chatKey);
    const nowMs = this.now();
    if (!evt.isSelf && isChatAllowed(this.config, evt.chatKey)) {
      if (nowMs - st.lastPeerMsgMs > 180_000) st.consecutivePeerMsgs = 0;
      st.consecutivePeerMsgs += 1;
      st.lastPeerMsgMs = nowMs;
      st.awaitingProactiveReply = false;
    }

    let replyTargetIsSelf = false;
    let replyTargetIsOther = false;
    if (evt.replyToMsgId) {
      const quoted = this.memory?.getMessageByMsgId(evt.chatKey, evt.replyToMsgId);
      if (quoted?.isSelf) replyTargetIsSelf = true;
      else replyTargetIsOther = true;
    }

    const decision = this.evaluateTrigger(evt, { replyTargetIsSelf, replyTargetIsOther });

    // Even if this individual message didn't trigger, if a wake debounce is ALREADY pending
    // for this chat, attach this follow-up message and extend the debounce slightly!
    if (!decision.shouldWake && st.pendingBuffer.length === 0) {
      return { accepted: false, reason: decision.reason };
    }

    if (st.pendingBuffer.length === 0) {
      st.firstPendingMs = nowMs;
    }
    // A reply to a peer can land inside another user's debounce window.
    // Keep it in the timeline, without asking the model to answer it.
    st.pendingBuffer.push({
      ...evt, wakeReason: decision.shouldWake ? decision.reason : null,
      addressedToPeer: decision.reason === 'directed_at_other',
    });
    if (decision.shouldWake) st.pendingReasons.add(decision.reason);

    const elapsed = nowMs - st.firstPendingMs;
    const maxWait = Number(this.config.social?.debounceMaxWaitMs) || 18_000;
    const baseDelay = this._computeBaseDebounceMs(evt);
    const delay = Math.max(0, Math.min(baseDelay, maxWait - elapsed));

    this._scheduleWake(evt.chatKey, delay);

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

  _wakeLimits() {
    const normal = Math.max(1, Math.ceil(Number(this.config.social?.rateLimit?.maxWakesPerHour) || 240));
    return { normal, direct: Math.max(normal + 10, Math.ceil(normal * 1.5)) };
  }

  _canWakeNow(chatKey, nowMs, { isExplicitDirect = false } = {}) {
    const rl = this.config.social?.rateLimit ?? {};
    const { normal, direct } = this._wakeLimits();
    const effectiveMaxHr = isExplicitDirect ? direct : normal;
    const minInterval = Number(rl.minWakeIntervalMs) || 2500;
    const st = this._getState(chatKey);

    if (this.inFlightChats.has(chatKey)) {
      return { ok: false, reason: 'already_in_flight' };
    }
    if (st.lastWakeMs && nowMs - st.lastWakeMs < minInterval) {
      return { ok: false, reason: 'min_interval_cooldown', retryMs: minInterval - (nowMs - st.lastWakeMs) };
    }
    this.wakeTimestamps = this.wakeTimestamps.filter((t) => nowMs - t < 3_600_000);
    if (this.wakeTimestamps.length >= effectiveMaxHr) {
      return { ok: false, reason: 'hourly_wake_limit', limit: effectiveMaxHr };
    }
    return { ok: true };
  }

  _scheduleWake(chatKey, delayMs) {
    const st = this._getState(chatKey);
    if (st.debounceTimer) clearTimeout(st.debounceTimer);
    st.debounceTimer = setTimeout(() => {
      st.debounceTimer = null;
      this._flushWake(chatKey).catch(() => {
        this.onThrottled?.(chatKey, { reason: 'wake_error', reasons: [], droppedCount: 0 });
      });
    }, delayMs);
    st.debounceTimer.unref?.();
  }

  _finishWake(chatKey) {
    this.inFlightChats.delete(chatKey);
    const st = this._getState(chatKey);
    if (st.pendingBuffer.length && !st.debounceTimer) this._scheduleWake(chatKey, 0);
  }

  async _flushWake(chatKey) {
    const st = this._getState(chatKey);
    if (st.pendingBuffer.length === 0) return;
    // A user can be removed while the model is still handling a prior turn.
    if (st.pendingBuffer.some((m) => isUserDenied(this.config, m.userId))) {
      st.pendingBuffer = st.pendingBuffer.filter((m) => !isUserDenied(this.config, m.userId));
      st.pendingReasons = new Set(st.pendingBuffer.map((m) => m.wakeReason).filter(Boolean));
      if (!st.pendingReasons.size) {
        st.pendingBuffer = [];
        st.firstPendingMs = 0;
        return;
      }
    }

    const nowMs = this.now();
    const reasons = [...st.pendingReasons];
    const isExplicitDirect = reasons.some(
      (r) => r === 'at_mention' || r === 'reply_to_bot' || r === 'poke_self' || r === 'private_message' || r === 'task_command' || r.startsWith('name:')
    );
    const gate = this.globalMuteUntilMs > nowMs || !isChatAllowed(this.config, chatKey)
      ? { ok: false, reason: this.globalMuteUntilMs > nowMs ? 'global_muted' : 'not_whitelisted' }
      : this._canWakeNow(chatKey, nowMs, { isExplicitDirect });
    if (!gate.ok) {
      // The running turn's finally drains the queue, including proactive
      // turns. A short cooldown delays the next batch instead of losing it.
      if (gate.reason === 'already_in_flight') return;
      if (gate.retryMs) {
        this._scheduleWake(chatKey, gate.retryMs);
        return;
      }
      const droppedCount = st.pendingBuffer.length;
      st.pendingBuffer = [];
      st.pendingReasons.clear();
      this.onThrottled?.(chatKey, { reason: gate.reason, limit: gate.limit, reasons, droppedCount });
      return;
    }

    const size = this.batchSize?.(chatKey, st.pendingBuffer) || st.pendingBuffer.length;
    const batch = st.pendingBuffer.splice(0, size);
    const actual = st.pendingBuffer.length ? [...new Set(batch.map(m => m.wakeReason).filter(Boolean))] : reasons;
    st.pendingReasons = new Set(st.pendingBuffer.map(m => m.wakeReason).filter(Boolean));
    st.firstPendingMs = st.pendingBuffer.length ? nowMs : 0;
    if (actual.length && actual.every((r) => r === 'ambient' || r === 'peer_chatter_chimein')) {
      st.lastChimeInMs = nowMs;
      st.consecutivePeerMsgs = 0;
    }
    st.lastWakeMs = nowMs;
    this.wakeTimestamps.push(nowMs);
    this.inFlightChats.add(chatKey);

    try {
      await this.onWake(chatKey, {
        chatKey,
        reasons: actual,
        batch,
        wakeMs: nowMs,
      });
    } finally {
      this._finishWake(chatKey);
    }
  }

  _isQuietHour(nowMs) {
    const quiet = this.config.social?.proactiveQuietHours;
    const [startH, endH] = Array.isArray(quiet) && quiet.length === 2 ? [Number(quiet[0]), Number(quiet[1])] : [1, 8];
    if (!Number.isFinite(startH) || !Number.isFinite(endH) || startH === endH) return false;
    const d = new Date(nowMs);
    const cur = d.getHours() + d.getMinutes() / 60;
    if (startH < endH) return cur >= startH && cur < endH;
    return cur >= startH || cur < endH;
  }

  _restoreProactive(chatKey, st, nowMs) {
    const db = this.memory?.db;
    if (!db || st.proactiveRestored) return;
    const midnight = new Date(nowMs).setHours(0, 0, 0, 0);
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('proactive:' + chatKey);
    let saved;
    try { if (row) saved = JSON.parse(row.value); } catch {}
    if (Number.isSafeInteger(saved?.at) && saved.at > 0 &&
        Number.isSafeInteger(saved.count) && saved.count > 0 &&
        Number.isSafeInteger(saved.seq) && saved.seq >= 0) {
      st.lastProactiveMs = saved.at;
      st.proactiveCountToday = saved.at >= midnight ? saved.count : 0;
      // A group reply cannot satisfy a pending DM, even for the same user.
      st.awaitingProactiveReply = !db.prepare(
        'SELECT 1 FROM messages WHERE chat_key = ? AND seq > ? AND is_self = 0 LIMIT 1'
      ).get(chatKey, saved.seq);
    } else {
      // First start after upgrading. Traces record completion, while cooldown
      // and daily quotas begin at wake time (which can be before midnight).
      const filter = "FROM turn_traces WHERE chat_key = ? AND kind = 'reply' " +
        "AND instr(trigger_summary, 'Reasons=[proactive_checkin]') = 1";
      const last = db.prepare('SELECT ts_ms - latency_ms AS started ' + filter +
        ' ORDER BY ts_ms DESC LIMIT 1').get(chatKey);
      if (last) {
        st.lastProactiveMs = last.started;
        st.proactiveCountToday = db.prepare('SELECT COUNT(*) AS n ' + filter +
          ' AND ts_ms >= ? AND ts_ms - latency_ms >= ?').get(chatKey, midnight, midnight).n;
        st.awaitingProactiveReply = !db.prepare(
          'SELECT 1 FROM messages WHERE chat_key = ? AND ts_ms > ? AND is_self = 0 LIMIT 1'
        ).get(chatKey, last.started);
      }
    }
    if (st.lastPeerMsgMs > st.lastProactiveMs) st.awaitingProactiveReply = false;
    st.proactiveRestored = true;
  }

  _reserveProactive(chatKey, at, count) {
    const db = this.memory?.db;
    if (!db) return;
    // Reserve before invoking the model. A crash between sending to QQ and
    // writing the trace must not cause a second check-in after restart.
    const { seq } = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE chat_key = ?').get(chatKey);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'proactive:' + chatKey, JSON.stringify({ at, count, seq })
    );
  }

  /**
   * Periodic proactive check-in evaluator (0 LLM tokens unless triggered).
   * Respects quiet hours, idle threshold, daily cap, cooldown, and never double-texts
   * if nobody replied to the previous proactive message.
   */
  async checkProactiveChats(nowMs = this.now()) {
    const social = this.config.social ?? {};
    if (social.proactiveEnabled !== true) return [];
    const eff = this._effectiveSocialParams();
    if (!eff.proactiveAllowedByPersona) return [];
    if (this._isQuietHour(nowMs)) return [];
    if (this.globalMuteUntilMs > nowMs) return [];

    const idleMs = Math.max(5, Number(social.proactiveIdleMinutes ?? eff.proactiveIdleMinutes ?? 45)) * 60_000;
    const cooldownMs = Math.max(15, Number(social.proactiveCooldownMinutes ?? 90)) * 60_000;
    const maxPerDay = Math.max(1, Number(social.proactiveMaxPerDay ?? 4));
    const maxSinceLastHumanMs = 12 * 3_600_000;

    const d = new Date(nowMs);
    const dayKey = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    const targets = [
      ...(this.config.allow?.groups || []).map((g) => `group:${g}`),
      ...(this.config.allow?.private || []).map((p) => `private:${p}`),
    ];

    const triggered = [];
    for (const chatKey of targets) {
      if (!isChatAllowed(this.config, chatKey)) continue;
      const st = this._getState(chatKey);
      if (st.proactiveDayKey !== dayKey) {
        st.proactiveDayKey = dayKey;
        st.proactiveCountToday = 0;
      }
      this._restoreProactive(chatKey, st, nowMs);
      if (st.mode === 'quiet' || st.muteUntilMs > nowMs) continue;
      if (st.awaitingProactiveReply) continue;
      if (st.proactiveCountToday >= maxPerDay) continue;
      if (st.lastProactiveMs > 0 && nowMs - st.lastProactiveMs < cooldownMs) continue;
      if (st.pendingBuffer.length > 0) continue;

      let lastActivityMs = Math.max(st.lastPeerMsgMs, st.lastBotReplyMs);
      let lastHumanMs = st.lastPeerMsgMs;
      if (this.memory && (!lastActivityMs || !lastHumanMs)) {
        const recent = this.memory.getRecentMessages(chatKey, { limit: 6 });
        if (recent.length > 0) {
          const newest = recent[recent.length - 1];
          lastActivityMs = Math.max(lastActivityMs, Number(newest.tsMs) || 0);
          const newestHuman = [...recent].reverse().find((m) => !m.isSelf);
          if (newestHuman) lastHumanMs = Math.max(lastHumanMs, Number(newestHuman.tsMs) || 0);
        }
        // For private:<uin> with no prior DM yet, allow proactive DM based on that user's recent group activity
        if (!lastHumanMs && chatKey.startsWith('private:') && this.memory.db) {
          const targetUid = chatKey.slice('private:'.length);
          try {
            const row = this.memory.db
              .prepare(`SELECT MAX(ts_ms) AS max_ts FROM messages WHERE user_id = ? AND is_self = 0`)
              .get(targetUid);
            if (row?.max_ts) {
              lastHumanMs = Number(row.max_ts);
              lastActivityMs = Math.max(lastActivityMs, lastHumanMs);
            }
          } catch {}
        }
      }

      if (!lastHumanMs || nowMs - lastHumanMs > maxSinceLastHumanMs) continue;
      if (nowMs - lastActivityMs < idleMs) continue;

      const gate = this._canWakeNow(chatKey, nowMs, { isExplicitDirect: false });
      if (!gate.ok) continue;

      this._reserveProactive(chatKey, nowMs, st.proactiveCountToday + 1);
      st.lastProactiveMs = nowMs;
      st.proactiveCountToday += 1;
      st.awaitingProactiveReply = true;
      st.lastWakeMs = nowMs;
      this.wakeTimestamps.push(nowMs);
      this.inFlightChats.add(chatKey);
      triggered.push(chatKey);

      try {
        await this.onWake(chatKey, {
          chatKey,
          reasons: ['proactive_checkin'],
          batch: [],
          wakeMs: nowMs,
        });
      } finally {
        this._finishWake(chatKey);
      }
    }
    return triggered;
  }

  stopAll() {
    for (const st of this.chatStates.values()) {
      st.pendingBuffer = [];
      st.pendingReasons.clear();
      st.firstPendingMs = 0;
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
        queuedMs: st.pendingBuffer.length ? Math.max(0, this.now() - st.firstPendingMs) : 0,
        inFlightMs: this.inFlightChats.has(k) ? Math.max(0, this.now() - st.lastWakeMs) : 0,
        inFlight: this.inFlightChats.has(k),
      };
    }
    const snapNow = this.now();
    const limits = this._wakeLimits();
    const normal = rateWindow(this.wakeTimestamps, snapNow, 3_600_000, limits.normal);
    const direct = rateWindow(this.wakeTimestamps, snapNow, 3_600_000, limits.direct);
    return {
      wakesLastHour: normal.used,
      wakeBudget: { normal, direct },
      globalMuted: this.globalMuteUntilMs > snapNow,
      globalMuteUntilMs: this.globalMuteUntilMs,
      personaProfile: this.personaProfile,
      effective: this._effectiveSocialParams(),
      chats,
    };
  }
}
