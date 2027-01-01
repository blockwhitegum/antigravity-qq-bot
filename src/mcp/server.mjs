#!/usr/bin/env node
// Ultra-lean 5-tool MCP Server (`qq-hub`) for Antigravity QQ Bot.
// Keep all five tool schemas under 1,000 estimated tokens combined.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadOrCreateControlToken } from '../config.mjs';
import { canonicalEntityId, CognitiveMemoryEngine } from '../memory/engine.mjs';
import { sharedGroupsForChat as resolveSharedGroups } from '../memory/chat-context.mjs';
import { formatCompactMessageLine } from '../memory/prompt-packer.mjs';
import { estimateTokens } from '../memory/tokenizer.mjs';
import { isChatAllowed, SafeOneBotHttpClient } from '../qq/onebot-http.mjs';
import { discoverSnowLumaConnection } from '../qq/snowluma-discovery.mjs';
import { LeanMcpServer } from './jsonrpc-stdio.mjs';
import { parseStickerSend } from '../qq/sticker-command.mjs';
import { MAX_QQ_FACES } from '../qq/qq-faces.mjs';

export function createQqHubMcpServer({
  config = null,
  memoryEngine = null,
  onebotClient = null,
  controlFetch = globalThis.fetch,
  controlBaseUrl = null,
  controlToken = null,
} = {}) {
  const isPinnedConfig = Boolean(config);
  let currentCfg = config || loadConfig();
  const watchedConfigPath = isPinnedConfig ? '' : String(currentCfg?._meta?.configPath || '');
  let lastMtimeMs = 0;
  if (watchedConfigPath) {
    try {
      lastMtimeMs = fs.statSync(watchedConfigPath, { throwIfNoEntry: false })?.mtimeMs || 0;
    } catch {}
  }

  const memory = memoryEngine || new CognitiveMemoryEngine(currentCfg._meta.dbPath, { budgets: currentCfg.memory.coreBudgets });
  let cachedToken = controlToken ?? loadOrCreateControlToken(currentCfg);
  let directOnebot = onebotClient;

  function getCfg() {
    if (isPinnedConfig || !watchedConfigPath) return currentCfg;
    try {
      const st = fs.statSync(watchedConfigPath, { throwIfNoEntry: false });
      const mtime = st?.mtimeMs || 0;
      if (mtime > 0 && mtime !== lastMtimeMs) {
        const reloaded = loadConfig(watchedConfigPath);
        currentCfg = reloaded;
        lastMtimeMs = mtime;
        if (!controlToken) {
          cachedToken = loadOrCreateControlToken(reloaded);
        }
        if (directOnebot) {
          directOnebot.config = reloaded;
          const fwd = reloaded.onebot?.forward ?? reloaded.snowluma ?? {};
          if (typeof directOnebot.updateEndpoint === 'function') {
            directOnebot.updateEndpoint({
              httpUrl: fwd.httpUrl,
              httpToken: fwd.httpToken,
              wsToken: fwd.wsToken,
            });
          }
        }
      }
    } catch {
      // Keep last known good config if file is mid-write
    }
    return currentCfg;
  }

  async function ensureOneBot() {
    const cfg = getCfg();
    if (directOnebot) {
      directOnebot.config = cfg;
      return directOnebot;
    }
    const discovered = await discoverSnowLumaConnection(cfg.snowluma);
    directOnebot = new SafeOneBotHttpClient({
      config: cfg,
      httpUrl: discovered.httpUrl,
      httpToken: discovered.httpToken,
      knownSecrets: [discovered.httpToken, discovered.wsToken, cachedToken, process.env.ANTIGRAVITY_CSRF_TOKEN].filter(Boolean),
    });
    return directOnebot;
  }

  function sharedGroupsForChat(chatKey) {
    return resolveSharedGroups(memory, getCfg(), chatKey);
  }

  async function tryGatewayRpc(endpoint, body, { timeoutMs = 20_000 } = {}) {
    const cfg = getCfg();
    const ctrlBase = controlBaseUrl ?? `http://${cfg.control.host}:${cfg.control.port}`;
    try {
      const res = await controlFetch(`${ctrlBase}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-qq-control-token': cachedToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        return { reached: true, data: { ok: false, error: errBody?.error || `Gateway HTTP ${res.status}` } };
      }
      const data = await res.json();
      return { reached: true, data };
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return { reached: true, data: { ok: false, error: `Gateway RPC timed out after ${Math.round(timeoutMs / 1000)}s` } };
      }
      // A reset or malformed response can occur after QQ has accepted the
      // message. Only a refused connection proves the gateway did not send.
      const refused = err?.cause?.code === 'ECONNREFUSED' || err?.code === 'ECONNREFUSED' || err?.message === 'ECONNREFUSED';
      if (endpoint === '/api/mcp/send' && !refused) {
        return { reached: true, data: { ok: false, error: 'Delivery unconfirmed. Check history before retrying.' } };
      }
      return { reached: false };
    }
  }

  const server = new LeanMcpServer({
    name: 'qq-hub',
    version: '1.0.0',
    instructions: 'Lean QQ chat & 4-tier cognitive memory hub. Use qq_send to speak in QQ; use memory_recall/memory_mutate for durable memory.',
  });

  // 1. Unified Send Tool (plain text, burst, reply, @mention, poke, CUA shot)
  server.registerTool({
    name: 'qq_send',
    description: `Text [表情:偷笑] (max ${MAX_QQ_FACES}), sticker, shot, poke`,
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        messages: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        reply_to_msg_id: { type: 'string' },
        at_user_id: { type: 'string' },
        poke_user_id: { type: 'string' },
        image_shot: { type: 'string' },
      },
      required: ['chat_key'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const chatKey = String(args.chat_key ?? '').trim();
      if (!chatKey) return { ok: false, error: 'chat_key is required' };
      const sticker = parseStickerSend(args);
      if (sticker?.error) return { ok: false, error: sticker.error };
      const viaGw = await tryGatewayRpc('/api/mcp/send', args, { timeoutMs: args.image_shot || sticker ? 45_000 : 20_000 });
      if (viaGw.reached) return viaGw.data;
      if (sticker || args.image_shot) return { ok: false, error: 'Gateway required for images.' };

      const client = await ensureOneBot();
      if (args.poke_user_id && !args.messages && !args.image_shot) {
        return client.sendPoke(chatKey, args.poke_user_id);
      }
      const res = await client.sendMessages({
        chatKey,
        messages: args.messages,
        replyToMsgId: args.reply_to_msg_id,
        atUserId: args.at_user_id,
      });
      if (res.ok && Array.isArray(res.sentTexts)) {
        res.sentTexts.forEach((txt, idx) => {
          memory.ingestMessage({
            chatKey,
            msgId: res.sentIds?.[idx] ?? null,
            userId: 'self',
            senderName: 'ME',
            isSelf: true,
            replyToMsgId: idx === 0 ? args.reply_to_msg_id ?? null : null,
            content: txt,
          });
        });
      }
      if (args.poke_user_id && res.ok) {
        await client.sendPoke(chatKey, args.poke_user_id).catch(() => {});
      }
      return res;
    },
  });

  // 2. On-Demand Deeper Context Tool (history, members, forward, image, audio, file, url)
  server.registerTool({
    name: 'qq_context',
    description: 'Chat, media, book search.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        action: { type: 'string', enum: ['history', 'members', 'message_detail', 'forward', 'image', 'audio', 'file', 'url', 'book', 'app'] },
        limit: { type: 'integer' },
        before_seq: { type: 'integer' },
        msg_id: { type: 'string' },
        forward_id: { type: 'string' },
        index: { type: 'integer' },
        url: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['chat_key', 'action'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const cfg = getCfg();
      const chatKey = String(args.chat_key ?? '').trim();
      const action = String(args.action ?? '');
      if (!isChatAllowed(cfg, chatKey)) {
        return { ok: false, error: `Refused: ${chatKey} is not allowed by whitelist policy.` };
      }
      if (action === 'app') {
        const rpc = await tryGatewayRpc('/api/mcp/app', { chat_key: chatKey, msg_id: args.msg_id, query: args.query });
        return rpc.data || { ok: false, error: 'Standalone desktop task required.' };
      }
      if (action === 'book') {
        const rpc = await tryGatewayRpc('/api/mcp/book', { chat_key: chatKey, query: args.query, limit: args.limit });
        return rpc.data || { ok: false, error: 'Gateway required for books.' };
      }
      if (action === 'history') {
        const rows = memory.getRecentMessages(chatKey, {
          limit: args.limit ?? 20,
          beforeSeq: args.before_seq ?? null,
        });
        const nowMs = Date.now();
        return {
          ok: true,
          count: rows.length,
          lines: rows.map((m) => formatCompactMessageLine(m, nowMs)),
        };
      }
      if (action === 'message_detail') {
        const msg = typeof memory.resolveMessageAcrossChats === 'function'
          ? memory.resolveMessageAcrossChats(chatKey, args.msg_id, sharedGroupsForChat(chatKey))
          : memory.getMessageByMsgId(chatKey, args.msg_id);
        if (!msg) return { ok: false, error: 'Message not found in archive' };
        // Transport-only fields include local paths and signed media URLs.
        // The image/audio/file actions resolve these inside the gateway.
        const media = Array.isArray(msg.media) ? msg.media.map((item) => ({
          type: item?.type, kind: item?.kind, name: item?.name,
          fileSize: item?.fileSize, duration: item?.duration, text: item?.text,
        })) : null;
        return { ok: true, message: { ...msg, media } };
      }
      if (action === 'members') {
        const cards = memory.listMemberCards(chatKey, args.limit ?? 30);
        return {
          ok: true,
          members: cards.map((c) => ({
            userId: c.userId,
            name: c.displayName,
            msgCount: c.msgCount,
            card: c.cardText || undefined,
          })),
        };
      }
      if (action === 'forward') {
        const client = await ensureOneBot();
        const data = await client.getForwardMessage(chatKey, args.forward_id);
        return { ok: true, forward: data };
      }
      if (action === 'image') {
        const msgId = String(args.msg_id ?? '').trim();
        if (!msgId) return { ok: false, error: 'msg_id is required for action=image' };
        const viaGw = await tryGatewayRpc('/api/mcp/image', {
          chat_key: chatKey,
          msg_id: msgId,
          index: args.index ?? 0,
        });
        if (!viaGw.reached) {
          return { ok: false, error: 'Gateway is not running; cannot fetch QQ image.' };
        }
        const data = viaGw.data || {};
        if (!data.ok || !data.base64) {
          return { ok: false, error: data.error || 'Image unavailable' };
        }
        return {
          _mcpContent: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                chat_key: chatKey,
                msg_id: msgId,
                mimeType: data.mimeType || 'image/jpeg',
                bytes: data.bytes || 0,
                fileName: data.fileName || '',
                ...(data.stickerHint ? { stickerHint: data.stickerHint } : {}),
              }),
            },
            {
              type: 'image',
              data: data.base64,
              mimeType: data.mimeType || 'image/jpeg',
            },
          ],
          isError: false,
        };
      }
      if (action === 'audio') {
        const msgId = String(args.msg_id ?? '').trim();
        if (!msgId) return { ok: false, error: 'msg_id is required for action=audio' };
        const viaGw = await tryGatewayRpc('/api/mcp/audio', {
          chat_key: chatKey,
          msg_id: msgId,
          index: args.index ?? 0,
        }, { timeoutMs: 80_000 });
        if (!viaGw.reached) {
          return { ok: false, error: 'Gateway is not running; cannot read QQ audio.' };
        }
        return viaGw.data;
      }
      if (action === 'file') {
        const msgId = String(args.msg_id ?? '').trim();
        if (!msgId) return { ok: false, error: 'msg_id is required for action=file' };
        const viaGw = await tryGatewayRpc('/api/mcp/file', {
          chat_key: chatKey,
          msg_id: msgId,
          index: args.index ?? 0,
          query: args.query ?? '',
        }, { timeoutMs: 80_000 });
        if (!viaGw.reached) {
          return { ok: false, error: 'Gateway is not running; cannot read QQ file.' };
        }
        return viaGw.data;
      }
      if (action === 'url') {
        const targetUrl = String(args.url ?? '').trim();
        if (!targetUrl) return { ok: false, error: 'url is required for action=url' };
        const viaGw = await tryGatewayRpc('/api/mcp/url', {
          chat_key: chatKey,
          url: targetUrl,
        }, { timeoutMs: 45_000 });
        if (!viaGw.reached) {
          return { ok: false, error: 'Gateway is not running; cannot read URL.' };
        }
        return viaGw.data;
      }
      return { ok: false, error: `Unsupported action: ${action}` };
    },
  });

  // 3. Hybrid Cognitive Memory Recall Tool
  server.registerTool({
    name: 'memory_recall',
    description: 'Facts, traits, logs.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        query: { type: 'string' },
        user_id: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string' } },
        include_raw_messages: { type: 'boolean' },
        include_historical: { type: 'boolean' },
        limit: { type: 'integer' },
      },
      required: ['chat_key', 'query'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const cfg = getCfg();
      const chatKey = String(args.chat_key ?? '').trim();
      if (!isChatAllowed(cfg, chatKey)) {
        return { ok: false, error: `Refused: ${chatKey} is not allowed by whitelist policy.` };
      }
      const res = memory.recall({
        chatKey,
        extraScopes: sharedGroupsForChat(chatKey),
        query: args.query,
        userId: args.user_id ?? null,
        kinds: args.kinds ?? null,
        includeRawMessages: Boolean(args.include_raw_messages),
        includeHistorical: Boolean(args.include_historical),
        limit: args.limit ?? 6,
      });
      return { ok: true, ...res };
    },
  });

  // 4. Hermes + Mem0 + Graphiti Structured Memory & Affinity Mutation Tool
  server.registerTool({
    name: 'memory_mutate',
    description: 'Edit memory/tag sticker.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        action: { type: 'string', enum: ['upsert_fact', 'forget_fact', 'set_core_block', 'set_speaker_card', 'upsert_slang', 'update_affinity', 'tag_sticker'] },
        entity_id: { type: 'string' },
        kind: { type: 'string', enum: ['fact', 'preference', 'event', 'relationship', 'impression', 'episode', 'slang'] },
        content: { type: 'string' },
        salience: { type: 'number' },
        supersede_id: { type: 'string' },
        memory_id: { type: 'string' },
        block_name: { type: 'string', enum: ['group_core', 'working_notes'] },
        mode: { type: 'string', enum: ['replace', 'append'] },
        user_id: { type: 'string' },
        display_name: { type: 'string' },
        term: { type: 'string' },
        meaning: { type: 'string' },
        delta: { type: 'number' },
        mood: { type: 'string' },
        relation_label: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['chat_key', 'action'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const cfg = getCfg();
      const chatKey = String(args.chat_key ?? '').trim();
      const action = String(args.action ?? '');
      if (!isChatAllowed(cfg, chatKey)) {
        return { ok: false, error: `Refused: ${chatKey} is not allowed by whitelist policy.` };
      }
      if (action === 'tag_sticker') {
        const rpc = await tryGatewayRpc('/api/mcp/sticker', { chat_key: chatKey, term: args.term, meaning: args.meaning });
        return rpc.data || { ok: false, error: 'Gateway required for stickers.' };
      }
      if (action === 'upsert_fact') {
        // Optional provenance in the existing content field keeps the tool
        // schema stable. Never persist references to a different chat.
        const text = String(args.content ?? '').trim();
        const entity = canonicalEntityId(args.entity_id || (args.kind !== 'episode' && args.user_id) || chatKey);
        const prefix = text.match(/^(?:\[#\d+\]\s*){1,12}/)?.[0] || '';
        const evidenceSeqs = [...new Set([...prefix.matchAll(/\[#(\d+)\]/g)].map((m) => Number(m[1])))];
        if (evidenceSeqs.length) {
          const source = memory.db.prepare('SELECT user_id, is_self FROM messages WHERE chat_key = ? AND seq = ?');
          const evidence = evidenceSeqs.map((seq) => Number.isSafeInteger(seq) && source.get(chatKey, seq));
          if (evidence.some((row) => !row)) {
            return { ok: false, error: 'Use only supporting [#seq] tags from this chat.' };
          }
          if (args.kind === 'preference' && /^user:\d+$/.test(entity) &&
              !evidence.some((row) => !row.is_self && canonicalEntityId(row.user_id) === entity)) {
            return { ok: false, error: 'A preference needs evidence from that speaker.' };
          }
        }
        return memory.upsertFact({
          scope: chatKey,
          entityId: entity,
          kind: args.kind || 'fact',
          content: text.slice(prefix.length),
          evidenceSeqs,
          salience: args.salience ?? 0.65,
          supersedeId: args.supersede_id || null,
        });
      }
      if (action === 'forget_fact') {
        return memory.forgetFact(chatKey, args.memory_id);
      }
      if (action === 'set_core_block') {
        return memory.setCoreBlock(chatKey, args.block_name || 'working_notes', args.content ?? '', {
          mode: args.mode || 'replace',
          forceTrim: false,
        });
      }
      if (action === 'set_speaker_card') {
        return memory.upsertMemberCard(chatKey, args.user_id ?? args.entity_id, {
          displayName: args.display_name || null,
          cardText: args.content ?? '',
          forceTrim: false,
        });
      }
      if (action === 'upsert_slang') {
        return memory.upsertSlang(chatKey, args.term, args.meaning);
      }
      if (action === 'update_affinity') {
        return memory.updateAffinity({
          userId: args.user_id ?? args.entity_id,
          displayName: args.display_name || null,
          delta: args.delta ?? 0,
          mood: args.mood || null,
          relationLabel: args.relation_label ?? null,
          reason: args.reason || args.content || '',
          source: 'llm',
          maxAbsDelta: 5,
        });
      }
      return { ok: false, error: `Unknown memory_mutate action: ${action}` };
    },
  });

  // 5. Instant Passive-Listening Hint Tool
  server.registerTool({
    name: 'qq_sleep_hint',
    description: 'Set mode, mute, watch list.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        mode: { type: 'string', enum: ['active', 'normal', 'quiet'] },
        mute_minutes: { type: 'number' },
        watch_user_ids: { type: 'array', items: { type: 'string' } },
      },
      required: ['chat_key'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const viaGw = await tryGatewayRpc('/api/mcp/sleep-hint', args);
      if (viaGw.reached) return viaGw.data;
      return { ok: true, chatKey: args.chat_key, applied: false, note: 'Gateway not running; hint noted.' };
    },
  });

  return {
    server,
    memory,
    updateConfig(next) {
      if (isPinnedConfig) currentCfg = next;
    },
    schemaTokensEst: estimateTokens(JSON.stringify(server.listToolsPayload())),
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { server, memory } = createQqHubMcpServer();
  process.on('exit', () => {
    try { memory.close(); } catch {}
  });
  server.startStdio();
}
