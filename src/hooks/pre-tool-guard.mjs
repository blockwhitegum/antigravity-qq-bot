#!/usr/bin/env node
// Antigravity PreToolUse defense-in-depth security hook.
// QQ conversations receive only the tools, scopes and current-turn
// desktop permissions explicitly allowed by policy.
// Normal non-QQ Antigravity conversations are untouched (returns {}).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowsChatTool } from '../qq/chat-scope.mjs';
import { isChatAllowed } from '../qq/onebot-http.mjs';
import { loadConfig } from '../config.mjs';
import { openMemoryDatabaseReadOnly } from '../memory/schema.mjs';
import { taskToolDecision } from '../tasks/session-guard.mjs';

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

const ALLOWED_CUA_MCP_SERVERS = new Set([
  'computer-use_cua',
  'cua',
]);

const ALLOWED_CUA_TOOLS = new Set([
  'cua_status',
  'cua_list_windows',
  'cua_ax_tree',
  'cua_screenshot',
  'cua_act',
  'cua_mouse',
  'cua_keyboard',
  'cua_app',
]);

function extractChatKeyFromInput(lastInput) {
  const protoMatch = /^\[PROTOCOL\]\nchat_key=((?:group|private):\d+)/.exec(lastInput);
  if (protoMatch) return protoMatch[1];
  const deltaMatch = /^\[DELTA chat=((?:group|private):\d+)/.exec(lastInput);
  if (deltaMatch) return deltaMatch[1];
  const consolidation = /^\[SLEEP_TIME_CONSOLIDATION chat_key=((?:group|private):\d+)\]/.exec(lastInput);
  if (consolidation) return consolidation[1];
  return '';
}

function unwrapStringArg(raw) {
  let s = String(raw ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') s = parsed.trim();
    } catch {}
  }
  if (/^file:\/\//i.test(s)) {
    const winTwo = /^file:\/\/([A-Za-z]:[\\/][\s\S]*)$/i.exec(s);
    if (winTwo) {
      try { return decodeURIComponent(winTwo[1]); } catch { return winTwo[1]; }
    }
    try {
      return fileURLToPath(s);
    } catch {
      let fb = s.replace(/^file:\/+/i, '');
      if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(fb)) fb = fb.slice(1);
      else if (process.platform !== 'win32' && !fb.startsWith('/')) fb = `/${fb}`;
      try { return decodeURIComponent(fb); } catch { return fb; }
    }
  }
  return s;
}

const OFFLOADED_STEP_MEDIA_REL_RE = /^\d+\/media_\d+\.(?:jpg|jpeg|png|webp|gif)$/i;
const STAGED_AUDIO_FILE_RE = /^aud_[0-9a-f]{24,64}\.(?:mp3|wav|m4a|aac|ogg|opus|flac)$/i;

/**
 * Permits `read_file` ONLY on Gateway-staged QQ audio inspection files
 * `<dataDir>/media/audio-inspect/aud_<hex>.(mp3|wav|m4a|aac|ogg|opus|flac)`.
 */
export function isSafeStagedAudioRead(payload, { dataDir = '' } = {}) {
  if (!dataDir) return false;
  const args = payload?.toolCall?.args ?? {};
  for (const forbiddenOpt of ['StartLine', 'EndLine', 'ByteOffset', 'DocumentOptions', 'SpreadsheetOptions', 'ImageOptions', 'VideoOptions']) {
    if (args?.[forbiddenOpt] !== undefined && args?.[forbiddenOpt] !== null) {
      return false;
    }
  }

  const targetRaw = unwrapStringArg(args?.Path ?? args?.path);
  if (!targetRaw) return false;
  const resolvedTarget = path.resolve(targetRaw);
  const audioStageRoot = path.resolve(dataDir, 'media', 'audio-inspect');

  const rel = path.relative(audioStageRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const normRel = rel.replace(/\\/g, '/');
  if (!STAGED_AUDIO_FILE_RE.test(normRel)) return false;

  if (fs.existsSync(resolvedTarget)) {
    try {
      const realTarget = fs.realpathSync(resolvedTarget);
      const realRoot = fs.realpathSync(audioStageRoot);
      const realRel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
      if (!STAGED_AUDIO_FILE_RE.test(realRel)) return false;
    } catch {
      return false;
    }
  }

  return true;
}

/**
 * Permits `read_file` ONLY on Antigravity's own offloaded MCP image resource
 * inside THIS conversation's `.system_generated/steps/<stepIdx>/media_<k>.<ext>`.
 * Every other file path on the machine remains 100% hard-blocked.
 */
export function isSafeOffloadedStepMediaRead(payload) {
  const convId = unwrapStringArg(payload?.conversationId);
  if (!convId || !/^[A-Za-z0-9_-]{8,128}$/.test(convId)) return false;

  const args = payload?.toolCall?.args ?? {};
  for (const forbiddenOpt of ['StartLine', 'EndLine', 'ByteOffset', 'DocumentOptions', 'SpreadsheetOptions', 'AudioOptions', 'VideoOptions']) {
    if (args?.[forbiddenOpt] !== undefined && args?.[forbiddenOpt] !== null) {
      return false;
    }
  }

  const targetRaw = unwrapStringArg(args?.Path ?? args?.path);
  if (!targetRaw) return false;
  const resolvedTarget = path.resolve(targetRaw);

  const candidateStepRoots = new Set();
  for (const productDir of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
    candidateStepRoots.add(
      path.resolve(os.homedir(), '.gemini', productDir, 'brain', convId, '.system_generated', 'steps')
    );
  }

  const artRaw = unwrapStringArg(payload?.artifactDirectoryPath);
  if (artRaw) {
    const artDir = path.resolve(artRaw);
    if (path.basename(artDir).toLowerCase() === convId.toLowerCase()) {
      candidateStepRoots.add(path.resolve(artDir, '.system_generated', 'steps'));
    }
  }

  const trRaw = unwrapStringArg(payload?.transcriptPath);
  if (trRaw) {
    const sysGenDir = path.dirname(path.dirname(path.resolve(trRaw)));
    if (
      path.basename(sysGenDir) === '.system_generated' &&
      path.basename(path.dirname(sysGenDir)).toLowerCase() === convId.toLowerCase()
    ) {
      candidateStepRoots.add(path.resolve(sysGenDir, 'steps'));
    }
  }

  for (const stepsRoot of candidateStepRoots) {
    const rel = path.relative(stepsRoot, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const normRel = rel.replace(/\\/g, '/');
    if (!OFFLOADED_STEP_MEDIA_REL_RE.test(normRel)) continue;

    if (fs.existsSync(resolvedTarget)) {
      try {
        const realTarget = fs.realpathSync(resolvedTarget);
        const realRoot = fs.realpathSync(stepsRoot);
        const realRel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
        if (!OFFLOADED_STEP_MEDIA_REL_RE.test(realRel)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  return false;
}

function parseArgs(args) {
  let parsed = args;
  for (let i = 0; i < 2 && typeof parsed === 'string'; i++) {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

function extractBareToolName(toolName, toolArgs) {
  const name = String(toolName ?? '').trim();
  if (name === 'call_mcp_tool') {
    const srv = unwrapStringArg(toolArgs?.ServerName ?? toolArgs?.serverName);
    const t = unwrapStringArg(toolArgs?.ToolName ?? toolArgs?.toolName);
    return { isMcp: true, server: srv, tool: t };
  }
  // Eager plugin MCP tool formats: mcp_<plugin>_<server>_<tool> or mcp__<server>__<tool>
  const eagerPlugin = /^mcp_(qq-agent_qq-hub|qq-hub|computer-use_cua|cua)_(.+)$/.exec(name);
  if (eagerPlugin) {
    return { isMcp: true, server: eagerPlugin[1], tool: eagerPlugin[2] };
  }
  const doubleUnder = /^mcp__(qq-agent_qq-hub|qq-hub|computer-use_cua|cua)__(.+)$/.exec(name);
  if (doubleUnder) {
    return { isMcp: true, server: doubleUnder[1], tool: doubleUnder[2] };
  }
  return { isMcp: false, server: '', tool: name };
}

function isComputerUseAuthorizedForSession({
  looksLikeConsolidator,
  allowComputerUse,
  computerUseAllowOwnerGroupAt,
  ownerQQ,
  effectiveChatKey,
  cuaGrant,
  nowMs = Date.now(),
}) {
  if (looksLikeConsolidator || !allowComputerUse) return false;
  const cleanOwner = String(ownerQQ ?? '').trim();
  if (!cleanOwner || !effectiveChatKey) return false;
  if (effectiveChatKey === `private:${cleanOwner}`) {
    return true;
  }
  if (computerUseAllowOwnerGroupAt && effectiveChatKey.startsWith('group:')) {
    if (
      cuaGrant &&
      String(cuaGrant.chatKey) === effectiveChatKey &&
      String(cuaGrant.grantedBy) === cleanOwner &&
      Number(cuaGrant.expiresAtMs || 0) > nowMs
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure policy evaluator (exported for unit tests).
 */
export function evaluatePreToolUse(
  payload,
  {
    managedInfo = { managed: false },
    config = null,
    allowWebSearch = false,
    allowBrowser = false,
    allowComputerUse = false,
    computerUseAllowOwnerGroupAt = true,
    ownerQQ = '',
    cuaGrant = null,
    taskGrant = null,
    allowedSharedGroups = null,
    dataDir = '',
    nowMs = Date.now(),
  } = {}
) {
  const lastInput = String(payload?.lastUserInput ?? '').trimStart().replace(/^<USER_REQUEST>\s*/, '');
  if (String(managedInfo.chatKey || '').startsWith('task:') || lastInput.startsWith('[QQ_TASK]')) {
    const rawName = String(payload?.toolCall?.name ?? '');
    const args = parseArgs(payload?.toolCall?.args);
    const parsed = extractBareToolName(rawName, args);
    const nested = rawName === 'call_mcp_tool' ? parseArgs(args?.Arguments ?? args?.arguments) : args;
    const decode = obj => obj && Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, unwrapStringArg(v)]));
    return taskToolDecision({
      config, conversationId: payload.conversationId, managedInfo, grant: taskGrant, nowMs,
      rawName, tool: parsed.tool, isHub: parsed.isMcp && ALLOWED_MCP_SERVERS.has(parsed.server),
      args: decode(args), nested: decode(nested),
    });
  }
  if (!managedInfo.managed && lastInput.startsWith('[QQ_TASK_CHECK ')) {
    if (allowWebSearch && lastInput.startsWith('[QQ_TASK_CHECK search]') &&
        payload?.toolCall?.name === 'search_web') return { decision: 'allow' };
    return { decision: 'deny', reason: 'Only the fixed model check is allowed.' };
  }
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

  const effectiveChatKey = String(managedInfo?.chatKey || extractChatKeyFromInput(lastInput) || '').trim()
    .replace(/^consolidate:/, '');
  if (managedInfo.managed && managedInfo.status && managedInfo.status !== 'active') {
    return { decision: 'deny', reason: 'QQ Bot session has ended.' };
  }
  if (config && !isChatAllowed(config, effectiveChatKey)) {
    return { decision: 'deny', reason: 'QQ Bot source chat is no longer allowed.' };
  }
  const canUseCua = isComputerUseAuthorizedForSession({
    looksLikeConsolidator,
    allowComputerUse,
    computerUseAllowOwnerGroupAt,
    ownerQQ,
    effectiveChatKey,
    cuaGrant,
    nowMs,
  });

  const toolCall = payload?.toolCall ?? {};
  const rawName = String(toolCall.name ?? '');
  const args = parseArgs(toolCall.args ?? {});
  if (!args) return { decision: 'deny', reason: 'Malformed tool arguments.' };
  const parsed = extractBareToolName(rawName, args);

  if (parsed.isMcp && ALLOWED_MCP_SERVERS.has(parsed.server)) {
    const allowSet = looksLikeConsolidator ? ALLOWED_CONSOLIDATOR_TOOLS : ALLOWED_QQ_TOOLS;
    if (allowSet.has(parsed.tool)) {
      const nested = rawName === 'call_mcp_tool';
      const actual = nested ? parseArgs(args.Arguments ?? args.arguments ?? {}) : args;
      if (!actual) return { decision: 'deny', reason: 'Malformed MCP arguments.' };
      const target = unwrapStringArg(actual.chat_key ?? args.chat_key);
      if (parsed.tool === 'qq_context' && unwrapStringArg(actual.action) === 'app') {
        return { decision: 'deny', reason: 'Application tools require a standalone task.' };
      }
      if (parsed.tool === 'qq_send' && actual.image_shot && !canUseCua) {
        return { decision: 'deny', reason: 'A desktop screenshot requires an active Owner authorization.' };
      }
      // The MCP schema itself requires chat_key. An omitted argument in a
      // preflight does not authorize any other scope.
      if (!allowsChatTool({
        source: effectiveChatKey, target: target || effectiveChatKey, tool: parsed.tool,
        config, sharedGroups: allowedSharedGroups, consolidating: looksLikeConsolidator, args: actual,
      })) return { decision: 'deny', reason: 'QQ Bot chat access denied for this session.' };
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: looksLikeConsolidator
        ? `Sleep-time consolidator is not allowed to call '${parsed.tool}'.`
        : `QQ Bot tool '${parsed.tool}' is not in the permitted allowlist.`,
    };
  }

  if (parsed.isMcp && ALLOWED_CUA_MCP_SERVERS.has(parsed.server)) {
    if (canUseCua && ALLOWED_CUA_TOOLS.has(parsed.tool)) {
      return { decision: 'allow' };
    }
    return {
      decision: 'deny',
      reason: `QQ Bot Computer Use boundary: '${parsed.tool}' is only permitted in Owner DM or active Owner-@ group turns when allowComputerUse is enabled.`,
    };
  }

  if (!looksLikeConsolidator && allowWebSearch && (rawName === 'search_web' || rawName === 'read_url_content')) {
    return { decision: 'allow' };
  }

  if (!looksLikeConsolidator && rawName === 'invoke_subagent') {
    const subType = unwrapStringArg(args?.TypeName ?? args?.typeName);
    if (allowBrowser && subType === 'browser') {
      return { decision: 'allow' };
    }
    if (canUseCua && subType === 'computer-use') {
      return { decision: 'allow' };
    }
  }

  if (!looksLikeConsolidator && (allowBrowser || canUseCua) && rawName === 'send_message') {
    return { decision: 'allow' };
  }

  if (!looksLikeConsolidator && rawName === 'read_file') {
    if (isSafeOffloadedStepMediaRead(payload) || isSafeStagedAudioRead(payload, { dataDir })) {
      return { decision: 'allow' };
    }
  }

  return {
    decision: 'deny',
    reason: `QQ Bot security boundary: tool '${rawName}' is strictly blocked in QQ chat sessions.`,
  };
}

/**
 * Lightweight zero-DDL read-only SQLite lookup for the PreToolUse hook.
 * Never opens a write lock, never runs CREATE TABLE/INDEX, and short-circuits
 * immediately for non-QQ Antigravity conversations.
 */
export function loadGuardDbStateReadOnly(
  dbPath,
  {
    conversationId = '',
    lastUserInput = '',
    allowGroups = [],
    ownerQQ = '',
    nowMs = Date.now(),
  } = {}
) {
  const empty = { managedInfo: { managed: false }, cuaGrant: null, allowedSharedGroups: null };
  const db = openMemoryDatabaseReadOnly(dbPath);
  if (!db) return empty;
  try {
    let managedInfo = { managed: false };
    const convId = String(conversationId ?? '').trim();
    if (convId) {
      try {
        const row = db
          .prepare(`SELECT id, chat_key, status FROM episodes WHERE conversation_id = ? ORDER BY created_ms DESC LIMIT 1`)
          .get(convId);
        if (row) {
          managedInfo = { managed: true, episodeId: row.id, chatKey: row.chat_key, status: row.status };
        }
      } catch {
        // Ignore missing table on freshly created/empty DB
      }
    }

    if (managedInfo.chatKey?.startsWith('task:')) {
      let taskGrant = null;
      try {
        const grant = db.prepare('SELECT value FROM meta WHERE key=?').get('task:' + convId);
        if (grant) taskGrant = JSON.parse(grant.value);
      } catch {}
      return { ...empty, managedInfo, taskGrant };
    }
    const lastInput = String(lastUserInput ?? '');
    const isConsolidation =
      (managedInfo.managed && String(managedInfo.chatKey || '').startsWith('consolidate:')) ||
      lastInput.startsWith('[SLEEP_TIME_CONSOLIDATION');
    const effChat = String(managedInfo.chatKey || extractChatKeyFromInput(lastInput) || '').trim();

    if (!managedInfo.managed && !effChat && !isConsolidation) {
      return empty;
    }

    let cuaGrant = null;
    if (effChat) {
      try {
        const row = db
          .prepare(`SELECT value FROM meta WHERE key = ? LIMIT 1`)
          .get(`cua_grant:${effChat}`);
        if (row?.value) {
          const parsed = JSON.parse(row.value);
          if (parsed && Number(parsed.expiresAtMs || 0) > nowMs) {
            cuaGrant = parsed;
          }
        }
      } catch {}
    }

    let allowedSharedGroups = null;
    if (effChat.startsWith('private:')) {
      const dmUid = effChat.slice('private:'.length).trim();
      const cleanOwner = String(ownerQQ ?? '').trim();
      const normalizedGroups = [...new Set(
        (allowGroups || [])
          .map((g) => String(g ?? '').trim())
          .filter(Boolean)
          .map((g) => (g.startsWith('group:') ? g : `group:${g}`))
      )];
      if (cleanOwner && dmUid === cleanOwner) {
        allowedSharedGroups = normalizedGroups;
      } else if (dmUid && normalizedGroups.length > 0) {
        const shared = [];
        for (const grpKey of normalizedGroups) {
          let found = false;
          try {
            const mc = db
              .prepare(`SELECT 1 FROM member_cards WHERE chat_key = ? AND user_id IN (?, ?, ?) AND msg_count > 0 LIMIT 1`)
              .get(grpKey, dmUid, 'u' + dmUid, 'user:' + dmUid);
            if (mc) found = true;
          } catch {}
          if (!found) {
            try {
              const msg = db
                .prepare(`SELECT 1 FROM messages WHERE chat_key = ? AND user_id IN (?, ?, ?) AND is_self = 0 LIMIT 1`)
                .get(grpKey, dmUid, 'u' + dmUid, 'user:' + dmUid);
              if (msg) found = true;
            } catch {}
          }
          if (found) shared.push(grpKey);
        }
        allowedSharedGroups = shared;
      } else {
        allowedSharedGroups = [];
      }
    }

    return { managedInfo, cuaGrant, allowedSharedGroups };
  } finally {
    try { db.close(); } catch {}
  }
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
  let allowWebSearch = false;
  let allowBrowser = false;
  let allowComputerUse = false;
  let computerUseAllowOwnerGroupAt = true;
  let ownerQQ = '';
  let cuaGrant = null;
  let taskGrant = null;
  let allowedSharedGroups = null;
  let dataDir = '';
  let cfg = null;
  try {
    cfg = loadConfig();
    allowWebSearch = cfg.runtime?.allowWebSearch === true;
    allowBrowser = cfg.runtime?.allowBrowser === true;
    allowComputerUse = cfg.runtime?.allowComputerUse === true;
    computerUseAllowOwnerGroupAt = cfg.runtime?.computerUseAllowOwnerGroupAt !== false;
    ownerQQ = String(cfg.ownerQQ || '').trim();
    dataDir = String(cfg._meta?.dataDir || '');
    const dbState = loadGuardDbStateReadOnly(cfg._meta.dbPath, {
      conversationId: payload?.conversationId,
      lastUserInput: payload?.lastUserInput,
      allowGroups: (cfg.allow?.groups || []).filter((g) => isChatAllowed(cfg, 'group:' + g)),
      ownerQQ,
    });
    managedInfo = dbState.managedInfo;
    cuaGrant = dbState.cuaGrant;
    taskGrant = dbState.taskGrant;
    allowedSharedGroups = dbState.allowedSharedGroups;
  } catch {
    // Fallback to prompt marker detection in evaluatePreToolUse
  }

  const decision = evaluatePreToolUse(payload, {
    config: cfg,
    managedInfo,
    allowWebSearch,
    allowBrowser,
    allowComputerUse,
    computerUseAllowOwnerGroupAt,
    ownerQQ,
    cuaGrant,
    taskGrant,
    allowedSharedGroups,
    dataDir,
  });
  process.stdout.write(JSON.stringify(decision) + '\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch(() => {
    process.stdout.write('{}\n');
  });
}
