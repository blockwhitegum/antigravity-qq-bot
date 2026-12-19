#!/usr/bin/env node
// Antigravity PreToolUse defense-in-depth security hook.
// Guarantees that NO QQ Bot conversation (responder or sleep-time consolidator)
// can ever execute local shell commands, read/write host files, open browsers,
// or spawn subagents — even if a group member attempts prompt injection.
// Normal non-QQ Antigravity conversations are untouched (returns {}).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { CognitiveMemoryEngine } from '../memory/engine.mjs';

const ALLOWED_QQ_TOOLS = new Set([
  'qq_send',
  'qq_context',
  'memory_recall',
  'memory_mutate',
  'qq_sleep_hint',
]);

const ALLOWED_CONSOLIDATOR_TOOLS = new Set([
  'memory_recall',
  'memory_mutate',
  'qq_context',
]);

const ALLOWED_MCP_SERVERS = new Set([
  'qq-agent_qq-hub',
  'qq-hub',
]);

function extractBareToolName(toolName, toolArgs) {
  const name = String(toolName ?? '').trim();
  if (name === 'call_mcp_tool') {
    const srv = String(toolArgs?.ServerName ?? toolArgs?.serverName ?? '').trim();
    const t = String(toolArgs?.ToolName ?? toolArgs?.toolName ?? '').trim();
    return { isMcp: true, server: srv, tool: t };
  }
  // Eager plugin MCP tool formats: mcp_<plugin>_<server>_<tool> or mcp__<server>__<tool>
  const eagerPlugin = /^mcp_(qq-agent_qq-hub|qq-hub)_(.+)$/.exec(name);
  if (eagerPlugin) {
    return { isMcp: true, server: eagerPlugin[1], tool: eagerPlugin[2] };
  }
  const doubleUnder = /^mcp__(qq-agent_qq-hub|qq-hub)__(.+)$/.exec(name);
  if (doubleUnder) {
    return { isMcp: true, server: doubleUnder[1], tool: doubleUnder[2] };
  }
  return { isMcp: false, server: '', tool: name };
}

/**
 * Pure policy evaluator (exported for unit tests).
 */
export function evaluatePreToolUse(payload, { managedInfo = { managed: false }, allowWebSearch = false } = {}) {
  const lastInput = String(payload?.lastUserInput ?? '');
  const looksLikeConsolidator =
    (managedInfo.managed && String(managedInfo.chatKey || '').startsWith('consolidate:')) ||
    lastInput.startsWith('[SLEEP_TIME_CONSOLIDATION');

  const looksLikeQqSession =
    managedInfo.managed ||
    looksLikeConsolidator ||
    lastInput.startsWith('[PROTOCOL]\nchat_key=') ||
    lastInput.startsWith('[DELTA chat=');

  // Never interfere with the user's normal Antigravity sessions
  if (!looksLikeQqSession) {
    return {};
  }

  const toolCall = payload?.toolCall ?? {};
  const rawName = String(toolCall.name ?? '');
  const args = toolCall.args ?? {};
  const parsed = extractBareToolName(rawName, args);

  if (parsed.isMcp && ALLOWED_MCP_SERVERS.has(parsed.server)) {
    const allowSet = looksLikeConsolidator ? ALLOWED_CONSOLIDATOR_TOOLS : ALLOWED_QQ_TOOLS;
    if (allowSet.has(parsed.tool)) {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: looksLikeConsolidator
        ? `Sleep-time consolidator is not allowed to call '${parsed.tool}'.`
        : `QQ Bot tool '${parsed.tool}' is not in the permitted allowlist.`,
    };
  }

  if (!looksLikeConsolidator && allowWebSearch && rawName === 'search_web') {
    return { decision: 'allow' };
  }

  return {
    decision: 'deny',
    reason: `QQ Bot security boundary: tool '${rawName}' is strictly blocked in QQ chat sessions.`,
  };
}

async function runCli() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk.toString('utf8');
  }
  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let managedInfo = { managed: false };
  try {
    const cfg = loadConfig();
    if (fs.existsSync(cfg._meta.dbPath)) {
      const mem = new CognitiveMemoryEngine(cfg._meta.dbPath, { budgets: cfg.memory.coreBudgets });
      try {
        managedInfo = mem.isManagedConversation(payload?.conversationId);
      } finally {
        mem.close();
      }
    }
  } catch {
    // Fallback to prompt marker detection in evaluatePreToolUse
  }

  const decision = evaluatePreToolUse(payload, { managedInfo, allowWebSearch: false });
  process.stdout.write(JSON.stringify(decision) + '\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch(() => {
    process.stdout.write('{}\n');
  });
}
