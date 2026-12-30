const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_WORD_RE = /[A-Za-z0-9_]/;

export type TokenModelFamily =
  | 'default'
  | 'deepseek'
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'qwen'
  | 'ollama';

export interface TokenCalibrationFactor {
  cjk: number;
  ascii: number;
  other: number;
}

/**
 * Empirical CJK/ASCII BPE calibration factors relative to the conservative baseline (`default`).
 * `default` stays strictly `1.0` so legacy callers & budget tests keep exact guarantees, while
 * callers supplying `modelFamily` / `modelId` recover ~20–35% wasted context headroom.
 */
export const MODEL_TOKEN_CALIBRATION: Readonly<Record<TokenModelFamily, TokenCalibrationFactor>> = {
  default: { cjk: 1.0, ascii: 1.0, other: 0.5 },
  deepseek: { cjk: 0.66, ascii: 0.95, other: 0.45 },
  gemini: { cjk: 0.68, ascii: 0.95, other: 0.45 },
  qwen: { cjk: 0.64, ascii: 0.95, other: 0.42 },
  openai: { cjk: 0.78, ascii: 0.95, other: 0.48 },
  claude: { cjk: 0.84, ascii: 0.98, other: 0.5 },
  ollama: { cjk: 0.72, ascii: 0.98, other: 0.48 }
};

export function resolveTokenModelFamily(modelId?: string | null): TokenModelFamily {
  const lower = (modelId ?? '').trim().toLowerCase();
  if (!lower) return 'default';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('claude') || lower.includes('anthropic')) return 'claude';
  if (lower.includes('qwen')) return 'qwen';
  if (
    lower.includes('gpt-') ||
    lower.includes('o1') ||
    lower.includes('o3') ||
    lower.includes('o4') ||
    lower.startsWith('openai/')
  ) {
    return 'openai';
  }
  if (lower.includes('llama') || lower.includes('mistral') || lower.includes('gemma')) {
    return 'ollama';
  }
  return 'default';
}

export interface EstimateTokenOptions {
  modelFamily?: TokenModelFamily;
  modelId?: string | null;
}

/**
 * Deterministic token estimator calibrated for mixed Chinese/English novel prose.
 * Defaults to a conservative ~1 token per CJK char when no model family is supplied,
 * or applies empirical per-family BPE factors to reclaim 20–35% context budget headroom.
 */
export function estimateTokenCount(
  text: string,
  options?: EstimateTokenOptions
): number {
  if (!text) {
    return 0;
  }

  let cjkCount = 0;
  let asciiWordChars = 0;
  let asciiWordRuns = 0;
  let otherNonSpace = 0;
  let inAsciiWord = false;

  for (const ch of text) {
    if (/\s/.test(ch)) {
      inAsciiWord = false;
      continue;
    }

    if (CJK_CHAR_RE.test(ch)) {
      inAsciiWord = false;
      cjkCount += 1;
      continue;
    }

    if (ASCII_WORD_RE.test(ch)) {
      if (!inAsciiWord) {
        asciiWordRuns += 1;
        inAsciiWord = true;
      }
      asciiWordChars += 1;
      continue;
    }

    inAsciiWord = false;
    otherNonSpace += 1;
  }

  const asciiTokensRaw =
    asciiWordRuns === 0
      ? 0
      : Math.max(asciiWordRuns, Math.ceil(asciiWordChars / 4));

  const family =
    options?.modelFamily ??
    (options?.modelId ? resolveTokenModelFamily(options.modelId) : 'default');
  if (family === 'default') {
    return cjkCount + asciiTokensRaw + Math.ceil(otherNonSpace * 0.5);
  }

  const factor = MODEL_TOKEN_CALIBRATION[family];
  return Math.max(
    1,
    Math.ceil(cjkCount * factor.cjk + asciiTokensRaw * factor.ascii + otherNonSpace * factor.other)
  );
}

export function truncateTextToTokenBudget(
  text: string,
  maxTokens: number,
  options: {
    fromTail?: boolean;
    ellipsis?: string;
    modelFamily?: TokenModelFamily;
    modelId?: string | null;
  } = {}
): string {
  if (!text || maxTokens <= 0) {
    return '';
  }

  const estimateOpts: EstimateTokenOptions | undefined =
    options.modelFamily || options.modelId
      ? { modelFamily: options.modelFamily, modelId: options.modelId }
      : undefined;

  if (estimateTokenCount(text, estimateOpts) <= maxTokens) {
    return text;
  }

  const fromTail = options.fromTail ?? false;
  const ellipsis = options.ellipsis ?? (fromTail ? '……\n' : '\n……');
  const ellipsisTokens = estimateTokenCount(ellipsis, estimateOpts);
  const targetTokens = Math.max(1, maxTokens - ellipsisTokens);
  const codepoints = Array.from(text);

  let low = 0;
  let high = codepoints.length;
  let best = 0;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const slice = fromTail
      ? codepoints.slice(codepoints.length - mid).join('')
      : codepoints.slice(0, mid).join('');
    if (estimateTokenCount(slice, estimateOpts) <= targetTokens) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (best <= 0) {
    return '';
  }

  const trimmedSlice = fromTail
    ? codepoints.slice(codepoints.length - best).join('')
    : codepoints.slice(0, best).join('');

  return fromTail ? `${ellipsis}${trimmedSlice}` : `${trimmedSlice}${ellipsis}`;
}
