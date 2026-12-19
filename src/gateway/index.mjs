import {
  loadConfig,
  loadOrCreateControlToken,
  loadPersonaText,
  resolveOneBotTransport,
  saveUserConfigPatch,
} from '../config.mjs';
import { CognitiveMemoryEngine } from '../memory/engine.mjs';
import { buildConsolidationPrompt, runHeuristicConsolidation } from '../memory/consolidator.mjs';
import { discoverSnowLumaConnection } from '../qq/snowluma-discovery.mjs';
import { SafeOneBotHttpClient } from '../qq/onebot-http.mjs';
import { OneBotWebSocketClient } from '../qq/onebot-ws.mjs';
import { OneBotReverseWsServer } from '../qq/onebot-reverse-ws.mjs';
import { SocialRouter } from '../qq/social-router.mjs';
import { createQqHubMcpServer } from '../mcp/server.mjs';
import { createRuntimeAdapter } from '../runtime/index.mjs';
import { ControlApiServer } from './control-api.mjs';

export class QqBotGateway {
  constructor({
    config = null,
    memoryEngine = null,
    onebotHttp = null,
    onebotWs = null,
    reverseWsServer = null,
    runtimeAdapter = null,
    logger = (msg) => console.error(`[qq-gateway ${new Date().toISOString()}] ${msg}`),
  } = {}) {
    this.config = config || loadConfig();
    this.logger = logger;
    this.controlToken = loadOrCreateControlToken(this.config);
    this.transportMode = resolveOneBotTransport(this.config);

    this.memory = memoryEngine || new CognitiveMemoryEngine(this.config._meta.dbPath, {
      budgets: this.config.memory.coreBudgets,
    });

    const fwd = this.config.onebot?.forward ?? this.config.snowluma ?? {};
    const rev = this.config.onebot?.reverseWs ?? {};

    this.reverseWs = reverseWsServer || new OneBotReverseWsServer({
      host: rev.host || '127.0.0.1',
      port: Number(rev.port) || 3001,
      path: rev.path || '/onebot/v11/ws',
      accessToken: rev.accessToken || '',
    });

    this.onebotHttp = onebotHttp || new SafeOneBotHttpClient({
      config: this.config,
      httpUrl: fwd.httpUrl || 'http://127.0.0.1:3000',
      httpToken: fwd.httpToken || '',
      knownSecrets: [this.controlToken, rev.accessToken, process.env.ANTIGRAVITY_CSRF_TOKEN].filter(Boolean),
    });

    // Wire bidirectional Reverse WS Action RPC seamlessly into SafeOneBotHttpClient!
    this.onebotHttp.setWsActionCaller(async (action, params, opts) => {
      if (this.reverseWs?.connected) {
        const data = await this.reverseWs.callAction(action, params, opts);
        return { handled: true, data };
      }
      return { handled: false };
    });

    this.onebotWs = onebotWs || new OneBotWebSocketClient({
      wsUrl: fwd.wsUrl || 'ws://127.0.0.1:3001',
      accessToken: fwd.wsToken || '',
    });

    this.mcpBundle = createQqHubMcpServer({
      config: this.config,
      memoryEngine: this.memory,
      onebotClient: this.onebotHttp,
      controlToken: this.controlToken,
    });

    this.runtime = runtimeAdapter || createRuntimeAdapter({
      config: this.config,
      memoryEngine: this.memory,
      mcpServer: this.mcpBundle.server,
      toolSchemaTokensEst: this.mcpBundle.schemaTokensEst,
      logger: this.logger,
    });

    this.router = new SocialRouter({
      config: this.config,
      memoryEngine: this.memory,
      onWake: (chatKey, wakeCtx) => this._handleWake(chatKey, wakeCtx),
    });

    this.controlServer = new ControlApiServer({
      config: this.config,
      token: this.controlToken,
      gateway: this,
    });

    this.selfInfo = { userId: '', nickname: '' };
    this.consolidationTimer = null;
    this.discoveryTimer = null;
    this.consolidatingChats = new Set();
    this.controlEndpoint = null;
    this.reverseWsEndpoint = null;

    this._bindTransportEvents(this.onebotWs, 'forward-ws');
    this._bindTransportEvents(this.reverseWs, 'reverse-ws');
  }

  _bindTransportEvents(emitter, label) {
    if (!emitter) return;
    emitter.on('connected', (info) => {
      if (info?.selfId && !this.selfInfo.userId) this.selfInfo.userId = String(info.selfId);
      this.logger(`OneBot [${label}] connected: ${info?.url || ''}`);
      this.controlServer.publishEvent('onebot_connected', `OneBot [${label}] 已连接`, info);
    });
    emitter.on('disconnected', ({ code, reason }) => {
      this.logger(`OneBot [${label}] disconnected (code=${code} reason=${reason || ''})`);
      this.controlServer.publishEvent('onebot_disconnected', `OneBot [${label}] 断开连接`);
    });
    emitter.on('error_log', (msg) => {
      this.logger(`[${label}] ${msg}`);
    });

    emitter.on('message', (evt) => {
      if (emitter.selfId && !this.selfInfo.userId) {
        this.selfInfo.userId = String(emitter.selfId);
      }
      const ingested = this.memory.ingestMessage({
        chatKey: evt.chatKey,
        msgId: evt.msgId,
        userId: evt.userId,
        senderName: evt.senderName,
        isSelf: evt.isSelf,
        replyToMsgId: evt.replyToMsgId,
        content: evt.content,
        media: evt.media,
        tsMs: evt.tsMs,
      });
      if (ingested.deduplicated) return;

      const decision = this.router.handleIncomingMessage({ ...evt, seq: ingested.seq });
      if (!evt.isSelf) {
        this.controlServer.publishEvent(
          'message_in',
          `[${evt.chatKey}] ${evt.senderName}: ${String(evt.content || '').slice(0, 60)} (${decision.accepted ? '待唤醒:' + decision.reason : '仅入库'})`
        );
      }
    });

    emitter.on('poke', (evt) => {
      this.router.handlePoke(evt);
    });
  }

  applyConfigPatch(patch) {
    const updated = saveUserConfigPatch(this.config, patch);
    this.config = updated;
    this.onebotHttp.config = updated;
    this.router.config = updated;
    this.runtime.config = updated;
    this.controlServer.config = updated;
    return updated;
  }

  async _discoverSnowLuma() {
    if (this.config.onebot?.autoDiscoverSnowLuma === false || this.config.snowluma?.autoDiscover === false) return;
    const slCfg = {
      homeDir: this.config.onebot?.snowlumaHomeDir || this.config.snowluma?.homeDir || '',
      httpUrl: this.config.onebot?.forward?.httpUrl || this.config.snowluma?.httpUrl,
      wsUrl: this.config.onebot?.forward?.wsUrl || this.config.snowluma?.wsUrl,
      httpToken: this.config.onebot?.forward?.httpToken || this.config.snowluma?.httpToken,
      wsToken: this.config.onebot?.forward?.wsToken || this.config.snowluma?.wsToken,
      autoDiscover: true,
    };
    const found = await discoverSnowLumaConnection(slCfg);
    this.onebotHttp.updateEndpoint({
      httpUrl: found.httpUrl,
      httpToken: found.httpToken,
      wsToken: found.wsToken,
    });
    this.onebotWs.updateEndpoint({
      wsUrl: found.wsUrl,
      accessToken: found.wsToken,
    });
    if (found.ok && found.self) {
      this.selfInfo = {
        userId: String(found.self.user_id ?? ''),
        nickname: String(found.self.nickname ?? ''),
      };
      this.onebotWs.selfId = this.selfInfo.userId;
      this.logger(`SnowLuma discovered (${found.source}): QQ ${this.selfInfo.userId} (${this.selfInfo.nickname})`);
    } else {
      this.logger(`SnowLuma forward endpoint unreachable (${found.httpUrl}); waiting...`);
    }
  }

  async _handleWake(chatKey, wakeCtx) {
    const personaText = loadPersonaText(this.config._meta.personaPath);
    const recentMessages = this.memory.getRecentMessages(chatKey, {
      limit: Number(this.config.memory?.workingWindowMessages) || 14,
    });
    const triggerSummary = `Reasons=[${wakeCtx.reasons.join(', ')}] bundled=${wakeCtx.batch.length}`;
    this.controlServer.publishEvent('wake_start', `[${chatKey}] 唤醒模型 (${this.config.runtime.model}) · ${triggerSummary}`);

    try {
      const res = await this.runtime.runChatTurn({
        chatKey,
        botSelfId: this.selfInfo.userId,
        personaText,
        recentMessages,
        triggerSummary,
        nowMs: wakeCtx.wakeMs,
      });
      const summary = `[${chatKey}] 回合完成 (reused=${res.reusedEpisode} turn=#${res.turnIndex || 1} deltaTok=${res.deltaTokensEst ?? res.frameTokensEst ?? 0} cacheTok=${res.cachedPrefixTokensEst ?? 0})`;
      this.logger(summary);
      this.controlServer.publishEvent('turn_done', summary, { traceId: res.traceId });
    } catch (err) {
      this.logger(`Turn failed (${chatKey}): ${err?.message ?? err}`);
      this.controlServer.publishEvent('turn_error', `[${chatKey}] 回合出错: ${err?.message ?? err}`);
    }
  }

  async handleMcpSend(args) {
    const chatKey = String(args.chat_key ?? '').trim();
    if (!chatKey) return { ok: false, error: 'chat_key is required' };

    if (args.poke_user_id && !args.messages) {
      return this.onebotHttp.sendPoke(chatKey, args.poke_user_id);
    }

    const res = await this.onebotHttp.sendMessages({
      chatKey,
      messages: args.messages,
      replyToMsgId: args.reply_to_msg_id,
      atUserId: args.at_user_id,
    });

    if (res.ok && Array.isArray(res.sentTexts)) {
      res.sentTexts.forEach((txt, idx) => {
        this.memory.ingestMessage({
          chatKey,
          msgId: res.sentIds?.[idx] ?? null,
          userId: this.selfInfo.userId || 'self',
          senderName: this.selfInfo.nickname || 'ME',
          isSelf: true,
          replyToMsgId: idx === 0 ? args.reply_to_msg_id ?? null : null,
          content: txt,
        });
      });
      this.router.markBotReplied(chatKey);
      this.controlServer.publishEvent('message_out', `[${chatKey}] 已发送 ${res.sentTexts.length} 条: ${res.sentTexts.join(' | ').slice(0, 80)}`);
    }

    if (args.poke_user_id && res.ok) {
      await this.onebotHttp.sendPoke(chatKey, args.poke_user_id).catch(() => {});
    }
    return res;
  }

  async handleMemoryMutate(args) {
    const res = await this.mcpBundle.server.callToolDirect('memory_mutate', args);
    try { return JSON.parse(res.content?.[0]?.text || '{}'); } catch { return { ok: false }; }
  }

  async triggerConsolidation(explicitChatKey = null, { force = false } = {}) {
    const consCfg = this.config.memory?.consolidation ?? {};
    if (!consCfg.enabled && !force) return { ok: true, skipped: true };

    const targets = explicitChatKey
      ? [{ chatKey: explicitChatKey }]
      : this.memory.listChatsNeedingConsolidation({
          minNewMessages: Number(consCfg.minNewMessages) || 16,
          idleTriggerMs: Number(consCfg.idleTriggerMs) || 480_000,
        });

    const results = [];
    for (const target of targets) {
      const ck = target.chatKey;
      if (this.consolidatingChats.has(ck)) continue;
      this.consolidatingChats.add(ck);
      try {
        const batch = this.memory.getUnconsolidatedMessages(ck, Number(consCfg.maxBatchMessages) || 40);
        if (batch.length === 0) continue;

        if (consCfg.useLlm && typeof this.runtime.runConsolidationTurn === 'function') {
          const speakerIds = [...new Set(batch.filter((m) => !m.isSelf).map((m) => m.userId))];
          const existingFacts = this.memory.listValidFacts(ck, { limit: 20 });
          const groupCore = this.memory.getCoreBlock(ck, 'group_core');
          const speakerCards = this.memory.getActiveSpeakerCards(ck, speakerIds);
          const built = buildConsolidationPrompt({
            chatKey: ck,
            messages: batch,
            existingFacts,
            groupCore,
            speakerCards,
            budgets: this.memory.budgets,
          });
          try {
            const llmRes = await this.runtime.runConsolidationTurn({
              chatKey: ck,
              prompt: built.prompt,
              tokensEst: built.tokensEst,
            });
            if (llmRes.ok) {
              this.memory.markMessagesConsolidated(ck, built.throughSeq);
              results.push({ chatKey: ck, mode: 'llm', processed: batch.length, throughSeq: built.throughSeq });
              this.controlServer.publishEvent('consolidate_done', `[${ck}] 睡眠整理完成 (${batch.length} 条, LLM)`);
              continue;
            }
          } catch (err) {
            this.logger(`LLM consolidation failed for ${ck} (${err?.message ?? err}); falling back to heuristic.`);
          }
        }

        const heur = runHeuristicConsolidation(this.memory, ck, {
          maxBatchMessages: Number(consCfg.maxBatchMessages) || 40,
        });
        results.push({ chatKey: ck, ...heur });
        this.controlServer.publishEvent('consolidate_done', `[${ck}] 睡眠整理完成 (${heur.processed} 条, Heuristic)`);
      } finally {
        this.consolidatingChats.delete(ck);
      }
    }
    return { ok: true, runs: results };
  }

  getStatusSnapshot(chatKey = null) {
    const known = new Set([
      ...this.memory.listKnownChats(),
      ...(this.config.allow?.groups || []).map((g) => `group:${g}`),
      ...(this.config.allow?.private || []).map((p) => `private:${p}`),
    ]);
    return {
      ok: true,
      onebot: {
        transport: this.transportMode,
        reverseWsListening: this.reverseWsEndpoint,
        reverseWsConnected: Boolean(this.reverseWs?.connected),
        forwardWsUrl: this.onebotWs.wsUrl,
        forwardWsConnected: Boolean(this.onebotWs?.connected),
        forwardHttpUrl: this.onebotHttp.httpUrl,
        self: this.selfInfo,
      },
      snowluma: {
        httpUrl: this.onebotHttp.httpUrl,
        wsUrl: this.onebotWs.wsUrl,
        wsConnected: Boolean(this.onebotWs?.connected || this.reverseWs?.connected),
        self: this.selfInfo,
      },
      runtime: {
        mode: this.config.runtime.mode,
        model: this.config.runtime.model,
        consolidatorModel: this.config.runtime.consolidatorModel,
        maxEpisodeTurns: this.config.runtime.maxEpisodeTurns,
        toolSchemaTokensEst: this.mcpBundle.schemaTokensEst,
      },
      knownChats: [...known],
      router: this.router.snapshot(),
      memory: this.memory.getStats(chatKey),
      control: this.controlEndpoint,
    };
  }

  async start({ skipSnowLumaDiscovery = false, startWs = true, startControl = true, startReverseWs = null } = {}) {
    const useReverse = startReverseWs ?? (this.transportMode === 'reverse-ws' || this.transportMode === 'both');
    const useForward = startWs && (this.transportMode === 'forward-ws' || this.transportMode === 'both');

    if (useForward && !skipSnowLumaDiscovery) {
      await this._discoverSnowLuma();
    }
    if (startControl) {
      this.controlEndpoint = await this.controlServer.start();
      this.logger(
        `Management WebUI listening: http://${this.controlEndpoint.host}:${this.controlEndpoint.port}/?token=${this.controlToken}`
      );
    }
    if (useReverse) {
      this.reverseWsEndpoint = await this.reverseWs.start();
      this.logger(
        `OneBot Reverse WS Server listening: ws://${this.reverseWsEndpoint.host}:${this.reverseWsEndpoint.port}${this.reverseWsEndpoint.path}`
      );
    }
    if (useForward) {
      this.onebotWs.start();
    }

    const consInterval = Number(this.config.memory?.consolidation?.checkIntervalMs) || 60_000;
    if (this.config.memory?.consolidation?.enabled) {
      this.consolidationTimer = setInterval(() => {
        this.triggerConsolidation().catch((err) => this.logger(`Consolidation loop error: ${err?.message ?? err}`));
      }, consInterval);
      this.consolidationTimer.unref?.();
    }

    if (useForward && !skipSnowLumaDiscovery) {
      this.discoveryTimer = setInterval(() => {
        if (!this.onebotWs.connected) {
          this._discoverSnowLuma().catch(() => {});
        }
      }, 30_000);
      this.discoveryTimer.unref?.();
    }
  }

  async stop() {
    if (this.consolidationTimer) clearInterval(this.consolidationTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.router.stopAll();
    this.onebotWs.stop();
    await this.reverseWs.stop();
    await this.controlServer.stop();
    this.memory.close();
  }
}
