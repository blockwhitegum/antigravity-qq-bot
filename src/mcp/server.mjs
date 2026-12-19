#!/usr/bin/env node
// Ultra-lean 5-tool MCP Server (`qq-hub`) for Antigravity QQ Bot.
// Total schema footprint: ~650 tokens (vs ~14,000 tokens for 58 tools in legacy setups).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadOrCreateControlToken } from '../config.mjs';
import { CognitiveMemoryEngine } from '../memory/engine.mjs';
import { formatCompactMessageLine } from '../memory/prompt-packer.mjs';
import { estimateTokens } from '../memory/tokenizer.mjs';
import { SafeOneBotHttpClient } from '../qq/onebot-http.mjs';
import { discoverSnowLumaConnection } from '../qq/snowluma-discovery.mjs';
import { LeanMcpServer } from './jsonrpc-stdio.mjs';

export function createQqHubMcpServer({
  config = null,
  memoryEngine = null,
  onebotClient = null,
  controlFetch = globalThis.fetch,
  controlBaseUrl = null,
  controlToken = null,
} = {}) {
  const cfg = config || loadConfig();
  const memory = memoryEngine || new CognitiveMemoryEngine(cfg._meta.dbPath, { budgets: cfg.memory.coreBudgets });
  const token = controlToken ?? loadOrCreateControlToken(cfg);
  const ctrlBase = controlBaseUrl ?? `http://${cfg.control.host}:${cfg.control.port}`;

  let directOnebot = onebotClient;
  async function ensureOneBot() {
    if (directOnebot) return directOnebot;
    const discovered = await discoverSnowLumaConnection(cfg.snowluma);
    directOnebot = new SafeOneBotHttpClient({
      config: cfg,
      httpUrl: discovered.httpUrl,
      httpToken: discovered.httpToken,
      knownSecrets: [discovered.httpToken, discovered.wsToken, token, process.env.ANTIGRAVITY_CSRF_TOKEN].filter(Boolean),
    });
    return directOnebot;
  }

  async function tryGatewayRpc(endpoint, body) {
    try {
      const res = await controlFetch(`${ctrlBase}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-qq-control-token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        return { reached: true, data: { ok: false, error: errBody?.error || `Gateway HTTP ${res.status}` } };
      }
      const data = await res.json();
      return { reached: true, data };
    } catch {
      return { reached: false };
    }
  }

  const server = new LeanMcpServer({
    name: 'qq-hub',
    version: '1.0.0',
    instructions: 'Lean QQ chat & 4-tier cognitive memory hub. Use qq_send to speak in QQ; use memory_recall/memory_mutate for durable memory.',
  });

  // 1. Unified Send Tool (plain text, burst, reply, @mention, poke)
  server.registerTool({
    name: 'qq_send',
    description: 'Send plain-text bubble(s) or poke to whitelisted QQ chat. No Markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        messages: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 }] },
        reply_to_msg_id: { type: 'string' },
        at_user_id: { type: 'string' },
        poke_user_id: { type: 'string' },
      },
      required: ['chat_key'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const chatKey = String(args.chat_key ?? '').trim();
      if (!chatKey) return { ok: false, error: 'chat_key is required' };
      const viaGw = await tryGatewayRpc('/api/mcp/send', args);
      if (viaGw.reached) return viaGw.data;

      const client = await ensureOneBot();
      if (args.poke_user_id && !args.messages) {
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

  // 2. On-Demand Deeper Context Tool
  server.registerTool({
    name: 'qq_context',
    description: 'Fetch older QQ history, members, message detail, or forward msg on demand.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        action: { type: 'string', enum: ['history', 'members', 'message_detail', 'forward'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        before_seq: { type: 'integer' },
        msg_id: { type: 'string' },
        forward_id: { type: 'string' },
      },
      required: ['chat_key', 'action'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const chatKey = String(args.chat_key ?? '').trim();
      const action = String(args.action ?? '');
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
        const msg = memory.getMessageByMsgId(chatKey, args.msg_id);
        return msg ? { ok: true, message: msg } : { ok: false, error: 'Message not found in archive' };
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
      return { ok: false, error: `Unsupported action: ${action}` };
    },
  });

  // 3. Hybrid Cognitive Memory Recall Tool
  server.registerTool({
    name: 'memory_recall',
    description: 'Hybrid recall of facts, member traits, episodes, or raw QQ logs.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        query: { type: 'string' },
        user_id: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string' } },
        include_raw_messages: { type: 'boolean' },
        include_historical: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 12 },
      },
      required: ['chat_key', 'query'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const res = memory.recall({
        chatKey: args.chat_key,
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

  // 4. Hermes + Mem0 + Graphiti Structured Memory Mutation Tool
  server.registerTool({
    name: 'memory_mutate',
    description: 'Upsert/supersede/forget facts, update capped core blocks, speaker cards, or slang.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        action: { type: 'string', enum: ['upsert_fact', 'forget_fact', 'set_core_block', 'set_speaker_card', 'upsert_slang'] },
        entity_id: { type: 'string' },
        kind: { type: 'string', enum: ['fact', 'preference', 'event', 'relationship', 'impression', 'episode', 'slang'] },
        content: { type: 'string' },
        salience: { type: 'number', minimum: 0.1, maximum: 1.0 },
        supersede_id: { type: 'string' },
        memory_id: { type: 'string' },
        block_name: { type: 'string', enum: ['group_core', 'working_notes'] },
        mode: { type: 'string', enum: ['replace', 'append'] },
        user_id: { type: 'string' },
        display_name: { type: 'string' },
        term: { type: 'string' },
        meaning: { type: 'string' },
      },
      required: ['chat_key', 'action'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const chatKey = String(args.chat_key ?? '').trim();
      const action = String(args.action ?? '');
      if (action === 'upsert_fact') {
        return memory.upsertFact({
          scope: chatKey,
          entityId: args.entity_id || chatKey,
          kind: args.kind || 'fact',
          content: args.content,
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
        return memory.upsertMemberCard(chatKey, args.user_id, {
          displayName: args.display_name || null,
          cardText: args.content ?? '',
          forceTrim: false,
        });
      }
      if (action === 'upsert_slang') {
        return memory.upsertSlang(chatKey, args.term, args.meaning);
      }
      return { ok: false, error: `Unknown memory_mutate action: ${action}` };
    },
  });

  // 5. Instant Passive-Listening Hint Tool (replaces 5-minute LLM polling loops!)
  server.registerTool({
    name: 'qq_sleep_hint',
    description: 'Set passive-listening mode (active/normal/quiet), mute_minutes, or watch_user_ids. Instant.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_key: { type: 'string' },
        mode: { type: 'string', enum: ['active', 'normal', 'quiet'] },
        mute_minutes: { type: 'number', minimum: 0, maximum: 1440 },
        watch_user_ids: { type: 'array', items: { type: 'string' }, maxItems: 20 },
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
