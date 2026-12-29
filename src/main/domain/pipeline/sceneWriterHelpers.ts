import { countProseWords } from '@main/domain/style/styleGuard';
import { LONG_CHAPTER_WORD_THRESHOLD } from '@shared/presets/genres';
import type { SceneBeat } from '@shared/contracts/pipeline';
import type { TokenUsage } from '@shared/types/domain';

export function isRetryableStreamError(err: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted || !err || typeof err !== 'object') {
    return false;
  }
  const candidate = err as { retryable?: unknown; code?: unknown; name?: unknown };
  if (candidate.code === 'ABORTED' || candidate.name === 'AbortError') {
    return false;
  }
  return candidate.retryable === true;
}

export function isTruncatedFinishReason(finishReason?: string): boolean {
  return typeof finishReason === 'string' && /^(length|max_tokens)$/i.test(finishReason);
}

export function redactRetryReasonMessage(input: string): string {
  return input
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1***REDACTED***')
    .replace(
      /(\b(?:x-goog-api-key|x-api-key|api[_-]?key|access[_-]?token)\b["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi,
      '$1***REDACTED***'
    )
    .replace(/([?&](?:key|api[_-]?key|token)=)([^&\s"']+)/gi, '$1***REDACTED***')
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, 'AIza***REDACTED***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***REDACTED***')
    .replace(/\bpk-[A-Za-z0-9_-]{8,}\b/g, 'pk-***REDACTED***');
}

export function formatRetryReason(code: string, err: unknown): string {
  const rawMessage =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : '';
  const compact = redactRetryReasonMessage(rawMessage.replace(/\s+/g, ' ').trim());
  if (!compact || compact === code) {
    return code;
  }
  const clipped = Array.from(compact).slice(0, 80).join('');
  return `${code}（${clipped}）`;
}

export function emptyUsage(): TokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0
  };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens
  };
}

export function sliceTailCodepoints(text: string, count: number): string {
  const cp = Array.from(text);
  return cp.length > count ? cp.slice(-count).join('') : text;
}

export function sliceHeadCodepoints(text: string, count: number): string {
  const cp = Array.from(text);
  return cp.length > count ? cp.slice(0, count).join('') : text;
}

export function computeWordRange(
  targetWords: number,
  toleranceRatio = 0.25,
  floorMinWords?: number
): { minWords: number; maxWords: number } {
  const safeTarget = Math.max(200, targetWords);
  const computedMin = Math.max(100, Math.floor(safeTarget * (1 - toleranceRatio)));
  const minWords =
    floorMinWords !== undefined && floorMinWords > 0
      ? Math.max(computedMin, Math.round(floorMinWords))
      : computedMin;
  const maxWords = Math.max(minWords, Math.ceil(safeTarget * (1 + toleranceRatio)));
  return { minWords, maxWords };
}

export function resolveMinChapterWords(
  targetChapterWords: number,
  toleranceRatio = 0.25,
  explicitMinWords?: number
): number {
  if (explicitMinWords !== undefined && explicitMinWords > 0) {
    return Math.round(explicitMinWords);
  }
  const { minWords } = computeWordRange(targetChapterWords, toleranceRatio);
  return targetChapterWords >= LONG_CHAPTER_WORD_THRESHOLD
    ? Math.max(LONG_CHAPTER_WORD_THRESHOLD, minWords)
    : minWords;
}

export function shouldAutoExpand(
  targetChapterWords: number,
  explicitAutoExpand?: boolean
): boolean {
  if (explicitAutoExpand !== undefined) {
    return explicitAutoExpand;
  }
  return targetChapterWords >= LONG_CHAPTER_WORD_THRESHOLD;
}

export function formatChapterRoadmap(
  beats: readonly SceneBeat[],
  currentIndex: number
): string {
  return beats
    .map((b, idx) => {
      const status =
        idx < currentIndex
          ? '[已完成]'
          : idx === currentIndex
            ? '[当前正在撰写]'
            : '[待写，严禁提前消耗]';
      return `${status} 节拍${b.beat_index}（${b.scene_location}，约${b.target_words}字）：${b.goal_and_conflict}`;
    })
    .join('\n');
}

export function splitProseIntoBalancedChunks(
  prose: string,
  targetChunkCount: number
): string[] {
  const rawParagraphs = prose
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const paragraphs =
    rawParagraphs.length >= targetChunkCount
      ? rawParagraphs
      : prose
          .split(/\n+/)
          .map((p) => p.trim())
          .filter(Boolean);

  if (paragraphs.length <= 1 || targetChunkCount <= 1) {
    return [prose.trim()];
  }

  const chunkCount = Math.min(targetChunkCount, paragraphs.length);
  const totalWords = paragraphs.reduce((acc, p) => acc + countProseWords(p), 0);
  const targetPerChunk = totalWords / chunkCount;

  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;

  for (let i = 0; i < paragraphs.length; i += 1) {
    const p = paragraphs[i]!;
    const pWords = countProseWords(p);
    current.push(p);
    currentWords += pWords;

    const remainingParagraphs = paragraphs.length - (i + 1);
    const remainingChunks = chunkCount - (chunks.length + 1);
    if (
      remainingChunks > 0 &&
      (currentWords >= targetPerChunk || remainingParagraphs === remainingChunks)
    ) {
      chunks.push(current.join('\n\n'));
      current = [];
      currentWords = 0;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join('\n\n'));
  }
  return chunks;
}
