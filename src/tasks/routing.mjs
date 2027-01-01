import { isUserDenied } from '../qq/onebot-http.mjs';
import { numberStats } from './numbers.mjs';
import { appTarget } from './app-targets.mjs';
import { canRequestTask, isPublicQuery, taskAccess } from './policy.mjs';

const COMMAND = /^\/(?:任务|task)(?:[\s:：]+|$)/i;
const REQUEST = /^(?:我想让你|我想请你|我希望你|麻烦|能不能|能否|能|可以|请|帮我|帮忙|给我|替我|帮咱|你|一下|再|顺便|现在|来|去|用电脑|用电脑操作|用\s*(?:Computer\s*Use|CUA))[\s,，。:：]*/i;
const SELECT = /^(?:我想|我希望|请|帮我|你|再|麻烦|能否|可以|能不能|调用|换成|换|使用|用|\s)*(?:gemini[- ]?4[- ]?)?(neon|carbon)(?:[-\s的（(]*(xhigh|high|medium|low|中等?|低|高)(?:思考强度|档|强度)?[)）]?)?(?=$|[^a-z])[\s,，:：]*(?:来)?/i;
const SEARCH = /^(?:(?:在|到|去|用)?(?:网上|联网|上网|全网|网络|谷歌|百度|官网|官方|Google|Bing)\s*)?(?:查(?:查|询|一下|下|找|证|看)?|搜(?:搜|索|一下|下)?|检索|核实|核对|找一下|找找|找个|找一份|调研|研究一下|收集|比价)(?!看电脑)/i;
const FRESH = /(?:最新|近期|今天|现在|明天|本周|下周|昨天|实时|最近).{0,32}(?:天气|汇率|价格|新闻|动态|政策|赛事|版本|公告|票价|行情|更新了什么|发生了什么)/;
const ANALYSIS = /^(?:分析|比较|对比|统计|计算|算一下|算算|推算|推导|规划|整理|总结|汇总|设计|制定|评估|排查|审阅|核算|估算|论证|证明|解一下|解这|做一份|做个|列一份|写一份|写个方案|写一篇|解读|求平均|求和)/;
const DEEP = /(?:深入|详细|综合|全面|多[个方家]?(?:来源|数据源|网站|资料)|交叉(?:验证|核对)|对比|比较|优缺点|分析|推导|规划|设计|排查|论证|证明|权衡|方案|报告|趋势|变化|走势|分别|为什么|原因)/;
const PRIVATE = /(?:我(?:们|俩)?(?:刚才|之前|上次|以前)?(?:说|聊|叫|喜欢|发给|发的|发过|提过)|谁(?:说|提|发)过|你收到|刚发的|前面那个|聊天内容|记忆|还记得|好感度|聊天记录|群友|谁说的|这群|本群|群里|群聊|私聊|表情包|回忆|你记不记得)/;
const SUMMARY = /(?:总结|梳理|整理|概括|归纳|回顾|分析).{0,24}(?:群里|群聊|本群|聊天记录|聊天内容|大家).{0,24}(?:聊|都在说|讨论|记录|话题|谈|说|内容|观点|看法)/;
const STATS = /(?:谁.{0,10}(?:说话最多|最活跃|发言最多|消息最多)|发言趋势|消息趋势|(?:统计|群里|本群|群聊|聊天记录).{0,30}(?:提到|提及|出现|包含).{0,30}(?:几次|次数|几条|多少)|(?:发言|聊天|说话)有多少人|消息(?:数|量|统计|排行)|谁(?:发言|话|说话|发(?:的)?(?:消息)?)最[多少]|(?:发|说|聊)了(?:多少|几)(?:条|句)|(?:有|共计?|总计)?(?:多少|几)条消息|(?:发言|说话|聊天)(?:的)?人(?:数|有多少)|发言(?:统计|数|量|排行|排名|榜|次数|最多)|(?:有|共)(?:多少|几)个?人(?:说话|聊天|发言)|(?:统计|汇总).{0,24}(?:消息|谁发言|群聊|发言|聊天记录|群里|本群)|(?:群聊|本群|群里|私聊|聊天记录).{0,24}(?:说话|发言|消息|提到|提及|出现).{0,10}(?:多少|几次|排名|统计|次数))/;
const DEVICE = /^(?:查一下|查查|检查|搜一下|搜索|打开|启动|激活|切换到|切到|点(?:一下|击)|按下|操作|查看|看看|读(?:取)?|在|把|让|使用|用|通过|播放|暂停|继续播放|下一首|上一首|隐藏|显示)/;
const COMPUTER = /(?:电脑上|桌面上|computer[ -]?use|用电脑|打开应用|操作应用|操作电脑)/i;
const RISK = /(?:代发|转告|给.{0,24}发(?:一条|个)?(?:消息|私信|短信|邮件)|转发给|转给|私信给|发(?:送)?给(?!我)|发(?:送)?到|发邮件|发朋友圈|发条消息|群发|发私信|通知一下|提交订单|支付|付款|扫码付|付钱|转账|下单|购买|买下|删了|删掉|删除|移到废纸篓|移入废纸篓|(?:音量|亮度|系统|壁纸|网络设置).{0,8}(?:调(?:到|成|高|低)|改为|换成|设成|设为)|清空|抹掉|覆盖|改写原|修改(?:原|文件|文档|表格|系统|设置)|改(?:掉|一下)?(?:系统|设置|原件)|重命名|卸载|系统设置|系统偏好|设置为默认|开关机|关机|重启电脑|格式化|安装软件|\b(?:send|delete|overwrite|pay|purchase|transfer|reboot|shutdown)\b)/i;
const EXPLAIN = /^(?:怎么|如何|为什么|讲讲|介绍|解释|教我|如果|假如|什么是|讨论|为什么会|你觉得|我想知道怎么|能不能告诉我怎么)/;
const FOLLOWUP = /^(?:那(?:今天|昨天|前天|上周|本周|上个月|明天|第[一二三四五六七八九十\d]|如果|换成)|(?:再|继续|接着|补充|也)?(?:详细|具体|展开|解释|核对|验证|查证|说说第|讲讲第|补充来源|只看)|换成|改成|只看|来源呢|出处呢|对比一下|(?:昨天|今天|上周|本周|前天)呢|继续[。！!？?]*$)/;
const MODEL = (family, tier) => 'gemini-4-' + family + '-' + tier;

function stripRequest(text) {
  for (let i = 0; i < 6; i++) {
    const next = text.replace(REQUEST, '');
    if (next === text) break;
    text = next;
  }
  return text;
}

function classify(msg, input, prior) {
  const command = COMMAND.test(input);
  input = input.replace(COMMAND, '').trim();
  const selected = SELECT.exec(input);
  const explicit = command || Boolean(selected);
  const request = input.replace(SELECT, '').trim();
  const text = stripRequest(request);
  const app = appTarget(text);
  const personal = /(?:邮箱|邮件|收件箱|发件箱|桌面|电脑|本机|本地|下载目录|文件夹|相册|通讯录|微信|账号|账户|我的订单|网盘|短信|日历|备忘录|浏览器历史)/.test(text) &&
    !/^(?:如何|怎么|为什么|查一下如何|搜索如何)/.test(text);
  const device = Boolean((app && DEVICE.test(text) && !/^(?:查|搜).*(?:教程|用法|下载地址|最新版本)/.test(text)) ||
    ((COMPUTER.test(request) || personal && /(?:邮箱|邮件|收件箱|桌面|电脑|应用|软件)/.test(text)) && DEVICE.test(text)));
  const web = SEARCH.test(text) || (FRESH.test(request) &&
    (/[吗呢么何？?]|多少|什么|怎么样|预计|查|预报|最新|如何/.test(request) || /(?:天气|汇率|价格|新闻|票价|行情)$/.test(request))) || /^(?:请)?(?:联网|上网)/.test(text);
  const file = !(web && /(?:官方|公开|网上|联网|最新|互联网)/.test(text) && !/附件|这份|上传/.test(text)) && !/^(?:做|写|生成|撰写|制作|出)(?:一份|一篇|个|份)?/.test(text) && /(?:文件|这(?:些|份)资料|资料库|指定资料|附件|表格|这份|报告|这篇|这本书|书中|书里|文档|[.](?:pdf|docx?|xlsx?|txt|md|csv)\b|《[^》]+》)/i.test(text);
  const analyze = ANALYSIS.test(text);
  const summary = SUMMARY.test(text);
  const stats = STATS.test(text) && !/(?:Excel|表格|PDF|文件|附件)/i.test(text);
  const link = request.match(/https?:\/\/[^\s<>"，。！？【】]+/i)?.[0];
  const modelTier = selected?.[2]?.toLowerCase();
  const chosen = selected?.[1]?.toLowerCase();
  const complex = summary || DEEP.test(text) || request.length >= 160;

  if (/^(?:不要|别|不用|取消|停止|算了|不需要|我刚|我在|我去|我想说|他说|她说|["“‘「『>])/.test(text)) return null;
  if (/^(?:我(?!今天|昨天|前天|上周|最近|的发言|发了|说了|这周|本周|本月|这月)|你也|刚才|好像|已经|会不会|上次|上回|听说|有人|记得|之前|其实)/.test(text) && !explicit && !device) return null;
  if (!EXPLAIN.test(text) && RISK.test(text) && (explicit || device || !web && !analyze || /(?:然后|帮我|并且|顺便|并将)/.test(text))) {
    return { kind: 'approval', request };
  }
  if (msg.owner && !explicit && /(?:截图|截个图|截屏|^(?:打开|用.+打开).{0,32}(?:文件|附件))/.test(text)) return null;
  if (device) {
    if (!app) return { kind: 'clarify', reason: 'target' };
    if (msg.atSelf !== true && !msg.chatKey.startsWith('private:')) return { kind: 'clarify', reason: 'mention' };
  }
  if (web && !device && personal && !file) return { kind: 'clarify', reason: 'privacy' };
  if (!explicit && !device && !stats && !summary && (
    /(?:歌曲|唱歌|听听|听一下|语音|这首|这段音乐|这张图|这图|这段录音|这段音频|看图|截图)/.test(text) ||
    msg.media?.some(m => ['image', 'audio', 'forward'].includes(m.type)) ||
    (!file && PRIVATE.test(text))
  )) return null;
  if (/^(?:[。？?！!]*|一下|吗|呢)$/.test(text) && !explicit) return null;
  if (selected && !command && !modelTier && !web && !analyze && !device && !stats) return null;
  if (!explicit && !msg.replyToMsgId && /^(?:分析|总结|整理|评估)(?:一下|下)?这(?:个|些)[。!！?？]*$/.test(text)) return null;
  if (!request || /^(?:x?high|高)$/.test(modelTier)) return { kind: 'clarify', reason: 'model' };
  const follow = prior && FOLLOWUP.test(request) && !device && !web && !link && !file && !stats && !analyze;
  const numeric = !web && !device && !stats && !file && !link && numberStats(text);
  const kind = numeric ? 'numbers' : device ? 'desktop' : stats ? 'stats' : summary ? 'summary'
    : link && (explicit || web || analyze || /^(?:读|看|打开|解读)/.test(text)) ? 'url'
    : file && (web || explicit || analyze || /^(?:读|看|打开|根据|结合|提取|解读)/.test(text)) ? 'document'
    : web ? 'search' : follow ? prior.kind
    : (explicit || analyze && text.length >= 6) ? 'analysis' : '';
  if (!kind) return null;

  const family = chosen || (kind === 'analysis' || complex && kind !== 'desktop' ? 'carbon' : 'neon');
  const tier = modelTier ? (/^(?:medium|中)/.test(modelTier) ? 'medium' : 'low')
    : complex || kind === 'desktop' ? 'medium' : 'low';
  const local = ['numbers','stats'].includes(kind) && !complex && !selected;
  return {
    kind, request, app: device ? app : undefined, url: kind === 'url' ? link : undefined,
    web: kind === 'search' || kind === 'url', query: text,
    model: local ? '' : MODEL(family, tier),
    previous: follow ? prior : undefined, numeric: numeric || undefined,
  };
}

// Only an authenticated event can select a new task. Never route on quoted
// messages, historical context, a proactive wake or a different speaker.
export function planTask(config, { chatKey, incoming = [], reasons = [], previous, nowMs = Date.now() }) {
  if (config.runtime?.mode !== 'antigravity' || taskAccess(config) === 'off' ||
      reasons.includes('proactive_checkin')) return null;
  const dm = chatKey.startsWith('private:');
  const direct = incoming.filter(m => !m.isSelf && !m.isPoke && !m.addressedToPeer &&
    (!m.chatKey || m.chatKey === chatKey) && !isUserDenied(config, m.userId) &&
    (dm || m.atSelf || ['reply_to_bot', 'task_command'].includes(m.wakeReason) || m.wakeReason?.startsWith('name:')));
  for (const m of direct.toReversed()) {
    let input = String(m.content || '').trim();
    if (m.atSelf) input = input.replace(/^@ME\s*/i, '');
    if (m.wakeReason?.startsWith('name:')) {
      const name = m.wakeReason.slice(5);
      if (!name || !input.toLowerCase().startsWith(name.toLowerCase())) continue;
      input = input.slice(name.length).replace(/^[\s,，:：]+/, '');
    }
    if (m.media?.length) {
      // Filenames, remote image summaries and voice transcriptions cannot
      // authorize desktop operations, forwarding or searches.
      input = input.replace(/\[(?:文件|图片|语音|转发消息|视频)[^\]]*\]/g, ' ').trim();
    }
    if (!input) continue;
    const userId = String(m.userId || '');
    const prior = previous?.userId === userId && previous.chatKey === chatKey &&
      previous.expiresAtMs > nowMs && ['analysis','search','stats'].includes(previous.kind) ? previous : null;
    const selected = classify({ ...m, chatKey, owner: userId === config.ownerQQ && (dm || m.atSelf) }, input, prior);
    if (!selected) return null;
    const source = { chatKey, userId, seq: m.seq, msgId: m.msgId, replyToMsgId: m.replyToMsgId };
    const stop = reason => ({ ...source, kind: 'clarify', reason });
    if (!canRequestTask(config, chatKey, userId)) return COMMAND.test(input) ? stop('scope') : null;
    if (input.length > 4000) return stop('length');
    if (m.media?.length && ['approval', 'desktop'].includes(selected.kind)) return stop('action');
    if (selected.web && config.runtime.allowWebSearch !== true) return stop('web');
    if (selected.kind === 'search' && !isPublicQuery(selected.request)) return stop('privacy');
    if (selected.app && config.runtime.allowComputerUse !== true) return stop('desktop');
    if (selected.app && /(?:搜索|搜|检索|查找|https?:)/i.test(selected.query)) {
      if (config.runtime.allowWebSearch !== true || config.runtime.allowBrowser === false) return stop('web');
      selected.web = true;
    }
    return { ...source, ...selected };
  }
  return null;
}

export function describePlan(plan) {
  if (!plan) return { kind: 'chat' };
  return { kind: plan.kind, model: plan.model || '', reason: plan.reason || '', app: plan.app?.name || '' };
}
