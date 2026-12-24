import { formatCompactMessageLine } from './prompt-packer.mjs';
import { estimateTokens } from './tokenizer.mjs';

// Lightweight self-disclosure / preference patterns for zero-token heuristic fallback
const SELF_FACT_PATTERNS = [
  { re: /(?:我(?:最)?喜欢|我爱吃|我超爱|我挺喜欢)([^，。！？!?；;\n]{2,28})/, kind: 'preference', label: '喜欢' },
  { re: /(?:我(?:最)?讨厌|我不喜欢|我不吃|我受不了)([^，。！？!?；;\n]{2,28})/, kind: 'preference', label: '不喜欢' },
  { re: /(?:我(?:最近)?在学|我改学|我换成|我转去用)([^，。！？!?；;\n]{2,28})/, kind: 'fact', label: '在学/改用' },
  { re: /(?:我(?:最近)?在忙|我在赶|我在做)([^，。！？!?；;\n]{2,28})/, kind: 'event', label: '近况' },
];

/**
 * Builds the single-shot Sleep-Time Consolidation prompt for `qq-consolidator` (flash_lite).
 * Runs OUTSIDE the live chat path so memory maintenance never bloats user conversations.
 */
export function buildConsolidationPrompt({
  chatKey,
  messages,
  existingFacts = [],
  groupCore,
  speakerCards = [],
  budgets,
  nowMs = Date.now(),
}) {
  const transcript = messages.map((m) => formatCompactMessageLine(m, nowMs)).join('\n');
  const existingBlock = existingFacts.length > 0
    ? existingFacts
        .slice(0, 20)
        .map((f) => `- [${f.id}|${f.kind}|${f.entityId}] ${f.content}`)
        .join('\n')
    : '(none)';

  const cardsBlock = speakerCards.length > 0
    ? speakerCards
        .map((c) => `- u${c.userId} (${c.displayName || '未知'}, ${c.cardText.length}/${budgets.speakerCardChars}c): ${c.cardText || '(empty)'}`)
        .join('\n')
    : '(none)';

  const prompt = [
    `[SLEEP_TIME_CONSOLIDATION chat_key=${chatKey}]`,
    `Task: Distill the unconsolidated QQ chat batch into high-density durable memory via memory_mutate. Be selective: skip small talk/noise.`,
    `1. Upsert durable facts/preferences/events/impressions (kind=fact|preference|event|relationship|impression).`,
    `2. If a new fact contradicts an existing fact ID below, pass supersede_id=<old_id> (bi-temporal update).`,
    `3. Write ONE concise episode summary (kind=episode, <=120 chars) if meaningful topics occurred.`,
    `4. Refresh speaker cards only when genuinely new lasting traits emerged (STRICT <=${budgets.speakerCardChars} chars each).`,
    `5. Refresh group_core only if active group vibe/plans changed (STRICT <=${budgets.groupCoreChars} chars). Never write temporary tool/permission errors or false capability limits (e.g. 'cannot read group chat from DM' or 'screenshot failed') into group_core.`,
    `6. Do NOT call qq_send. Finish after memory_mutate calls.`,
    ``,
    `[CURRENT_GROUP_CORE ${groupCore.chars}/${groupCore.maxChars}c]`,
    groupCore.content || '(empty)',
    ``,
    `[EXISTING_SPEAKER_CARDS]`,
    cardsBlock,
    ``,
    `[EXISTING_RELEVANT_FACTS]`,
    existingBlock,
    ``,
    `[NEW_MESSAGES_BATCH count=${messages.length}]`,
    transcript,
  ].join('\n');

  return {
    prompt,
    tokensEst: estimateTokens(prompt),
    throughSeq: messages.length > 0 ? messages[messages.length - 1].seq : 0,
  };
}

/**
 * Zero-LLM deterministic sleep-time consolidator (fallback / offline / zero-quota mode).
 * Extracts clear self-disclosures, supersedes conflicting facts heuristically, updates
 * compact speaker cards, and records a concise episode digest without spending any tokens.
 */
export function runHeuristicConsolidation(memoryEngine, chatKey, { maxBatchMessages = 40, nowMs = Date.now() } = {}) {
  const batch = memoryEngine.getUnconsolidatedMessages(chatKey, maxBatchMessages);
  if (batch.length === 0) {
    return { ran: false, processed: 0, factsAdded: 0, cardsUpdated: 0, throughSeq: 0 };
  }

  let factsAdded = 0;
  let cardsUpdated = 0;
  const speakerSnippets = new Map();

  for (const m of batch) {
    if (m.isSelf || !m.content) continue;
    for (const pat of SELF_FACT_PATTERNS) {
      const match = pat.re.exec(m.content);
      if (!match) continue;
      const obj = match[1].trim();
      if (obj.length < 2) continue;
      const factText = `${m.senderName || `u${m.userId}`}${pat.label}${obj}`;
      const res = memoryEngine.upsertFact({
        scope: chatKey,
        entityId: `user:${m.userId}`,
        kind: pat.kind,
        content: factText,
        salience: 0.65,
        confidence: 0.72,
        evidenceSeqs: [m.seq],
        nowMs,
      });
      if (res.ok && res.action === 'created') factsAdded += 1;

      const list = speakerSnippets.get(m.userId) ?? { name: m.senderName, tags: [] };
      const tag = `${pat.label}${obj}`;
      if (!list.tags.includes(tag)) list.tags.push(tag);
      speakerSnippets.set(m.userId, list);
    }
  }

  // Update speaker cards cleanly within budget
  for (const [uid, info] of speakerSnippets) {
    const existingList = memoryEngine.listMemberCards(chatKey, 200);
    const cur = existingList.find((c) => c.userId === String(uid));
    const existingParts = (cur?.cardText || '').split('；').map((s) => s.trim()).filter(Boolean);
    for (const t of info.tags) {
      if (!existingParts.includes(t)) existingParts.push(t);
    }
    const merged = existingParts.join('；');
    const r = memoryEngine.upsertMemberCard(chatKey, uid, {
      displayName: info.name,
      cardText: merged,
      forceTrim: true,
      nowMs,
    });
    if (r.ok) cardsUpdated += 1;
  }

  // Compact episode digest if batch has meaningful discussion
  const humanMsgs = batch.filter((m) => !m.isSelf && m.content.trim().length > 0);
  if (humanMsgs.length >= 4) {
    const speakers = [...new Set(humanMsgs.map((m) => m.senderName || `u${m.userId}`))].slice(0, 5);
    const sample = humanMsgs
      .slice(-3)
      .map((m) => m.content.replace(/\s+/g, ' ').slice(0, 26))
      .join(' / ');
    const digest = `群聊片段(${humanMsgs.length}条，参与:${speakers.join('、')})：${sample}`;
    memoryEngine.upsertFact({
      scope: chatKey,
      entityId: chatKey,
      kind: 'episode',
      content: digest,
      salience: 0.45,
      confidence: 0.75,
      evidenceSeqs: [batch[0].seq, batch[batch.length - 1].seq],
      nowMs,
    });
  }

  const throughSeq = batch[batch.length - 1].seq;
  memoryEngine.markMessagesConsolidated(chatKey, throughSeq, nowMs);

  return {
    ran: true,
    mode: 'heuristic',
    processed: batch.length,
    factsAdded,
    cardsUpdated,
    throughSeq,
  };
}
