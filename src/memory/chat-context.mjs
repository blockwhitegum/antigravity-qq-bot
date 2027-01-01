import { createHash } from 'node:crypto';
import { isChatAllowed, isUserDenied } from '../qq/onebot-http.mjs';
import { listeningCue } from '../qq/music-listening.mjs';
import { normalizeSpeakerId } from './engine.mjs';
import { buildDeltaPrompt, buildEpisodeFrame, DELTA_WINDOW_CHARS, packMessageWindow } from './prompt-packer.mjs';
import { focusConversation } from './conversation-flow.mjs';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

export function sharedGroupsForChat(memory, config, chatKey) {
  if (!chatKey.startsWith('private:') || !isChatAllowed(config, chatKey)) return [];
  const allowed = (config.allow?.groups || []).filter((g) => isChatAllowed(config, 'group:' + g));
  return memory.resolveSharedGroupsForUser(chatKey.slice(8), allowed, { ownerQQ: config.ownerQQ });
}

// The frozen frame must rotate when access to a group or a DM is revoked.
// Speaker changes and updates inside still-allowed groups travel as deltas.
export function resolveChatFrame(memory, config, { chatKey, personaText = '', botSelfId = '' }) {
  const sharedGroups = sharedGroupsForChat(memory, config, chatKey);
  const allowedDmUsers = [...new Set([...(config.allow?.private || []), config.ownerQQ])]
    .filter((id) => id && isChatAllowed(config, 'private:' + id)).sort();
  const groupCore = memory.getCoreBlock(chatKey, 'group_core').content;
  const workingNotes = memory.getCoreBlock(chatKey, 'working_notes').content;
  let bookRevision = 0;
  try { bookRevision = memory.books?.revision(chatKey) || 0; } catch { /* Optional. */ }
  const coreHash = digest([
    'chat-flow-v3', chatKey, botSelfId, personaText, groupCore, workingNotes, [...sharedGroups].sort(), allowedDmUsers,
    config.deny?.users,
    config.ownerQQ, config.runtime?.ownerReadOtherDms, config.runtime?.mode, config.runtime?.model,
    config.runtime?.directLlm?.model, config.runtime?.allowComputerUse, config.runtime?.computerUseAllowOwnerGroupAt,
    ...(bookRevision ? ['books', bookRevision] : []),
  ]);
  return { chatKey, botSelfId, personaText, groupCore, workingNotes, sharedGroups, allowedDmUsers, coreHash, bookRevision };
}

function speakerCardsForChat(memory, chatKey, sharedGroups, ids) {
  // A longer public bio must never mask an existing private card.
  const cards = new Map();
  let remaining = memory.budgets.speakerCardsTotalChars;
  for (const scope of [chatKey, ...sharedGroups]) {
    const missing = ids.filter((id) => !cards.has(id));
    if (!missing.length || remaining <= 0) break;
    for (const card of memory.getActiveSpeakerCards(scope, missing, remaining)) {
      const source = scope === chatKey ? '' : scope;
      const size = (card.displayName || card.userId).length + card.userId.length + card.cardText.length + source.length + 11;
      if (size > remaining) continue;
      cards.set(card.userId, { ...card, source });
      remaining -= size;
    }
  }
  return [...cards.values()];
}

// Persist fingerprints only. A failed turn never advances the cursor, and an
// update to a previously seen card/fact is delivered even if its ID is stable.
export function packChatTurn(memory, config, frame, {
  recentMessages = [], triggerSummary = '', nowMs = Date.now(), cursor = null, prioritySeqs = [],
  incomingSeqs = null, preview = false,
}) {
  const { chatKey, sharedGroups } = frame;
  const dmTarget = chatKey.startsWith('private:') ? chatKey.slice(8) : '';
  const seen = new Map(cursor?.snapshot || []);
  const changed = (key, value) => {
    const hash = digest(value);
    if (seen.get(key) === hash) return false;
    seen.set(key, hash);
    return true;
  };
  const local = recentMessages.filter((m) => (!m.chatKey || m.chatKey === chatKey) &&
    (m.isSelf || !isUserDenied(config, m.userId)));
  const messages = cursor ? local.filter((m) => m.seq > cursor.seq) : local;
  const window = packMessageWindow(messages, {
    maxChars: cursor ? DELTA_WINDOW_CHARS : config.memory?.workingWindowMaxChars || 2200,
    nowMs, prioritySeqs,
  });
  const focus = focusConversation(memory, chatKey, {
    messages: window.visible, recentMessages: local, incomingSeqs, prioritySeqs, nowMs, firstFrame: !cursor,
  });
  const sharedGroupCores = [];
  let budget = 1400;
  for (const scope of sharedGroups.slice(0, 2)) {
    const content = memory.getCoreBlock(scope, 'group_core').content.trim().slice(0, budget);
    const key = 'core:' + scope;
    const known = seen.has(key);
    if (changed(key, content) && (content || known)) sharedGroupCores.push({ chatKey: scope, content: content || '(cleared)' });
    budget -= content.length;
    if (budget <= 0) break;
  }
  const sharedGroupFiles = memory.getRecentMediaIndex(sharedGroups, { types: ['file'], limit: 5 })
    .filter((f) => changed('file:' + f.seq + ':' + digest(f.name), [f.msgId, f.name]));
  const speakerIds = [...new Set([
    dmTarget,
    ...window.visible.filter((m) => !m.isSelf).map((m) => normalizeSpeakerId(m.userId)),
    ...(!cursor && !dmTarget ? memory.getRecentParticipantIds(chatKey, { nowMs }) : []),
    ...sharedGroupFiles.map((f) => normalizeSpeakerId(f.userId)),
  ].filter((id) => id && !isUserDenied(config, id)))];
  const currentCards = speakerCardsForChat(memory, chatKey, sharedGroups, speakerIds);
  const speakerCards = currentCards.filter((c) => changed('card:' + c.userId, [c.source, c.displayName, c.cardText]));
  const affinities = memory.getAffinitiesForUsers(speakerIds, { chatKey })
    .filter((a) => changed('affinity:' + a.userId, [a.displayName, a.score, a.mood, a.relationLabel]));
  const slangMatches = memory.matchSlangInText([chatKey, ...sharedGroups], focus.human.map((m) => m.content).join(' '), 4)
    .filter((s) => changed('slang:' + s.term, [s.chat_key, s.meaning, s.usage_hint]));
  const recalledIds = [...seen.keys()].filter((key) => key.startsWith('fact:')).map((key) => key.slice(5));
  const invalidated = memory.invalidatedFacts(recalledIds, [chatKey, ...sharedGroups]);
  for (const id of invalidated) seen.delete('fact:' + id);
  for (const uid of speakerIds) {
    if (!seen.has('card:' + uid) || currentCards.some((c) => c.userId === uid)) continue;
    // The card can be absent simply because other speakers used the budget.
    if ([chatKey, ...sharedGroups].some((s) => memory.getActiveSpeakerCards(s, [uid], Infinity).length)) continue;
    invalidated.push('speaker card u' + uid);
    seen.delete('card:' + uid);
  }
  const autoRecalls = memory.autoRecallForWindow(chatKey, focus.human, { extraScopes: sharedGroups, nowMs })
    .filter((f) => changed('fact:' + f.id, [f.entity, f.content]));

  let stickerHint = '';
  let bookExcerpts = '';
  if (incomingSeqs?.length) {
    try { stickerHint = memory.stickers?.hint(chatKey, focus.human, { nowMs, preview }); } catch { /* Optional. */ }
    if (frame.bookRevision) {
      try { bookExcerpts = memory.books.recall(chatKey, focus.human, changed); } catch { /* Optional. */ }
    }
  }
  const parts = {
    toolPrefix: config.runtime?.mode === 'antigravity' ? 'mcp_qq-agent_qq-hub_' : '',
    ...frame, sharedGroupCores, sharedGroupFiles, speakerCards, affinities, slangMatches,
    autoRecalls, invalidated, nowMs, bookExcerpts,
    triggerSummary: [triggerSummary, focus.hint, incomingSeqs?.length ? listeningCue(focus.human, config.runtime?.mode) : '',
      stickerHint].filter(Boolean).join('\n'),
    windowBlock: window.text,
  };
  const prompt = cursor ? buildDeltaPrompt(parts) : buildEpisodeFrame(parts);
  return { ...prompt, autoRecalls, snapshot: [...seen], seq: messages.at(-1)?.seq ?? cursor?.seq ?? 0 };
}
