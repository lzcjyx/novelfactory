/**
 * Shared volume-sizing helpers calibrated to ~25–30 chapters / ~150k words per volume
 * (so a 1,000,000-word book with 5,500-word chapters recommends ~7 volumes).
 */
export const TARGET_WORDS_PER_VOLUME = 150_000;
export const TARGET_CHAPTERS_PER_VOLUME = 27;

export function recommendVolumeCount(
  targetTotalWords: number,
  targetChapterWords: number
): number {
  const safeTotal = Math.max(10_000, Number.isFinite(targetTotalWords) ? targetTotalWords : 500_000);
  const safeChapter = Math.max(300, Number.isFinite(targetChapterWords) ? targetChapterWords : 5_500);
  const wordsPerVolume = Math.max(
    safeChapter * TARGET_CHAPTERS_PER_VOLUME,
    TARGET_WORDS_PER_VOLUME
  );
  return Math.max(1, Math.min(20, Math.ceil(safeTotal / wordsPerVolume)));
}

export function estimateAvgChaptersPerVolume(
  targetTotalWords: number,
  targetChapterWords: number,
  volumeCount: number
): number {
  const safeTotal = Math.max(1_000, Number.isFinite(targetTotalWords) ? targetTotalWords : 500_000);
  const safeChapter = Math.max(300, Number.isFinite(targetChapterWords) ? targetChapterWords : 5_500);
  const safeVols = Math.max(1, Number.isFinite(volumeCount) ? volumeCount : 1);
  return Math.max(1, Math.round(safeTotal / safeVols / safeChapter));
}

export function parseVolumeEstimatedChapters(outlineJson: string): number | null {
  try {
    const parsed = JSON.parse(outlineJson) as { estimated_chapters?: unknown };
    if (
      typeof parsed?.estimated_chapters === 'number' &&
      Number.isFinite(parsed.estimated_chapters) &&
      parsed.estimated_chapters > 0
    ) {
      return Math.round(parsed.estimated_chapters);
    }
    return null;
  } catch {
    return null;
  }
}
