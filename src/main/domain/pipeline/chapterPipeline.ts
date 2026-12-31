import { randomUUID } from 'node:crypto';
import type {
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
import type { SceneBeat } from '@shared/contracts/pipeline';
import type { ChapterVersionRecord, PipelineStage } from '@shared/types/domain';
import { abortableSleep, normalizeDelayMs, type SleepFn } from './abortableSleep';
import { BeatPlanner } from './beatPlanner';
import { BetaReader } from './betaReader';
import { DEFAULT_CRITIC_THRESHOLD } from './criticDecision';
import { CriticGate, type EvaluatedCriticReport } from './criticGate';
import {
  buildWriterStreamCallbacks,
  findMentionedCharacterIds,
  parseBeatsJson,
  parseCriticReportSafe,
  parseStyleBannedPhrases,
  runCriticStageLoop,
  zeroUsage,
  type BudgetCheckResult,
  type ChapterPipelineCheckpoint,
  type ChapterPipelineOptions,
  type ChapterPipelineResult,
  type ChapterPipelineRunInput
} from './chapterPipelineHelpers';
import { SceneWriter } from './sceneWriter';
import { StateExtractor } from './stateExtractor';

export type {
  BudgetCheckResult,
  ChapterPipelineCheckpoint,
  ChapterPipelineOptions,
  ChapterPipelineResult,
  ChapterPipelineRunInput
};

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
    const passThreshold = input.options?.passThreshold ?? DEFAULT_CRITIC_THRESHOLD;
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

    // Stage 1: Beat Planner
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
        tokenModelId: input.options?.tokenModelId,
        abortSignal: input.abortSignal
      });

      const beatOut = await this.beatPlanner.plan({
        book: input.book,
        chapter,
        chapterArcMeta: currentArcMeta,
        prevChapterHook,
        prevChapterTailProse: preContext.promptVariables.prev_chapter_tail_prose,
        featuredCharacterSnapshots: [
          preContext.promptVariables.p1_character_cards_and_snapshots,
          preContext.promptVariables.anti_info_leak_directive
        ].filter(Boolean).join('\n\n'),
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

    // Stage 2: Context Assembler (zero LLM cost, deterministic)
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
            tokenModelId: input.options?.tokenModelId,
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

    // Stage 3: Scene Writer (streaming prose + live StyleGuard)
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
          tokenModelId: input.options?.tokenModelId,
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
        writerCachedContentName: input.options?.writerCachedContentName,
        runId: input.runId,
        abortSignal: input.abortSignal,
        callbacks: buildWriterStreamCallbacks({
          onEvent: input.onEvent,
          clock: this.clock,
          runId: input.runId,
          bookId: input.book.id,
          chapterId: chapter.id,
          chapterIndex: chapter.chapterIndex
        })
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

    // Stage 4: Critic Gate + Auto-Repair Loop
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
          tokenModelId: input.options?.tokenModelId,
          abortSignal: input.abortSignal
        });
      }

      const criticLoopResult = await runCriticStageLoop({
        criticGate: this.criticGate,
        betaReader: this.betaReader,
        sceneWriter: this.sceneWriter,
        clock: this.clock,
        input,
        chapter,
        activeVersion,
        assembled,
        beats,
        povCharacterName,
        nonPovCharacterNames,
        customBannedPhrases,
        passThreshold,
        maxCriticRetries,
        wordToleranceRatio,
        interStageDelayMs,
        getRetryCount: () => retryCount,
        getSpentUsd: () => chapterSpentUsd,
        recordCost,
        markLlmCalled: () => {
          hasCalledLlm = true;
        },
        emitStage,
        checkpoint,
        checkBudgetBeforeStage,
        checkAbort,
        waitInterStageCooldown
      });
      chapter = criticLoopResult.chapter;
      activeVersion = criticLoopResult.activeVersion;
      latestCriticReport = criticLoopResult.latestCriticReport;
      if (criticLoopResult.paused) {
        return criticLoopResult.paused;
      }
    }

    // Stage 5: State Extractor, Rolling Summaries & Atomic Commit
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
