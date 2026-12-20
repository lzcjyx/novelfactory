const WORD_SEGMENTER = new Intl.Segmenter('zh-CN', { granularity: 'word' });

const SINGLE_CHAR_ZH_STOPWORDS = new Set([
  '的',
  '了',
  '着',
  '过',
  '在',
  '是',
  '有',
  '和',
  '与',
  '或',
  '也',
  '就',
  '都',
  '而',
  '及',
  '被',
  '把',
  '让',
  '给',
  '向',
  '往',
  '从',
  '对',
  '为',
  '之',
  '乎',
  '者',
  '啊',
  '呀',
  '呢',
  '吧',
  '吗',
  '哦',
  '嗯',
  '哎',
  '哼',
  '哈',
  '嘛',
  '啦',
  '哇',
  '其',
  '所',
  '以',
  '于',
  '则',
  '便',
  '乃',
  '即',
  '此',
  '这',
  '那',
  '哪'
]);

const ENGLISH_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'to',
  'was',
  'with'
]);

const SINGLE_CJK_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/;
const HAS_CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

export interface SegmentOptions {
  extraTerms?: readonly string[];
  includeBigrams?: boolean;
}

function normalizeToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  return HAS_CJK_RE.test(trimmed) ? trimmed : trimmed.toLowerCase();
}

function isStopword(token: string): boolean {
  if (token.length === 1 && SINGLE_CHAR_ZH_STOPWORDS.has(token)) {
    return true;
  }
  if (!HAS_CJK_RE.test(token) && ENGLISH_STOPWORDS.has(token)) {
    return true;
  }
  return false;
}

/**
 * Segments mixed Chinese/English text using Node.js native Intl.Segmenter('zh-CN'),
 * filtering single-character Chinese stopwords and appending adjacent single-CJK bigrams
 * plus known entity terms so proper nouns (e.g. character names, artifact names) match reliably in FTS5.
 */
export function tokenizeForChineseFts(
  text: string,
  options: SegmentOptions = {}
): string[] {
  if (!text) {
    return [];
  }

  const includeBigrams = options.includeBigrams ?? true;
  const tokens: string[] = [];
  let prevSingleCjk: string | null = null;

  for (const seg of WORD_SEGMENTER.segment(text)) {
    if (!seg.isWordLike) {
      prevSingleCjk = null;
      continue;
    }

    const token = normalizeToken(seg.segment);
    if (!token || isStopword(token)) {
      prevSingleCjk = null;
      continue;
    }

    tokens.push(token);

    if (includeBigrams && SINGLE_CJK_RE.test(token)) {
      if (prevSingleCjk !== null) {
        tokens.push(`${prevSingleCjk}${token}`);
      }
      prevSingleCjk = token;
    } else {
      prevSingleCjk = null;
    }
  }

  if (options.extraTerms && options.extraTerms.length > 0) {
    const lowerText = text.toLowerCase();
    for (const term of options.extraTerms) {
      const clean = term.trim();
      if (clean.length >= 2 && lowerText.includes(clean.toLowerCase())) {
        tokens.push(normalizeToken(clean));
      }
    }
  }

  return tokens;
}

export function segmentChineseForFts(
  text: string,
  options: SegmentOptions = {}
): string {
  return tokenizeForChineseFts(text, options).join(' ');
}

export function extractQueryKeywords(
  text: string,
  options: {
    extraTerms?: readonly string[];
    maxTerms?: number;
  } = {}
): string[] {
  const maxTerms = options.maxTerms ?? 24;
  const rawTokens = tokenizeForChineseFts(text, {
    extraTerms: options.extraTerms,
    includeBigrams: true
  });

  const multiChar: string[] = [];
  const singleChar: string[] = [];
  const seen = new Set<string>();

  for (const token of rawTokens) {
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    if (token.length >= 2) {
      multiChar.push(token);
    } else {
      singleChar.push(token);
    }
  }

  // Prefer multi-character phrases/words first; fall back to single chars only if sparse.
  const combined =
    multiChar.length >= 4 ? multiChar : [...multiChar, ...singleChar];

  return combined.slice(0, Math.max(1, maxTerms));
}

export function buildFtsOrQuery(terms: readonly string[]): string {
  const cleaned: string[] = [];
  const seen = new Set<string>();

  for (const raw of terms) {
    const token = raw.replace(/["'*():^]/g, '').trim();
    if (
      !token ||
      token === 'AND' ||
      token === 'OR' ||
      token === 'NOT' ||
      !/[\p{L}\p{N}]/u.test(token) ||
      seen.has(token)
    ) {
      continue;
    }
    seen.add(token);
    cleaned.push(token);
  }

  return cleaned.join(' OR ');
}

export function chunkTextForMemory(
  text: string,
  options: {
    maxChunkChars?: number;
    overlapChars?: number;
  } = {}
): string[] {
  const clean = text.trim();
  if (!clean) {
    return [];
  }

  const maxChunkChars = Math.max(80, options.maxChunkChars ?? 450);
  const overlapChars = Math.max(0, Math.min(maxChunkChars - 20, options.overlapChars ?? 80));

  if (clean.length <= maxChunkChars) {
    return [clean];
  }

  const paragraphs = clean
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let buffer = '';
  let hasPendingContent = false;

  const pushChunkWithOverlap = (chunk: string) => {
    chunks.push(chunk);
    hasPendingContent = false;
    if (overlapChars > 0) {
      buffer = chunk.slice(Math.max(0, chunk.length - overlapChars));
    } else {
      buffer = '';
    }
  };

  for (const para of paragraphs) {
    if (para.length > maxChunkChars) {
      if (hasPendingContent && buffer.trim()) {
        chunks.push(buffer.trim());
      }
      buffer = '';
      hasPendingContent = false;
      let start = 0;
      while (start < para.length) {
        const end = Math.min(para.length, start + maxChunkChars);
        const piece = para.slice(start, end).trim();
        if (piece) {
          chunks.push(piece);
        }
        if (end >= para.length) {
          break;
        }
        start = Math.max(start + 1, end - overlapChars);
      }
      continue;
    }

    const candidate = buffer ? `${buffer}\n${para}` : para;
    if (candidate.length <= maxChunkChars) {
      buffer = candidate;
      hasPendingContent = true;
    } else {
      if (hasPendingContent && buffer.trim()) {
        pushChunkWithOverlap(buffer.trim());
      }
      const nextCandidate = buffer ? `${buffer}\n${para}` : para;
      if (nextCandidate.length <= maxChunkChars) {
        buffer = nextCandidate;
      } else {
        buffer = para;
      }
      hasPendingContent = true;
    }
  }

  if (hasPendingContent && buffer.trim()) {
    chunks.push(buffer.trim());
  }

  return chunks;
}
