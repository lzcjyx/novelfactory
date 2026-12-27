import type {
  ChapterRecord,
  ChapterVersionRecord,
  ForeshadowingRecord,
  VolumePacingPoint,
  VolumePacingReport
} from '@shared/types/domain';

interface ParsedCriticDims {
  totalScore: number | null;
  passed: boolean | null;
  betaReaderScore: number | null;
  betaReaderDropOffRisk: 'low' | 'medium' | 'high' | null;
  dimensions: {
    world: number;
    character: number;
    pacing: number;
    style: number;
  } | null;
}

function parseCriticReportSafe(raw: string | null | undefined): ParsedCriticDims {
  if (!raw) {
    return {
      totalScore: null,
      passed: null,
      betaReaderScore: null,
      betaReaderDropOffRisk: null,
      dimensions: null
    };
  }
  try {
    const parsed = JSON.parse(raw) as {
      total_score?: unknown;
      passed?: unknown;
      betaReaderReport?: {
        total_score?: unknown;
        drop_off_risk?: unknown;
      } | null;
      dimension_scores?: {
        world_consistency?: unknown;
        character_ooc_and_info_gap?: unknown;
        pacing_and_transition?: unknown;
        prose_style_and_pov?: unknown;
      };
    };
    const totalScore =
      typeof parsed.total_score === 'number' && Number.isFinite(parsed.total_score)
        ? parsed.total_score
        : null;
    const passed = typeof parsed.passed === 'boolean' ? parsed.passed : null;
    const br = parsed.betaReaderReport;
    const betaReaderScore =
      br && typeof br.total_score === 'number' && Number.isFinite(br.total_score)
        ? br.total_score
        : null;
    const betaReaderDropOffRisk =
      br &&
      (br.drop_off_risk === 'low' ||
        br.drop_off_risk === 'medium' ||
        br.drop_off_risk === 'high')
        ? br.drop_off_risk
        : null;
    const d = parsed.dimension_scores;
    const dimensions =
      d &&
      typeof d.world_consistency === 'number' &&
      typeof d.character_ooc_and_info_gap === 'number' &&
      typeof d.pacing_and_transition === 'number' &&
      typeof d.prose_style_and_pov === 'number'
        ? {
            world: d.world_consistency,
            character: d.character_ooc_and_info_gap,
            pacing: d.pacing_and_transition,
            style: d.prose_style_and_pov
          }
        : null;
    return { totalScore, passed, betaReaderScore, betaReaderDropOffRisk, dimensions };
  } catch {
    return {
      totalScore: null,
      passed: null,
      betaReaderScore: null,
      betaReaderDropOffRisk: null,
      dimensions: null
    };
  }
}

export function analyzeVolumePacing(params: {
  volumeId: string;
  targetChapterWords: number;
  chapters: readonly ChapterRecord[];
  versionsById: ReadonlyMap<string, ChapterVersionRecord>;
  foreshadowing: readonly ForeshadowingRecord[];
  passThreshold?: number;
  overdueGapThreshold?: number;
}): VolumePacingReport {
  const safeTarget = Math.max(500, params.targetChapterWords || 5500);
  const passThreshold = params.passThreshold ?? 75;
  const overdueGapThreshold = params.overdueGapThreshold ?? 10;

  const sorted = [...params.chapters].sort((a, b) => a.chapterIndex - b.chapterIndex);

  const plantedByChapter = new Map<number, number>();
  const resolvedByChapter = new Map<number, number>();
  for (const fs of params.foreshadowing) {
    plantedByChapter.set(
      fs.plantedChapterIndex,
      (plantedByChapter.get(fs.plantedChapterIndex) ?? 0) + 1
    );
    if (fs.resolvedChapterIndex !== null) {
      resolvedByChapter.set(
        fs.resolvedChapterIndex,
        (resolvedByChapter.get(fs.resolvedChapterIndex) ?? 0) + 1
      );
    }
  }

  let totalWords = 0;
  let totalWrittenChapters = 0;
  let scoreSum = 0;
  let scoreCount = 0;
  let betaScoreSum = 0;
  let betaScoreCount = 0;
  let minCriticScore: number | null = null;
  let maxCriticScore: number | null = null;

  const points: VolumePacingPoint[] = sorted.map((ch) => {
    const activeVersion = ch.activeVersionId
      ? params.versionsById.get(ch.activeVersionId) ?? null
      : null;
    const wordCount = activeVersion
      ? activeVersion.contentMd.replace(/\s+/g, '').length
      : ch.wordCount;
    const isWritten = wordCount > 0 || Boolean(activeVersion);
    if (isWritten) {
      totalWrittenChapters += 1;
      totalWords += wordCount;
    }

    const critic = parseCriticReportSafe(activeVersion?.criticReportJson);
    if (critic.totalScore !== null) {
      scoreSum += critic.totalScore;
      scoreCount += 1;
      minCriticScore =
        minCriticScore === null
          ? critic.totalScore
          : Math.min(minCriticScore, critic.totalScore);
      maxCriticScore =
        maxCriticScore === null
          ? critic.totalScore
          : Math.max(maxCriticScore, critic.totalScore);
    }
    if (critic.betaReaderScore !== null) {
      betaScoreSum += critic.betaReaderScore;
      betaScoreCount += 1;
    }

    const wordRatio = Number((wordCount / safeTarget).toFixed(3));
    return {
      chapterId: ch.id,
      chapterIndex: ch.chapterIndex,
      title: ch.title,
      status: ch.status,
      wordCount,
      wordRatio,
      criticScore: critic.totalScore,
      criticPassed: critic.passed,
      betaReaderScore: critic.betaReaderScore,
      betaReaderDropOffRisk: critic.betaReaderDropOffRisk,
      dimensions: critic.dimensions,
      foreshadowingPlanted: plantedByChapter.get(ch.chapterIndex) ?? 0,
      foreshadowingResolved: resolvedByChapter.get(ch.chapterIndex) ?? 0,
      isWordDip: isWritten && wordCount < safeTarget * 0.78,
      isScoreDip: critic.totalScore !== null && critic.totalScore < passThreshold
    };
  });

  const latestWrittenIdx = points
    .filter((p) => p.wordCount > 0)
    .reduce((max, p) => Math.max(max, p.chapterIndex), 0);

  let overdueForeshadowingCount = 0;
  let longestUnresolvedGap = 0;
  if (latestWrittenIdx > 0) {
    for (const fs of params.foreshadowing) {
      if (fs.status === 'open' || fs.status === 'hinted') {
        const gap = Math.max(0, latestWrittenIdx - fs.lastReferencedChapter);
        if (gap > longestUnresolvedGap) {
          longestUnresolvedGap = gap;
        }
        if (gap >= overdueGapThreshold) {
          overdueForeshadowingCount += 1;
        }
      }
    }
  }

  return {
    volumeId: params.volumeId,
    targetChapterWords: safeTarget,
    totalWrittenChapters,
    totalWords,
    avgWords: totalWrittenChapters > 0 ? Math.round(totalWords / totalWrittenChapters) : 0,
    avgCriticScore: scoreCount > 0 ? Number((scoreSum / scoreCount).toFixed(1)) : null,
    avgBetaReaderScore:
      betaScoreCount > 0 ? Number((betaScoreSum / betaScoreCount).toFixed(1)) : null,
    minCriticScore,
    maxCriticScore,
    overdueForeshadowingCount,
    longestUnresolvedGap,
    points
  };
}
