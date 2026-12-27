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

export interface VolumeWaveGuidance {
  batchLocalStart: number;
  batchLocalEnd: number;
  estimatedVolumeChapters: number;
  startPct: number;
  endPct: number;
  stageLabel: string;
  stageGuidance: string;
  pacingLabel: string;
  summaryLine: string;
}

const PACING_STYLE_COPY: Record<
  'balanced' | 'accelerate' | 'breathe',
  { label: string; guidance: string }
> = {
  balanced: {
    label: '均衡波浪',
    guidance: '按照“铺垫—试探—冲突升级—阶段释放/反转—新钩子”交替排布，严禁连续多章原地铺垫或连续纯打斗。'
  },
  accelerate: {
    label: '加快冲突',
    guidance: '压缩纯过渡描写，每章尽早抛出实质阻力、利益博弈或身份危机，至少每 2 章完成一次小高潮或局势反转。'
  },
  breathe: {
    label: '放缓铺垫',
    guidance: '留出足够的人物相处、市井/环境质感与暗线埋设空间，用细节张力蓄力，为后续大冲突抬高势能。'
  }
};

/**
 * Computes relative volume progress band (0-25% / 25-60% / 60-85% / 85-100%)
 * and stage pacing directive for P2 batch chapter outline generation.
 */
export function computeVolumeWaveGuidance(input: {
  existingVolumeChaptersCount: number;
  batchCount: number;
  estimatedVolumeChapters: number;
  pacingStyle?: 'balanced' | 'accelerate' | 'breathe';
}): VolumeWaveGuidance {
  const safeCount = Math.max(1, Math.round(input.batchCount));
  const localStart = Math.max(1, Math.round(input.existingVolumeChaptersCount) + 1);
  const localEnd = localStart + safeCount - 1;
  const estimated = Math.max(
    localEnd,
    Math.round(input.estimatedVolumeChapters > 0 ? input.estimatedVolumeChapters : localEnd)
  );
  const startPct = Math.min(100, Math.round(((localStart - 1) / estimated) * 100));
  const endPct = Math.min(100, Math.round((localEnd / estimated) * 100));
  const midPct = (startPct + endPct) / 2;

  let stageLabel: string;
  let stageGuidance: string;
  if (midPct < 25) {
    stageLabel = '开局立钩期（0%–25%）';
    stageGuidance = '确立主角眼前困境、世界硬规则代价与本卷核心阻力，尽早埋设 1–2 条主线/本卷伏笔。';
  } else if (midPct < 60) {
    stageLabel = '试探交锋期（25%–60%）';
    stageGuidance = '推动支线汇聚、势力试探与情报升级，穿插阶段性小高潮与一次格局拓展，禁止每章重复相同套路铺垫。';
  } else if (midPct < 85) {
    stageLabel = '中盘反转期（60%–85%）';
    stageGuidance = '安排关键反转或代价显现，打破前期平衡，让矛盾逼近临界点并回收部分次要伏笔。';
  } else {
    stageLabel = '卷末高潮期（85%–100%）';
    stageGuidance = '集中引爆本卷核心冲突完成大高潮与阶段性胜负代价，回收本卷主伏笔，并在尾章自然铺设下一卷过渡钩子。';
  }

  const style = PACING_STYLE_COPY[input.pacingStyle ?? 'balanced'];
  const summaryLine = `本卷第 ${localStart}–${localEnd} / 预计 ${estimated} 章（进度 ${startPct}%–${endPct}% · ${stageLabel} · 节奏倾向：${style.label}）\n阶段要求：${stageGuidance}\n节奏要求：${style.guidance}`;
  return {
    batchLocalStart: localStart,
    batchLocalEnd: localEnd,
    estimatedVolumeChapters: estimated,
    startPct,
    endPct,
    stageLabel,
    stageGuidance,
    pacingLabel: style.label,
    summaryLine
  };
}

export type VolumeLifecycleGuidance =
  | {
      kind: 'volume_completed_checklist';
      volumeId: string;
      volumeIndex: number;
      nextVolumeId: string | null;
      nextVolumeIndex: number | null;
      nextVolumeTitle: string | null;
    }
  | {
      kind: 'mid_volume_low_buffer';
      volumeId: string;
      volumeIndex: number;
      unwrittenPlannedCount: number;
      remainingToEstimate: number;
      recommendedBatchCount: number;
    };

/**
 * Determines whether the active volume should display a mid-volume expansion nudge
 * or a volume-completion closure checklist (audit -> .anfbook backup -> next volume).
 */
export function computeVolumeLifecycleGuidance(input: {
  volume: { id: string; volumeIndex: number; summaryText: string };
  volumeChapters: ReadonlyArray<{ status: string; activeVersionId: string | null }>;
  allVolumes: ReadonlyArray<{ id: string; volumeIndex: number; title: string }>;
  estimatedVolumeChapters: number | null;
}): VolumeLifecycleGuidance | null {
  const { volume, volumeChapters, allVolumes, estimatedVolumeChapters } = input;
  const total = volumeChapters.length;
  if (total === 0) {
    return null;
  }

  const allFinalized = volumeChapters.every((ch) => ch.status === 'finalized');
  if (allFinalized && volume.summaryText.trim().length > 0) {
    const nextVol =
      [...allVolumes]
        .filter((v) => v.volumeIndex > volume.volumeIndex)
        .sort((a, b) => a.volumeIndex - b.volumeIndex)[0] ?? null;
    return {
      kind: 'volume_completed_checklist',
      volumeId: volume.id,
      volumeIndex: volume.volumeIndex,
      nextVolumeId: nextVol?.id ?? null,
      nextVolumeIndex: nextVol?.volumeIndex ?? null,
      nextVolumeTitle: nextVol?.title ?? null
    };
  }

  const unwrittenPlannedCount = volumeChapters.filter(
    (ch) => ch.status === 'planned' && !ch.activeVersionId
  ).length;
  if (
    estimatedVolumeChapters !== null &&
    total < estimatedVolumeChapters &&
    unwrittenPlannedCount <= 3
  ) {
    const remainingToEstimate = estimatedVolumeChapters - total;
    return {
      kind: 'mid_volume_low_buffer',
      volumeId: volume.id,
      volumeIndex: volume.volumeIndex,
      unwrittenPlannedCount,
      remainingToEstimate,
      recommendedBatchCount: Math.min(8, Math.max(5, Math.min(remainingToEstimate, 6)))
    };
  }

  return null;
}
