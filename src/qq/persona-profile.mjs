// Zero-token deterministic analyzer that derives reply cadence, chime-in
// probabilities, proactive check-in recommendation, and auto-extracted
// character names directly from `persona.md`.

const HIGH_ENGAGEMENT_TRAITS = [
  { term: '黏人', weight: 3 },
  { term: '话很多', weight: 3 },
  { term: '叽叽喳喳', weight: 3 },
  { term: '话痨', weight: 3 },
  { term: '主动', weight: 2 },
  { term: '热情', weight: 2 },
  { term: '活泼', weight: 2 },
  { term: '占有欲', weight: 2 },
  { term: '吃醋', weight: 2 },
  { term: '忽略', weight: 2 },
  { term: '分享', weight: 1.5 },
  { term: '外向', weight: 2 },
  { term: '依赖', weight: 2 },
  { term: '撒娇', weight: 2 },
  { term: '期待你主动', weight: 1.5 },
  { term: '喜欢聊', weight: 2 },
  { term: '爱聊', weight: 2 },
  { term: '开朗', weight: 2 },
];

const LOW_ENGAGEMENT_TRAITS = [
  { term: '高冷', weight: 3 },
  { term: '寡言', weight: 3 },
  { term: '少言', weight: 3 },
  { term: '惜字如金', weight: 3 },
  { term: '话少', weight: 3 },
  { term: '冷淡', weight: 2.5 },
  { term: '沉默', weight: 2 },
  { term: '不爱说话', weight: 3 },
  { term: '冰冷', weight: 2 },
  { term: '疏离', weight: 2.5 },
  { term: '社恐', weight: 2 },
];

const PRESETS = Object.freeze({
  high: {
    activeWindowMs: 300_000,
    activeReplyProbability: 0.85,
    ambientReplyProbability: 0.38,
    chatterBoostThreshold: 3,
    questionTrigger: true,
    proactiveRecommended: true,
    proactiveIdleMinutes: 45,
  },
  medium: {
    activeWindowMs: 180_000,
    activeReplyProbability: 0.60,
    ambientReplyProbability: 0.18,
    chatterBoostThreshold: 5,
    questionTrigger: true,
    proactiveRecommended: false,
    proactiveIdleMinutes: 90,
  },
  low: {
    activeWindowMs: 90_000,
    activeReplyProbability: 0.30,
    ambientReplyProbability: 0.05,
    chatterBoostThreshold: 8,
    questionTrigger: false,
    proactiveRecommended: false,
    proactiveIdleMinutes: 180,
  },
});

function parseExplicitSocialComment(rawText) {
  const m = /<!--\s*social\s*:([\s\S]*?)-->/i.exec(String(rawText || ''));
  if (!m) return null;
  const pairs = {};
  for (const match of m[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^\s,;]+)/g)) {
    pairs[match[1].toLowerCase()] = match[2].trim();
  }
  return Object.keys(pairs).length > 0 ? pairs : null;
}

function extractPersonaNames(strippedText) {
  const names = new Set();
  const patterns = [
    /(?:姓名|名字|昵称|称呼|叫我)\s*[:：]\s*([^\n，。,、()（）\s]{1,16})/g,
    /(?:^|\n)#\s*([^\n，。,、\s]{1,12})\s*(?:人设|设定)/g,
  ];
  for (const re of patterns) {
    for (const m of strippedText.matchAll(re)) {
      const candidate = String(m[1] || '').trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
      if (candidate && candidate.length >= 1 && candidate.length <= 12 && !/^(角色|人设|设定|妹妹|哥哥|AI|机器人)$/i.test(candidate)) {
        names.add(candidate);
      }
    }
  }
  return [...names];
}

function parseBool(v, fallback) {
  if (v === undefined) return fallback;
  const low = String(v).toLowerCase();
  if (low === 'true' || low === '1' || low === 'yes' || low === 'on') return true;
  if (low === 'false' || low === '0' || low === 'no' || low === 'off') return false;
  return fallback;
}

function clampProb(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

export function derivePersonaSocialProfile(rawPersonaText = '') {
  const raw = String(rawPersonaText ?? '');
  const stripped = raw.replace(/<!--[\s\S]*?-->/g, '').trim();
  const extractedNames = extractPersonaNames(stripped);
  const explicit = parseExplicitSocialComment(raw);

  const matchedHighTraits = [];
  const matchedLowTraits = [];
  let score = 0;

  for (const t of HIGH_ENGAGEMENT_TRAITS) {
    if (stripped.includes(t.term)) {
      matchedHighTraits.push(t.term);
      score += t.weight;
    }
  }
  for (const t of LOW_ENGAGEMENT_TRAITS) {
    if (stripped.includes(t.term)) {
      matchedLowTraits.push(t.term);
      score -= t.weight;
    }
  }

  let level = score >= 4 ? 'high' : (score <= -3 ? 'low' : 'medium');
  if (explicit?.engagement && ['high', 'medium', 'low'].includes(explicit.engagement.toLowerCase())) {
    level = explicit.engagement.toLowerCase();
  }

  const base = PRESETS[level];
  const activeWindowMin = Number(explicit?.activewindowmin);
  const proactiveIdleMin = Number(explicit?.proactiveidlemin);
  const chatterThreshold = Number(explicit?.chatterthreshold);

  return {
    level,
    score: Math.round(score * 10) / 10,
    extractedNames,
    activeWindowMs: Number.isFinite(activeWindowMin) && activeWindowMin > 0 ? Math.round(activeWindowMin * 60_000) : base.activeWindowMs,
    activeReplyProbability: clampProb(explicit?.activeprob, base.activeReplyProbability),
    ambientReplyProbability: clampProb(explicit?.ambientprob, base.ambientReplyProbability),
    chatterBoostThreshold: Number.isFinite(chatterThreshold) && chatterThreshold >= 2 ? Math.round(chatterThreshold) : base.chatterBoostThreshold,
    questionTrigger: parseBool(explicit?.question, base.questionTrigger),
    proactiveRecommended: parseBool(explicit?.proactive, base.proactiveRecommended),
    proactiveIdleMinutes: Number.isFinite(proactiveIdleMin) && proactiveIdleMin >= 5 ? Math.round(proactiveIdleMin) : base.proactiveIdleMinutes,
    matchedHighTraits,
    matchedLowTraits,
    hasExplicitOverride: Boolean(explicit),
  };
}
