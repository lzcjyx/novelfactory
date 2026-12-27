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
import {
  abortableSleep,
  ChapterPipeline,
  normalizeDelayMs,
  type ChapterPipelineOptions,
  type SleepFn
} from '@main/domain/pipeline';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import { isAbortError } from '@main/infra/ai/errors';
import { redactSecrets } from '@main/infra/security/logRedactor';
import type {
  PipelineStreamEvent,
  ResumePipelineAction
} from '@shared/contracts/pipeline';
import type {
  BetaReaderSettings,
  ChapterRecord,
  ChapterVersionRecord,
  ChapterVersionSource,
  PipelineRunRecord,
  PipelineStage
} from '@shared/types/domain';
import { BookGateService } from './bookGateService';
import {
  PipelineGateError,
  PipelineLockError,
  PipelineStateError
} from './pipelineErrors';

export interface PipelineRunnerDeps {
  llm: LlmClientPort;
  gateService?: BookGateService;
  retriever?: MemoryRetrieverPort | null;
  chunkBuilder?: MemoryChunkBuilderPort | null;
  loreSimilarity?: LoreSimilarityPort | null;
  promptResolver?: PromptTemplateResolverPort | null;
  getBetaReaderSettings?: () => BetaReaderSettings | undefined;
  characterStateService?: CharacterStateService;
  clock?: ClockPort;
  getInterStageDelayMs?: () => number;
  sleep?: SleepFn;
  onEvent?: (event: PipelineStreamEvent) => void;
  secretsToRedact?: () => readonly (string | null | undefined)[];
}

export interface StartVolumeRunInput {
  repo: BookRepositoryPort;
  bookId: string;
  volumeId: string;
  startChapterIndex: number;
  endChapterIndex: number;
  options?: ChapterPipelineOptions;
}

export interface ResumeVolumeRunInput {
  repo: BookRepositoryPort;
  bookId: string;
  runId: string;
  action?: ResumePipelineAction;
  humanFeedback?: string;
  newBudgetLimitUsd?: number | null;
  options?: ChapterPipelineOptions;
}

export interface RunSingleChapterInput {
  repo: BookRepositoryPort;
  bookId: string;
  chapterId: string;
  startStage?: PipelineStage;
  humanFeedback?: string;
  options?: ChapterPipelineOptions;
}

interface ActiveExecution {
  runId: string;
  controller: AbortController;
  pauseRequested: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

function createActiveExecution(runId: string): ActiveExecution {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  return {
    runId,
    controller: new AbortController(),
    pauseRequested: false,
    done,
    resolveDone
  };
}

function computeTotalVolumeSpentUsd(
  repo: BookRepositoryPort,
  volumeId: string,
  overrideRunId?: string,
  overrideRunSpent?: number
): number {
  const runs = repo.listPipelineRuns(volumeId);
  let total = 0;
  for (const run of runs) {
    if (overrideRunId && run.id === overrideRunId && overrideRunSpent !== undefined) {
      total += overrideRunSpent;
    } else {
      total += run.spentUsd;
    }
  }
  return Number(total.toFixed(8));
}

export class PipelineRunner {
  private readonly activeBooks = new Map<string, ActiveExecution>();
  private readonly gateService: BookGateService;
  private readonly clock: ClockPort;
  private readonly sleepFn: SleepFn;
  private readonly deps: PipelineRunnerDeps;

  constructor(deps: PipelineRunnerDeps) {
    this.deps = deps;
    this.gateService = deps.gateService ?? new BookGateService(deps.llm);
    this.clock = deps.clock ?? { nowMs: () => Date.now() };
    this.sleepFn = deps.sleep ?? abortableSleep;
  }

  isBookLocked(bookId: string): boolean {
    return this.activeBooks.has(bookId);
  }

  abortActiveRuns(): void {
    for (const active of this.activeBooks.values()) {
      active.pauseRequested = true;
      active.controller.abort();
    }
  }

  async startVolumeRun(input: StartVolumeRunInput): Promise<PipelineRunRecord> {
    if (input.startChapterIndex > input.endChapterIndex) {
      throw new PipelineStateError(
        `Invalid chapter range: start (${input.startChapterIndex}) > end (${input.endChapterIndex}).`
      );
    }

    const placeholder = this.acquireLockPlaceholder(input.bookId);

    try {
      const { volume, chapters } = this.gateService.assertVolumeReadyForBatch(
        input.repo,
        input.bookId,
        input.volumeId
      );

      const rangeChapters = chapters.filter(
        (c) =>
          c.chapterIndex >= input.startChapterIndex &&
          c.chapterIndex <= input.endChapterIndex
      );
      if (rangeChapters.length === 0) {
        throw new PipelineStateError(
          `No chapters found in range [${input.startChapterIndex}, ${input.endChapterIndex}] for volume "${volume.title}".`
        );
      }

      const chapterIndexSet = new Set(rangeChapters.map((c) => c.chapterIndex));
      for (let idx = input.startChapterIndex; idx <= input.endChapterIndex; idx += 1) {
        if (!chapterIndexSet.has(idx)) {
          throw new PipelineStateError(
            `Chapter ${idx} is missing in volume "${volume.title}" for requested range [${input.startChapterIndex}, ${input.endChapterIndex}].`
          );
        }
      }

      const firstPending = rangeChapters.find((c) => c.status !== 'finalized');
      if (!firstPending) {
        throw new PipelineStateError(
          `All chapters in range [${input.startChapterIndex}, ${input.endChapterIndex}] are already finalized.`
        );
      }

      const runId = randomUUID();
      placeholder.runId = runId;
      const execution = placeholder;

      const run = input.repo.upsertPipelineRun({
        id: runId,
        volumeId: volume.id,
        startChapterIndex: input.startChapterIndex,
        endChapterIndex: input.endChapterIndex,
        currentChapterIndex: firstPending.chapterIndex,
        currentStage: 'beat',
        status: 'running',
        pauseReason: null,
        retryCount: 0,
        spentUsd: 0
      });

      this.emitRunStatus(input.bookId, run);

      return await this.executeRunLoop({
        repo: input.repo,
        bookId: input.bookId,
        run,
        execution,
        options: input.options
      });
    } finally {
      this.releaseLock(input.bookId, placeholder);
    }
  }

  async resumeRun(input: ResumeVolumeRunInput): Promise<PipelineRunRecord> {
    if (
      input.newBudgetLimitUsd !== undefined &&
      input.newBudgetLimitUsd !== null &&
      input.newBudgetLimitUsd < 0
    ) {
      throw new PipelineStateError('newBudgetLimitUsd cannot be negative.');
    }

    await this.waitForPausedRunExit(input.bookId, input.runId);
    const placeholder = this.acquireLockPlaceholder(input.bookId);

    try {
      const existingRun = input.repo.getPipelineRun(input.runId);
      if (!existingRun) {
        throw new PipelineStateError(`Pipeline run "${input.runId}" not found.`);
      }

      const volume = input.repo.getVolume(existingRun.volumeId);
      if (!volume || volume.bookId !== input.bookId) {
        throw new PipelineStateError(
          `Pipeline run "${input.runId}" does not belong to book "${input.bookId}".`
        );
      }

      if (existingRun.status === 'completed') {
        throw new PipelineStateError(`Pipeline run "${input.runId}" is already completed.`);
      }

      if (input.newBudgetLimitUsd !== undefined) {
        input.repo.updateVolume(volume.id, {
          budgetLimitUsd: input.newBudgetLimitUsd
        });
      }

      // Hard gate check (allowCompleted=true only if resuming final already-committed step)
      this.gateService.assertVolumeReadyForBatch(
        input.repo,
        input.bookId,
        volume.id,
        { allowCompleted: true }
      );

      if (existingRun.status === 'paused_budget') {
        const refreshedVol = input.repo.getVolume(volume.id)!;
        const totalVolSpent = computeTotalVolumeSpentUsd(input.repo, volume.id);
        if (
          refreshedVol.budgetLimitUsd !== null &&
          totalVolSpent >= refreshedVol.budgetLimitUsd
        ) {
          throw new PipelineGateError(
            `本卷累计费用（$${totalVolSpent.toFixed(4)}）仍达到或超过预算上限（$${refreshedVol.budgetLimitUsd.toFixed(4)}），请提高预算上限后再继续。`
          );
        }
      }

      let nextStage: PipelineStage = existingRun.currentStage;
      let nextRetryCount = existingRun.retryCount;
      let initialWriteSource: ChapterVersionSource | undefined;
      const action = input.action;

      if (existingRun.status === 'paused_critic' && (!action || action === 'continue')) {
        throw new PipelineGateError(
          '当前流水线因质检未通过而暂停（paused_critic），请明确选择人工放行（force_approve）、重新质检（retry_critic）或重写（retry_write）。'
        );
      }

      if (action && action !== 'continue') {
        const targetChapter = input.repo.getChapterByIndex(
          existingRun.currentChapterIndex
        );
        if (!targetChapter || targetChapter.volumeId !== volume.id) {
          throw new PipelineStateError(
            `Target chapter ${existingRun.currentChapterIndex} not found.`
          );
        }

        if (action === 'force_approve') {
          if (!targetChapter.activeVersionId) {
            throw new PipelineStateError(
              `Chapter ${targetChapter.chapterIndex} has no active version to approve.`
            );
          }
          input.repo.updateChapterStatus(targetChapter.id, 'approved');
          nextStage = 'extract';
          nextRetryCount = 0;
        } else if (action === 'retry_critic') {
          if (!targetChapter.activeVersionId) {
            throw new PipelineStateError(
              `Chapter ${targetChapter.chapterIndex} has no active version to re-check.`
            );
          }
          nextStage = 'critic';
          nextRetryCount = 0;
        } else if (action === 'retry_write') {
          nextStage = 'write';
          nextRetryCount = 0;
          initialWriteSource = 'critic_rewrite';
        }
      }

      placeholder.runId = existingRun.id;
      const execution = placeholder;

      const resumedRun = input.repo.upsertPipelineRun({
        ...existingRun,
        currentStage: nextStage,
        retryCount: nextRetryCount,
        status: 'running',
        pauseReason: null
      });
      this.emitRunStatus(input.bookId, resumedRun);

      return await this.executeRunLoop({
        repo: input.repo,
        bookId: input.bookId,
        run: resumedRun,
        execution,
        initialWriteSource,
        humanFeedback: input.humanFeedback,
        options: input.options
      });
    } finally {
      this.releaseLock(input.bookId, placeholder);
    }
  }

  pauseRun(
    repo: BookRepositoryPort,
    bookId: string,
    runId: string
  ): PipelineRunRecord {
    const active = this.activeBooks.get(bookId);
    if (active && active.runId !== runId && active.runId !== 'pending') {
      throw new PipelineLockError(
        `书籍 "${bookId}" 当前正在运行其他流水线任务（${active.runId}），无法暂停 "${runId}"。`
      );
    }

    const existing = repo.getPipelineRun(runId);
    if (!existing) {
      throw new PipelineStateError(`Pipeline run "${runId}" not found.`);
    }
    // Never overwrite paused_critic, paused_budget, paused_user, failed, or completed gates.
    if (existing.status !== 'running') {
      return existing;
    }

    if (active && active.runId === runId) {
      active.pauseRequested = true;
      active.controller.abort();
    }

    const paused = repo.upsertPipelineRun({
      ...existing,
      status: 'paused_user',
      pauseReason: '用户手动暂停流水线。'
    });
    this.emitRunStatus(bookId, paused);
    return paused;
  }

  forceApproveChapter(
    repo: BookRepositoryPort,
    bookId: string,
    chapterId: string,
    runId?: string
  ): { chapter: ChapterRecord; run: PipelineRunRecord | null } {
    const chapter = repo.getChapter(chapterId);
    if (!chapter) {
      throw new PipelineStateError(`Chapter "${chapterId}" not found.`);
    }
    const volume = repo.getVolume(chapter.volumeId);
    if (!volume || volume.bookId !== bookId) {
      throw new PipelineStateError(
        `Chapter "${chapterId}" does not belong to book "${bookId}".`
      );
    }
    if (!chapter.activeVersionId) {
      throw new PipelineStateError(
        `Chapter ${chapter.chapterIndex} has no active draft to approve.`
      );
    }

    return repo.transaction(() => {
      repo.updateChapterStatus(chapter.id, 'approved');
      const updatedChapter = repo.getChapter(chapter.id)!;

      let updatedRun: PipelineRunRecord | null = null;
      if (runId) {
        const run = repo.getPipelineRun(runId);
        if (
          run &&
          run.volumeId === chapter.volumeId &&
          run.currentChapterIndex === chapter.chapterIndex &&
          run.status === 'paused_critic'
        ) {
          updatedRun = repo.upsertPipelineRun({
            ...run,
            currentStage: 'extract',
            retryCount: 0,
            status: 'paused_user',
            pauseReason: `第 ${chapter.chapterIndex} 章已人工放行，待继续执行状态抽取。`
          });
          this.emitRunStatus(bookId, updatedRun);
        }
      }

      return { chapter: updatedChapter, run: updatedRun };
    });
  }

  async runSingleChapter(input: RunSingleChapterInput): Promise<{
    runId: string;
    status: 'finalized' | 'paused_critic' | 'paused_budget' | 'paused_user';
    chapter: ChapterRecord;
    version: ChapterVersionRecord | null;
    pauseReason: string | null;
    spentUsd: number;
  }> {
    const placeholder = this.acquireLockPlaceholder(input.bookId);

    try {
      const chapter = input.repo.getChapter(input.chapterId);
      if (!chapter) {
        throw new PipelineStateError(`Chapter "${input.chapterId}" not found.`);
      }

      const { book, volume } = this.gateService.assertVolumeReadyForBatch(
        input.repo,
        input.bookId,
        chapter.volumeId,
        { allowCompleted: true }
      );

      const runId = randomUUID();
      placeholder.runId = runId;
      const execution = placeholder;
      const controller = execution.controller;

      const startStage = input.startStage ?? 'beat';
      let currentRun = input.repo.upsertPipelineRun({
        id: runId,
        volumeId: volume.id,
        startChapterIndex: chapter.chapterIndex,
        endChapterIndex: chapter.chapterIndex,
        currentChapterIndex: chapter.chapterIndex,
        currentStage: startStage,
        status: 'running',
        pauseReason: null,
        retryCount: 0,
        spentUsd: 0
      });

      const pipeline = this.createChapterPipeline();
      const effectiveOptions = this.resolvePipelineOptions(input.options);
      try {
        const result = await pipeline.runChapter({
          repo: input.repo,
          book,
          volume,
          chapter,
          runId,
          startStage,
          humanFeedback: input.humanFeedback,
          options: effectiveOptions,
          abortSignal: controller.signal,
          budgetCheck: () => this.checkBudget(input.repo, volume.id, currentRun),
          onCostAccrued: (delta) => {
            currentRun = this.persistCost(
              input.repo,
              input.bookId,
              volume.id,
              currentRun,
              delta,
              execution.pauseRequested
            );
          },
          onCheckpoint: (cp) => {
            currentRun = input.repo.upsertPipelineRun({
              ...currentRun,
              currentChapterIndex: cp.chapterIndex,
              currentStage: cp.stage,
              retryCount: cp.retryCount,
              status: execution.pauseRequested ? 'paused_user' : currentRun.status
            });
          },
          onCommitInTransaction: () => {
            currentRun = input.repo.upsertPipelineRun({
              ...currentRun,
              currentStage: 'extract',
              status: 'completed',
              pauseReason: null
            });
          },
          onEvent: this.deps.onEvent
        });

        if (result.outcome === 'paused_critic') {
          currentRun = input.repo.upsertPipelineRun({
            ...currentRun,
            currentStage: 'critic',
            retryCount: result.retryCount,
            status: 'paused_critic',
            pauseReason: result.pauseReason
          });
          this.emitRunStatus(input.bookId, currentRun);
          return {
            runId,
            status: 'paused_critic',
            chapter: result.chapter,
            version: result.version,
            pauseReason: result.pauseReason,
            spentUsd: currentRun.spentUsd
          };
        }

        if (result.outcome === 'paused_budget') {
          currentRun = input.repo.upsertPipelineRun({
            ...currentRun,
            currentStage: result.stage,
            retryCount: result.retryCount,
            status: 'paused_budget',
            pauseReason: result.pauseReason
          });
          this.emitRunStatus(input.bookId, currentRun);
          return {
            runId,
            status: 'paused_budget',
            chapter: result.chapter,
            version: result.version,
            pauseReason: result.pauseReason,
            spentUsd: currentRun.spentUsd
          };
        }

        this.emitRunStatus(input.bookId, currentRun);
        return {
          runId,
          status: 'finalized',
          chapter: result.chapter,
          version: result.version,
          pauseReason: null,
          spentUsd: currentRun.spentUsd
        };
      } catch (err) {
        if (execution.pauseRequested || isAbortError(err, controller.signal)) {
          currentRun = input.repo.upsertPipelineRun({
            ...currentRun,
            status: 'paused_user',
            pauseReason: '用户手动暂停单章流水线。'
          });
          this.emitRunStatus(input.bookId, currentRun);
          const refreshed = input.repo.getChapter(chapter.id) ?? chapter;
          return {
            runId,
            status: 'paused_user',
            chapter: refreshed,
            version: refreshed.activeVersionId
              ? input.repo.getChapterVersion(refreshed.activeVersionId)
              : null,
            pauseReason: currentRun.pauseReason,
            spentUsd: currentRun.spentUsd
          };
        }

        const safeMessage = this.sanitizeErrorMessage(err);
        const errorCode = this.extractErrorCode(err);
        currentRun = input.repo.upsertPipelineRun({
          ...currentRun,
          status: 'failed',
          pauseReason: safeMessage
        });
        this.emitRunStatus(input.bookId, currentRun);
        this.deps.onEvent?.({
          type: 'error',
          runId,
          bookId: input.bookId,
          chapterIndex: chapter.chapterIndex,
          stage: currentRun.currentStage,
          code: errorCode,
          message: safeMessage,
          timestamp: this.clock.nowMs()
        });
        const rethrown = new Error(safeMessage) as Error & { code?: string };
        if (err instanceof Error && err.name) {
          rethrown.name = err.name;
        }
        rethrown.code = errorCode;
        throw rethrown;
      }
    } finally {
      this.releaseLock(input.bookId, placeholder);
    }
  }

  private async executeRunLoop(params: {
    repo: BookRepositoryPort;
    bookId: string;
    run: PipelineRunRecord;
    execution: ActiveExecution;
    initialWriteSource?: ChapterVersionSource;
    humanFeedback?: string;
    options?: ChapterPipelineOptions;
  }): Promise<PipelineRunRecord> {
    const pipeline = this.createChapterPipeline();
    const effectiveOptions = this.resolvePipelineOptions(params.options);
    const interStageDelayMs = effectiveOptions?.interStageDelayMs ?? 0;
    let completedChapterInLoop = false;
    let currentRun = params.run;
    let pendingHumanFeedback = params.humanFeedback;
    let pendingWriteSource = params.initialWriteSource;

    const book = params.repo.getBook(params.bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${params.bookId}" not found.`);
    }

    while (currentRun.currentChapterIndex <= currentRun.endChapterIndex) {
      if (params.execution.pauseRequested || params.execution.controller.signal.aborted) {
        currentRun = params.repo.upsertPipelineRun({
          ...currentRun,
          status: 'paused_user',
          pauseReason: '用户手动暂停流水线。'
        });
        this.emitRunStatus(params.bookId, currentRun);
        return currentRun;
      }

      const volume = params.repo.getVolume(currentRun.volumeId);
      if (!volume) {
        throw new PipelineStateError(`Volume "${currentRun.volumeId}" not found.`);
      }

      const chapter = params.repo.getChapterByIndex(currentRun.currentChapterIndex);
      if (!chapter || chapter.volumeId !== volume.id) {
        currentRun = params.repo.upsertPipelineRun({
          ...currentRun,
          status: 'failed',
          pauseReason: `找不到第 ${currentRun.currentChapterIndex} 章（volumeId=${volume.id}）。`
        });
        this.emitRunStatus(params.bookId, currentRun);
        return currentRun;
      }

      // Skip already-finalized chapters cleanly when advancing through range
      if (chapter.status === 'finalized' && currentRun.currentStage !== 'extract') {
        const nextIndex = currentRun.currentChapterIndex + 1;
        if (nextIndex > currentRun.endChapterIndex) {
          currentRun = params.repo.upsertPipelineRun({
            ...currentRun,
            status: 'completed',
            pauseReason: null
          });
          this.emitRunStatus(params.bookId, currentRun);
          return currentRun;
        }
        currentRun = params.repo.upsertPipelineRun({
          ...currentRun,
          currentChapterIndex: nextIndex,
          currentStage: 'beat',
          retryCount: 0
        });
        continue;
      }

      const chapterIdx = chapter.chapterIndex;
      const isFinalChapterInRun = chapterIdx >= currentRun.endChapterIndex;
      const nextChapterIndex = isFinalChapterInRun ? chapterIdx : chapterIdx + 1;

      try {
        if (completedChapterInLoop && interStageDelayMs > 0) {
          await this.sleepFn(interStageDelayMs, params.execution.controller.signal);
          if (params.execution.pauseRequested || params.execution.controller.signal.aborted) {
            currentRun = params.repo.upsertPipelineRun({
              ...currentRun,
              status: 'paused_user',
              pauseReason: '用户手动暂停流水线。'
            });
            this.emitRunStatus(params.bookId, currentRun);
            return currentRun;
          }
        }

        const result = await pipeline.runChapter({
          repo: params.repo,
          book,
          volume,
          chapter,
          runId: currentRun.id,
          startStage: currentRun.currentStage,
          initialRetryCount: currentRun.retryCount,
          writeSource: pendingWriteSource,
          humanFeedback: pendingHumanFeedback,
          options: effectiveOptions,
          abortSignal: params.execution.controller.signal,
          budgetCheck: () => this.checkBudget(params.repo, volume.id, currentRun),
          onCostAccrued: (delta) => {
            currentRun = this.persistCost(
              params.repo,
              params.bookId,
              volume.id,
              currentRun,
              delta,
              params.execution.pauseRequested
            );
          },
          onCheckpoint: (cp) => {
            currentRun = params.repo.upsertPipelineRun({
              ...currentRun,
              currentChapterIndex: cp.chapterIndex,
              currentStage: cp.stage,
              retryCount: cp.retryCount,
              status: params.execution.pauseRequested ? 'paused_user' : currentRun.status
            });
          },
          onCommitInTransaction: () => {
            // Atomically commit next checkpoint/completion in the exact same SQLite transaction
            currentRun = params.repo.upsertPipelineRun({
              ...currentRun,
              currentChapterIndex: nextChapterIndex,
              currentStage: isFinalChapterInRun ? 'extract' : 'beat',
              retryCount: 0,
              status: isFinalChapterInRun
                ? 'completed'
                : params.execution.pauseRequested
                  ? 'paused_user'
                  : 'running',
              pauseReason:
                !isFinalChapterInRun && params.execution.pauseRequested
                  ? '用户手动暂停流水线。'
                  : null
            });
          },
          onEvent: this.deps.onEvent
        });

        pendingHumanFeedback = undefined;
        pendingWriteSource = undefined;

        if (result.outcome === 'paused_critic') {
          currentRun = params.repo.upsertPipelineRun({
            ...currentRun,
            currentChapterIndex: chapterIdx,
            currentStage: 'critic',
            retryCount: result.retryCount,
            status: 'paused_critic',
            pauseReason: result.pauseReason
          });
          this.emitRunStatus(params.bookId, currentRun);
          return currentRun;
        }

        if (result.outcome === 'paused_budget') {
          currentRun = params.repo.upsertPipelineRun({
            ...currentRun,
            currentChapterIndex: chapterIdx,
            currentStage: result.stage,
            retryCount: result.retryCount,
            status: 'paused_budget',
            pauseReason: result.pauseReason
          });
          this.emitRunStatus(params.bookId, currentRun);
          return currentRun;
        }

        completedChapterInLoop = true;
        this.emitRunStatus(params.bookId, currentRun);
        if (currentRun.status === 'completed') {
          return currentRun;
        }
      } catch (err) {
        if (
          params.execution.pauseRequested ||
          isAbortError(err, params.execution.controller.signal)
        ) {
          currentRun = params.repo.upsertPipelineRun({
            ...currentRun,
            status: 'paused_user',
            pauseReason: params.execution.pauseRequested
              ? '用户手动暂停流水线。'
              : `流水线在第 ${chapterIdx} 章 ${currentRun.currentStage} 阶段被中断，可从断点精确续跑。`
          });
          this.emitRunStatus(params.bookId, currentRun);
          return currentRun;
        }

        const safeMessage = this.sanitizeErrorMessage(err);
        const errorCode = this.extractErrorCode(err);

        this.deps.onEvent?.({
          type: 'error',
          runId: currentRun.id,
          bookId: params.bookId,
          chapterIndex: chapterIdx,
          stage: currentRun.currentStage,
          code: errorCode,
          message: safeMessage,
          timestamp: this.clock.nowMs()
        });

        currentRun = params.repo.upsertPipelineRun({
          ...currentRun,
          status: 'failed',
          pauseReason: `第 ${chapterIdx} 章 ${currentRun.currentStage} 阶段执行失败：${safeMessage}`
        });
        this.emitRunStatus(params.bookId, currentRun);
        return currentRun;
      }
    }

    currentRun = params.repo.upsertPipelineRun({
      ...currentRun,
      status: 'completed',
      pauseReason: null
    });
    this.emitRunStatus(params.bookId, currentRun);
    return currentRun;
  }

  private resolvePipelineOptions(
    options?: ChapterPipelineOptions
  ): ChapterPipelineOptions | undefined {
    const betaReader = options?.betaReader ?? this.deps.getBetaReaderSettings?.();
    const rawDelay =
      options?.interStageDelayMs !== undefined
        ? options.interStageDelayMs
        : this.deps.getInterStageDelayMs?.() ?? 0;
    const interStageDelayMs = normalizeDelayMs(rawDelay);
    if (options === undefined && interStageDelayMs === 0 && !betaReader) {
      return undefined;
    }
    return {
      ...options,
      interStageDelayMs,
      ...(betaReader ? { betaReader } : {})
    };
  }

  private createChapterPipeline(): ChapterPipeline {
    return new ChapterPipeline(this.deps.llm, {
      retriever: this.deps.retriever,
      chunkBuilder: this.deps.chunkBuilder,
      loreSimilarity: this.deps.loreSimilarity,
      promptResolver: this.deps.promptResolver,
      characterStateService: this.deps.characterStateService,
      clock: this.clock,
      sleep: this.sleepFn
    });
  }

  private async waitForPausedRunExit(bookId: string, runId: string): Promise<void> {
    const active = this.activeBooks.get(bookId);
    if (!active || active.runId !== runId || !active.pauseRequested) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        })
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private acquireLockPlaceholder(bookId: string): ActiveExecution {
    if (this.activeBooks.has(bookId)) {
      throw new PipelineLockError(
        `书籍 "${bookId}" 当前已有运行中的流水线任务（单书独占锁）。请先暂停或等待当前任务结束。`
      );
    }
    const execution = createActiveExecution('pending');
    this.activeBooks.set(bookId, execution);
    return execution;
  }

  private releaseLock(bookId: string, execution: ActiveExecution): void {
    if (this.activeBooks.get(bookId) === execution) {
      this.activeBooks.delete(bookId);
    }
    execution.resolveDone();
  }

  private checkBudget(
    repo: BookRepositoryPort,
    volumeId: string,
    currentRun: PipelineRunRecord
  ): { exceeded: boolean; reason?: string } {
    const volume = repo.getVolume(volumeId);
    if (!volume || volume.budgetLimitUsd === null) {
      return { exceeded: false };
    }
    const totalVolSpent = computeTotalVolumeSpentUsd(
      repo,
      volumeId,
      currentRun.id,
      currentRun.spentUsd
    );
    if (totalVolSpent >= volume.budgetLimitUsd) {
      return {
        exceeded: true,
        reason: `已触达第 ${volume.volumeIndex} 卷预算熔断上限（累计 $${totalVolSpent.toFixed(4)} / 上限 $${volume.budgetLimitUsd.toFixed(4)}）。`
      };
    }
    return { exceeded: false };
  }

  private persistCost(
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string,
    currentRun: PipelineRunRecord,
    costDelta: number,
    preservePaused = false
  ): PipelineRunRecord {
    const nextSpent = Number((currentRun.spentUsd + costDelta).toFixed(8));
    const updated = repo.upsertPipelineRun({
      ...currentRun,
      spentUsd: nextSpent,
      status: preservePaused ? 'paused_user' : currentRun.status
    });
    const volume = repo.getVolume(volumeId);
    const totalVolSpent = computeTotalVolumeSpentUsd(
      repo,
      volumeId,
      updated.id,
      updated.spentUsd
    );
    this.deps.onEvent?.({
      type: 'budget_update',
      runId: updated.id,
      bookId,
      volumeId,
      spentUsd: updated.spentUsd,
      volumeSpentUsd: totalVolSpent,
      budgetLimitUsd: volume?.budgetLimitUsd ?? null,
      timestamp: this.clock.nowMs()
    });
    return updated;
  }

  private emitRunStatus(bookId: string, run: PipelineRunRecord): void {
    this.deps.onEvent?.({
      type: 'run_status',
      runId: run.id,
      bookId,
      volumeId: run.volumeId,
      status: run.status,
      currentChapterIndex: run.currentChapterIndex,
      currentStage: run.currentStage,
      spentUsd: run.spentUsd,
      pauseReason: run.pauseReason,
      timestamp: this.clock.nowMs()
    });
  }

  private sanitizeErrorMessage(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    const extraSecrets = this.deps.secretsToRedact?.() ?? [];
    return redactSecrets(raw, extraSecrets);
  }

  private extractErrorCode(err: unknown): string {
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code?: unknown }).code;
      if (typeof code === 'string') {
        return code;
      }
    }
    return 'PIPELINE_ERROR';
  }
}
