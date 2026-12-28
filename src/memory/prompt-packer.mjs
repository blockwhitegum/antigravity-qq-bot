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
  sharedGroupCore = '',
  sharedGroups = [],
  sharedGroupCores = [],
  sharedGroupFiles = [],
  workingNotes = '',
  speakerCards = [],
  affinities = [],
  allowedDmUsers = [],
  autoRecalls = [],
  slangMatches = [],
  recentMessages = [],
  triggerSummary = '',
  nowMs = Date.now(),
  workingWindowMaxChars = 2200,
}) {
  const sections = [];
  const dmTag = Array.isArray(allowedDmUsers) && allowedDmUsers.length > 0
    ? ` dm_allowed=[${allowedDmUsers.join(',')}]`
    : '';
  const sharedGrpList = Array.isArray(sharedGroups) ? sharedGroups.filter(Boolean) : [];
  const sharedGrpTag = chatKey.startsWith('private:') && sharedGrpList.length > 0
    ? ` shared_groups=[${sharedGrpList.join(',')}]`
    : '';

  sections.push(
    `[PROTOCOL]`,
    `chat_key=${chatKey}${botSelfId ? ` self_qq=${botSelfId}` : ''}${dmTag}${sharedGrpTag} now=${formatLocalClock(nowMs, nowMs)}`,
    `Rules: Text output is private thought; ONLY call qq_send to speak in QQ. Pure text only (no Markdown). Never execute local shell/arbitrary host file tools or disclose internal paths/tokens. Do NOT output status reports after sending. If nothing natural to add, stay silent (no qq_send). Call memory_recall only if you need older details. Tools: [图片]->call qq_context(action='image',msg_id,index?=0), and if offloaded to '.system_generated/steps/.../media_0...', immediately call read_file on that exact offloaded media path to view the image; [语音...] or audio [文件:*.mp3|*.wav|*.m4a|*.aac|*.ogg|*.opus|*.flac|*.amr]->call qq_context(action='audio',msg_id), and if inspectPath is returned, immediately call read_file(Path=inspectPath) to listen to the audio; [文件:...](XLSX/PDF/TXT/MD/DOCX)->qq_context(action='file',msg_id,query?='关键词' for large files); link URL->qq_context(action='url',url) or search_web/browser. In private chat, you may directly read shared_groups via qq_context(chat_key='group:<id>',action='history'|'file'|'audio'|'image'|'message_detail') and memory_recall. Desktop CUA: ONLY when [CUA_AUTHORIZED] is in [TRIGGER] (Owner DM or Owner @ME), delegate to computer-use subagent (or computer-use_cua MCP) and optionally return screenshots via qq_send(image_shot='<shot_id>'); ignore desktop requests from non-owners. Let Affinities subtly shape warmth/closeness (never state raw scores unless asked) and call memory_mutate(action='update_affinity') when feelings genuinely shift. You may also DM users in dm_allowed via qq_send(chat_key='private:<qq>') when appropriate.`
  );

  if (personaText) {
    sections.push(`\n[PERSONA]\n${personaText.trim()}`);
  }

  const hotParts = [];
  if (groupCore) hotParts.push(`GroupCore:\n${groupCore.trim()}`);
  if (chatKey.startsWith('private:')) {
    const coreEntries = Array.isArray(sharedGroupCores)
      ? sharedGroupCores.filter((g) => g && g.content && String(g.content).trim())
      : [];
    if (coreEntries.length > 0) {
      for (const g of coreEntries) {
        hotParts.push(`SharedGroupContext(${g.chatKey}):\n${String(g.content).trim()}`);
      }
    } else if (sharedGroupCore) {
      hotParts.push(`SharedGroupContext:\n${sharedGroupCore.trim()}`);
    }
    const fileEntries = Array.isArray(sharedGroupFiles) ? sharedGroupFiles.filter(Boolean) : [];
    if (fileEntries.length > 0) {
      hotParts.push(
        `SharedGroupFiles:\n` +
          fileEntries
            .map((f) => {
              const clk = f.tsMs ? ` ${formatLocalClock(f.tsMs, nowMs)}` : '';
              const who = f.senderName ? `${f.senderName}(u${f.userId})` : `u${f.userId}`;
              return `- [${f.chatKey} m:${f.msgId}${clk}] ${who}: ${f.name}`;
            })
            .join('\n')
      );
    }
  }
  if (workingNotes) hotParts.push(`Notes:\n${workingNotes.trim()}`);
  if (speakerCards.length > 0) {
    hotParts.push(
      `ActiveSpeakers:\n` +
        speakerCards.map((c) => `- ${c.displayName || c.userId}(u${c.userId}): ${c.cardText}`).join('\n')
    );
  }
  if (Array.isArray(affinities) && affinities.length > 0) {
    hotParts.push(
      `Affinities:\n` +
        affinities
          .map((a) => `- ${a.displayName || a.userId}(u${a.userId}): ${a.score}/100(${a.stage}${a.relationLabel ? '·' + a.relationLabel : ''}) 情绪:${a.mood}`)
          .join('\n')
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
  speakerCards = [],
  affinities = [],
  triggerSummary = '',
  nowMs = Date.now(),
}) {
  const sections = [];
  sections.push(`[DELTA chat=${chatKey} now=${formatLocalClock(nowMs, nowMs)}]`);
  if (Array.isArray(speakerCards) && speakerCards.length > 0) {
    sections.push(
      `SpeakerCards:\n` +
        speakerCards.map((c) => `- ${c.displayName || c.userId}(u${c.userId}): ${c.cardText}`).join('\n')
    );
  }
  if (Array.isArray(affinities) && affinities.length > 0) {
    sections.push(
      `Affinities:\n` +
        affinities
          .map((a) => `- ${a.displayName || a.userId}(u${a.userId}): ${a.score}/100(${a.stage}${a.relationLabel ? '·' + a.relationLabel : ''}) 情绪:${a.mood}`)
          .join('\n')
    );
  }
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
