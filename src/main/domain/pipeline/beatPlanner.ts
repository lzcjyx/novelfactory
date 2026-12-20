import type { LlmClientPort } from '@main/domain/ports';
import {
  BeatPlanResultSchema,
  type BeatPlanResult
} from '@shared/contracts/pipeline';
import type {
  BookRecord,
  ChapterRecord,
  TokenUsage
} from '@shared/types/domain';
import { buildBeatPlannerPrompt } from '@main/domain/prompts';

export interface BeatPlannerInput {
  book: BookRecord;
  chapter: ChapterRecord;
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

export class BeatPlanner {
  constructor(private readonly llm: LlmClientPort) {}

  async plan(input: BeatPlannerInput): Promise<BeatPlannerOutput> {
    const prompt = buildBeatPlannerPrompt({
      genrePreset: input.book.genrePreset,
      prevChapterIndex: Math.max(0, input.chapter.chapterIndex - 1),
      prevChapterTailProse: input.prevChapterTailProse,
      chapterIndex: input.chapter.chapterIndex,
      chapterTitle: input.chapter.title,
      chapterOutlineBrief: input.chapter.outlineBrief,
      targetChapterWords: input.book.targetChapterWords,
      featuredCharacterSnapshots: input.featuredCharacterSnapshots,
      triggeredLoreCompact: input.triggeredLoreCompact
    });

    const response = await this.llm.generateStructuredJsonForRole('planner', {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: BeatPlanResultSchema,
      schemaName: 'chapter_beat_plan',
      schemaDescription:
        '3-5 structured scene beats with continuity warning and spoiler boundaries.',
      abortSignal: input.abortSignal,
      metadata: {
        bookId: input.book.id,
        chapterId: input.chapter.id,
        pipelineRunId: input.runId,
        agentRole: 'planner'
      }
    });

    const normalizedBeats = response.data.beats.map((beat, idx) => ({
      ...beat,
      beat_index: idx + 1
    }));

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
