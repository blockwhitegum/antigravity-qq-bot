import { isChatAllowed, isUserDenied } from '../qq/onebot-http.mjs';
import { auditOutboundText } from '../qq/text-utils.mjs';

const SMALL = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const dayShift = (midnight, days) => {
  const d = new Date(midnight);
  d.setDate(d.getDate() + days);
  return d.getTime();
};
const day = date => [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-');

// Calendar windows use the Mac's local clock, including DST changes.
// End is exclusive. No accidental "all time" on ambiguous ranges.
export function statsWindow(query, nowMs) {
  const d = new Date(nowMs);
  const today = d.setHours(0, 0, 0, 0);
  const end = nowMs + 1;
  const monday = dayShift(today, -((d.getDay() + 6) % 7));
  const month = i => new Date(d.getFullYear(), d.getMonth() + i, 1).getTime();
  const range = (label, start, until = end) => ({ label, start, end: Math.min(end, until) });
  if (/(?:昨天.*今天|今天.*昨天|(?:从|自).+(?:到|至)|\d+年|上个月.*这个月|上周.*本周)/.test(query)) return null;
  const recent = /(?:近|过去|最近|这)\s*(\d+|[一两二三四五六七八九十])\s*(?:个)?(小时|天|日|周|星期)/.exec(query);
  if (recent) {
    const n = SMALL[recent[1]] || Number(recent[1]);
    const unit = recent[2];
    if (n < 1 || n > 365) return null;
    if (unit === '小时') return range('过去' + n + '小时', nowMs - n * 3_600_000);
    const days = n * (/周|星期/.test(unit) ? 7 : 1);
    return days <= 365 ? range('近' + days + '天（含今天）', dayShift(today, 1 - days)) : null;
  }
  if (/前天/.test(query)) return range('前天', dayShift(today, -2), dayShift(today, -1));
  if (/昨天|昨日/.test(query)) return range('昨天', dayShift(today, -1), today);
  if (/上(?:个)?(?:周|星期)/.test(query)) return range('上周', dayShift(monday, -7), monday);
  if (/[这本](?:个)?(?:周|星期)/.test(query)) return range('本周', monday);
  if (/上个?月/.test(query)) return range('上月', month(-1), month(0));
  if (/[这本]个?月/.test(query)) return range('本月', month(0));
  if (/全部|所有|历史|总共|累计|一共/.test(query) && !/今[日天]/.test(query)) return range('全部归档', 0);
  if (/(?:\d+|几)(?:点|天|小时|月|日|年|周|分钟)|上午|晚上|下午|早上|近期|最近|上旬|季度/.test(query)) return null;
  return range('今天', today);
}

function displayName(name) {
  const clean = String(name || '').replace(/[\p{Cc}\p{Cf}\[\]@<>]/gu, '').trim().slice(0, 24);
  return clean && auditOutboundText(clean).ok ? clean : '群友';
}

export function chatStatistics(db, config, {
  chatKey, userId, query = '', beforeSeq = Number.MAX_SAFE_INTEGER, nowMs = Date.now(),
}) {
  const window = statsWindow(query, nowMs);
  if (!window || !isChatAllowed(config, chatKey) || isUserDenied(config, userId)) return null;
  const keyword = /["“「『‘]([^"”」』’]{1,48})["”」』’]/.exec(query)?.[1] || '';
  if (!keyword && /(?:提到|提及|出现|关键词|包含)/.test(query)) return null;
  const denied = [...new Set(config.deny?.users || [])];
  const sql = 'SELECT is_self, user_id, count(*) AS n, min(ts_ms) AS first_ms, max(seq) AS latest ' +
    'FROM messages WHERE chat_key=? AND seq<? AND ts_ms>=? AND ts_ms<? ' +
    (keyword ? 'AND instr(lower(content),lower(?))>0 ' : '') +
    'AND (is_self=1 OR user_id NOT IN (SELECT value FROM json_each(?))) ' +
    'GROUP BY is_self,user_id ORDER BY n DESC, latest';
  const rows = db.prepare(sql).all(chatKey, beforeSeq, window.start, window.end,
    ...(keyword ? [keyword] : []), JSON.stringify(denied));
  let days;
  if (/(?:每天|每日|按天|趋势|走势|变化)/.test(query)) {
    if (window.end - window.start > 32 * 86_400_000) return null;
    const counts = db.prepare(`SELECT date(ts_ms/1000,'unixepoch','localtime') AS d,
      count(*) AS n, count(DISTINCT user_id) AS people FROM messages
      WHERE chat_key=? AND seq<? AND ts_ms>=? AND ts_ms<? AND is_self=0
      AND (?='' OR instr(lower(content),lower(?))>0)
      AND user_id NOT IN (SELECT value FROM json_each(?)) GROUP BY d ORDER BY d`)
      .all(chatKey, beforeSeq, window.start, window.end, keyword, keyword, JSON.stringify(denied));
    days = Array.from(counts, r => ({ day: r.d, messages: r.n, speakers: r.people }));
  }
  const speakers = rows.filter(r => !r.is_self);
  const lookup = db.prepare('SELECT sender_name FROM messages WHERE chat_key=? AND seq=?');
  const nameOf = row => displayName(lookup.get(chatKey, row.latest)?.sender_name);
  const count = rows => rows.reduce((n, row) => n + Number(row.n), 0);
  const wanted = query.match(/@u(\d+)/)?.[1] ||
    (/(?:我(?:自己|本人)?(?:今天|昨天|前天|本月|本周|上周|最近\d+天)?(?:一共|总共|共)?(?:发|说|聊|有)|我的(?:消息|发言))/.test(query) ? String(userId) : null);
  const row = wanted && speakers.find(r => r.user_id === wanted);
  const limit = Math.max(1, Math.min(10, Number(/(?:前|top\s*)(\d+)/i.exec(query)?.[1]) || 5));
  return {
    scope: '本机归档，不含本次提问', period: window.label, keyword, ...(days ? { daysWithHumanMessages: days } : {}),
    firstMatchDay: rows.length ? day(new Date(rows.reduce((a, r) => Math.min(a, r.first_ms), nowMs))) : '',
    humanMessages: count(speakers), participants: speakers.length,
    botMessages: count(rows.filter(r => r.is_self)),
    target: wanted ? { name: wanted === String(userId) ? '你' : row ? nameOf(row) : '这位群友', count: row?.n || 0 } : null,
    ranking: speakers.slice(0, limit).map(r => ({ name: nameOf(r), count: r.n })),
  };
}

export function formatStatistics(stats, query) {
  if (!stats) return '想统计哪个时间段？可以说今天、昨天、上周或近 7 天。要筛关键词就加引号。';
  const { period, keyword, humanMessages, participants, botMessages, target, ranking } = stats;
  const lines = [period + '这边存到的' + (keyword ? '含“' + keyword + '”的' : '') + '消息共 ' +
    (humanMessages + botMessages) + ' 条，' + participants + ' 人发了 ' + humanMessages + ' 条，我发了 ' + botMessages + ' 条。'];
  if (target) lines.push(target.name + '发了 ' + target.count + ' 条。');
  if (ranking.length && /谁|最多|排行|排名|前几|前\d|榜|最活跃|top/i.test(query)) {
    lines.push('按条数排，' + ranking.map(r => r.name + ' ' + r.count).join('、') + '。');
  }
  if (stats.daysWithHumanMessages?.length) {
    lines.push('真人消息按日计，' + stats.daysWithHumanMessages.map(d => d.day.slice(5) + ' ' + d.messages + '条').join('、') + '。');
  }
  return lines.join('');
}

export function summarizeWindow(db, config, { chatKey, seq, query }, nowMs) {
  const range = statsWindow(query, nowMs);
  if (!range || !isChatAllowed(config, chatKey)) return null;
  const rows = db.prepare(
    'SELECT user_id,content,ts_ms FROM messages WHERE chat_key=? AND seq<? AND ts_ms>=? AND ts_ms<? ' +
    'AND is_self=0 AND user_id NOT IN (SELECT value FROM json_each(?)) ORDER BY seq DESC LIMIT 61'
  ).all(chatKey, seq, range.start, range.end, JSON.stringify(config.deny?.users || []));
  const speakers = new Map();
  const lines = [];
  let chars = 0;
  let skipped = false;
  for (const row of rows) {
    if (lines.length >= 60 || chars >= 5200) break;
    if (!auditOutboundText(row.content).ok) { skipped = true; continue; }
    if (!speakers.has(row.user_id)) speakers.set(row.user_id, '成员' + (speakers.size + 1));
    const text = row.content.replace(/@u\d+/g, '@群友').replace(/\d{6,}/g, '…').slice(0, 220);
    if (text.length < row.content.length) skipped = true;
    lines.push([speakers.get(row.user_id), text]);
    chars += text.length;
  }
  if (!lines.length) return null;
  return { period: range.label, partial: skipped || rows.length !== lines.length, latest: lines.reverse() };
}
