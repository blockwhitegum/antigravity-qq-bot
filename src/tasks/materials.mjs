import { isUserDenied } from '../qq/onebot-http.mjs';
import { isAudioFileName } from '../qq/file-parser.mjs';
import { formatNumberStats } from './numbers.mjs';
import { chatStatistics, formatStatistics, summarizeWindow } from './statistics.mjs';

const missing = { answer: '我没定位到那份资料。引用一下原文件，或者给我准确的文件名或书名吧。' };

function pickFile({ memory, config }, p) {
  const byId = id => id ? memory.getMessageByMsgId(p.chatKey, id) : null;
  const explicit = byId(p.replyToMsgId) || byId(p.msgId);
  const files = m => (m?.media || []).filter(f => f.type === 'file');
  let target = explicit;
  if (!files(target).length && !p.replyToMsgId) {
    const candidates = memory.getRecentMediaIndex([p.chatKey], { limit: 20 })
      .filter(m => m.seq <= p.seq && !isUserDenied(config, m.userId) && !isAudioFileName(m.name));
    const named = candidates.find(m => p.request.includes(m.name));
    const recent = candidates.find(m => m.userId === p.userId && Date.now() - m.tsMs < 300_000);
    target = byId((named || (/刚才|这份|这个文件|附件|上个文件/.test(p.request) && recent))?.msgId);
  }
  if (!target?.msgId || target.chatKey !== p.chatKey || target.seq > p.seq ||
      isUserDenied(config, target.userId)) return null;
  const list = files(target);
  const index = list.length === 1 ? 0 : list.findIndex(f => f.name && p.request.includes(f.name));
  if (index < 0 || isAudioFileName(list[index].name)) return null;
  return { chat_key: p.chatKey, msg_id: target.msgId, index };
}

function asDocument(result, source) {
  if (!result?.ok || typeof result.content !== 'string' || !result.content.trim()) return missing;
  return { evidence: { source, truncated: Boolean(result.truncated || result.content.length > 9000),
    content: result.content.slice(0, 9000) } };
}

// The gateway binds data before model creation. A document never gets
// access to a web tool, and a web query never receives the chat archive.
export async function prepareTask(gateway, p, nowMs) {
  const { config, memory } = gateway;
  if (p.kind === 'numbers') {
    const answer = formatNumberStats(p.numeric);
    return p.model ? { evidence: p.numeric, fallback: answer } : { answer };
  }
  if (p.kind === 'summary') {
    const evidence = summarizeWindow(memory.db, config, p, nowMs);
    return evidence ? { evidence } : { answer: '这个时间段我没找到合适的聊天记录。可以把范围说得再具体一点吗？' };
  }
  if (p.kind === 'stats') {
    const timeframe = /今[天日]|昨[天日]|前天|(?:上|本|这)个?(?:月|周|星期)|(?:近|过去|最近|这)\s*[一二两三四五六七八九十\d]+\s*个?(?:小时|天|日|周|星期)/g;
    const previous = p.previous?.query || '';
    const query = p.query + ' ' + (timeframe.test(p.query) ? previous.replace(timeframe, '') : previous);
    const stats = chatStatistics(memory.db, config, { ...p, query, nowMs, beforeSeq: p.seq });
    if (!p.model || !stats) return { answer: formatStatistics(stats, query) };
    return { evidence: stats, fallback: formatStatistics(stats, query) };
  }
  if (p.kind === 'url') {
    const data = await gateway.handleMcpUrl({ chat_key: p.chatKey, url: p.url });
    return data.ok ? asDocument(data, data.title || p.url) : { answer: '这个链接没读到正文。可以贴一下关键段落吗？' };
  }
  if (p.kind === 'document') {
    const book = /《|书中|书里|资料库|这本书/.test(p.request);
    const args = !book && pickFile(gateway, p);
    if (args) {
      const data = await gateway.handleMcpFile(args);
      if (data?.sourceChatKey !== p.chatKey) return missing;
      return asDocument(data, data.fileName || '引用的文件');
    }
    if (book) {
      const excerpts = memory.books?.lookup(p.chatKey, p.query, 4)?.excerpts;
      if (excerpts?.length) return { evidence: { excerpts } };
    }
    return missing;
  }
  if (p.kind === 'analysis' && p.replyToMsgId) {
    const quoted = memory.getMessageByMsgId(p.chatKey, p.replyToMsgId);
    if (quoted && quoted.seq < p.seq && !isUserDenied(config, quoted.userId)) {
      return { evidence: { quotation: quoted.content.slice(0, 1800) } };
    }
  }
  return {};
}
