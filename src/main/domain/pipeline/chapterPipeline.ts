import { randomUUID } from 'node:crypto';
import type {
  BookRepositoryPort,
  ClockPort,
  LlmClientPort,
  LoreSimilarityPort,
  MemoryChunkBuilderPort,
  MemoryRetrieverPort,
  PromptTemplateResolverPort
} from '@main/domain/ports';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import { resolveChapterArcMeta } from '@shared/utils/chapterArcMeta';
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
import { abortableSleep, normalizeDelayMs, type SleepFn } from './abortableSleep';
import { BeatPlanner } from './beatPlanner';
import { BetaReader } from './betaReader';
import { CriticGate, type EvaluatedCriticReport } from './criticGate';
import { SceneWriter } from './sceneWriter';
import { StateExtractor, type StateExtractorOutput } from './stateExtractor';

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

function parseBeatsJson(raw: string): SceneBeat[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SceneBeat[]) : [];
  } catch {
    return [];
  }
}

function parseStyleBannedPhrases(styleProfileJson: string): string[] {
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

function parseCriticReportSafe(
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

function zeroUsage(): TokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0
  };
}

function findMentionedCharacterIds(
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

export class ChapterPipeline {
  private readonly beatPlanner: BeatPlanner;
  private readonly sceneWriter: SceneWriter;
  private readonly criticGate: CriticGate;
  private readonly betaReader: BetaReader;
  private readonly stateExtractor: StateExtractor;
  private readonly stateService: CharacterStateService;
  private readonly retriever?: MemoryRetrieverPort | null;
  private readonly clock: ClockPort;
  private readonly sleepFn: SleepFn;

  constructor(
    llm: LlmClientPort,
    deps: {
      retriever?: MemoryRetrieverPort | null;
      chunkBuilder?: MemoryChunkBuilderPort | null;
      loreSimilarity?: LoreSimilarityPort | null;
      promptResolver?: PromptTemplateResolverPort | null;
      characterStateService?: CharacterStateService;
      clock?: ClockPort;
      sleep?: SleepFn;
    } = {}
  ) {
    this.stateService = deps.characterStateService ?? new CharacterStateService();
    this.retriever = deps.retriever;
    this.clock = deps.clock ?? { nowMs: () => Date.now() };
    this.sleepFn = deps.sleep ?? abortableSleep;
    this.beatPlanner = new BeatPlanner(llm, { promptResolver: deps.promptResolver });
    this.sceneWriter = new SceneWriter(llm, {
      sleep: this.sleepFn,
      promptResolver: deps.promptResolver
    });
    this.criticGate = new CriticGate(llm, { promptResolver: deps.promptResolver });
    this.betaReader = new BetaReader(llm, { promptResolver: deps.promptResolver });
    this.stateExtractor = new StateExtractor(llm, {
      characterStateService: this.stateService,
      chunkBuilder: deps.chunkBuilder,
      loreSimilarity: deps.loreSimilarity,
      promptResolver: deps.promptResolver,
      sleep: this.sleepFn
    });
  }

  async runChapter(input: ChapterPipelineRunInput): Promise<ChapterPipelineResult> {
    const passThreshold = input.options?.passThreshold ?? 75;
    const maxCriticRetries = input.options?.maxCriticRetries ?? 1;
    const inputBudgetTokens = input.options?.inputBudgetTokens ?? 16_000;
    const wordToleranceRatio = input.options?.wordToleranceRatio ?? 0.25;
    const interStageDelayMs = normalizeDelayMs(input.options?.interStageDelayMs);
    let hasCalledLlm = false;

    let stage: PipelineStage = input.startStage ?? 'beat';
    let retryCount = input.initialRetryCount ?? 0;
    let chapter = input.repo.getChapter(input.chapter.id) ?? input.chapter;
    let activeVersion: ChapterVersionRecord | null = chapter.activeVersionId
      ? input.repo.getChapterVersion(chapter.activeVersionId)
      : null;
    let chapterSpentUsd = 0;

    const recordCost = (delta: number): void => {
      if (delta > 0) {
        chapterSpentUsd += delta;
        input.onCostAccrued?.(delta);
      }
    };

    const emitStage = (nextStage: PipelineStage, attempt = 1): void => {
      input.onEvent?.({
        type: 'stage_change',
        runId: input.runId,
        bookId: input.book.id,
        chapterId: chapter.id,
        chapterIndex: chapter.chapterIndex,
        stage: nextStage,
        attempt,
        timestamp: this.clock.nowMs()
      });
    };

    const checkpoint = (nextStage: PipelineStage, nextRetry = retryCount): void => {
      stage = nextStage;
      retryCount = nextRetry;
      input.onCheckpoint?.({
        chapterIndex: chapter.chapterIndex,
        stage: nextStage,
        retryCount: nextRetry
      });
    };

    const checkBudgetBeforeStage = (
      currentStage: PipelineStage
    ): ChapterPipelineResult | null => {
      const check = input.budgetCheck?.();
      if (check?.exceeded) {
        const reason = check.reason ?? '已触达本卷预算上限，流水线自动熔断暂停。';
        checkpoint(currentStage, retryCount);
        return {
          outcome: 'paused_budget',
          chapter,
          version: activeVersion,
          stage: currentStage,
          retryCount,
          pauseReason: reason,
          spentUsd: chapterSpentUsd
        };
      }
      return null;
    };

    const checkAbort = (): void => {
      if (input.abortSignal?.aborted) {
        const err = new Error('Pipeline run aborted.');
        err.name = 'AbortError';
        throw err;
      }
    };

    const waitInterStageCooldown = async (): Promise<void> => {
      checkAbort();
      if (hasCalledLlm && interStageDelayMs > 0) {
        await this.sleepFn(interStageDelayMs, input.abortSignal);
        checkAbort();
      }
    };

    const customBannedPhrases = parseStyleBannedPhrases(input.book.styleProfileJson);
    const allCharacters = input.repo.listCharacters();
    const assembler = new ContextAssembler(input.repo, {
      retriever: this.retriever,
      characterStateService: this.stateService
    });

    // If resuming at critic/extract without an active version, fall back to write safely.
    if ((stage === 'critic' || stage === 'extract') && !activeVersion) {
      stage = 'write';
      checkpoint('write', 0);
    }

    let beats: SceneBeat[] = parseBeatsJson(chapter.beatsJson);
    if (stage !== 'beat' && stage !== 'extract' && beats.length === 0) {
      stage = 'beat';
      checkpoint('beat', 0);
    }

    // -------------------------------------------------------------------------
    // Stage 1: Beat Planner
    // -------------------------------------------------------------------------
    if (stage === 'beat') {
      checkAbort();
      const budgetPause = checkBudgetBeforeStage('beat');
      if (budgetPause) {
        return budgetPause;
      }

      emitStage('beat', 1);
      checkpoint('beat', retryCount);
      input.repo.updateChapterStatus(chapter.id, 'generating');
      chapter = input.repo.getChapter(chapter.id) ?? chapter;

      const currentArcMeta = resolveChapterArcMeta(chapter, input.volume);
      const prevChapter =
        chapter.chapterIndex > 1
          ? input.repo.getChapterByIndex(chapter.chapterIndex - 1)
          : null;
      const prevVolume =
        prevChapter && prevChapter.volumeId !== input.volume.id
          ? input.repo.getVolume(prevChapter.volumeId)
          : input.volume;
      const prevChapterHook = prevChapter
        ? resolveChapterArcMeta(prevChapter, prevVolume).chapterHook
        : '';

      const preContext = await assembler.assemble({
        bookId: input.book.id,
        chapterIndex: chapter.chapterIndex,
        chapterTitle: chapter.title,
        chapterOutlineBrief: chapter.outlineBrief,
        featuredCharacterIds: findMentionedCharacterIds(
          allCharacters,
          `${chapter.title}\n${chapter.outlineBrief}\n${currentArcMeta.featuredCharacterNames.join(' ')}`
        ),
        totalInputBudgetTokens: Math.min(8_000, inputBudgetTokens),
        maxRagHits: 0,
        abortSignal: input.abortSignal
      });

      const beatOut = await this.beatPlanner.plan({
        book: input.book,
        chapter,
        chapterArcMeta: currentArcMeta,
        prevChapterHook,
        prevChapterTailProse: preContext.promptVariables.prev_chapter_tail_prose,
        featuredCharacterSnapshots:
          preContext.promptVariables.p1_character_cards_and_snapshots,
        triggeredLoreCompact: [
          preContext.promptVariables.p0_world_rules,
          preContext.promptVariables.p2_triggered_lore
        ]
          .filter(Boolean)
          .join('\n\n'),
        runId: input.runId,
        abortSignal: input.abortSignal
      });

      beats = beatOut.result.beats;
      hasCalledLlm = true;
      recordCost(beatOut.costUsd);
      input.repo.transaction(() => {
        chapter = input.repo.updateChapter(chapter.id, {
          beatsJson: JSON.stringify(beats)
        });
        checkpoint('assemble', 0);
      });
    }

    // -------------------------------------------------------------------------
    // Stage 2: Context Assembler (zero LLM cost, deterministic)
    // -------------------------------------------------------------------------
    let assembled =
      stage === 'extract'
        ? null
        : await assembler.assemble({
            bookId: input.book.id,
            chapterIndex: chapter.chapterIndex,
            chapterTitle: chapter.title,
            chapterOutlineBrief: chapter.outlineBrief,
            beats,
            featuredCharacterIds: findMentionedCharacterIds(
              allCharacters,
              `${chapter.title}\n${chapter.outlineBrief}\n${JSON.stringify(beats)}`
            ),
            totalInputBudgetTokens: inputBudgetTokens,
            persistLoreActivationState: true,
            abortSignal: input.abortSignal
          });

    if (stage === 'assemble') {
      emitStage('assemble', 1);
      checkpoint('write', retryCount);
    }

    const povCharacterName =
      beats.find((b) => b.pov_character.trim().length > 0)?.pov_character.trim() ||
      allCharacters.find((c) => c.isActive && c.roleTier === 'protagonist')?.name;
    const nonPovCharacterNames = allCharacters
      .filter((c) => c.isActive && c.name !== povCharacterName)
      .map((c) => c.name);

    // -------------------------------------------------------------------------
    // Stage 3: Scene Writer (streaming prose + live StyleGuard)
    // -------------------------------------------------------------------------
    if (stage === 'write') {
      checkAbort();
      const budgetPause = checkBudgetBeforeStage('write');
      if (budgetPause) {
        return budgetPause;
      }

      await waitInterStageCooldown();
      emitStage('write', retryCount + 1);
      input.repo.updateChapterStatus(chapter.id, 'generating');
      chapter = input.repo.getChapter(chapter.id) ?? chapter;

      if (!assembled) {
        assembled = await assembler.assemble({
          bookId: input.book.id,
          chapterIndex: chapter.chapterIndex,
          chapterTitle: chapter.title,
          chapterOutlineBrief: chapter.outlineBrief,
          beats,
          featuredCharacterIds: findMentionedCharacterIds(
            allCharacters,
            `${chapter.title}\n${chapter.outlineBrief}\n${JSON.stringify(beats)}`
          ),
          totalInputBudgetTokens: inputBudgetTokens,
          persistLoreActivationState: true,
          abortSignal: input.abortSignal
        });
      }

      const droppedDynamicStyle = assembled.manifest.droppedItems.some(
        (item) => item.id === 'p2:dynamic_style_samples'
      );
      const dynamicStyleItemTokens =
        assembled.manifest.items.find((item) => item.id === 'p2:dynamic_style_samples')
          ?.tokenCount ?? 0;
      const remainingBudgetForDynamic = droppedDynamicStyle
        ? 0
        : Math.max(
            0,
            assembled.manifest.totalBudgetTokens -
              (assembled.manifest.totalUsedTokens - dynamicStyleItemTokens)
          );
      const dynamicStyleMaxTokens = droppedDynamicStyle
        ? 0
        : Math.min(
            900,
            Math.min(
              remainingBudgetForDynamic,
              Math.max(
                dynamicStyleItemTokens,
                Math.max(200, Math.floor(remainingBudgetForDynamic * 0.18))
              )
            )
          );

      const writeOut = await this.sceneWriter.writeChapter({
        book: input.book,
        chapter,
        promptVariables: assembled.promptVariables,
        beats,
        povCharacterName,
        nonPovCharacterNames,
        customBannedPhrases,
        styleSamples: input.repo.listStyleSamples?.() ?? [],
        dynamicStyleMaxTokens,
        wordToleranceRatio,
        segmentedThresholdWords: input.options?.segmentedThresholdWords,
        autoExpandUnderLength: input.options?.autoExpandUnderLength,
        minChapterWords: input.options?.minChapterWords,
        interCallDelayMs: interStageDelayMs,
        humanFeedback: input.humanFeedback,
        runId: input.runId,
        abortSignal: input.abortSignal,
        callbacks: {
          onReasoningDelta: (delta) =>
            input.onEvent?.({
              type: 'writer_reasoning',
              runId: input.runId,
              bookId: input.book.id,
              chapterId: chapter.id,
              chapterIndex: chapter.chapterIndex,
              delta,
              timestamp: this.clock.nowMs()
            }),
          onTextDelta: (delta, beatIndex, totalBeats) =>
            input.onEvent?.({
              type: 'writer_text',
              runId: input.runId,
              bookId: input.book.id,
              chapterId: chapter.id,
              chapterIndex: chapter.chapterIndex,
              delta,
              ...(beatIndex !== undefined ? { beatIndex } : {}),
              ...(totalBeats !== undefined ? { totalBeats } : {}),
              timestamp: this.clock.nowMs()
            }),
          onBeatReset: (info) =>
            input.onEvent?.({
              type: 'writer_beat_reset',
              runId: input.runId,
              bookId: input.book.id,
              chapterId: chapter.id,
              chapterIndex: chapter.chapterIndex,
              beatIndex: info.beatIndex,
              totalBeats: info.totalBeats,
              attempt: info.attempt,
              maxAttempts: info.maxAttempts,
              reason: info.reason,
              timestamp: this.clock.nowMs()
            }),
          onStyleWarning: (message) =>
            input.onEvent?.({
              type: 'writer_style_warning',
              runId: input.runId,
              bookId: input.book.id,
              chapterId: chapter.id,
              chapterIndex: chapter.chapterIndex,
              message,
              timestamp: this.clock.nowMs()
            })
        }
      });

      recordCost(writeOut.costUsd);
      hasCalledLlm = true;
      const versionId = randomUUID();
      activeVersion = input.repo.transaction(() => {
        const saved = input.repo.createChapterVersion({
          id: versionId,
          chapterId: chapter.id,
          source: input.writeSource ?? 'ai_initial',
          contentMd: writeOut.contentMd,
          contextManifestJson: JSON.stringify(assembled!.manifest),
          criticReportJson: null,
          modelUsed: writeOut.model,
          tokenUsageJson: JSON.stringify(writeOut.usage ?? zeroUsage())
        });
        input.repo.setActiveChapterVersion(chapter.id, saved.id);
        chapter = input.repo.getChapter(chapter.id) ?? chapter;
        checkpoint('critic', retryCount);
        return saved;
      });
    }

    // -------------------------------------------------------------------------
    // Stage 4: Critic Gate + Auto-Repair Loop
    // -------------------------------------------------------------------------
    let latestCriticReport: EvaluatedCriticReport | null = activeVersion
      ? parseCriticReportSafe(activeVersion.criticReportJson)
      : null;

    if (stage === 'critic') {
      if (!activeVersion) {
        throw new Error(
          `Chapter ${chapter.chapterIndex} entered critic stage without an active version.`
        );
      }
      if (!assembled) {
        assembled = await assembler.assemble({
          bookId: input.book.id,
          chapterIndex: chapter.chapterIndex,
          chapterTitle: chapter.title,
          chapterOutlineBrief: chapter.outlineBrief,
          beats,
          featuredCharacterIds: findMentionedCharacterIds(
            allCharacters,
            `${chapter.title}\n${chapter.outlineBrief}\n${JSON.stringify(beats)}`
          ),
          totalInputBudgetTokens: inputBudgetTokens,
          persistLoreActivationState: true,
          abortSignal: input.abortSignal
        });
      }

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
        checkAbort();
        const budgetPause = checkBudgetBeforeStage('critic');
        if (budgetPause) {
          return budgetPause;
        }

        await waitInterStageCooldown();
        emitStage('critic', retryCount + 1);
        const criticOut = await this.criticGate.evaluate({
          book: input.book,
          chapter,
          draftProse: activeVersion.contentMd,
          beats,
          worldAndLoreFacts,
          characterSnapshotsFacts:
            assembled.promptVariables.p1_character_cards_and_snapshots,
          prevChapterTailSummary: prevTailSummary,
          povCharacterName,
          nonPovCharacterNames,
          customBannedPhrases,
          passThreshold,
          wordToleranceRatio,
          enforceMinWords: input.options?.enforceMinWords,
          minWordCount: input.options?.minChapterWords,
          runId: input.runId,
          abortSignal: input.abortSignal
        });

        latestCriticReport = criticOut.report;
        hasCalledLlm = true;
        input.repo.updateChapterVersionCriticReport(
          activeVersion.id,
          JSON.stringify(criticOut.report)
        );
        activeVersion = input.repo.getChapterVersion(activeVersion.id) ?? activeVersion;
        recordCost(criticOut.costUsd);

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
          timestamp: this.clock.nowMs()
        });

        if (criticOut.report.passed) {
          const betaCfg = input.options?.betaReader;
          if (betaCfg?.enabled) {
            await waitInterStageCooldown();
            try {
              const betaOut = await this.betaReader.evaluate({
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
              recordCost(betaOut.costUsd);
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
                checkpoint('critic', retryCount);
                return {
                  outcome: 'paused_critic',
                  chapter,
                  version: activeVersion,
                  criticReport: latestCriticReport,
                  retryCount,
                  pauseReason: `商业追读力试读未达标（${betaOut.report.total_score}/${betaCfg.blockingThreshold} 分，弃读风险 ${betaOut.report.drop_off_risk}）：${betaOut.report.reader_verdict}`,
                  spentUsd: chapterSpentUsd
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
                timestamp: this.clock.nowMs()
              });
            }
          }
          input.repo.updateChapterStatus(chapter.id, 'approved');
          chapter = input.repo.getChapter(chapter.id) ?? chapter;
          checkpoint('extract', retryCount);
          break;
        }

        // Retries exhausted -> pause and wait for human decision
        if (retryCount >= maxCriticRetries) {
          input.repo.updateChapterStatus(chapter.id, 'critic_paused');
          chapter = input.repo.getChapter(chapter.id) ?? chapter;
          const pauseReason =
            criticOut.report.criticalCount > 0
              ? `质检未通过（存在 ${criticOut.report.criticalCount} 项 critical 硬伤，得分 ${criticOut.report.total_score}/${passThreshold}）`
              : `质检未通过（得分 ${criticOut.report.total_score} 低于阈值 ${passThreshold}，已自动返修 ${retryCount} 次）`;
          checkpoint('critic', retryCount);
          return {
            outcome: 'paused_critic',
            chapter,
            version: activeVersion,
            criticReport: criticOut.report,
            retryCount,
            pauseReason,
            spentUsd: chapterSpentUsd
          };
        }

        // Budget check before launching auto-repair write
        const repairBudgetPause = checkBudgetBeforeStage('critic');
        if (repairBudgetPause) {
          return repairBudgetPause;
        }

        checkAbort();
        await waitInterStageCooldown();
        input.repo.updateChapterStatus(chapter.id, 'generating');
        chapter = input.repo.getChapter(chapter.id) ?? chapter;
        emitStage('write', retryCount + 2);
        const repaired = await this.sceneWriter.repairDraft({
          book: input.book,
          chapter,
          promptVariables: assembled.promptVariables,
          beats,
          originalDraft: activeVersion.contentMd,
          criticIssues: criticOut.report.issues,
          overallRepairPrompt: criticOut.report.overall_repair_prompt,
          localRuleWarnings: criticOut.report.localRuleReport.warnings,
          povCharacterName,
          nonPovCharacterNames,
          customBannedPhrases,
          wordToleranceRatio,
          autoExpandUnderLength: input.options?.autoExpandUnderLength,
          minChapterWords: input.options?.minChapterWords,
          interCallDelayMs: interStageDelayMs,
          humanFeedback: input.humanFeedback,
          runId: input.runId,
          abortSignal: input.abortSignal,
          callbacks: {
            onReasoningDelta: (delta) =>
              input.onEvent?.({
                type: 'writer_reasoning',
                runId: input.runId,
                bookId: input.book.id,
                chapterId: chapter.id,
                chapterIndex: chapter.chapterIndex,
                delta,
                timestamp: this.clock.nowMs()
              }),
            onTextDelta: (delta, beatIndex, totalBeats) =>
              input.onEvent?.({
                type: 'writer_text',
                runId: input.runId,
                bookId: input.book.id,
                chapterId: chapter.id,
                chapterIndex: chapter.chapterIndex,
                delta,
                ...(beatIndex !== undefined ? { beatIndex } : {}),
                ...(totalBeats !== undefined ? { totalBeats } : {}),
                timestamp: this.clock.nowMs()
              }),
            onBeatReset: (info) =>
              input.onEvent?.({
                type: 'writer_beat_reset',
                runId: input.runId,
                bookId: input.book.id,
                chapterId: chapter.id,
                chapterIndex: chapter.chapterIndex,
                beatIndex: info.beatIndex,
                totalBeats: info.totalBeats,
                attempt: info.attempt,
                maxAttempts: info.maxAttempts,
                reason: info.reason,
                timestamp: this.clock.nowMs()
              }),
            onStyleWarning: (message) =>
              input.onEvent?.({
                type: 'writer_style_warning',
                runId: input.runId,
                bookId: input.book.id,
                chapterId: chapter.id,
                chapterIndex: chapter.chapterIndex,
                message,
                timestamp: this.clock.nowMs()
              })
          }
        });

        recordCost(repaired.costUsd);
        hasCalledLlm = true;
        const nextRetry = retryCount + 1;
        const rewrittenId = randomUUID();
        activeVersion = input.repo.transaction(() => {
          const saved = input.repo.createChapterVersion({
            id: rewrittenId,
            chapterId: chapter.id,
            source: 'critic_rewrite',
            contentMd: repaired.contentMd,
            contextManifestJson: JSON.stringify(assembled!.manifest),
            criticReportJson: null,
            modelUsed: repaired.model,
            tokenUsageJson: JSON.stringify(repaired.usage ?? zeroUsage())
          });
          input.repo.setActiveChapterVersion(chapter.id, saved.id);
          chapter = input.repo.getChapter(chapter.id) ?? chapter;
          checkpoint('critic', nextRetry);
          return saved;
        });
      }
    }

    // -------------------------------------------------------------------------
    // Stage 5: State Extractor, Rolling Summaries & Atomic Commit
    // -------------------------------------------------------------------------
    if (!activeVersion) {
      throw new Error(
        `Chapter ${chapter.chapterIndex} entered extract stage without an active version.`
      );
    }

    checkAbort();
    const extractBudgetPause = checkBudgetBeforeStage('extract');
    if (extractBudgetPause) {
      return extractBudgetPause;
    }

    await waitInterStageCooldown();
    emitStage('extract', 1);
    const extraction = await this.stateExtractor.extractAndCommit({
      repo: input.repo,
      book: input.book,
      volume: input.volume,
      chapter,
      versionId: activeVersion.id,
      finalProse: activeVersion.contentMd,
      runId: input.runId,
      abortSignal: input.abortSignal,
      arcChunkSize: input.options?.arcChunkSize,
      enableVolumeSummary: input.options?.enableVolumeSummary,
      interCallDelayMs: interStageDelayMs,
      onCostAccrued: recordCost,
      onCommitInTransaction: input.onCommitInTransaction
    });

    chapter = extraction.chapter;
    input.onEvent?.({
      type: 'chapter_committed',
      runId: input.runId,
      bookId: input.book.id,
      chapterId: chapter.id,
      chapterIndex: chapter.chapterIndex,
      versionId: activeVersion.id,
      wordCount: chapter.wordCount,
      timestamp: this.clock.nowMs()
    });

    if (extraction.arcSummaryCreated) {
      input.onEvent?.({
        type: 'summary_generated',
        runId: input.runId,
        bookId: input.book.id,
        volumeId: input.volume.id,
        kind: 'arc_chunk',
        startChapter: extraction.arcSummaryCreated.startChapter,
        endChapter: extraction.arcSummaryCreated.endChapter,
        timestamp: this.clock.nowMs()
      });
    }

    if (extraction.volumeSummaryCreated) {
      const volChapters = input.repo.listChaptersByVolume(input.volume.id);
      input.onEvent?.({
        type: 'summary_generated',
        runId: input.runId,
        bookId: input.book.id,
        volumeId: input.volume.id,
        kind: 'volume',
        startChapter: volChapters[0]?.chapterIndex ?? chapter.chapterIndex,
        endChapter:
          volChapters[volChapters.length - 1]?.chapterIndex ??
          chapter.chapterIndex,
        timestamp: this.clock.nowMs()
      });
    }

    return {
      outcome: 'finalized',
      chapter,
      version: activeVersion,
      criticReport: latestCriticReport,
      extraction,
      spentUsd: chapterSpentUsd
    };
  }
}
