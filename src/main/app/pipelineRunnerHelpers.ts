import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, ClockPort } from '@main/domain/ports';
import type {
  ChapterPipeline,
  ChapterPipelineOptions
} from '@main/domain/pipeline';
import { isAbortError } from '@main/infra/ai/errors';
import type { PipelineStreamEvent } from '@shared/contracts/pipeline';
import type {
  BetaReaderSettings,
  ChapterRecord,
  ChapterVersionRecord,
  PipelineRunRecord,
  PipelineStage
} from '@shared/types/domain';
import type { BookGateService } from './bookGateService';
import { PipelineStateError } from './pipelineErrors';
import type {
  GlobalRepositoryPort,
  LlmClientPort,
  LoreSimilarityPort,
  MemoryChunkBuilderPort,
  MemoryRetrieverPort,
  PromptTemplateResolverPort
} from '@main/domain/ports';
import type { ExplicitGeminiCacheConfig } from './explicitGeminiCacheSession';
import type { CharacterStateService } from '@main/domain/state/characterStateService';
import type { SleepFn } from '@main/domain/pipeline';
import type { ResumePipelineAction } from '@shared/contracts/pipeline';

export interface PipelineRunnerDeps {
  llm: LlmClientPort;
  globalRepo?: GlobalRepositoryPort;
  gateService?: BookGateService;
  retriever?: MemoryRetrieverPort | null;
  chunkBuilder?: MemoryChunkBuilderPort | null;
  loreSimilarity?: LoreSimilarityPort | null;
  promptResolver?: PromptTemplateResolverPort | null;
  getBetaReaderSettings?: () => BetaReaderSettings | undefined;
  getWriterModelId?: () => string | undefined;
  getExplicitGeminiCacheConfig?: () => ExplicitGeminiCacheConfig;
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

export interface ActiveExecution {
  runId: string;
  controller: AbortController;
  pauseRequested: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

export function createActiveExecution(runId: string): ActiveExecution {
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

export function computeTotalVolumeSpentUsd(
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

export function extractPipelineErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return 'PIPELINE_ERROR';
}

export interface SingleChapterExecutionContext {
  gateService: BookGateService;
  clock: ClockPort;
  onEvent?: (event: PipelineStreamEvent) => void;
  createChapterPipeline: () => ChapterPipeline;
  resolvePipelineOptions: (options?: ChapterPipelineOptions) => ChapterPipelineOptions | undefined;
  checkBudget: (
    repo: BookRepositoryPort,
    volumeId: string,
    currentRun: PipelineRunRecord
  ) => { exceeded: boolean; reason?: string };
  persistCost: (
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string,
    currentRun: PipelineRunRecord,
    costDelta: number,
    preservePaused?: boolean
  ) => PipelineRunRecord;
  emitRunStatus: (bookId: string, run: PipelineRunRecord) => void;
  sanitizeErrorMessage: (err: unknown) => string;
}

export async function executeSingleChapterRun(
  ctx: SingleChapterExecutionContext,
  input: RunSingleChapterInput,
  execution: ActiveExecution
): Promise<{
  runId: string;
  status: 'finalized' | 'paused_critic' | 'paused_budget' | 'paused_user';
  chapter: ChapterRecord;
  version: ChapterVersionRecord | null;
  pauseReason: string | null;
  spentUsd: number;
}> {
  const chapter = input.repo.getChapter(input.chapterId);
  if (!chapter) {
    throw new PipelineStateError(`Chapter "${input.chapterId}" not found.`);
  }

  const { book, volume } = ctx.gateService.assertVolumeReadyForBatch(
    input.repo,
    input.bookId,
    chapter.volumeId,
    { allowCompleted: true }
  );

  const runId = randomUUID();
  execution.runId = runId;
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

  const pipeline = ctx.createChapterPipeline();
  const effectiveOptions = ctx.resolvePipelineOptions(input.options);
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
      budgetCheck: () => ctx.checkBudget(input.repo, volume.id, currentRun),
      onCostAccrued: (delta) => {
        currentRun = ctx.persistCost(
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
      onEvent: ctx.onEvent
    });

    if (result.outcome === 'paused_critic') {
      currentRun = input.repo.upsertPipelineRun({
        ...currentRun,
        currentStage: 'critic',
        retryCount: result.retryCount,
        status: 'paused_critic',
        pauseReason: result.pauseReason
      });
      ctx.emitRunStatus(input.bookId, currentRun);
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
      ctx.emitRunStatus(input.bookId, currentRun);
      return {
        runId,
        status: 'paused_budget',
        chapter: result.chapter,
        version: result.version,
        pauseReason: result.pauseReason,
        spentUsd: currentRun.spentUsd
      };
    }

    ctx.emitRunStatus(input.bookId, currentRun);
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
      ctx.emitRunStatus(input.bookId, currentRun);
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

    const safeMessage = ctx.sanitizeErrorMessage(err);
    const errorCode = extractPipelineErrorCode(err);
    currentRun = input.repo.upsertPipelineRun({
      ...currentRun,
      status: 'failed',
      pauseReason: safeMessage
    });
    ctx.emitRunStatus(input.bookId, currentRun);
    ctx.onEvent?.({
      type: 'error',
      runId,
      bookId: input.bookId,
      chapterIndex: chapter.chapterIndex,
      stage: currentRun.currentStage,
      code: errorCode,
      message: safeMessage,
      timestamp: ctx.clock.nowMs()
    });
    const rethrown = new Error(safeMessage) as Error & { code?: string };
    if (err instanceof Error && err.name) {
      rethrown.name = err.name;
    }
    rethrown.code = errorCode;
    throw rethrown;
  }
}
