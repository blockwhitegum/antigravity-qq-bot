// Optional secondary runtime adapter: OpenAI-compatible HTTP API with native function calling.
// Shares the exact same 4-tier Memory Engine, bounded episode rotation, and 5 lean MCP tools.

import { normalizeSpeakerId } from '../memory/engine.mjs';
import { buildDeltaPrompt, buildEpisodeFrame } from '../memory/prompt-packer.mjs';
import { estimateTokens } from '../memory/tokenizer.mjs';

export class DirectLlmRuntimeAdapter {
  constructor({ config, memoryEngine, mcpServer, fetchImpl = globalThis.fetch, logger = () => {} }) {
    this.config = config;
    this.memory = memoryEngine;
    this.mcp = mcpServer;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.episodeHistory = new Map();
    this.episodeLastSeq = new Map();
    this.episodeSpeakerSnapshots = new Map();
  }

  _apiCredentials() {
    const llm = this.config.runtime.directLlm ?? {};
    const baseUrl = String(llm.baseUrl || '').replace(/\/+$/, '');
    const apiKey = llm.apiKeyEnv ? String(process.env[llm.apiKeyEnv] || '') : '';
    if (!baseUrl) throw new Error('directLlm.baseUrl is not configured.');
    return {
      baseUrl,
      apiKey,
      model: llm.model || 'gpt-4o-mini',
      consolidatorModel: llm.consolidatorModel || llm.model || 'gpt-4o-mini',
      maxTokens: Number(llm.maxTokens) || 1024,
    };
  }

  _openAiTools() {
    return this.mcp.listToolsPayload().map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }

  async _runToolLoop(messages, { model, maxSteps = 5 }) {
    const creds = this._apiCredentials();
    const tools = this._openAiTools();

    for (let step = 0; step < maxSteps; step += 1) {
      const res = await this.fetchImpl(`${creds.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(creds.apiKey ? { authorization: `Bearer ${creds.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: model || creds.model,
          messages,
          tools,
          tool_choice: 'auto',
          max_tokens: creds.maxTokens,
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`Direct LLM HTTP ${res.status}: ${txt.slice(0, 300)}`);
      }
      const data = await res.json();
      const choice = data?.choices?.[0]?.message;
      if (!choice) break;
      messages.push(choice);

      const calls = choice.tool_calls;
      if (!Array.isArray(calls) || calls.length === 0) {
        return { steps: step + 1, usage: data.usage ?? null };
      }

      for (const tc of calls) {
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(tc.function?.arguments || '{}'); } catch {}
        const result = await this.mcp.callToolDirect(tc.function?.name, parsedArgs);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: result.content?.[0]?.text || '{}',
        });
      }
    }
    return { steps: maxSteps, usage: null };
  }

  async runChatTurn({ chatKey, botSelfId = '', personaText = '', recentMessages = [], triggerSummary = '', nowMs = Date.now() }) {
    const startMs = Date.now();
    const creds = this._apiCredentials();
    const activeSpeakerIds = [
      ...new Set(recentMessages.filter((m) => !m.isSelf).map((m) => normalizeSpeakerId(m.userId)).filter(Boolean)),
    ];
    const coreHash = this.memory.getCoreSnapshotHash(chatKey, [], { includeSpeakerCards: false }) + ':' + estimateTokens(personaText);
    const activeEp = this.memory.getActiveEpisode(chatKey);
    const maxTurns = Number(this.config.runtime.maxEpisodeTurns) || 6;
    const idleMs = Number(this.config.runtime.episodeIdleMs) || 270_000;
    const latestSeq = recentMessages.length > 0 ? recentMessages[recentMessages.length - 1].seq : 0;

    let reuse = null;
    if (activeEp && this.episodeHistory.has(activeEp.id)) {
      const valid = nowMs - activeEp.lastActiveMs <= idleMs && activeEp.turnCount < maxTurns && activeEp.frozenCoreHash === coreHash;
      if (valid) reuse = activeEp;
      else {
        this.memory.retireEpisode(activeEp.id, { status: 'archived', nowMs });
        this.episodeHistory.delete(activeEp.id);
        this.episodeLastSeq.delete(activeEp.id);
        this.episodeSpeakerSnapshots.delete(activeEp.id);
      }
    }

    const dmTargetId = chatKey.startsWith('private:') ? chatKey.slice('private:'.length) : '';
    const sharedGroups = dmTargetId && typeof this.memory.resolveSharedGroupsForUser === 'function'
      ? this.memory.resolveSharedGroupsForUser(dmTargetId, this.config.allow?.groups || [], { ownerQQ: this.config.ownerQQ })
      : [];
    const autoRecalls = this.memory.autoRecallForWindow(chatKey, recentMessages, { extraScopes: sharedGroups, nowMs });

    if (reuse) {
      const prevSeq = this.episodeLastSeq.get(reuse.id) || 0;
      const deltaMessages = recentMessages.filter((m) => m.seq > prevSeq);
      const effectiveDeltaMsgs = deltaMessages.length > 0 ? deltaMessages : recentMessages.slice(-2);
      let snap = this.episodeSpeakerSnapshots.get(reuse.id);
      if (!snap) {
        snap = new Map();
        this.episodeSpeakerSnapshots.set(reuse.id, snap);
      }
      const deltaSpeakerIds = [
        ...new Set(effectiveDeltaMsgs.filter((m) => !m.isSelf).map((m) => normalizeSpeakerId(m.userId)).filter(Boolean)),
      ];
      const deltaSpeakerCards = this.memory.getActiveSpeakerCards(chatKey, deltaSpeakerIds)
        .filter((c) => {
          const uid = String(c.userId);
          return !snap.has(uid) || snap.get(uid) !== String(c.cardText || '');
        });
      const delta = buildDeltaPrompt({
        chatKey,
        deltaMessages: effectiveDeltaMsgs,
        autoRecalls,
        speakerCards: deltaSpeakerCards,
        triggerSummary,
        nowMs,
      });
      const history = this.episodeHistory.get(reuse.id);
      history.push({ role: 'user', content: delta.text });
      await this._runToolLoop(history, { model: creds.model });
      for (const c of deltaSpeakerCards) {
        snap.set(String(c.userId), String(c.cardText || ''));
      }
      this.memory.bumpEpisodeTurn(reuse.id, { deltaTokensEst: delta.tokensEst, nowMs: Date.now() });
      this.episodeLastSeq.set(reuse.id, latestSeq);
      this.memory.recordTelemetry({
        chatKey,
        kind: 'reply',
        episodeId: reuse.id,
        turnIndex: reuse.turnCount + 1,
        model: creds.model,
        promptTokensEst: delta.tokensEst,
        deltaTokensEst: delta.tokensEst,
        cachedPrefixTokensEst: reuse.promptTokensEst,
        latencyMs: Date.now() - startMs,
      });
      return { ok: true, reusedEpisode: true, episodeId: reuse.id };
    }

    const sharedGroupCores = chatKey.startsWith('private:')
      ? sharedGroups.slice(0, 2).map((grpKey) => ({
          chatKey: grpKey,
          content: String(this.memory.getCoreBlock(grpKey, 'group_core').content || '').trim(),
        })).filter((g) => g.content)
      : [];
    const sharedGroupFiles = chatKey.startsWith('private:') && sharedGroups.length > 0 && typeof this.memory.getRecentMediaIndex === 'function'
      ? this.memory.getRecentMediaIndex(sharedGroups, { types: ['file'], limit: 5 })
      : [];
    const ownerId = String(this.config.ownerQQ || '').trim();
    const denyPrivate = this.config.deny?.private || [];
    const denyUsers = this.config.deny?.users || [];
    const allowedDmUsers = [
      ...new Set([
        ...(this.config.allow?.private || []),
        ...(ownerId && !denyPrivate.includes(ownerId) ? [ownerId] : []),
      ]),
    ].filter((u) => !denyUsers.includes(u));
    const recentParticipantIds = !chatKey.startsWith('private:') && typeof this.memory.getRecentParticipantIds === 'function'
      ? this.memory.getRecentParticipantIds(chatKey, { windowMs: 30 * 60_000, limit: 8, nowMs })
      : [];
    const speakerLookupIds = [...new Set([...activeSpeakerIds, ...recentParticipantIds])];
    const speakerCards = this.memory.getActiveSpeakerCards(chatKey, speakerLookupIds);
    const frame = buildEpisodeFrame({
      chatKey,
      botSelfId,
      personaText,
      groupCore: this.memory.getCoreBlock(chatKey, 'group_core').content,
      sharedGroups,
      sharedGroupCores,
      sharedGroupFiles,
      workingNotes: this.memory.getCoreBlock(chatKey, 'working_notes').content,
      speakerCards,
      allowedDmUsers,
      autoRecalls,
      slangMatches: this.memory.matchSlangInText(
        chatKey.startsWith('private:') && sharedGroups.length > 0 ? [chatKey, ...sharedGroups] : chatKey,
        recentMessages.map((m) => m.content).join(' '),
        4
      ),
      recentMessages,
      triggerSummary,
      nowMs,
    });

    const history = [
      { role: 'system', content: 'You are a QQ chat participant. Output text is private thought; call qq_send to speak.' },
      { role: 'user', content: frame.text },
    ];
    const ep = this.memory.createEpisode({
      chatKey,
      conversationId: `direct_${Date.now()}`,
      frozenCoreHash: coreHash,
      promptTokensEst: frame.tokensEst,
      nowMs,
    });
    this.episodeHistory.set(ep.id, history);
    this.episodeLastSeq.set(ep.id, latestSeq);
    this.episodeSpeakerSnapshots.set(
      ep.id,
      new Map(speakerCards.map((c) => [String(c.userId), String(c.cardText || '')]))
    );

    await this._runToolLoop(history, { model: creds.model });
    this.memory.recordTelemetry({
      chatKey,
      kind: 'reply',
      episodeId: ep.id,
      turnIndex: 1,
      model: creds.model,
      promptTokensEst: frame.tokensEst,
      deltaTokensEst: frame.tokensEst,
      cachedPrefixTokensEst: 0,
      latencyMs: Date.now() - startMs,
    });
    return { ok: true, reusedEpisode: false, episodeId: ep.id };
  }

  async runConsolidationTurn({ chatKey, prompt, tokensEst }) {
    const startMs = Date.now();
    const creds = this._apiCredentials();
    const history = [
      { role: 'system', content: 'You are a background memory consolidator. Use memory_mutate only; never call qq_send.' },
      { role: 'user', content: prompt },
    ];
    await this._runToolLoop(history, { model: creds.consolidatorModel, maxSteps: 8 });
    this.memory.recordTelemetry({
      chatKey,
      kind: 'consolidate',
      turnIndex: 1,
      model: creds.consolidatorModel,
      promptTokensEst: tokensEst,
      deltaTokensEst: tokensEst,
      latencyMs: Date.now() - startMs,
    });
    return { ok: true };
  }
}
