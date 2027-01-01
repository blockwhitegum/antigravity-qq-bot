// The conversational boundary is the incoming batch, not the start of a
// model episode. Recover presence using only prior messages in this chat.
// Never copy extra chat text into the prompt or infer that somebody arrived.
const RECENT_MS = 10 * 60_000;
const REST_TOPIC = /睡|熬夜|休息|作息|刚醒|醒了|还醒|晚安|通宵|夜猫|失眠|犯困|好困|困了|困死|几点了|夜深|这么晚|这么迟|起床/;
const GREETING = /^(?:@(?:ME|u\d+)\s*)*(?:大家好|你好(?:[呀啊哇]|$|[\s,，。!！~～])|早安|晚安|[早晚]上好|下午好|中午好|哈[啰喽]|我(?:又)?(?:回来|来)[了啦]|刚上线|好久不见|hi\b|hello\b)/i;
const ASKED_REST = /还[没不](?:去)?睡|怎么(?:还)?[没不]睡|还醒着|还[没不]休息|又熬夜|早点睡|快去睡/;

export function focusConversation(memory, chatKey, {
  messages, recentMessages, incomingSeqs, prioritySeqs = [], nowMs, firstFrame,
}) {
  const wanted = Array.isArray(incomingSeqs) ? new Set(incomingSeqs.filter((s) => Number.isSafeInteger(s) && s > 0)) : null;
  const human = messages.filter((m) => !m.isSelf && (!wanted || wanted.has(m.seq)));
  if (!wanted || !human.length) return { human, hint: '' };

  // Count from the start of the entire batch, even if its first few lines
  // were dropped to fit. A second bubble isn't evidence of a previous turn.
  let firstSeq = human[0].seq;
  for (const seq of wanted) firstSeq = Math.min(firstSeq, seq);
  const pins = new Set(prioritySeqs);
  // The line budget can retain four mentions plus a final clarification.
  // Reserve both ends before filling the four compact references.
  const latest = human.at(-1);
  const pinned = human.filter((m) => m !== latest && pins.has(m.seq));
  const focus = new Set([latest, ...pinned.slice(0, 1), ...pinned.slice(-2)]);
  for (let i = human.length - 1; i >= 0 && focus.size < 4; i--) focus.add(human[i]);
  const tail = human.filter((m) => focus.has(m));
  const interveningReply = messages.some((m) => m.isSelf && m.seq > firstSeq);
  const quoted = latest.replyToMsgId && recentMessages.findLast((m) =>
    m.seq < latest.seq && m.msgId && String(m.msgId) === String(latest.replyToMsgId));
  const hints = [];
  if (firstFrame || interveningReply || messages.filter((m) => !m.isSelf).length > 1) {
    hints.push('本轮接' + tail.map((m) => '#' + m.seq).join('、') + (interveningReply ? '，穿插的 ME 已发' : ''));
  }
  // An earlier delta may already have carried the quote. Use it to understand
  // the topic, but never point the model at a line outside this window.
  if (quoted && messages.includes(quoted)) hints.push('#' + latest.seq + ' 在回#' + quoted.seq);

  const greeting = (m) => GREETING.test(String(m.content).trim());
  const currentTopic = human.some((m) => REST_TOPIC.test(m.content) || greeting(m));
  const nearby = recentMessages.filter((m) =>
    m.seq < firstSeq && m.tsMs >= nowMs - RECENT_MS && m.tsMs <= nowMs);
  const lastSelf = recentMessages.findLast((m) => m.isSelf && m.tsMs <= nowMs);
  if (lastSelf && nowMs - lastSelf.tsMs < 120_000 && lastSelf.content?.includes('[表情:')) {
    hints.push('刚用过小黄脸，除非对方点名要，这次优先用文字');
  }
  const replyingAboutRest = currentTopic || (quoted && REST_TOPIC.test(quoted.content)) || nearby.some((m) =>
    !m.isSelf && m.tsMs >= nowMs - 120_000 && REST_TOPIC.test(m.content));
  const alreadyAsked = recentMessages.some((m) => m.isSelf && m.tsMs >= nowMs - RECENT_MS &&
    m.tsMs <= nowMs && ASKED_REST.test(m.content));

  const active = [];
  const hour = new Date(nowMs).getHours();
  const night = hour < 6 || hour >= 22;
  const priorSpeaker = nearby.findLast((m) => !m.isSelf);
  const switchOrReply = (priorSpeaker && priorSpeaker.userId !== latest.userId) ||
    latest.replyToMsgId || /@ME\b/i.test(latest.content);
  const needsContinuity = firstFrame || interveningReply || (night && switchOrReply && !replyingAboutRest);
  if (needsContinuity) {
    const seen = new Set();
    // Bounded to four speakers and backed by idx_messages_participant.
    const previous = memory.db.prepare(
      'SELECT ts_ms FROM messages WHERE chat_key = ? AND user_id = ? AND is_self = 0 ' +
      'AND seq < ? AND ts_ms BETWEEN ? AND ? ORDER BY ts_ms DESC LIMIT 1'
    );
    for (const m of [...tail].reverse()) {
      if (seen.has(m.userId) || !m.userId || greeting(m)) continue;
      seen.add(m.userId);
      const prior = previous.get(chatKey, String(m.userId), firstSeq, nowMs - RECENT_MS, nowMs);
      if (!prior) continue;
      const secs = Math.floor((nowMs - prior.ts_ms) / 1000);
      active.push('#' + m.seq + '发言人' + (secs < 60 ? '刚才' : Math.floor(secs / 60) + '分钟前') + '也在聊');
    }
    if (active.length) hints.push(active.reverse().join('，'));
  }
  if (alreadyAsked && !replyingAboutRest) {
    hints.push('已问过作息，别重复');
  } else if (!replyingAboutRest && needsContinuity && (nearby.length || active.length) && night) {
    hints.push('续聊，别另起寒暄');
  }
  return { human, hint: hints.join('。') };
}
