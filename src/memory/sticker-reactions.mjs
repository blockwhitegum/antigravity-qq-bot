// Tags describe the reaction an image expresses. Match suitable situations,
// not just words printed on the image. No identities or chat text are shared.
const REACTIONS = {
  好笑: /哈哈|笑死|笑喷|绷不住|乐死|搞笑|🤣|😂|hhh+/i,
  委屈: /委屈|呜呜|可怜|哭哭|欺负|嘤嘤|🥺/,
  爆哭: /大哭|爆哭|哭泣|泪奔|流泪|😭|哭死/,
  崩溃: /破防|裂开|崩溃|人没了|炸了|受不了|又寄了/,
  无语: /无语|离谱|服了|逆天|抽象|蚌埠住|😅/,
  困惑: /迷惑|问号|懵了|什么鬼|看不懂|[？?]{2,}/,
  震惊: /震惊|卧槽|我去|好家伙|居然|吓死|太牛|😱/,
  期待: /期待|等不及|快发|想看|蹲一个/,
  围观: /看戏|吃瓜|围观|前排|什么瓜|瓜来|🍉/,
  卖萌: /可爱|萌萌|卖萌|好萌|小可爱|🥰/,
  撒娇: /撒娇|求求|摸摸头|贴贴|抱抱/,
  害羞: /害羞|脸红|不好意思啦|羞羞|😳/,
  调皮: /皮一下|调皮|捣乱|恶作剧|整活|搞怪|嘿嘿|😜/,
  登场: /登场|闪亮登场|我回来啦|我来了|出来玩|出场/,
  得意: /得意|拿下|就说嘛|我就知道|骄傲|赢了|😎/,
  欢呼: /太棒了|成功啦|成功了|好耶|好诶|开心|恭喜|撒花|🎉/,
  鼓掌: /鼓掌|厉害|绝了|太强|好棒|👏/,
  加油: /加油|冲鸭|冲呀|打气|冲冲|💪/,
  安慰: /安慰|求抱|想抱抱|抱一下|摸摸/,
  感谢: /多谢|谢谢|感谢|谢啦|辛苦啦/,
  收到: /收到|明白啦|妥了|好嘞|没问题/,
  摆烂: /摆烂|摸鱼|躺平|不想动|咸鱼|摆了/,
  生气: /气死|可恶|气鼓鼓|生气|😡/,
  晚安: /晚安|准备睡了|睡啦|😴/,
};
export const STICKER_TAGS = Object.keys(REACTIONS);
export const MIN_CHAT_GAP = 8 * 60_000;
export const MIN_REPEAT_GAP = 2 * 60 * 60_000;

export function reactionIntent(human) {
  if (!human.length) return null;
  const recent = human.slice(-3);
  const text = recent.filter((m) => m.userId === human.at(-1).userId)
    .map((m) => String(m.content || '').slice(0, 500)).join(' ')
    .replace(/\[(?:图片|表情|动画表情|语音|文件)[^\]]*\]\]?/g, '').trim();
  const explicit = /(?:发|来|丢|甩|找|回|用).{0,18}(?:表情包|动图|贴纸|表情图)|斗图/.test(text) &&
    !/谁发|怎么发|怎么用|为什么发|为什么用|哪来|哪儿来|怎么收藏|发过的|发过吗|怎么老发/.test(text);
  if (!text || recent.some((m) =>
    /去世|逝世|住院|葬礼|自残|自杀|轻生|抑郁|不想活|分手|救命|报警|事故|丧事|出事|重病|确诊|别发|不要发|不准发|禁止发|别再发|不想看|不(?:发|斗图|玩斗图)|(?:不要|别|不用|不想|禁止|停止|不准|不许|不再).{0,10}(?:表情|动图|斗图|贴纸)|(?:表情|动图|斗图|贴纸).{0,8}(?:免了|算了|够了|别|停下)/.test(m.content))) return null;
  if (!explicit && (text.length > 100 ||
      /作业|论文|讲解|书库|查书|帮我|怎么做|报错|代码|文件|音频|听歌|乐评|混音|编曲|演奏|音准|和弦|唱得|副歌|节奏|听感|跑调|求助|认真|正经|别闹|表情包|贴纸/.test(text) ||
      human.some((m) => m.media?.some?.((x) => ['audio', 'file', 'image'].includes(x.type))))) return null;
  const tags = STICKER_TAGS.filter((tag) => text.includes(tag) || REACTIONS[tag].test(text));
  return explicit || tags.length ? { explicit, tags, text } : null;
}

export function pickReactions(rows, intent, nowMs) {
  if (!intent) return [];
  const { explicit, tags, text } = intent;
  const ranked = rows.map((r) => {
    let score = r.tags.filter((t) => tags.includes(t)).length;
    if (explicit && r.label?.length >= 2) {
      for (let i = 0; i + 1 < r.label.length; i++) {
        if (text.includes(r.label.slice(i, i + 2))) { score += 3; break; }
      }
    }
    return { ...r, score };
  }).filter((r) => r.enabled && r.available && r.tags.length &&
    (explicit || !r.sentMs || nowMs - r.sentMs >= MIN_REPEAT_GAP));
  ranked.sort((a, b) => b.score - a.score || (a.sentMs || 0) - (b.sentMs || 0) || a.id.localeCompare(b.id));
  return ranked.filter((r) => r.score || (explicit && !tags.length)).slice(0, explicit ? 4 : 2);
}
