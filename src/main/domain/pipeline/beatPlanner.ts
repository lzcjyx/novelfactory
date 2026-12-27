import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import { LONG_CHAPTER_WORD_THRESHOLD } from '@shared/presets/genres';
import {
  BeatPlanResultSchema,
  type BeatPlanResult,
  type SceneBeat
} from '@shared/contracts/pipeline';
import type {
  BookRecord,
  ChapterRecord,
  TokenUsage
} from '@shared/types/domain';
import { buildBeatPlannerPrompt } from '@main/domain/prompts';
import type { ResolvedChapterArcMeta } from '@shared/utils/chapterArcMeta';

export interface BeatPlannerInput {
  book: BookRecord;
  chapter: ChapterRecord;
  chapterArcMeta?: ResolvedChapterArcMeta;
  prevChapterHook?: string;
  prevChapterTailProse: string;
  featuredCharacterSnapshots: string;
  triggeredLoreCompact: string;
  runId?: string;
  abortSignal?: AbortSignal;
}

export interface BeatPlannerOutput {
  result: BeatPlanResult;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  repaired: boolean;
}

/**
 * Rebalances beat word budgets deterministically when the planner LLM returns
 * beat quotas whose sum falls short of the chapter target (or wildly exceeds it).
 * Preserves relative pacing weights across beats.
 */
export function rebalanceBeatTargetWords(
  beats: readonly SceneBeat[],
  targetChapterWords: number
): SceneBeat[] {
  if (beats.length === 0) {
    return [];
  }
  const safeTarget = Math.max(200, Math.round(targetChapterWords));
  const desiredMinTotal =
    safeTarget >= LONG_CHAPTER_WORD_THRESHOLD
      ? Math.max(5100, safeTarget)
      : safeTarget;
  const maxAllowedTotal = Math.ceil(desiredMinTotal * 1.15);

  const weights = beats.map((b) => Math.max(100, b.target_words));
  const currentTotal = weights.reduce((acc, n) => acc + n, 0);

  if (currentTotal >= desiredMinTotal && currentTotal <= maxAllowedTotal) {
    return beats.map((beat, idx) => ({
      ...beat,
      beat_index: idx + 1
    }));
  }

  const desiredTotal =
    currentTotal < desiredMinTotal ? desiredMinTotal : Math.ceil(desiredMinTotal * 1.06);
  const scale = desiredTotal / currentTotal;
  const scaled = weights.map((w) => Math.max(100, Math.floor((w * scale) / 10) * 10));
  let remainder = desiredTotal - scaled.reduce((acc, n) => acc + n, 0);

  // Distribute remainder evenly onto beats (starting from the middle/heavier beats)
  let cursor = 0;
  while (remainder > 0) {
    scaled[cursor % scaled.length]! += Math.min(remainder, 50);
    remainder -= Math.min(remainder, 50);
    cursor += 1;
  }
  while (remainder < 0) {
    const idx = cursor % scaled.length;
    if (scaled[idx]! > 100) {
      const dec = Math.min(-remainder, scaled[idx]! - 100, 50);
      scaled[idx]! -= dec;
      remainder += dec;
    }
    cursor += 1;
    if (cursor > scaled.length * 1000) {
      break;
    }
  }

  return beats.map((beat, idx) => ({
    ...beat,
    beat_index: idx + 1,
    target_words: scaled[idx]!
  }));
}

export class BeatPlanner {
  constructor(
    private readonly llm: LlmClientPort,
    private readonly options: { promptResolver?: PromptTemplateResolverPort | null } = {}
  ) {}

  async plan(input: BeatPlannerInput): Promise<BeatPlannerOutput> {
    const override = this.options.promptResolver?.resolve('chapter_beat_planner');
    const prompt = buildBeatPlannerPrompt({
      genrePreset: input.book.genrePreset,
      prevChapterIndex: Math.max(0, input.chapter.chapterIndex - 1),
      prevChapterTailProse: input.prevChapterTailProse,
      prevChapterHook: input.prevChapterHook,
      chapterIndex: input.chapter.chapterIndex,
      chapterTitle: input.chapter.title,
      chapterOutlineBrief: input.chapter.outlineBrief,
      plannedChapterHook: input.chapterArcMeta?.chapterHook,
      featuredCharacterNames: input.chapterArcMeta?.featuredCharacterNames,
      foreshadowingActions: input.chapterArcMeta?.foreshadowingActions,
      targetChapterWords: input.book.targetChapterWords,
      featuredCharacterSnapshots: input.featuredCharacterSnapshots,
      triggeredLoreCompact: input.triggeredLoreCompact,
      ...(override
        ? {
            systemTemplateOverride: override.systemTemplate,
            userTemplateOverride: override.userTemplate
          }
        : {})
    });

    const response = await this.llm.generateStructuredJsonForRole('planner', {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: BeatPlanResultSchema,
      schemaName: 'chapter_beat_plan',
      schemaDescription:
        'Structured scene beats with continuity warning, spoiler boundaries, and balanced target_words summing to the chapter target.',
      abortSignal: input.abortSignal,
      metadata: {
        bookId: input.book.id,
        chapterId: input.chapter.id,
        pipelineRunId: input.runId,
        agentRole: 'planner'
      }
    });

    const normalizedBeats = rebalanceBeatTargetWords(
      response.data.beats,
      input.book.targetChapterWords
    );

    return {
      result: {
        continuity_warning: response.data.continuity_warning,
        beats: normalizedBeats
      },
      model: response.model,
      providerId: response.providerId,
      usage: response.usage,
      costUsd: response.costUsd,
      repaired: response.repaired
    };
  }
}
