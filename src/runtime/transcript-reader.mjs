// Reads real Antigravity conversation transcripts (`transcript.jsonl` / `transcript_full.jsonl`)
// to extract exact model thinking blocks, tool calls, and server-reported token/cache usage
// for the Management WebUI Inspector. Works identically on macOS, Linux, and Windows.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateTokens } from '../memory/tokenizer.mjs';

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
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch {}
  }
  return out;
}

/**
 * Extracts structured thinking steps, tool calls, and real server token metrics
 * for a given 1-based turn index within an Antigravity conversation.
 */
export function extractTurnTranscript(conversationId, turnIndex = 1, { appDataDir = resolveAntigravityAppDataDir() } = {}) {
  const paths = resolveTranscriptPaths(conversationId, appDataDir);
  const compactSteps = readJsonlLines(paths.compact);
  if (compactSteps.length === 0) {
    return { found: false, thinkingSteps: [], toolCalls: [], totals: null, model: '' };
  }

  let fullSteps = null;
  const getFullStep = (idx) => {
    if (fullSteps === null) fullSteps = readJsonlLines(paths.full);
    return fullSteps.find((s) => s.step_index === idx) || null;
  };

  // Partition conversation steps by USER_INPUT boundaries
  const userIndices = [];
  compactSteps.forEach((s, i) => {
    if (s.type === 'USER_INPUT') userIndices.push(i);
  });

  let startIdx = 0;
  let endIdx = compactSteps.length;
  if (userIndices.length > 0) {
    const slot = Math.max(0, Math.min(userIndices.length - 1, Number(turnIndex) - 1));
    startIdx = userIndices[slot];
    endIdx = slot + 1 < userIndices.length ? userIndices[slot + 1] : compactSteps.length;
  }

  const slice = compactSteps.slice(startIdx, endIdx);
  const thinkingSteps = [];
  const toolCalls = [];
  const sentMessages = [];
  let model = '';
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let plannerRounds = 0;
  let assistantText = '';

  for (const step of slice) {
    const needsFull = Array.isArray(step.truncated_fields) && step.truncated_fields.includes('thinking');
    const resolved = needsFull ? (getFullStep(step.step_index) || step) : step;

    if (resolved.type === 'PLANNER_RESPONSE') {
      plannerRounds += 1;
      if (resolved.model) model = String(resolved.model);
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
        for (const tc of resolved.tool_calls) {
          toolCalls.push({
            stepIndex: resolved.step_index,
            name: String(tc.name || ''),
            args: tc.args ?? {},
          });
          if (String(tc.name || '').includes('qq_send')) {
            const rawMsgs = tc.args?.messages ?? tc.args?.Arguments?.messages;
            if (rawMsgs) sentMessages.push(rawMsgs);
          }
        }
      }
    }
  }

  return {
    found: true,
    model,
    thinkingSteps,
    toolCalls,
    sentMessages,
    assistantText,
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
