// Reads real Antigravity conversation transcripts (`transcript.jsonl` / `transcript_full.jsonl`)
// to extract exact model thinking blocks, tool calls, and server-reported token/cache usage
// for the Management WebUI Inspector. Works identically on macOS, Linux, and Windows.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateTokens } from '../memory/tokenizer.mjs';

const SUBAGENT_CREATED_RE = /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;

export function resolveAntigravityAppDataDir() {
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) return path.resolve(process.env.ANTIGRAVITY_APP_DATA_DIR);
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

export function resolveTranscriptPaths(conversationId, appDataDir = resolveAntigravityAppDataDir()) {
  const logsDir = path.join(appDataDir, 'brain', String(conversationId), '.system_generated', 'logs');
  return {
    compact: path.join(logsDir, 'transcript.jsonl'),
    full: path.join(logsDir, 'transcript_full.jsonl'),
  };
}

function readJsonlLines(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch {}
  }
  return out;
}

function isTurnStartStep(step) {
  if (!step) return false;
  if (step.type === 'USER_INPUT') return true;
  if (
    step.type === 'SYSTEM_MESSAGE' &&
    typeof step.content === 'string' &&
    step.content.includes('[DELTA chat=')
  ) {
    return true;
  }
  return false;
}

export function sliceTurnSteps(compactSteps, turnIndex = null) {
  const turnIndices = [];
  compactSteps.forEach((s, i) => {
    if (isTurnStartStep(s)) turnIndices.push(i);
  });

  let startIdx = 0;
  let endIdx = compactSteps.length;
  const requested = Number(turnIndex);
  // Antigravity can report IDLE before it appends the next USER_INPUT.
  // Never attribute the preceding turn's tools, tokens or replies to this turn.
  if (requested > turnIndices.length && (turnIndices.length || requested > 1)) return [];
  if (turnIndices.length > 0) {
    const slot = Number.isInteger(requested) && requested >= 1 ? requested - 1 : turnIndices.length - 1;
    startIdx = turnIndices[slot];
    endIdx = slot + 1 < turnIndices.length ? turnIndices[slot + 1] : compactSteps.length;
  }

  return compactSteps.slice(startIdx, endIdx);
}

// Compact logs store each argument as JSON text. Decode one layer only.
function decodeArgument(value) {
  if (typeof value !== 'string' || !/^\s*["[{]/.test(value)) return value;
  try { return JSON.parse(value); } catch { return value; }
}

// DONE describes the tool invocation. Empty replies and explicit search
// failures are not evidence for a web answer. Inspect the envelope only,
// without matching "error" in quoted articles or search terms.
function hasWebResult(content) {
  const body = String(content ?? '').replace(/^(?:(?:Created|Completed) At:[^\r\n]*\r?\n)*/i, '').trim();
  if (!body || /^(?:error(?:\s|:|$)|failed to (?:perform|search)|(?:web )?search (?:failed|unavailable)|no (?:search )?results(?:\s|[.!]|$)|tool (?:execution )?(?:failed|denied)|搜索失败|未找到搜索结果)/i.test(body)) return false;
  if (body.startsWith('{') || body.startsWith('[')) {
    try {
      const obj = JSON.parse(body);
      if (Array.isArray(obj)) return obj.length > 0;
      if (obj.error || obj.ok === false || obj.success === false || Object.keys(obj).length === 0) return false;
      if (Array.isArray(obj.results)) return obj.results.length > 0;
    } catch {} // A citation or prose can also begin with a bracket.
  }
  return true;
}

export function decodeToolCall(tc, following) {
  const source = decodeArgument(tc.args) || {};
  const nested = tc.name === 'call_mcp_tool';
  const name = String(nested ? decodeArgument(source.ToolName) : tc.name || '');
  const raw = nested ? decodeArgument(source.Arguments) : source;
  const args = Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, decodeArgument(v)]));
  const step = following?.type === 'GENERIC' ? following : null;
  let receipt = null;
  for (const line of String(step?.content || '').split(/\r?\n/)) {
    if (!/^\s*\{/.test(line)) continue;
    try {
      const obj = JSON.parse(line);
      if (typeof obj?.ok === 'boolean') { receipt = obj; break; }
    } catch {}
  }
  const failed = ['ERROR', 'INVALID'].includes(step?.status) || receipt?.ok === false ||
    (name === 'search_web' && step?.status === 'DONE' && !hasWebResult(step.content));
  const status = failed ? 'ERROR' : step?.status || 'PENDING';
  return { name, args, status, receipt };
}

/**
 * Inspects whether the target turn in `transcript.jsonl` spawned any async subagents
 * and whether all of them have delivered their `SYSTEM_MESSAGE` wakeup AND the parent
 * has finished its post-wakeup `PLANNER_RESPONSE`.
 */
export function inspectTurnSubagentState(
  conversationId,
  turnIndex = null,
  { appDataDir = resolveAntigravityAppDataDir() } = {}
) {
  const empty = {
    transcriptPresent: false,
    turnStarted: false,
    hasPlanner: false,
    terminalError: false,
    hasSubagents: false,
    spawnedIds: [],
    pendingSubagentIds: [],
    awaitingSpawnFlush: false,
    awaitingPostWakePlanner: false,
    allSettled: true,
  };
  const paths = resolveTranscriptPaths(conversationId, appDataDir);
  const compactSteps = readJsonlLines(paths.compact);
  if (compactSteps.length === 0) return empty;

  empty.transcriptPresent = true;
  const slice = sliceTurnSteps(compactSteps, turnIndex);
  if (slice.length === 0) return empty;
  empty.turnStarted = true;
  empty.hasPlanner = slice.some((s) => s.type === 'PLANNER_RESPONSE');
  empty.terminalError = slice.at(-1)?.type === 'ERROR_MESSAGE';

  const spawnedMap = new Map();
  for (let idx = 0; idx < slice.length; idx += 1) {
    const step = slice[idx];
    const pos = typeof step.step_index === 'number' ? step.step_index : idx;
    if (step.type === 'GENERIC' && step.status === 'DONE' && typeof step.content === 'string') {
      SUBAGENT_CREATED_RE.lastIndex = 0;
      let m;
      while ((m = SUBAGENT_CREATED_RE.exec(step.content)) !== null) {
        const subId = m[1].toLowerCase();
        if (!spawnedMap.has(subId)) {
          spawnedMap.set(subId, pos);
        }
      }
    }
  }

  const lastStep = slice[slice.length - 1];
  const awaitingSpawnFlush = Boolean(
    lastStep?.type === 'PLANNER_RESPONSE' &&
      Array.isArray(lastStep.tool_calls) &&
      lastStep.tool_calls.some((tc) => tc?.name === 'invoke_subagent')
  );

  // Zero-overhead fast path when no subagents were invoked in this turn
  if (spawnedMap.size === 0 && !awaitingSpawnFlush) {
    return empty;
  }

  const pendingSubagentIds = [];
  let maxWakeupPos = -1;
  for (const [subId, spawnPos] of spawnedMap.entries()) {
    let matchedWakePos = -1;
    for (let idx = 0; idx < slice.length; idx += 1) {
      const step = slice[idx];
      const pos = typeof step.step_index === 'number' ? step.step_index : idx;
      if (
        pos > spawnPos &&
        step.type === 'SYSTEM_MESSAGE' &&
        String(step.content || '').toLowerCase().includes(subId)
      ) {
        matchedWakePos = Math.max(matchedWakePos, pos);
      }
    }
    if (matchedWakePos < 0) {
      pendingSubagentIds.push(subId);
    } else {
      maxWakeupPos = Math.max(maxWakeupPos, matchedWakePos);
    }
  }

  let awaitingPostWakePlanner = false;
  if (pendingSubagentIds.length === 0 && !awaitingSpawnFlush) {
    const hasPostWakePlanner = slice.some((step, idx) => {
      const pos = typeof step.step_index === 'number' ? step.step_index : idx;
      return pos > maxWakeupPos && step.type === 'PLANNER_RESPONSE';
    });
    if (!hasPostWakePlanner || lastStep?.type === 'SYSTEM_MESSAGE') {
      awaitingPostWakePlanner = true;
    }
  }

  const allSettled = pendingSubagentIds.length === 0 && !awaitingSpawnFlush && !awaitingPostWakePlanner;
  return {
    ...empty,
    hasSubagents: true,
    spawnedIds: [...spawnedMap.keys()],
    pendingSubagentIds,
    awaitingSpawnFlush,
    awaitingPostWakePlanner,
    allSettled,
  };
}

function summarizeSubagentTranscript(subagentId, appDataDir) {
  const subPaths = resolveTranscriptPaths(subagentId, appDataDir);
  const subSteps = readJsonlLines(subPaths.compact);
  if (subSteps.length === 0) return null;

  let model = '';
  const toolsSet = new Set();
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;

  for (const s of subSteps) {
    if (s.type !== 'PLANNER_RESPONSE') continue;
    if (s.model) model = String(s.model);
    inputTokens += Number(s.input_tokens || 0);
    cacheReadTokens += Number(s.cache_read_tokens || 0);
    outputTokens += Number(s.output_tokens || 0);
    if (Array.isArray(s.tool_calls)) {
      for (const tc of s.tool_calls) {
        if (tc?.name) toolsSet.add(String(tc.name));
      }
    }
  }

  return {
    subagentId,
    model,
    tools: [...toolsSet],
    inputTokens,
    cacheReadTokens,
    outputTokens,
  };
}

/**
 * Extracts structured thinking steps, tool calls, and real server token metrics
 * for a given 1-based turn index within an Antigravity conversation.
 */
export function extractTurnTranscript(conversationId, turnIndex = 1, { appDataDir = resolveAntigravityAppDataDir() } = {}) {
  const paths = resolveTranscriptPaths(conversationId, appDataDir);
  const compactSteps = readJsonlLines(paths.compact);
  const slice = sliceTurnSteps(compactSteps, turnIndex);
  if (slice.length === 0) {
    return { found: false, thinkingSteps: [], toolCalls: [], sentMessages: [], confirmedMessages: [], totals: null, model: '' };
  }

  let fullSteps = null;
  const getFullStep = (idx) => {
    if (fullSteps === null) fullSteps = new Map(readJsonlLines(paths.full).map((s) => [s.step_index, s]));
    return fullSteps.get(idx) || null;
  };

  const thinkingSteps = [];
  const toolCalls = [];
  const sentMessages = [];
  const confirmedMessages = [];
  const spawnedSubagents = [];
  const seenSubagentIds = new Set();
  let model = '';
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let plannerRounds = 0;
  let assistantText = '';
  let finalText = '';
  const models = new Set();
  let failedTools = 0;
  let confirmedSends = 0;
  let failedSends = 0;
  let partialSends = 0;
  let pendingSends = 0;
  let pendingMutations = 0;
  let confirmedMutations = 0;
  let failedMutations = 0;

  for (let idx = 0; idx < slice.length; idx += 1) {
    const step = slice[idx];
    const clippedReply = step.type === 'PLANNER_RESPONSE' && step.truncated_fields?.includes('content');
    const needsFull = clippedReply || (Array.isArray(step.truncated_fields) && step.truncated_fields.includes('thinking'));
    const resolved = needsFull ? (getFullStep(step.step_index) || step) : step;

    if (resolved.type === 'GENERIC' && resolved.status === 'DONE' && typeof resolved.content === 'string') {
      SUBAGENT_CREATED_RE.lastIndex = 0;
      let m;
      while ((m = SUBAGENT_CREATED_RE.exec(resolved.content)) !== null) {
        const subId = m[1].toLowerCase();
        if (!seenSubagentIds.has(subId)) {
          seenSubagentIds.add(subId);
          spawnedSubagents.push({
            subId,
            stepIndex: typeof resolved.step_index === 'number' ? resolved.step_index : idx,
          });
        }
      }
    }

    if (resolved.type === 'PLANNER_RESPONSE') {
      plannerRounds += 1;
      if (resolved.model) {
        model = String(resolved.model);
        models.add(model);
      }
      // An interim "I'll look that up" or an incomplete tool round must
      // never become the reply of a standalone task.
      finalText = idx === slice.length - 1 && resolved.status === 'DONE' &&
        !resolved.tool_calls?.length && !(clippedReply && resolved === step) &&
        typeof resolved.content === 'string' ? resolved.content.trim() : '';
      const inTok = Number(resolved.input_tokens || 0);
      const cacheTok = Number(resolved.cache_read_tokens || 0);
      const outTok = Number(resolved.output_tokens || 0);
      inputTokens += inTok;
      cacheReadTokens += cacheTok;
      outputTokens += outTok;

      if (resolved.thinking) {
        thinkingSteps.push({
          stepIndex: resolved.step_index,
          createdAt: resolved.created_at || '',
          model: resolved.model || model,
          thinking: String(resolved.thinking),
          inputTokens: inTok,
          cacheReadTokens: cacheTok,
          outputTokens: outTok,
        });
      }

      if (resolved.content && typeof resolved.content === 'string') {
        assistantText = resolved.content;
      }

      if (Array.isArray(resolved.tool_calls)) {
        for (const [offset, tc] of resolved.tool_calls.entries()) {
          const following = slice[idx + offset + 1];
          const { name: tool, args, status, receipt } = decodeToolCall(tc, following);
          const isSend = /(?:^|_)qq_send$/.test(tool);
          const isMutation = /(?:^|_)memory_mutate$/.test(tool);
          toolCalls.push({
            stepIndex: resolved.step_index,
            name: String(tc.name || ''),
            args: tc.name === 'call_mcp_tool' ? { ToolName: tool, Arguments: args } : args,
            status: receipt?.partial && status === 'DONE' ? 'PARTIAL' : status,
          });
          if (status === 'ERROR') {
            failedTools += 1;
            if (isSend) failedSends += 1;
            if (isMutation) failedMutations += 1;
            continue;
          }
          const confirmed = status === 'DONE' && receipt?.ok === true;
          if (confirmed) {
            if (isSend) confirmedSends += 1;
            if (isMutation) confirmedMutations += 1;
          } else {
            if (isSend) pendingSends += 1;
            if (isMutation) pendingMutations += 1;
          }
          if (isSend) {
            if (confirmed && receipt.partial) partialSends += 1;
            const texts = receipt?.sentTexts;
            const msg = Array.isArray(texts) ? texts : receipt?.partial ? null : args.messages;
            const shot = receipt?.sentImage === false ? null : args.image_shot;
            const payload = shot ? (msg ? { messages: msg, image_shot: shot } : '[image_shot:' + shot + ']') : msg;
            if (payload) {
              sentMessages.push(payload);
              if (confirmed) confirmedMessages.push(payload);
            }
          }
        }
      }
    }
  }

  for (const { subId, stepIndex } of spawnedSubagents) {
    const summary = summarizeSubagentTranscript(subId, appDataDir);
    if (summary) {
      toolCalls.push({
        stepIndex,
        name: 'subagent_summary',
        args: summary,
      });
    }
  }

  return {
    found: true,
    model,
    thinkingSteps,
    toolCalls,
    sentMessages,
    confirmedMessages,
    partialSends,
    pendingSends,
    pendingMutations,
    failedTools,
    failedSends,
    confirmedSends,
    failedMutations,
    confirmedMutations,
    terminalError: slice.at(-1)?.type === 'ERROR_MESSAGE',
    assistantText,
    finalText,
    models: [...models],
    totals: {
      inputTokens,
      cacheReadTokens,
      outputTokens,
      plannerRounds,
    },
  };
}

/**
 * Splits a packed prompt frame or delta into labeled sections with per-section token counts
 * so the WebUI can visualize exact prompt composition & token efficiency.
 */
export function parsePromptSections(promptText) {
  const raw = String(promptText ?? '');
  if (!raw) return [];
  const headerRe = /^\[([A-Z0-9_]+)(?:[^\]]*)\]/gm;
  const matches = [...raw.matchAll(headerRe)];
  if (matches.length === 0) {
    return [{ name: 'RAW_PROMPT', chars: raw.length, tokensEst: estimateTokens(raw), content: raw }];
  }

  const sections = [];
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const start = m.index;
    const end = i + 1 < matches.length ? matches[i + 1].index : raw.length;
    const body = raw.slice(start, end).trim();
    sections.push({
      name: m[1],
      chars: body.length,
      tokensEst: estimateTokens(body),
      content: body,
    });
  }
  return sections;
}
