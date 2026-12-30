// Optional secondary runtime adapter: OpenAI-compatible HTTP API with native function calling.
// Shares the exact same 4-tier Memory Engine, bounded episode rotation, and 5 lean MCP tools.

import { allowsChatTool } from '../qq/chat-scope.mjs';
import { packChatTurn, resolveChatFrame, sharedGroupsForChat } from '../memory/chat-context.mjs';

export class DirectLlmRuntimeAdapter {
  constructor({ config, memoryEngine, mcpServer, fetchImpl = globalThis.fetch, logger = () => {} }) {
    this.config = config;
    this.memory = memoryEngine;
    this.mcp = mcpServer;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.episodeHistory = new Map();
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

  async _runToolLoop(messages, { model, maxSteps = 5, chatKey, consolidating = false, deadline, outcomes = {} }) {
    const creds = this._apiCredentials();
    const tools = this._openAiTools().filter((t) =>
      !consolidating || ['memory_recall', 'memory_mutate', 'qq_context'].includes(t.function.name)
    );
    const sharedGroups = sharedGroupsForChat(this.memory, this.config, chatKey);
    const remaining = () => {
      const ms = Math.floor(deadline - Date.now());
      if (ms <= 0) throw new Error('Direct LLM turn timed out');
      return ms;
    };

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
        signal: AbortSignal.timeout(Math.min(60_000, remaining())),
      });
      if (!res.ok) {
        throw new Error('Direct LLM HTTP ' + res.status);
      }
      const data = await res.json();
      const choice = data?.choices?.[0]?.message;
      if (!choice) throw new Error('Direct LLM missing response');
      messages.push(choice);

      const calls = choice.tool_calls;
      if (!Array.isArray(calls) || calls.length === 0) {
        return { steps: step + 1, usage: data.usage ?? null, skipped: /^SKIP$/i.test(String(choice.content || '').trim()) };
      }

      for (const tc of calls) {
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(tc.function?.arguments || '{}'); } catch {}
        remaining();
        const tool = tc.function?.name;
        const allowed = allowsChatTool({
          source: chatKey, target: String(parsedArgs?.chat_key ?? '').trim(), tool, config: this.config,
          sharedGroups, consolidating, args: parsedArgs,
        });
        let content = '{"ok":false,"error":"Chat access denied for this session."}';
        if (allowed) {
          const mutating = tool === 'memory_mutate';
          if (mutating) outcomes.pendingMutations = (outcomes.pendingMutations || 0) + 1;
          const result = await this.mcp.callToolDirect(tool, parsedArgs);
          content = result.content?.[0]?.text || '{}';
          let receipt;
          try { receipt = JSON.parse(content); } catch {}
          if (mutating && typeof receipt?.ok === 'boolean') {
            outcomes.pendingMutations--;
            const name = receipt.ok ? 'confirmedMutations' : 'failedMutations';
            outcomes[name] = (outcomes[name] || 0) + 1;
          }
          if (tool === 'qq_send') {
            if (receipt?.partial) throw new Error('SEND_PARTIAL');
            if (receipt?.ok !== true) throw new Error('SEND_FAILED');
          }
        }
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content,
        });
      }
    }
    throw new Error('Direct LLM tool step limit reached');
  }

  async runChatTurn({
    chatKey, botSelfId = '', personaText = '', recentMessages = [], triggerSummary = '', nowMs = Date.now(),
    prioritySeqs = [], incomingSeqs = null,
  }) {
    const startMs = Date.now();
    const { model } = this._apiCredentials();
    const frame = resolveChatFrame(this.memory, this.config, { chatKey, personaText, botSelfId });
    let ep = this.memory.getActiveEpisode(chatKey);
    let cursor = ep && this.memory.getEpisodeCursor(ep);
    if (ep && (!cursor || !this.episodeHistory.has(ep.id) || ep.frozenCoreHash !== frame.coreHash ||
        ep.turnCount >= (Number(this.config.runtime.maxEpisodeTurns) || 6) ||
        nowMs - ep.lastActiveMs > (Number(this.config.runtime.episodeIdleMs) || 270_000))) {
      this.memory.retireEpisode(ep.id, { status: 'archived', nowMs });
      this.episodeHistory.delete(ep.id);
      ep = null;
      cursor = null;
    }

    const prompt = packChatTurn(this.memory, this.config, frame, {
      recentMessages, triggerSummary, nowMs, cursor, prioritySeqs, incomingSeqs,
    });
    const reusedEpisode = Boolean(ep);
    if (!ep) {
      ep = this.memory.createEpisode({
        chatKey, conversationId: 'direct_' + startMs, frozenCoreHash: frame.coreHash,
        promptTokensEst: prompt.tokensEst, nowMs,
      });
      this.episodeHistory.set(ep.id, [
        { role: 'system', content: 'You are a QQ chat participant. Output text is private. Call qq_send to speak.' },
      ]);
    }
    const history = this.episodeHistory.get(ep.id);
    history.push({ role: 'user', content: prompt.text });
    try {
      await this._runToolLoop(history, {
        model, chatKey, deadline: startMs + (Number(this.config.runtime.turnTimeoutMs) || 180_000),
      });
    } catch (err) {
      this.memory.retireEpisode(ep.id, { status: 'archived' });
      this.episodeHistory.delete(ep.id);
      throw err;
    }
    if (reusedEpisode) this.memory.bumpEpisodeTurn(ep.id, { deltaTokensEst: prompt.tokensEst });
    const turnIndex = reusedEpisode ? ep.turnCount + 1 : 1;
    this.memory.saveEpisodeCursor(ep, { seq: prompt.seq, turn: turnIndex, snapshot: prompt.snapshot });
    this.memory.recordTelemetry({
      chatKey, kind: 'reply', episodeId: ep.id, turnIndex, model,
      promptTokensEst: prompt.tokensEst, deltaTokensEst: prompt.tokensEst,
      cachedPrefixTokensEst: reusedEpisode ? ep.promptTokensEst : 0,
      latencyMs: Date.now() - startMs,
    });
    return { ok: true, reusedEpisode, turnIndex, episodeId: ep.id, deltaTokensEst: prompt.tokensEst };
  }

  async runConsolidationTurn({ chatKey, prompt, tokensEst }) {
    const startMs = Date.now();
    const creds = this._apiCredentials();
    const history = [
      { role: 'system', content: 'You are a background memory consolidator. Use memory_mutate only; never call qq_send.' },
      { role: 'user', content: prompt },
    ];
    const outcomes = {};
    let result;
    try {
      result = await this._runToolLoop(history, {
        model: creds.consolidatorModel, maxSteps: 8, chatKey, consolidating: true, deadline: startMs + 90_000, outcomes,
      });
    } catch {
      return { ok: false, ...outcomes };
    }
    this.memory.recordTelemetry({
      chatKey,
      kind: 'consolidate',
      turnIndex: 1,
      model: creds.consolidatorModel,
      promptTokensEst: tokensEst,
      deltaTokensEst: tokensEst,
      latencyMs: Date.now() - startMs,
    });
    const ok = !outcomes.pendingMutations && !outcomes.failedMutations && (result.skipped || outcomes.confirmedMutations > 0);
    return { ok, ...outcomes };
  }
}
