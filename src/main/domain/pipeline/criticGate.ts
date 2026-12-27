import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import {
  buildCriticPrompt,
  formatSceneBeats
} from '@main/domain/prompts';
import { analyzeStyle } from '@main/domain/style/styleGuard';
import { LONG_CHAPTER_WORD_THRESHOLD } from '@shared/presets/genres';
import {
  CriticReportSchema,
  normalizeCriticReportPayload,
  type CriticIssue,
  type CriticReport,
  type SceneBeat
} from '@shared/contracts/pipeline';
import type {
  BetaReaderReport,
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
  enforceMinWords?: boolean;
  minWordCount?: number;
  runId?: string;
  abortSignal?: AbortSignal;
}

export interface EvaluatedCriticReport extends CriticReport {
  passThreshold: number;
  criticalCount: number;
  localRuleReport: StyleGuardReport;
  betaReaderReport?: BetaReaderReport | null;
}

export interface CriticGateOutput {
  report: EvaluatedCriticReport;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  repaired: boolean;
}

function resolveEffectiveMinWordCount(input: CriticGateInput): number | undefined {
  if (input.minWordCount !== undefined && input.minWordCount > 0) {
    return Math.round(input.minWordCount);
  }
  const shouldEnforce =
    input.enforceMinWords === true ||
    (input.enforceMinWords !== false &&
      input.book.targetChapterWords >= LONG_CHAPTER_WORD_THRESHOLD);
  if (!shouldEnforce) {
    return undefined;
  }
  const tolerance = input.wordToleranceRatio ?? 0.25;
  const ratioMin = Math.max(100, Math.floor(input.book.targetChapterWords * (1 - tolerance)));
  return input.book.targetChapterWords >= LONG_CHAPTER_WORD_THRESHOLD
    ? Math.max(LONG_CHAPTER_WORD_THRESHOLD, ratioMin)
    : ratioMin;
}

export class CriticGate {
  constructor(
    private readonly llm: LlmClientPort,
    private readonly options: { promptResolver?: PromptTemplateResolverPort | null } = {}
  ) {}

  async evaluate(input: CriticGateInput): Promise<CriticGateOutput> {
    const passThreshold = input.passThreshold ?? 75;
    const effectiveMinWordCount = resolveEffectiveMinWordCount(input);

    // Step 4a: Deterministic local style & rule pre-check (zero LLM tokens)
    const localRuleReport = analyzeStyle({
      prose: input.draftProse,
      povMode: input.book.povMode,
      povCharacterName: input.povCharacterName,
      nonPovCharacterNames: input.nonPovCharacterNames,
      customBannedPhrases: input.customBannedPhrases,
      targetChapterWords: input.book.targetChapterWords,
      wordToleranceRatio: input.wordToleranceRatio ?? 0.25,
      ...(effectiveMinWordCount !== undefined ? { minWordCount: effectiveMinWordCount } : {})
    });

    const localWarningsText =
      localRuleReport.warnings.length > 0
        ? localRuleReport.warnings.map((w, idx) => `${idx + 1}. ${w}`).join('\n')
        : '（本地规则预检未发现字数、禁词、视角或重复警告）';

    const override = this.options.promptResolver?.resolve('consistency_and_style_critic');
    const prompt = buildCriticPrompt({
      passThreshold,
      povMode: input.book.povMode,
      worldAndLoreFacts: input.worldAndLoreFacts,
      characterSnapshotsFacts: input.characterSnapshotsFacts,
      chapterBeatsFormatted: formatSceneBeats(input.beats),
      prevChapterTailSummary: input.prevChapterTailSummary,
      localRuleWarnings: localWarningsText,
      chapterIndex: input.chapter.chapterIndex,
      draftProse: input.draftProse,
      ...(override
        ? {
            systemTemplateOverride: override.systemTemplate,
            userTemplateOverride: override.userTemplate
          }
        : {})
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

    const enforcedIssues: CriticIssue[] = [...response.data.issues];
    let overallRepairPrompt = response.data.overall_repair_prompt;

    // Deterministically block chapters falling below the enforced minimum word count.
    if (
      effectiveMinWordCount !== undefined &&
      localRuleReport.wordCount < effectiveMinWordCount
    ) {
      const shortfall = effectiveMinWordCount - localRuleReport.wordCount;
      enforcedIssues.unshift({
        severity: 'critical',
        category: 'transition_jump',
        quote: `（全章实际字数 ${localRuleReport.wordCount} 字）`,
        explanation: `正文字数严重不足：实际 ${localRuleReport.wordCount} 字，低于最低硬性要求 ${effectiveMinWordCount} 字（尚缺 ${shortfall} 字）。`,
        fix_instruction: `严禁删减或概括现有剧情！请完整保留已有场景与伏笔，在既有节拍内深化具体动作细节、多轮带潜台词的对话交锋、环境感官氛围及角色心理推演，净增至少 ${shortfall} 字（严禁堆砌形容词注水）。`
      });
      const expandNote = `【硬性篇幅要求】当前正文仅 ${localRuleReport.wordCount} 字，必须扩写至至少 ${effectiveMinWordCount} 字以上，严禁缩写既有情节。`;
      overallRepairPrompt = overallRepairPrompt?.trim()
        ? `${expandNote}\n${overallRepairPrompt.trim()}`
        : expandNote;
    }

    // Deterministically enforce blocking gate regardless of LLM self-reported `passed`.
    const criticalCount = enforcedIssues.filter(
      (issue) => issue.severity === 'critical'
    ).length;
    const enforcedPassed =
      response.data.total_score >= passThreshold && criticalCount === 0;

    return {
      report: {
        ...response.data,
        issues: enforcedIssues,
        overall_repair_prompt: overallRepairPrompt,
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
