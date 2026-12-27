import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import { buildBetaReaderPrompt } from '@main/domain/prompts';
import { BetaReaderReportSchema } from '@shared/contracts/pipeline';
import type {
  BetaReaderReport,
  BookRecord,
  ChapterRecord,
  ExportPlatformPreset,
  TokenUsage
} from '@shared/types/domain';

export interface BetaReaderInput {
  book: BookRecord;
  chapter: ChapterRecord;
  draftProse: string;
  prevChapterSummary: string;
  platformTaste?: ExportPlatformPreset;
  blockingThreshold?: number | null;
  role?: 'extractor' | 'planner' | 'critic';
  runId?: string;
  abortSignal?: AbortSignal;
}

export interface BetaReaderOutput {
  report: BetaReaderReport;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
}

function classifyDropOffRisk(score: number): 'low' | 'medium' | 'high' {
  if (score >= 78) return 'low';
  if (score >= 60) return 'medium';
  return 'high';
}

export class BetaReader {
  constructor(
    private readonly llm: LlmClientPort,
    private readonly options: {
      promptResolver?: PromptTemplateResolverPort | null;
    } = {}
  ) {}

  async evaluate(input: BetaReaderInput): Promise<BetaReaderOutput> {
    const platformTaste = input.platformTaste ?? 'standard';
    const role = input.role ?? 'extractor';
    const override = this.options.promptResolver?.resolve('beta_reader_review');

    const prompt = buildBetaReaderPrompt({
      chapterIndex: input.chapter.chapterIndex,
      chapterTitle: input.chapter.title,
      platformTaste,
      prevChapterSummary: input.prevChapterSummary,
      draftProse: input.draftProse,
      ...(override
        ? {
            systemTemplateOverride: override.systemTemplate,
            userTemplateOverride: override.userTemplate
          }
        : {})
    });

    const response = await this.llm.generateStructuredJsonForRole(role, {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: BetaReaderReportSchema,
      schemaName: 'beta_reader_report',
      schemaDescription:
        'Commercial web-novel reader-retention evaluation across opening grip, anticipation, payoff density, and hook strength.',
      abortSignal: input.abortSignal,
      metadata: {
        bookId: input.book.id,
        chapterId: input.chapter.id,
        pipelineRunId: input.runId,
        agentRole: role
      }
    });

    const dims = response.data.dimension_scores;
    const computedTotal = Math.round(
      Math.max(
        0,
        Math.min(
          100,
          dims.opening_grip +
            dims.anticipation_tension +
            dims.payoff_density +
            dims.hook_strength
        )
      )
    );
    const blockingThreshold = input.blockingThreshold ?? null;
    const blocked = blockingThreshold !== null && computedTotal < blockingThreshold;

    const report: BetaReaderReport = {
      ...response.data,
      total_score: computedTotal,
      platform_taste: platformTaste,
      is_golden_three: input.chapter.chapterIndex <= 3,
      drop_off_risk: classifyDropOffRisk(computedTotal),
      blocked
    };

    return {
      report,
      model: response.model,
      providerId: response.providerId,
      usage: response.usage,
      costUsd: response.costUsd
    };
  }
}
