// CJK-aware tokenization, FTS5 query building, local sparse TF-IDF/ngram similarity,
// and realistic mixed CJK/ASCII token estimation (zero external dependencies).

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;
const WORD_RE = /[a-z0-9_+#.-]{2,}/gi;

const STOP_CJK = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '就', '都',
  '也', '啊', '呀', '吧', '呢', '吗', '嘛', '哈', '呵', '嗯', '哦', '噢', '啦', '咯',
  '着', '过', '把', '被', '给', '和', '跟', '与', '或', '但', '而', '很', '太', '好',
  '不', '没', '有', '个', '一', '二', '三', '要', '会', '能', '去', '来', '说', '看',
]);

const STOP_EN = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'are', 'was', 'were',
  'not', 'but', 'you', 'your', 'http', 'https', 'www', 'com',
]);

/**
 * Produces space-separated tokens optimized for SQLite FTS5 indexing of mixed
 * Chinese / Japanese / Korean + English / numeric text.
 * - CJK runs emit overlapping bigrams + selective unigrams (so both 2+ char words
 *   and single-character nouns match cleanly).
 * - Latin/numeric identifiers emit lowercased words.
 */
export function indexTextForFts(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const tokens = [];

  const lower = raw.toLowerCase();
  const latinMatches = lower.match(WORD_RE) ?? [];
  for (const w of latinMatches) {
    const clean = w.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length >= 2 && !STOP_EN.has(clean)) tokens.push(clean);
  }

  const cjkRuns = raw.match(CJK_RUN_RE) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      if (!STOP_CJK.has(chars[0])) tokens.push(chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.push(chars[i] + chars[i + 1]);
    }
    // Keep non-stop unigrams for short runs so single-kanji recall still works
    for (const ch of chars) {
      if (!STOP_CJK.has(ch)) tokens.push(ch);
    }
  }

  return tokens.join(' ');
}

/**
 * Extracts ranked search terms from a free-text query and builds a safe FTS5 MATCH string.
 * Prefers bigrams and Latin words over unigrams so precision stays high.
 */
export function extractQueryTerms(query, maxTerms = 14) {
  const raw = String(query ?? '').trim();
  if (!raw) return [];
  const primary = [];
  const fallback = [];
  const seen = new Set();

  const pushUnique = (arr, term) => {
    const clean = term.replace(/["'()*^:]/g, '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    arr.push(clean);
  };

  const lower = raw.toLowerCase();
  for (const w of lower.match(WORD_RE) ?? []) {
    const clean = w.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length >= 2 && !STOP_EN.has(clean)) pushUnique(primary, clean);
  }

  for (const run of raw.match(CJK_RUN_RE) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      if (!STOP_CJK.has(chars[0])) pushUnique(fallback, chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      const bg = chars[i] + chars[i + 1];
      // Skip pure stop-word bigrams like "的是"
      if (STOP_CJK.has(chars[i]) && STOP_CJK.has(chars[i + 1])) continue;
      pushUnique(primary, bg);
    }
    for (const ch of chars) {
      if (!STOP_CJK.has(ch)) pushUnique(fallback, ch);
    }
  }

  const combined = primary.length > 0 ? primary : fallback;
  return combined.slice(0, maxTerms);
}

export function buildFtsQuery(query, { operator = 'OR', maxTerms = 14, skipTerms = null } = {}) {
  const terms = skipTerms
    ? extractQueryTerms(query, maxTerms + skipTerms.size).filter((t) => !skipTerms.has(t)).slice(0, maxTerms)
    : extractQueryTerms(query, maxTerms);
  if (terms.length === 0) return '';
  const op = operator === 'AND' ? ' AND ' : ' OR ';
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(op);
}

/**
 * Builds a normalized sparse term-frequency vector (word + CJK bigram + CJK trigram)
 * for fast zero-dependency local semantic/fuzzy similarity.
 */
export function buildSparseVector(text) {
  const raw = String(text ?? '').trim();
  const vec = new Map();
  if (!raw) return vec;

  const bump = (key, weight) => {
    vec.set(key, (vec.get(key) ?? 0) + weight);
  };

  const lower = raw.toLowerCase();
  for (const w of lower.match(WORD_RE) ?? []) {
    const clean = w.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length >= 2 && !STOP_EN.has(clean)) bump(`w:${clean}`, 2.0);
  }

  for (const run of raw.match(CJK_RUN_RE) ?? []) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i += 1) {
      if (!STOP_CJK.has(chars[i])) bump(`u:${chars[i]}`, 0.45);
      if (i + 1 < chars.length) {
        if (!(STOP_CJK.has(chars[i]) && STOP_CJK.has(chars[i + 1]))) {
          bump(`b:${chars[i]}${chars[i + 1]}`, 1.8);
        }
      }
      if (i + 2 < chars.length) {
        bump(`t:${chars[i]}${chars[i + 1]}${chars[i + 2]}`, 2.4);
      }
    }
  }

  let normSq = 0;
  for (const v of vec.values()) normSq += v * v;
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (const [k, v] of vec) vec.set(k, v / norm);
  }
  return vec;
}

export function sparseCosine(vecA, vecB) {
  if (!vecA || !vecB || vecA.size === 0 || vecB.size === 0) return 0;
  const [smaller, larger] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
  let dot = 0;
  for (const [k, v] of smaller) {
    const other = larger.get(k);
    if (other !== undefined) dot += v * other;
  }
  return Math.max(0, Math.min(1, dot));
}

export function textSimilarity(a, b) {
  return sparseCosine(buildSparseVector(a), buildSparseVector(b));
}

/**
 * Estimates LLM tokens accurately for mixed Chinese/English/JSON payloads.
 * - CJK characters average ~0.70 tokens/char on Gemini/GPT/DeepSeek tokenizers
 * - ASCII word characters average ~0.27 tokens/char
 * - Punctuation/symbols average ~0.55 tokens/char
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  let asciiWord = 0;
  let other = 0;
  for (const ch of s) {
    if (CJK_CHAR_RE.test(ch)) cjk += 1;
    else if (/[A-Za-z0-9 ]/.test(ch)) asciiWord += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.7 + asciiWord * 0.27 + other * 0.55);
}
