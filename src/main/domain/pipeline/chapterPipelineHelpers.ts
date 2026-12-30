import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, ClockPort } from '@main/domain/ports';
import type { ContextAssemblyResult } from '@main/domain/memory/contextAssembler';
import type {
  PipelineStreamEvent,
  SceneBeat
} from '@shared/contracts/pipeline';
import type {
  BetaReaderSettings,
  BookRecord,
  ChapterRecord,
  ChapterVersionRecord,
  ChapterVersionSource,
  CharacterRecord,
  PipelineStage,
  TokenUsage,
  VolumeRecord
} from '@shared/types/domain';
import type { BetaReader } from './betaReader';
import type { CriticGate, EvaluatedCriticReport } from './criticGate';
import type { SceneWriter, SceneWriterCallbacks } from './sceneWriter';
import type { StateExtractorOutput } from './stateExtractor';

export interface ChapterPipelineOptions {
  passThreshold?: number;
  maxCriticRetries?: number;
  inputBudgetTokens?: number;
  segmentedThresholdWords?: number;
  wordToleranceRatio?: number;
  autoExpandUnderLength?: boolean;
  enforceMinWords?: boolean;
  minChapterWords?: number;
  arcChunkSize?: number;
  enableVolumeSummary?: boolean;
  interStageDelayMs?: number;
  betaReader?: BetaReaderSettings;
  tokenModelId?: string | null;
  writerCachedContentName?: string | null;
}

export interface ChapterPipelineCheckpoint {
  chapterIndex: number;
  stage: PipelineStage;
  retryCount: number;
}

export interface BudgetCheckResult {
  exceeded: boolean;
  reason?: string;
}

export interface ChapterPipelineRunInput {
  repo: BookRepositoryPort;
  book: BookRecord;
  volume: VolumeRecord;
  chapter: ChapterRecord;
  runId: string;
  startStage?: PipelineStage;
  initialRetryCount?: number;
  writeSource?: ChapterVersionSource;
  humanFeedback?: string;
  options?: ChapterPipelineOptions;
  abortSignal?: AbortSignal;
  budgetCheck?: () => BudgetCheckResult;
  onCostAccrued?: (costUsd: number) => void;
  onCheckpoint?: (checkpoint: ChapterPipelineCheckpoint) => void;
  onCommitInTransaction?: (committed: { wordCount: number; versionId: string }) => void;
  onEvent?: (event: PipelineStreamEvent) => void;
}

export type ChapterPipelineResult =
  | {
      outcome: 'finalized';
      chapter: ChapterRecord;
      version: ChapterVersionRecord;
      criticReport: EvaluatedCriticReport | null;
      extraction: StateExtractorOutput;
      spentUsd: number;
    }
  | {
      outcome: 'paused_critic';
      chapter: ChapterRecord;
      version: ChapterVersionRecord;
      criticReport: EvaluatedCriticReport;
      retryCount: number;
      pauseReason: string;
      spentUsd: number;
    }
  | {
      outcome: 'paused_budget';
      chapter: ChapterRecord;
      version: ChapterVersionRecord | null;
      stage: PipelineStage;
      retryCount: number;
      pauseReason: string;
      spentUsd: number;
    };

export function parseBeatsJson(raw: string): SceneBeat[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SceneBeat[]) : [];
  } catch {
    return [];
  }
}

export function parseStyleBannedPhrases(styleProfileJson: string): string[] {
  try {
    const parsed = JSON.parse(styleProfileJson) as { bannedPhrases?: unknown };
    return Array.isArray(parsed.bannedPhrases)
      ? parsed.bannedPhrases.filter((p): p is string => typeof p === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseStringArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

export function parseCriticReportSafe(
  raw: string | null
): EvaluatedCriticReport | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as EvaluatedCriticReport;
  } catch {
    return null;
  }
}

export function zeroUsage(): TokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0
  };
}

export function findMentionedCharacterIds(
  characters: readonly CharacterRecord[],
  text: string
): string[] {
  const lower = text.toLowerCase();
  const matched: string[] = [];
  for (const char of characters) {
    if (!char.isActive) {
      continue;
    }
    const terms = [char.name, ...parseStringArraySafe(char.aliasesJson)];
    if (terms.some((term) => term.trim() && lower.includes(term.toLowerCase()))) {
      matched.push(char.id);
    }
  }
  return matched;
}

export function buildWriterStreamCallbacks(params: {
  onEvent?: (event: PipelineStreamEvent) => void;
  clock: ClockPort;
  runId: string;
  bookId: string;
  chapterId: string;
  chapterIndex: number;
}): SceneWriterCallbacks {
  return {
    onReasoningDelta: (delta) =>
      params.onEvent?.({
        type: 'writer_reasoning',
        runId: params.runId,
        bookId: params.bookId,
        chapterId: params.chapterId,
        chapterIndex: params.chapterIndex,
        delta,
        timestamp: params.clock.nowMs()
      }),
    onTextDelta: (delta, beatIndex, totalBeats) =>
      params.onEvent?.({
        type: 'writer_text',
        runId: params.runId,
        bookId: params.bookId,
        chapterId: params.chapterId,
        chapterIndex: params.chapterIndex,
        delta,
        ...(beatIndex !== undefined ? { beatIndex } : {}),
        ...(totalBeats !== undefined ? { totalBeats } : {}),
        timestamp: params.clock.nowMs()
      }),
    onBeatReset: (info) =>
      params.onEvent?.({
        type: 'writer_beat_reset',
        runId: params.runId,
        bookId: params.bookId,
        chapterId: params.chapterId,
        chapterIndex: params.chapterIndex,
        beatIndex: info.beatIndex,
        totalBeats: info.totalBeats,
        attempt: info.attempt,
        maxAttempts: info.maxAttempts,
        reason: info.reason,
        timestamp: params.clock.nowMs()
      }),
    onStyleWarning: (message) =>
      params.onEvent?.({
        type: 'writer_style_warning',
        runId: params.runId,
        bookId: params.bookId,
        chapterId: params.chapterId,
        chapterIndex: params.chapterIndex,
        message,
        timestamp: params.clock.nowMs()
      })
  };
}

export interface RunCriticStageLoopParams {
  criticGate: CriticGate;
  betaReader: BetaReader;
  sceneWriter: SceneWriter;
  clock: ClockPort;
  input: ChapterPipelineRunInput;
  chapter: ChapterRecord;
  activeVersion: ChapterVersionRecord;
  assembled: ContextAssemblyResult;
  beats: SceneBeat[];
  povCharacterName?: string;
  nonPovCharacterNames: string[];
  customBannedPhrases: string[];
  passThreshold: number;
  maxCriticRetries: number;
  wordToleranceRatio: number;
  interStageDelayMs: number;
  getRetryCount: () => number;
  getSpentUsd: () => number;
  recordCost: (delta: number) => void;
  markLlmCalled: () => void;
  emitStage: (stage: PipelineStage, attempt?: number) => void;
  checkpoint: (stage: PipelineStage, nextRetry?: number) => void;
  checkBudgetBeforeStage: (stage: PipelineStage) => ChapterPipelineResult | null;
  checkAbort: () => void;
  waitInterStageCooldown: () => Promise<void>;
}

export async function runCriticStageLoop(
  params: RunCriticStageLoopParams
): Promise<
  | {
      paused: ChapterPipelineResult;
      chapter: ChapterRecord;
      activeVersion: ChapterVersionRecord;
      latestCriticReport: EvaluatedCriticReport | null;
    }
  | {
      paused: null;
      chapter: ChapterRecord;
      activeVersion: ChapterVersionRecord;
      latestCriticReport: EvaluatedCriticReport | null;
    }
> {
  const { input, assembled, beats } = params;
  let chapter = params.chapter;
  let activeVersion = params.activeVersion;
  let latestCriticReport: EvaluatedCriticReport | null = parseCriticReportSafe(
    activeVersion.criticReportJson
  );

  const prevChapter =
    chapter.chapterIndex > 1
      ? input.repo.getChapterByIndex(chapter.chapterIndex - 1)
      : null;
  const prevTailSummary = prevChapter?.summaryShort
    ? `第${prevChapter.chapterIndex}章摘要：${prevChapter.summaryShort}`
    : assembled.promptVariables.prev_chapter_tail_prose;

  const worldAndLoreFacts = [
    assembled.promptVariables.p0_world_rules,
    assembled.promptVariables.p2_triggered_lore
  ]
    .filter(Boolean)
    .join('\n\n');

  while (true) {
    params.checkAbort();
    const budgetPause = params.checkBudgetBeforeStage('critic');
    if (budgetPause) {
      return { paused: budgetPause, chapter, activeVersion, latestCriticReport };
    }

    const retryCount = params.getRetryCount();
    await params.waitInterStageCooldown();
    params.emitStage('critic', retryCount + 1);
    const criticOut = await params.criticGate.evaluate({
      book: input.book,
      chapter,
      draftProse: activeVersion.contentMd,
      beats,
      worldAndLoreFacts: [
        worldAndLoreFacts,
        assembled.promptVariables.anti_motif_directive
      ]
        .filter(Boolean)
        .join('\n\n'),
      characterSnapshotsFacts: [
        assembled.promptVariables.p1_character_cards_and_snapshots,
        assembled.promptVariables.anti_info_leak_directive
      ]
        .filter(Boolean)
        .join('\n\n'),
      prevChapterTailSummary: prevTailSummary,
      povCharacterName: params.povCharacterName,
      nonPovCharacterNames: params.nonPovCharacterNames,
      customBannedPhrases: params.customBannedPhrases,
      passThreshold: params.passThreshold,
      wordToleranceRatio: params.wordToleranceRatio,
      enforceMinWords: input.options?.enforceMinWords,
      minWordCount: input.options?.minChapterWords,
      runId: input.runId,
      abortSignal: input.abortSignal
    });

    latestCriticReport = criticOut.report;
    params.markLlmCalled();
    input.repo.updateChapterVersionCriticReport(
      activeVersion.id,
      JSON.stringify(criticOut.report)
    );
    activeVersion = input.repo.getChapterVersion(activeVersion.id) ?? activeVersion;
    params.recordCost(criticOut.costUsd);

    input.onEvent?.({
      type: 'critic_result',
      runId: input.runId,
      bookId: input.book.id,
      chapterId: chapter.id,
      chapterIndex: chapter.chapterIndex,
      attempt: retryCount + 1,
      passed: criticOut.report.passed,
      totalScore: criticOut.report.total_score,
      criticalCount: criticOut.report.criticalCount,
      timestamp: params.clock.nowMs()
    });

    if (criticOut.report.passed) {
      const betaCfg = input.options?.betaReader;
      if (betaCfg?.enabled) {
        await params.waitInterStageCooldown();
        try {
          const betaOut = await params.betaReader.evaluate({
            book: input.book,
            chapter,
            draftProse: activeVersion.contentMd,
            prevChapterSummary: prevTailSummary,
            platformTaste: betaCfg.platformTaste,
            blockingThreshold: betaCfg.blockingThreshold,
            role: betaCfg.role,
            runId: input.runId,
            abortSignal: input.abortSignal
          });
          params.recordCost(betaOut.costUsd);
          latestCriticReport = {
            ...criticOut.report,
            betaReaderReport: betaOut.report
          };
          input.repo.updateChapterVersionCriticReport(
            activeVersion.id,
            JSON.stringify(latestCriticReport)
          );
          activeVersion =
            input.repo.getChapterVersion(activeVersion.id) ?? activeVersion;
          if (betaOut.report.blocked) {
            input.repo.updateChapterStatus(chapter.id, 'critic_paused');
            chapter = input.repo.getChapter(chapter.id) ?? chapter;
            params.checkpoint('critic', retryCount);
            return {
              paused: {
                outcome: 'paused_critic',
                chapter,
                version: activeVersion,
                criticReport: latestCriticReport,
                retryCount,
                pauseReason: `商业追读力试读未达标（${betaOut.report.total_score}/${betaCfg.blockingThreshold} 分，弃读风险 ${betaOut.report.drop_off_risk}）：${betaOut.report.reader_verdict}`,
                spentUsd: params.getSpentUsd()
              },
              chapter,
              activeVersion,
              latestCriticReport
            };
          }
        } catch (err) {
          if (
            err &&
            typeof err === 'object' &&
            ((err as { name?: string }).name === 'AbortError' ||
              (err as { code?: string }).code === 'ABORTED')
          ) {
            throw err;
          }
          input.onEvent?.({
            type: 'writer_style_warning',
            runId: input.runId,
            bookId: input.book.id,
            chapterId: chapter.id,
            chapterIndex: chapter.chapterIndex,
            message: `Beta Reader 追读力试读暂不可用（已非阻塞放行）：${err instanceof Error ? err.message : String(err)}`,
            timestamp: params.clock.nowMs()
          });
        }
      }
      input.repo.updateChapterStatus(chapter.id, 'approved');
      chapter = input.repo.getChapter(chapter.id) ?? chapter;
      params.checkpoint('extract', retryCount);
      return { paused: null, chapter, activeVersion, latestCriticReport };
    }

    // Retries exhausted -> pause and wait for human decision
    if (retryCount >= params.maxCriticRetries) {
      input.repo.updateChapterStatus(chapter.id, 'critic_paused');
      chapter = input.repo.getChapter(chapter.id) ?? chapter;
      const pauseReason =
        criticOut.report.criticalCount > 0
          ? `质检未通过（存在 ${criticOut.report.criticalCount} 项 critical 硬伤，得分 ${criticOut.report.total_score}/${params.passThreshold}）`
          : `质检未通过（得分 ${criticOut.report.total_score} 低于阈值 ${params.passThreshold}，已自动返修 ${retryCount} 次）`;
      params.checkpoint('critic', retryCount);
      return {
        paused: {
          outcome: 'paused_critic',
          chapter,
          version: activeVersion,
          criticReport: criticOut.report,
          retryCount,
          pauseReason,
          spentUsd: params.getSpentUsd()
        },
        chapter,
        activeVersion,
        latestCriticReport
      };
    }

    // Budget check before launching auto-repair write
    const repairBudgetPause = params.checkBudgetBeforeStage('critic');
    if (repairBudgetPause) {
      return {
        paused: repairBudgetPause,
        chapter,
        activeVersion,
        latestCriticReport
      };
    }

    params.checkAbort();
    await params.waitInterStageCooldown();
    input.repo.updateChapterStatus(chapter.id, 'generating');
    chapter = input.repo.getChapter(chapter.id) ?? chapter;
    params.emitStage('write', retryCount + 2);
    const repaired = await params.sceneWriter.repairDraft({
      book: input.book,
      chapter,
      promptVariables: assembled.promptVariables,
      beats,
      originalDraft: activeVersion.contentMd,
      criticIssues: criticOut.report.issues,
      overallRepairPrompt: criticOut.report.overall_repair_prompt,
      localRuleWarnings: criticOut.report.localRuleReport.warnings,
      povCharacterName: params.povCharacterName,
      nonPovCharacterNames: params.nonPovCharacterNames,
      customBannedPhrases: params.customBannedPhrases,
      wordToleranceRatio: params.wordToleranceRatio,
      autoExpandUnderLength: input.options?.autoExpandUnderLength,
      minChapterWords: input.options?.minChapterWords,
      interCallDelayMs: params.interStageDelayMs,
      humanFeedback: input.humanFeedback,
      writerCachedContentName: input.options?.writerCachedContentName,
      runId: input.runId,
      abortSignal: input.abortSignal,
      callbacks: buildWriterStreamCallbacks({
        onEvent: input.onEvent,
        clock: params.clock,
        runId: input.runId,
        bookId: input.book.id,
        chapterId: chapter.id,
        chapterIndex: chapter.chapterIndex
      })
    });

    params.recordCost(repaired.costUsd);
    params.markLlmCalled();
    const nextRetry = retryCount + 1;
    const rewrittenId = randomUUID();
    activeVersion = input.repo.transaction(() => {
      const saved = input.repo.createChapterVersion({
        id: rewrittenId,
        chapterId: chapter.id,
        source: 'critic_rewrite',
        contentMd: repaired.contentMd,
        contextManifestJson: JSON.stringify(assembled.manifest),
        criticReportJson: null,
        modelUsed: repaired.model,
        tokenUsageJson: JSON.stringify(repaired.usage ?? zeroUsage())
      });
      input.repo.setActiveChapterVersion(chapter.id, saved.id);
      chapter = input.repo.getChapter(chapter.id) ?? chapter;
      params.checkpoint('critic', nextRetry);
      return saved;
    });
  }
}
