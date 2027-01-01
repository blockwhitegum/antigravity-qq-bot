// Antigravity-native Runtime Adapter using `agentapi` + `ConversationService`.
// Implements bounded episode rotation (reusing 1 conversation for up to N turns
// within an active window so prefix prompt-caching stays hot, then retiring &
// auto-archiving before context can ever bloat!).

import { resolveChatFrame, packChatTurn } from '../memory/chat-context.mjs';
import { extractTurnTranscript, parsePromptSections } from './transcript-reader.mjs';
import { AntigravityClient, withDeadline } from './antigravity-client.mjs';

export { parseConversationId, parseRunState } from './antigravity-client.mjs';

export class AntigravityRuntimeAdapter extends AntigravityClient {
  constructor({ memoryEngine, toolSchemaTokensEst = 680, ...opts }) {
    super(opts);
    this.memory = memoryEngine;
    this.toolSchemaTokensEst = toolSchemaTokensEst;
  }

  async probeReadiness() {
    const row = this.memory.db.prepare(
      "SELECT conversation_id FROM episodes WHERE status = 'active' AND chat_key NOT LIKE 'consolidate:%' ORDER BY last_active_ms DESC LIMIT 1"
    ).get();
    if (!row) return { state: 'NO_EPISODE', ok: null };
    const state = await withDeadline(this._queryRunState(row.conversation_id, Date.now() + 2500), 2500)
      .catch(() => 'POLL_ERROR');
    return { state, ok: state.startsWith('RUN_STATE_') };
  }

  _retire(episode) {
    this.memory.retireEpisode(episode.id, { status: 'archived' });
    // Archival is bookkeeping. A slow language server should not hold up
    // the next user message or the release of a desktop grant.
    return this.archiveConversation(episode.conversationId).catch(() => {});
  }

  async runChatTurn({
    chatKey, botSelfId = '', personaText = '', recentMessages = [], triggerSummary = '',
    onSubagentWait = null, appDataDir, nowMs = Date.now(), prioritySeqs = [], incomingSeqs = null,
  }) {
    const startMs = Date.now();
    const model = this.config.runtime.model || 'gemini-helium-high';
    const deadline = startMs + (Number(this.config.runtime.turnTimeoutMs) || 180_000);
    const frame = resolveChatFrame(this.memory, this.config, { chatKey, personaText, botSelfId });
    const context = { recentMessages, triggerSummary, nowMs, prioritySeqs, incomingSeqs };
    let ep = this.memory.getActiveEpisode(chatKey);
    let cursor = ep && this.memory.getEpisodeCursor(ep);
    if (ep && (!cursor || ep.frozenCoreHash !== frame.coreHash ||
        ep.turnCount >= (Number(this.config.runtime.maxEpisodeTurns) || 6) ||
        nowMs - ep.lastActiveMs > (Number(this.config.runtime.episodeIdleMs) || 270_000))) {
      this._retire(ep);
      ep = null;
      cursor = null;
    }

    let prompt;
    let usedProfile;
    if (ep) {
      prompt = packChatTurn(this.memory, this.config, frame, { ...context, cursor });
      // Crash during delivery? On restart rotate instead of guessing what
      // reached the remote model or silently skipping back-to-back messages.
      this.memory.clearEpisodeCursor(chatKey);
      try {
        await this._sendMessage({ conversationId: ep.conversationId, prompt: prompt.text, model, deadline });
      } catch (error) {
        this._retire(ep);
        // A timeout is ambiguous. A second conversation could double-send.
        if (!error.conversationGone) throw error;
        this.logger('[WARN] Episode unavailable, rotating to a new conversation.');
        ep = null;
        cursor = null;
      }
    }
    if (!ep) {
      prompt = packChatTurn(this.memory, this.config, frame, context);
      const created = await this._createConversation({
        prompt: prompt.text, model, title: 'QQ ' + chatKey, deadline,
        profile: this.config.runtime.responderProfile || 'qq-responder',
      });
      usedProfile = created.usedProfile;
      ep = this.memory.createEpisode({
        chatKey, conversationId: created.conversationId, frozenCoreHash: frame.coreHash,
        promptTokensEst: prompt.tokensEst, nowMs,
      });
    }

    const reusedEpisode = Boolean(cursor);
    const turnIndex = reusedEpisode ? ep.turnCount + 1 : 1;
    const conversationId = ep.conversationId;
    let waitRes;
    let transcript;
    try {
      waitRes = await this.waitForIdle(conversationId, {
        timeoutMs: Math.max(0, deadline - Date.now()), turnIndex, onSubagentWait, appDataDir,
      });
      transcript = extractTurnTranscript(conversationId, turnIndex, { appDataDir });
    } catch (err) {
      this._retire(ep);
      throw err;
    }

    let failure = '';
    if (!waitRes.completed || waitRes.state === 'SUBAGENT_IDLE_NO_WAKE') failure = waitRes.state;
    else if (transcript.terminalError) failure = 'MODEL_ERROR';
    else if (transcript.partialSends) failure = 'SEND_PARTIAL';
    else if (transcript.pendingSends) failure = 'SEND_UNCONFIRMED';
    else if (transcript.failedSends && !transcript.confirmedSends) failure = 'SEND_FAILED';
    if (failure) {
      this._retire(ep);
    } else {
      if (reusedEpisode) this.memory.bumpEpisodeTurn(ep.id, { deltaTokensEst: prompt.tokensEst });
      this.memory.saveEpisodeCursor(ep, { seq: prompt.seq, turn: turnIndex, snapshot: prompt.snapshot });
    }

    const latencyMs = Date.now() - startMs;
    const estPromptTokens = prompt.tokensEst + (reusedEpisode ? 0 : this.toolSchemaTokensEst);
    const estCachedTokens = reusedEpisode ? ep.promptTokensEst + this.toolSchemaTokensEst : 0;
    const cachedPrefixTokensEst = transcript.totals?.cacheReadTokens ?? estCachedTokens;
    const record = {
      chatKey, kind: 'reply', episodeId: ep.id, turnIndex, model: transcript.model || model,
      latencyMs, tsMs: Date.now(),
    };
    const traceId = this.memory.saveTurnTrace({
      ...record, conversationId, reusedEpisode,
      triggerSummary: failure ? triggerSummary + ' [FAILED ' + failure + ']' : triggerSummary,
      promptSent: prompt.text, promptSections: parsePromptSections(prompt.text),
      thinking: transcript.thinkingSteps, toolCalls: transcript.toolCalls,
      sentMessages: transcript.confirmedMessages || [],
      actualInputTokens: transcript.totals?.inputTokens ?? null,
      actualCacheReadTokens: transcript.totals?.cacheReadTokens ?? null,
      actualOutputTokens: transcript.totals?.outputTokens ?? null,
      estPromptTokens, estCachedTokens,
    });
    this.memory.recordTelemetry({
      ...record, promptTokensEst: transcript.totals?.inputTokens ?? estPromptTokens,
      deltaTokensEst: prompt.tokensEst, cachedPrefixTokensEst, toolSchemaTokensEst: this.toolSchemaTokensEst,
    });
    return {
      ok: !failure, ...(failure ? { error: failure } : {}), traceId, reusedEpisode, episodeId: ep.id,
      conversationId, turnIndex, cachedPrefixTokensEst, waitRes,
      ...(reusedEpisode ? { deltaTokensEst: prompt.tokensEst } : { frameTokensEst: prompt.tokensEst, usedProfile }),
      sentCount: transcript.confirmedSends || 0, toolCallCount: transcript.toolCalls.length,
      transcriptFound: transcript.found,
    };
  }

  async runConsolidationTurn({ chatKey, prompt, tokensEst, appDataDir }) {
    const startMs = Date.now();
    const deadline = startMs + 90_000;
    const model = this.config.runtime.consolidatorModel || 'gemini-helium-medium';
    const created = await this._createConversation({
      prompt,
      model,
      title: `QQ Memory Consolidate (${chatKey})`,
      deadline,
      profile: this.config.runtime.consolidatorProfile || 'qq-consolidator',
    });
    const ep = this.memory.createEpisode({
      chatKey: `consolidate:${chatKey}`,
      conversationId: created.conversationId,
      frozenCoreHash: 'consolidate',
      promptTokensEst: tokensEst,
    });
    let waitRes;
    let transcript;
    try {
      waitRes = await this.waitForIdle(created.conversationId, {
        timeoutMs: Math.max(0, deadline - Date.now()), turnIndex: 1, appDataDir,
      });
      transcript = extractTurnTranscript(created.conversationId, 1, { appDataDir });
    } finally {
      const archive = this._retire(ep);
      // Successful background runs normally finish bookkeeping before
      // returning. Never block an already overdue run or the chat path.
      const remaining = Math.min(300, deadline - Date.now());
      if (waitRes?.completed && remaining > 0) await withDeadline(archive, remaining).catch(() => {});
    }
    const latencyMs = Date.now() - startMs;
    const ok = waitRes.completed && waitRes.state === 'RUN_STATE_IDLE' && !transcript.terminalError &&
      !transcript.pendingMutations && !transcript.failedMutations &&
      ((!transcript.found && this._hasCustomExec) || transcript.confirmedMutations > 0 ||
        /^SKIP$/i.test(transcript.assistantText?.trim() || ''));

    this.memory.saveTurnTrace({
      chatKey,
      episodeId: ep.id,
      conversationId: created.conversationId,
      kind: 'consolidate',
      turnIndex: 1,
      reusedEpisode: false,
      model: transcript.model || model,
      triggerSummary: ok ? 'Sleep-Time Memory Consolidation' : 'Consolidation incomplete (' + waitRes.state + ')',
      promptSent: prompt,
      promptSections: parsePromptSections(prompt),
      thinking: transcript.thinkingSteps,
      toolCalls: transcript.toolCalls,
      sentMessages: [],
      actualInputTokens: transcript.found ? transcript.totals?.inputTokens : null,
      actualCacheReadTokens: transcript.found ? transcript.totals?.cacheReadTokens : null,
      actualOutputTokens: transcript.found ? transcript.totals?.outputTokens : null,
      estPromptTokens: tokensEst + this.toolSchemaTokensEst,
      estCachedTokens: 0,
      latencyMs,
      tsMs: Date.now(),
    });

    this.memory.recordTelemetry({
      chatKey,
      kind: 'consolidate',
      episodeId: ep.id,
      turnIndex: 1,
      model: transcript.model || model,
      promptTokensEst: transcript.found && transcript.totals?.inputTokens ? transcript.totals.inputTokens : tokensEst + this.toolSchemaTokensEst,
      deltaTokensEst: tokensEst,
      cachedPrefixTokensEst: transcript.found && transcript.totals ? transcript.totals.cacheReadTokens : 0,
      toolSchemaTokensEst: this.toolSchemaTokensEst,
      latencyMs,
      tsMs: Date.now(),
    });

    return {
      ok, confirmedMutations: transcript.confirmedMutations || 0, pendingMutations: transcript.pendingMutations || 0,
      conversationId: created.conversationId, usedProfile: created.usedProfile, waitRes,
    };
  }
}
