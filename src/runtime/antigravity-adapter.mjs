// Antigravity-native Runtime Adapter using `agentapi` + `ConversationService`.
// Implements bounded episode rotation (reusing 1 conversation for up to N turns
// within an active window so prefix prompt-caching stays hot, then retiring &
// auto-archiving before context can ever bloat!).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildDeltaPrompt, buildEpisodeFrame } from '../memory/prompt-packer.mjs';
import { estimateTokens } from '../memory/tokenizer.mjs';
import { extractTurnTranscript, parsePromptSections } from './transcript-reader.mjs';

const execFileAsync = promisify(execFile);

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function parseConversationId(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const candidate = parsed.conversationId || parsed.conversation_id || parsed.id || parsed.conversation?.id;
    if (candidate) return String(candidate);
  } catch {}
  const m = UUID_RE.exec(text);
  if (m) return m[0];
  const line = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  return line && /^[A-Za-z0-9_-]{8,128}$/.test(line) ? line : null;
}

export function parseRunState(metadataOutput) {
  const text = String(metadataOutput ?? '').trim();
  if (!text) return 'UNKNOWN';
  try {
    const j = JSON.parse(text);
    return String(j?.state?.runState || j?.runState || j?.run_state || 'UNKNOWN');
  } catch {}
  if (/RUN_STATE_IDLE|idle/i.test(text)) return 'RUN_STATE_IDLE';
  if (/RUN_STATE_RUNNING|running/i.test(text)) return 'RUN_STATE_RUNNING';
  if (/RUN_STATE_CANCELLING|cancelling/i.test(text)) return 'RUN_STATE_CANCELLING';
  return 'UNKNOWN';
}

export class AntigravityRuntimeAdapter {
  constructor({
    config,
    memoryEngine,
    toolSchemaTokensEst = 680,
    execImpl = null,
    fetchImpl = globalThis.fetch,
    agentapiBin = process.platform === 'win32' ? 'agentapi.bat' : 'agentapi',
    lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
    csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    pollMs = 900,
    initialGraceMs = 350,
    logger = () => {},
  }) {
    this.config = config;
    this.memory = memoryEngine;
    this.toolSchemaTokensEst = toolSchemaTokensEst;
    this.execImpl = execImpl || ((cmd, args, opts) => execFileAsync(cmd, args, opts));
    this.fetchImpl = fetchImpl;
    this.agentapiBin = agentapiBin;
    this.lsAddress = lsAddress;
    this.csrfToken = csrfToken;
    this.pollMs = pollMs;
    this.initialGraceMs = initialGraceMs;
    this.logger = logger;
    // Tracks highest ingested seq already delivered into each active episode
    this.episodeLastSeq = new Map();
  }

  async _runAgentApi(args, { timeoutMs = 30_000 } = {}) {
    const opts = {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      shell: process.platform === 'win32' && /\.bat$/i.test(this.agentapiBin),
    };
    const { stdout, stderr } = await this.execImpl(this.agentapiBin, args, opts);
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  }

  async _createConversation({ prompt, model, title, profile }) {
    const buildArgs = (useProfile) => {
      const a = ['new-conversation'];
      if (model) a.push(`--model=${model}`);
      if (title) a.push(`--title=${title}`);
      if (useProfile && profile) a.push(`--profile=${profile}`);
      a.push(prompt);
      return a;
    };

    try {
      const res = await this._runAgentApi(buildArgs(Boolean(profile)));
      const convId = parseConversationId(res.stdout) || parseConversationId(res.stderr);
      if (!convId) throw new Error(`Could not parse conversation ID from agentapi output: ${res.stdout.slice(0, 200)}`);
      return { conversationId: convId, usedProfile: Boolean(profile) };
    } catch (err) {
      if (profile && this.config.runtime.fallbackWithoutProfile !== false) {
        this.logger(`agentapi --profile=${profile} failed (${err?.message ?? err}); retrying without --profile (PreToolUse hook still guards tools).`);
        const res = await this._runAgentApi(buildArgs(false));
        const convId = parseConversationId(res.stdout) || parseConversationId(res.stderr);
        if (!convId) throw new Error(`Could not parse conversation ID on fallback: ${res.stdout.slice(0, 200)}`);
        return { conversationId: convId, usedProfile: false };
      }
      throw err;
    }
  }

  async _sendMessage({ conversationId, prompt, model, title }) {
    const args = ['send-message', '--as-user'];
    if (model) args.push(`--model=${model}`);
    if (title) args.push(`--title=${title}`);
    args.push(String(conversationId), prompt);
    await this._runAgentApi(args);
  }

  async waitForIdle(conversationId, { timeoutMs = 90_000, pollMs = this.pollMs } = {}) {
    const start = Date.now();
    // Brief grace delay so the language server transitions from IDLE -> RUNNING
    if (this.initialGraceMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(this.initialGraceMs, pollMs)));
    }
    while (Date.now() - start < timeoutMs) {
      let state = 'UNKNOWN';
      if (this.lsAddress && this.csrfToken) {
        try {
          const res = await this.fetchImpl(
            `http://${this.lsAddress}/product.v1.ConversationService/GetConversation`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'connect-protocol-version': '1',
                'x-antigravity-csrf-token': this.csrfToken,
              },
              body: JSON.stringify({ conversationId: String(conversationId) }),
              signal: AbortSignal.timeout(5000),
            }
          );
          if (res.ok) {
            const j = await res.json();
            state = String(j?.state?.runState || j?.conversation?.state?.runState || 'UNKNOWN');
          }
        } catch {}
      }
      if (state === 'UNKNOWN') {
        try {
          const { stdout } = await this._runAgentApi(['get-conversation-metadata', String(conversationId)], { timeoutMs: 8000 });
          state = parseRunState(stdout);
        } catch {
          return { completed: false, state: 'POLL_ERROR', elapsedMs: Date.now() - start };
        }
      }
      if (state === 'RUN_STATE_IDLE') {
        return { completed: true, state, elapsedMs: Date.now() - start };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return { completed: false, state: 'TIMEOUT', elapsedMs: Date.now() - start };
  }

  async archiveConversation(conversationId) {
    if (!this.config.runtime.archiveRetiredEpisodes) return { archived: false, skipped: true };
    if (!this.lsAddress || !this.csrfToken) return { archived: false, reason: 'no_ls_address' };
    try {
      const res = await this.fetchImpl(
        `http://${this.lsAddress}/product.v1.ConversationService/UpdateConversation`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'connect-protocol-version': '1',
            'x-antigravity-csrf-token': this.csrfToken,
          },
          body: JSON.stringify({
            conversationId: String(conversationId),
            annotations: { archived: true },
          }),
          signal: AbortSignal.timeout(5000),
        }
      );
      return { archived: res.ok, status: res.status };
    } catch (err) {
      return { archived: false, error: err?.message ?? String(err) };
    }
  }

  /**
   * Executes one QQ chat turn using bounded episode rotation:
   * - Turn 1: Fresh conversation with frozen Persona + Tier-1 Hot Memory + Active Speaker Cards + Compact Window.
   * - Turns 2..maxEpisodeTurns: Reuses same conversation sending ONLY delta lines (prefix cache stays hot!).
   * - Beyond maxEpisodeTurns or idle window: Retires + archives old conversation and opens a clean new episode.
   */
  async runChatTurn({
    chatKey,
    botSelfId = '',
    personaText = '',
    recentMessages = [],
    triggerSummary = '',
    nowMs = Date.now(),
  }) {
    const startMs = Date.now();
    const activeSpeakerIds = [...new Set(recentMessages.filter((m) => !m.isSelf).map((m) => m.userId))];
    const coreHash = this.memory.getCoreSnapshotHash(chatKey, activeSpeakerIds) + ':' + estimateTokens(personaText);
    const activeEp = this.memory.getActiveEpisode(chatKey);

    const maxTurns = Number(this.config.runtime.maxEpisodeTurns) || 6;
    const idleMs = Number(this.config.runtime.episodeIdleMs) || 720_000;
    const model = this.config.runtime.model || 'gemini-helium-high';
    const latestSeq = recentMessages.length > 0 ? recentMessages[recentMessages.length - 1].seq : 0;

    let reuseEpisode = null;
    if (activeEp) {
      const expired = nowMs - activeEp.lastActiveMs > idleMs;
      const turnCapHit = activeEp.turnCount >= maxTurns;
      const coreChanged = activeEp.frozenCoreHash !== coreHash;
      const hasDeliveredSeq = this.episodeLastSeq.has(activeEp.id);
      if (!expired && !turnCapHit && !coreChanged && hasDeliveredSeq) {
        reuseEpisode = activeEp;
      } else {
        this.memory.retireEpisode(activeEp.id, { status: 'archived', nowMs });
        this.episodeLastSeq.delete(activeEp.id);
        await this.archiveConversation(activeEp.conversationId);
      }
    }

    const autoRecalls = this.memory.autoRecallForWindow(chatKey, recentMessages, { nowMs });

    // Branch A: Cache-hot incremental delta turn inside active bounded episode
    if (reuseEpisode) {
      const prevSeq = this.episodeLastSeq.get(reuseEpisode.id) || 0;
      const deltaMessages = recentMessages.filter((m) => m.seq > prevSeq);
      const delta = buildDeltaPrompt({
        chatKey,
        deltaMessages: deltaMessages.length > 0 ? deltaMessages : recentMessages.slice(-2),
        autoRecalls,
        triggerSummary,
        nowMs,
      });

      await this._sendMessage({
        conversationId: reuseEpisode.conversationId,
        prompt: delta.text,
        model,
      });
      const waitRes = await this.waitForIdle(reuseEpisode.conversationId, {
        timeoutMs: Number(this.config.runtime.turnTimeoutMs) || 90_000,
      });

      this.memory.bumpEpisodeTurn(reuseEpisode.id, { deltaTokensEst: delta.tokensEst, nowMs: Date.now() });
      this.episodeLastSeq.set(reuseEpisode.id, latestSeq);

      const cachedPrefix = reuseEpisode.promptTokensEst + this.toolSchemaTokensEst;
      const turnIdx = reuseEpisode.turnCount + 1;
      const latencyMs = Date.now() - startMs;
      const transcript = extractTurnTranscript(reuseEpisode.conversationId, turnIdx);
      const effectivePromptTok = transcript.found && transcript.totals?.inputTokens
        ? transcript.totals.inputTokens
        : cachedPrefix + delta.tokensEst;
      const effectiveCacheTok = transcript.found && transcript.totals
        ? transcript.totals.cacheReadTokens
        : cachedPrefix;

      const traceId = this.memory.saveTurnTrace({
        chatKey,
        episodeId: reuseEpisode.id,
        conversationId: reuseEpisode.conversationId,
        kind: 'reply',
        turnIndex: turnIdx,
        reusedEpisode: true,
        model: transcript.model || model,
        triggerSummary,
        promptSent: delta.text,
        promptSections: parsePromptSections(delta.text),
        thinking: transcript.thinkingSteps,
        toolCalls: transcript.toolCalls,
        sentMessages: transcript.sentMessages,
        actualInputTokens: transcript.found ? transcript.totals?.inputTokens : null,
        actualCacheReadTokens: transcript.found ? transcript.totals?.cacheReadTokens : null,
        actualOutputTokens: transcript.found ? transcript.totals?.outputTokens : null,
        estPromptTokens: cachedPrefix + delta.tokensEst,
        estCachedTokens: cachedPrefix,
        latencyMs,
        tsMs: Date.now(),
      });

      this.memory.recordTelemetry({
        chatKey,
        kind: 'reply',
        episodeId: reuseEpisode.id,
        turnIndex: turnIdx,
        model: transcript.model || model,
        promptTokensEst: effectivePromptTok,
        deltaTokensEst: delta.tokensEst,
        cachedPrefixTokensEst: effectiveCacheTok,
        toolSchemaTokensEst: this.toolSchemaTokensEst,
        latencyMs,
        tsMs: Date.now(),
      });

      return {
        ok: true,
        traceId,
        reusedEpisode: true,
        episodeId: reuseEpisode.id,
        conversationId: reuseEpisode.conversationId,
        turnIndex: turnIdx,
        deltaTokensEst: delta.tokensEst,
        cachedPrefixTokensEst: effectiveCacheTok,
        transcriptFound: transcript.found,
        waitRes,
      };
    }

    // Branch B: Fresh episode with frozen Tier-1 core memory & selective speaker cards
    const groupCore = this.memory.getCoreBlock(chatKey, 'group_core').content;
    const workingNotes = this.memory.getCoreBlock(chatKey, 'working_notes').content;
    const speakerCards = this.memory.getActiveSpeakerCards(chatKey, activeSpeakerIds);
    const windowText = recentMessages.map((m) => m.content).join(' ');
    const slangMatches = this.memory.matchSlangInText(chatKey, windowText, 4);

    const frame = buildEpisodeFrame({
      chatKey,
      botSelfId,
      personaText,
      groupCore,
      workingNotes,
      speakerCards,
      autoRecalls,
      slangMatches,
      recentMessages,
      triggerSummary,
      nowMs,
      workingWindowMaxChars: this.config.memory?.workingWindowMaxChars || 2200,
    });

    const created = await this._createConversation({
      prompt: frame.text,
      model,
      title: `QQ ${chatKey}`,
      profile: this.config.runtime.responderProfile || 'qq-responder',
    });

    const ep = this.memory.createEpisode({
      chatKey,
      conversationId: created.conversationId,
      frozenCoreHash: coreHash,
      promptTokensEst: frame.tokensEst,
      nowMs,
    });
    this.episodeLastSeq.set(ep.id, latestSeq);

    const waitRes = await this.waitForIdle(created.conversationId, {
      timeoutMs: Number(this.config.runtime.turnTimeoutMs) || 120_000,
    });

    const latencyMs = Date.now() - startMs;
    const transcript = extractTurnTranscript(created.conversationId, 1);
    const estTotal = frame.tokensEst + this.toolSchemaTokensEst;
    const effectivePromptTok = transcript.found && transcript.totals?.inputTokens
      ? transcript.totals.inputTokens
      : estTotal;
    const effectiveCacheTok = transcript.found && transcript.totals
      ? transcript.totals.cacheReadTokens
      : 0;

    const traceId = this.memory.saveTurnTrace({
      chatKey,
      episodeId: ep.id,
      conversationId: created.conversationId,
      kind: 'reply',
      turnIndex: 1,
      reusedEpisode: false,
      model: transcript.model || model,
      triggerSummary,
      promptSent: frame.text,
      promptSections: parsePromptSections(frame.text),
      thinking: transcript.thinkingSteps,
      toolCalls: transcript.toolCalls,
      sentMessages: transcript.sentMessages,
      actualInputTokens: transcript.found ? transcript.totals?.inputTokens : null,
      actualCacheReadTokens: transcript.found ? transcript.totals?.cacheReadTokens : null,
      actualOutputTokens: transcript.found ? transcript.totals?.outputTokens : null,
      estPromptTokens: estTotal,
      estCachedTokens: 0,
      latencyMs,
      tsMs: Date.now(),
    });

    this.memory.recordTelemetry({
      chatKey,
      kind: 'reply',
      episodeId: ep.id,
      turnIndex: 1,
      model: transcript.model || model,
      promptTokensEst: effectivePromptTok,
      deltaTokensEst: frame.tokensEst,
      cachedPrefixTokensEst: effectiveCacheTok,
      toolSchemaTokensEst: this.toolSchemaTokensEst,
      latencyMs,
      tsMs: Date.now(),
    });

    return {
      ok: true,
      traceId,
      reusedEpisode: false,
      episodeId: ep.id,
      conversationId: created.conversationId,
      turnIndex: 1,
      frameTokensEst: frame.tokensEst,
      usedProfile: created.usedProfile,
      transcriptFound: transcript.found,
      waitRes,
    };
  }

  /**
   * Runs one-shot Sleep-Time Memory Consolidation on the cheapest model tier (`flash_lite`),
   * then immediately archives the consolidation conversation.
   */
  async runConsolidationTurn({ chatKey, prompt, tokensEst }) {
    const startMs = Date.now();
    const model = this.config.runtime.consolidatorModel || 'gemini-helium-medium';
    const created = await this._createConversation({
      prompt,
      model,
      title: `QQ Memory Consolidate (${chatKey})`,
      profile: this.config.runtime.consolidatorProfile || 'qq-consolidator',
    });
    const ep = this.memory.createEpisode({
      chatKey: `consolidate:${chatKey}`,
      conversationId: created.conversationId,
      frozenCoreHash: 'consolidate',
      promptTokensEst: tokensEst,
    });
    const waitRes = await this.waitForIdle(created.conversationId, {
      timeoutMs: 90_000,
      pollMs: this.pollMs,
    });
    const latencyMs = Date.now() - startMs;
    const transcript = extractTurnTranscript(created.conversationId, 1);
    this.memory.retireEpisode(ep.id, { status: 'archived' });
    await this.archiveConversation(created.conversationId);

    this.memory.saveTurnTrace({
      chatKey,
      episodeId: ep.id,
      conversationId: created.conversationId,
      kind: 'consolidate',
      turnIndex: 1,
      reusedEpisode: false,
      model: transcript.model || model,
      triggerSummary: 'Sleep-Time Memory Consolidation',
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

    return { ok: waitRes.completed, conversationId: created.conversationId, waitRes };
  }
}
