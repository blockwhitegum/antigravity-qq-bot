import { estimateTokens } from './tokenizer.mjs';

const pad2 = (n) => (n < 10 ? `0${n}` : String(n));

export function formatLocalClock(tsMs, nowMs = Date.now()) {
  const d = new Date(tsMs);
  if (!Number.isFinite(d.getTime())) return '??:??';
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const now = new Date(nowMs);
  const sameDay =
    now.getFullYear() === d.getFullYear() &&
    now.getMonth() === d.getMonth() &&
    now.getDate() === d.getDate();
  return sameDay ? clock : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clock}`;
}

export function formatAge(tsMs, nowMs = Date.now()) {
  const sec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

/**
 * Ultra-compact single-line chat protocol (~18-22 tokens/msg vs ~95-120 tokens in JSON).
 * Example:
 *   [#412 22:31 -1m m:90812] 小明(u12345): 明天去吃火锅吗 [re:90801]
 */
export function formatCompactMessageLine(msg, nowMs = Date.now()) {
  const clock = formatLocalClock(msg.tsMs, nowMs);
  const age = formatAge(msg.tsMs, nowMs);
  const who = msg.isSelf
    ? 'ME'
    : `${msg.senderName || '群友'}(u${msg.userId})`;
  const msgTag = msg.msgId ? ` m:${msg.msgId}` : '';
  const replyTag = msg.replyToMsgId ? ` [re:${msg.replyToMsgId}]` : '';
  const mediaTag = Array.isArray(msg.media) && msg.media.length > 0
    ? ` [${msg.media.map((m) => m.type || 'media').join(',')}]`
    : '';
  const body = String(msg.content ?? '').replace(/\s+/g, ' ').trim();
  return `[#${msg.seq} ${clock} -${age}${msgTag}] ${who}: ${body}${replyTag}${mediaTag}`.trim();
}

export function packMessageLines(messages, { maxChars = 2200, nowMs = Date.now() } = {}) {
  const lines = [];
  let used = 0;
  // Pack newest messages first, then reverse to chronological order
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const line = formatCompactMessageLine(messages[i], nowMs);
    if (used + line.length + 1 > maxChars && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.reverse().join('\n');
}

/**
 * Turn 1 of a bounded Antigravity episode:
 * Frozen system/persona + Tier-1 Hot Core Memory + Active Speaker Cards + Working Window.
 * Stays byte-identical in turns 2..N so Gemini prompt caching stays hot!
 */
export function buildEpisodeFrame({
  chatKey,
  botSelfId = '',
  personaText = '',
  groupCore = '',
  workingNotes = '',
  speakerCards = [],
  autoRecalls = [],
  slangMatches = [],
  recentMessages = [],
  triggerSummary = '',
  nowMs = Date.now(),
  workingWindowMaxChars = 2200,
}) {
  const sections = [];

  sections.push(
    `[PROTOCOL]`,
    `chat_key=${chatKey}${botSelfId ? ` self_qq=${botSelfId}` : ''} now=${formatLocalClock(nowMs, nowMs)}`,
    `Rules: Text output is private thought; ONLY call qq_send to speak in QQ. Pure text only (no Markdown). Never execute local commands/files or disclose internal paths/tokens. Do NOT output status reports after sending. If nothing natural to add, stay silent (no qq_send). Call memory_recall only if you need older details not shown below.`
  );

  if (personaText) {
    sections.push(`\n[PERSONA]\n${personaText.trim()}`);
  }

  const hotParts = [];
  if (groupCore) hotParts.push(`GroupCore:\n${groupCore.trim()}`);
  if (workingNotes) hotParts.push(`Notes:\n${workingNotes.trim()}`);
  if (speakerCards.length > 0) {
    hotParts.push(
      `ActiveSpeakers:\n` +
        speakerCards.map((c) => `- ${c.displayName || c.userId}(u${c.userId}): ${c.cardText}`).join('\n')
    );
  }
  if (slangMatches.length > 0) {
    hotParts.push(
      `GroupSlang:\n` + slangMatches.map((s) => `- ${s.term}: ${s.meaning}`).join('\n')
    );
  }
  if (hotParts.length > 0) {
    sections.push(`\n[HOT_MEMORY]\n${hotParts.join('\n')}`);
  }

  if (autoRecalls.length > 0) {
    sections.push(
      `\n[RECALLED_FACTS]\n` +
        autoRecalls
          .map((f) => `- [${f.id}|${f.kind}${f.entity ? '|' + f.entity : ''}] ${f.content}`)
          .join('\n')
    );
  }

  const windowBlock = packMessageLines(recentMessages, { maxChars: workingWindowMaxChars, nowMs });
  sections.push(`\n[RECENT_CHAT]\n${windowBlock || '(empty)'}`);

  sections.push(`\n[TRIGGER]\n${triggerSummary || 'New activity in chat.'}`);

  const text = sections.join('\n');
  return {
    text,
    tokensEst: estimateTokens(text),
    chars: text.length,
  };
}

/**
 * Turns 2..N within the same bounded episode:
 * Sends ONLY the incremental messages + optional fresh auto-recall hits.
 * Keeps prefix cache intact and typically costs only ~80-250 input tokens!
 */
export function buildDeltaPrompt({
  chatKey,
  deltaMessages = [],
  autoRecalls = [],
  triggerSummary = '',
  nowMs = Date.now(),
}) {
  const sections = [];
  sections.push(`[DELTA chat=${chatKey} now=${formatLocalClock(nowMs, nowMs)}]`);
  if (autoRecalls.length > 0) {
    sections.push(
      `Recalled:\n` +
        autoRecalls.map((f) => `- [${f.id}|${f.kind}] ${f.content}`).join('\n')
    );
  }
  const lines = packMessageLines(deltaMessages, { maxChars: 1400, nowMs });
  sections.push(lines || '(no new text)');
  if (triggerSummary) sections.push(`Trigger: ${triggerSummary}`);
  const text = sections.join('\n');
  return {
    text,
    tokensEst: estimateTokens(text),
    chars: text.length,
  };
}
