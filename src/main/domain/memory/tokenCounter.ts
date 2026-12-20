const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_WORD_RE = /[A-Za-z0-9_]/;

/**
 * Deterministic token estimator calibrated for mixed Chinese/English novel prose.
 * Intentionally slightly conservative (~1 token per CJK char) so prompt budgets
 * stay safely within model context windows without native tokenizer binaries.
 */
export function estimateTokenCount(text: string): number {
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

  const asciiTokens =
    asciiWordRuns === 0
      ? 0
      : Math.max(asciiWordRuns, Math.ceil(asciiWordChars / 4));
  const otherTokens = Math.ceil(otherNonSpace * 0.5);

  return cjkCount + asciiTokens + otherTokens;
}

export function truncateTextToTokenBudget(
  text: string,
  maxTokens: number,
  options: { fromTail?: boolean; ellipsis?: string } = {}
): string {
  if (!text || maxTokens <= 0) {
    return '';
  }

  if (estimateTokenCount(text) <= maxTokens) {
    return text;
  }

  const fromTail = options.fromTail ?? false;
  const ellipsis = options.ellipsis ?? (fromTail ? '……\n' : '\n……');
  const ellipsisTokens = estimateTokenCount(ellipsis);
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
    if (estimateTokenCount(slice) <= targetTokens) {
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
