import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import {
  buildCriticPrompt,
  formatSceneBeats
} from '@main/domain/prompts';
import { analyzeStyle } from '@main/domain/style/styleGuard';
import { LONG_CHAPTER_WORD_THRESHOLD } from '@shared/presets/genres';
import { decideCriticPass, DEFAULT_CRITIC_THRESHOLD } from './criticDecision';
import { reviewPlants } from './plantReview';
import { reviewContinuity, type ContinuityFrame } from '@main/domain/memory/continuity';
import type { ContinuitySignal } from '@shared/contracts/continuity';
import { resolveChapterArcMeta } from '@shared/utils/chapterArcMeta';
import { getPlantTasks, type PlantEvidence, type PlantTask } from '@shared/utils/plantEvidence';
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
  plantTasks?: readonly PlantTask[];
  continuity?: ContinuityFrame;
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
  blockReason: string | null;
  localRuleReport: StyleGuardReport;
  plantEvidence?: PlantEvidence[];
  continuitySignals?: ContinuitySignal[];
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
    const passThreshold = input.passThreshold ?? DEFAULT_CRITIC_THRESHOLD;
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

    const signals = reviewContinuity(input.continuity, input.draftProse);
    const warnings = [...localRuleReport.warnings];
    for (const signal of signals) {
      const question = signal.kind === 'knowledge_gap' ? '如何获知' : '是否发生交接';
      warnings.push(`待核对（不是定论，不据此直接扣分）：${signal.prior}；本章「${signal.quote}」。请查${signal.actor}${question}，有前文依据则忽略。`);
    }
    const localWarningsText = warnings.map((w, idx) => `${idx + 1}. ${w}`).join('\n');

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

    const plants = reviewPlants(
      input.plantTasks ?? getPlantTasks(resolveChapterArcMeta(input.chapter).foreshadowingActions),
      input.draftProse
    );
    const enforcedIssues: CriticIssue[] = [...plants.issues, ...response.data.issues];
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

    return {
      report: {
        ...response.data,
        ...(plants.evidence.length ? { plantEvidence: plants.evidence } : {}),
        ...(signals.length ? { continuitySignals: signals } : {}),
        issues: enforcedIssues,
        overall_repair_prompt: overallRepairPrompt,
        ...decideCriticPass({ total_score: response.data.total_score, issues: enforcedIssues }, passThreshold),
        passThreshold,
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
