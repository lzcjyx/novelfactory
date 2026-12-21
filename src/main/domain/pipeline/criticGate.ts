import type { LlmClientPort } from '@main/domain/ports';
import {
  buildCriticPrompt,
  formatSceneBeats
} from '@main/domain/prompts';
import { analyzeStyle } from '@main/domain/style/styleGuard';
import {
  CriticReportSchema,
  normalizeCriticReportPayload,
  type CriticReport,
  type SceneBeat
} from '@shared/contracts/pipeline';
import type {
  BookRecord,
  ChapterRecord,
  StyleGuardReport,
  TokenUsage
} from '@shared/types/domain';

export interface CriticGateInput {
  book: BookRecord;
  chapter: ChapterRecord;
  draftProse: string;
  beats: readonly SceneBeat[];
  worldAndLoreFacts: string;
  characterSnapshotsFacts: string;
  prevChapterTailSummary: string;
  povCharacterName?: string;
  nonPovCharacterNames?: readonly string[];
  customBannedPhrases?: readonly string[];
  passThreshold?: number;
  wordToleranceRatio?: number;
  runId?: string;
  abortSignal?: AbortSignal;
}

export interface EvaluatedCriticReport extends CriticReport {
  passThreshold: number;
  criticalCount: number;
  localRuleReport: StyleGuardReport;
}

export interface CriticGateOutput {
  report: EvaluatedCriticReport;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  repaired: boolean;
}

export class CriticGate {
  constructor(private readonly llm: LlmClientPort) {}

  async evaluate(input: CriticGateInput): Promise<CriticGateOutput> {
    const passThreshold = input.passThreshold ?? 75;

    // Step 4a: Deterministic local style & rule pre-check (zero LLM tokens)
    const localRuleReport = analyzeStyle({
      prose: input.draftProse,
      povMode: input.book.povMode,
      povCharacterName: input.povCharacterName,
      nonPovCharacterNames: input.nonPovCharacterNames,
      customBannedPhrases: input.customBannedPhrases,
      targetChapterWords: input.book.targetChapterWords,
      wordToleranceRatio: input.wordToleranceRatio ?? 0.25
    });

    const localWarningsText =
      localRuleReport.warnings.length > 0
        ? localRuleReport.warnings.map((w, idx) => `${idx + 1}. ${w}`).join('\n')
        : '（本地规则预检未发现字数、禁词、视角或重复警告）';

    const prompt = buildCriticPrompt({
      passThreshold,
      povMode: input.book.povMode,
      worldAndLoreFacts: input.worldAndLoreFacts,
      characterSnapshotsFacts: input.characterSnapshotsFacts,
      chapterBeatsFormatted: formatSceneBeats(input.beats),
      prevChapterTailSummary: input.prevChapterTailSummary,
      localRuleWarnings: localWarningsText,
      chapterIndex: input.chapter.chapterIndex,
      draftProse: input.draftProse
    });

    // Step 4b: Deep LLM logic/OOC/style audit
    const response = await this.llm.generateStructuredJsonForRole('critic', {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: CriticReportSchema,
      schemaName: 'chapter_critic_report',
      schemaDescription:
        'Audit report scoring consistency, OOC, pacing, and prose quality with actionable issues.',
      normalize: normalizeCriticReportPayload,
      abortSignal: input.abortSignal,
      metadata: {
        bookId: input.book.id,
        chapterId: input.chapter.id,
        pipelineRunId: input.runId,
        agentRole: 'critic'
      }
    });

    // Deterministically enforce blocking gate regardless of LLM self-reported `passed`.
    const criticalCount = response.data.issues.filter(
      (issue) => issue.severity === 'critical'
    ).length;
    const enforcedPassed =
      response.data.total_score >= passThreshold && criticalCount === 0;

    return {
      report: {
        ...response.data,
        passed: enforcedPassed,
        passThreshold,
        criticalCount,
        localRuleReport
      },
      model: response.model,
      providerId: response.providerId,
      usage: response.usage,
      costUsd: response.costUsd,
      repaired: response.repaired
    };
  }
}
