import { create } from 'zustand';
import type {
  AgentRouteConfig,
  AiRuntimeSettings,
  BookIndexRecord,
  BookWorkspaceState,
  ChapterRecord,
  ChapterVersionRecord,
  EmbeddingBindingStatus,
  ModelListSummary,
  ModelPricing,
  PipelineRunRecord,
  PipelineStage,
  ProviderModelInfo,
  ProviderProfileMeta,
  ProviderType,
  StorageInfo,
  UsageLogRecord,
  UsageSummary
} from '@shared/types/domain';
import { createEmptyUsageSummary } from '@shared/utils/usageMetrics';
import {
  PipelineStreamEventSchema,
  type PipelineStreamEvent
} from '@shared/contracts/pipeline';
import {
  applyWriterBeatResetEvent,
  applyWriterTextEvent,
  clearChapterStreamingState,
  createEmptyStreamingMaps,
  initChapterWriteStreamingState,
  resolveRefreshedLiveRun,
  type StreamingProgressState,
  type StreamingSegment
} from './streamingState';

export type { StreamingProgressState, StreamingSegment };

export interface ChapterDetailState {
  chapter: ChapterRecord;
  activeVersion: ChapterVersionRecord | null;
  versions: ChapterVersionRecord[];
}

export interface ReasoningLogEntry {
  id: string;
  runId: string;
  chapterIndex: number;
  text: string;
  timestamp: number;
}

export interface PipelineEventLog {
  id: string;
  type: PipelineStreamEvent['type'];
  chapterIndex?: number;
  stage?: PipelineStage;
  message: string;
  timestamp: number;
}

function startOfTodayMs(): number {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  return now.getTime();
}

const modelFetchSeqByProvider = new Map<string, number>();
let usageRefreshSeq = 0;

export type ModelListResult = ModelListSummary & { stale?: boolean };

interface WorkspaceState {
  // Library & active book
  books: BookIndexRecord[];
  activeBookId: string | null;
  bookState: BookWorkspaceState | null;
  isLoadingBooks: boolean;
  isLoadingBook: boolean;

  // Selection pointers
  selectedVolumeId: string | null;
  selectedChapterId: string | null;
  selectedCharacterId: string | null;
  chapterDetail: ChapterDetailState | null;
  isLoadingChapter: boolean;

  // Global AI / Factory metadata
  providers: ProviderProfileMeta[];
  modelsByProvider: Record<string, ProviderModelInfo[]>;
  loadingModelsByProvider: Record<string, boolean>;
  modelFetchErrorByProvider: Record<string, string | null>;
  routes: AgentRouteConfig[];
  pricing: Array<{
    providerType: ProviderType;
    modelPattern: string;
    pricing: ModelPricing;
  }>;
  embeddingStatus: EmbeddingBindingStatus | null;
  storageInfo: StorageInfo | null;
  runtimeSettings: AiRuntimeSettings;
  todayUsage: UsageSummary;
  totalUsage: UsageSummary;
  bookUsage: UsageSummary | null;
  usageLogs: UsageLogRecord[];

  // Live streaming telemetry
  liveRun: PipelineRunRecord | null;
  liveStage: PipelineStage | null;
  liveAttempt: number;
  streamingTextByChapter: Record<string, string>;
  streamingSegmentsByChapter: Record<string, StreamingSegment[]>;
  streamingProgressByChapter: Record<string, StreamingProgressState>;
  styleWarningsByChapter: Record<string, string[]>;
  lastCriticByChapter: Record<
    string,
    { passed: boolean; totalScore: number; criticalCount: number; attempt: number }
  >;
  reasoningLogs: ReasoningLogEntry[];
  eventLogs: PipelineEventLog[];
  isSubscribedToEvents: boolean;

  // Actions
  bootstrap: () => Promise<void>;
  refreshBooks: () => Promise<void>;
  openBook: (bookId: string) => Promise<void>;
  refreshActiveBook: () => Promise<void>;
  selectVolume: (volumeId: string | null) => void;
  selectChapter: (chapterId: string | null) => Promise<void>;
  refreshChapterDetail: (chapterId?: string) => Promise<void>;
  selectCharacter: (characterId: string | null) => void;
  refreshAiConfig: () => Promise<void>;
  refreshStorageInfo: () => Promise<void>;
  fetchProviderModels: (providerId: string) => Promise<ModelListResult>;
  clearProviderModels: (providerId: string) => void;
  refreshUsage: () => Promise<void>;
  clearStreamingLogs: () => void;
  subscribePipelineEvents: () => () => void;
  handlePipelineEvent: (rawEvent: Record<string, unknown>) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  books: [],
  activeBookId: null,
  bookState: null,
  isLoadingBooks: false,
  isLoadingBook: false,

  selectedVolumeId: null,
  selectedChapterId: null,
  selectedCharacterId: null,
  chapterDetail: null,
  isLoadingChapter: false,

  providers: [],
  modelsByProvider: {},
  loadingModelsByProvider: {},
  modelFetchErrorByProvider: {},
  routes: [],
  pricing: [],
  embeddingStatus: null,
  storageInfo: null,
  runtimeSettings: { sessionLimitCooldownMs: 5000, interStageDelayMs: 0 },
  todayUsage: createEmptyUsageSummary(),
  totalUsage: createEmptyUsageSummary(),
  bookUsage: null,
  usageLogs: [],

  liveRun: null,
  liveStage: null,
  liveAttempt: 1,
  streamingTextByChapter: {},
  streamingSegmentsByChapter: {},
  streamingProgressByChapter: {},
  styleWarningsByChapter: {},
  lastCriticByChapter: {},
  reasoningLogs: [],
  eventLogs: [],
  isSubscribedToEvents: false,

  bootstrap: async () => {
    const bridge = window.novelFactory;
    if (!bridge) {
      return;
    }
    set({ isLoadingBooks: true });
    try {
      const [books] = await Promise.all([
        bridge.listBooks(),
        get().refreshAiConfig(),
        get().refreshStorageInfo(),
        get().refreshUsage()
      ]);
      set({ books, isLoadingBooks: false });

      if (books.length > 0 && !get().activeBookId) {
        await get().openBook(books[0]!.id);
      }
    } catch {
      set({ isLoadingBooks: false });
    }
  },

  refreshBooks: async () => {
    const bridge = window.novelFactory;
    if (!bridge) {
      return;
    }
    const books = await bridge.listBooks();
    set({ books });
  },

  openBook: async (bookId) => {
    const bridge = window.novelFactory;
    if (!bridge) {
      return;
    }
    set({ isLoadingBook: true });
    try {
      const statePayload = await bridge.openBook({ bookId });
      const firstVolume = statePayload.volumes[0] ?? null;
      const firstChapter =
        (firstVolume
          ? statePayload.chapters.find((c) => c.volumeId === firstVolume.id)
          : statePayload.chapters[0]) ?? null;
      const firstChar = statePayload.characters[0] ?? null;
      const latestRun =
        statePayload.pipelineRuns.length > 0
          ? [...statePayload.pipelineRuns].sort((a, b) => b.updatedAt - a.updatedAt)[0]!
          : null;

      set((state) => ({
        activeBookId: bookId,
        bookState: statePayload,
        selectedVolumeId: firstVolume?.id ?? null,
        selectedChapterId: firstChapter?.id ?? null,
        selectedCharacterId: firstChar?.id ?? null,
        chapterDetail: null,
        liveRun: latestRun,
        liveStage: latestRun?.currentStage ?? null,
        isLoadingBook: false,
        ...(state.activeBookId !== bookId
          ? {
              bookUsage: null,
              streamingTextByChapter: {},
              streamingSegmentsByChapter: {},
              streamingProgressByChapter: {},
              styleWarningsByChapter: {},
              lastCriticByChapter: {},
              reasoningLogs: [],
              eventLogs: []
            }
          : {})
      }));

      await Promise.all([get().refreshBooks(), get().refreshUsage()]);
      if (firstChapter) {
        await get().refreshChapterDetail(firstChapter.id);
      }
    } catch (error) {
      set({ isLoadingBook: false });
      throw error;
    }
  },

  refreshActiveBook: async () => {
    const bridge = window.novelFactory;
    const bookId = get().activeBookId;
    if (!bridge || !bookId) {
      return;
    }
    const state = await bridge.getBookState({ bookId });
    const currentVolId = get().selectedVolumeId;
    const currentChId = get().selectedChapterId;
    const currentCharId = get().selectedCharacterId;

    const nextVolId =
      currentVolId && state.volumes.some((v) => v.id === currentVolId)
        ? currentVolId
        : state.volumes[0]?.id ?? null;

    const nextChId =
      currentChId && state.chapters.some((c) => c.id === currentChId)
        ? currentChId
        : state.chapters[0]?.id ?? null;

    const nextCharId =
      currentCharId && state.characters.some((c) => c.id === currentCharId)
        ? currentCharId
        : state.characters[0]?.id ?? null;

    const latestRun =
      state.pipelineRuns.length > 0
        ? [...state.pipelineRuns].sort((a, b) => b.updatedAt - a.updatedAt)[0]!
        : null;

    const { liveRun: nextRun, liveStage: nextStage } = resolveRefreshedLiveRun({
      latestDbRun: latestRun,
      currentLiveRun: get().liveRun,
      currentLiveStage: get().liveStage
    });

    set({
      bookState: state,
      selectedVolumeId: nextVolId,
      selectedChapterId: nextChId,
      selectedCharacterId: nextCharId,
      liveRun: nextRun,
      liveStage: nextStage
    });

    await get().refreshBooks();
  },

  selectVolume: (selectedVolumeId) => set({ selectedVolumeId }),

  selectChapter: async (chapterId) => {
    set({ selectedChapterId: chapterId, chapterDetail: null });
    if (chapterId) {
      await get().refreshChapterDetail(chapterId);
    }
  },

  refreshChapterDetail: async (explicitChapterId) => {
    const bridge = window.novelFactory;
    const bookId = get().activeBookId;
    const chapterId = explicitChapterId ?? get().selectedChapterId;
    if (!bridge || !bookId || !chapterId) {
      if (!chapterId) {
        set({ chapterDetail: null, isLoadingChapter: false });
      }
      return;
    }
    set({ isLoadingChapter: true });
    try {
      const detail = await bridge.getChapterDetail({ bookId, chapterId });
      if (get().selectedChapterId === chapterId) {
        set({ chapterDetail: detail, isLoadingChapter: false });
      } else {
        set({ isLoadingChapter: false });
      }
    } catch {
      set({ isLoadingChapter: false });
    }
  },

  selectCharacter: (selectedCharacterId) => set({ selectedCharacterId }),

  refreshAiConfig: async () => {
    const bridge = window.novelFactory;
    if (!bridge) {
      return;
    }
    const [providers, routes, pricing, embeddingStatus, runtimeSettings] =
      await Promise.all([
        bridge.listProviders(),
        bridge.listRoutes(),
        bridge.listPricing(),
        bridge.getEmbeddingBinding(),
        bridge.getRuntimeSettings()
      ]);
    set({ providers, routes, pricing, embeddingStatus, runtimeSettings });
  },

  refreshStorageInfo: async () => {
    const bridge = window.novelFactory;
    if (!bridge?.getStorageInfo) {
      return;
    }
    try {
      const storageInfo = await bridge.getStorageInfo();
      set({ storageInfo });
    } catch {
      // ignore if unavailable
    }
  },

  fetchProviderModels: async (providerId) => {
    const bridge = window.novelFactory;
    if (!bridge) {
      return {
        ok: false,
        providerId,
        models: [],
        latencyMs: 0,
        errorCode: 'NO_BRIDGE',
        errorMessage: 'Preload bridge 未注入。'
      };
    }
    const requestSeq = (modelFetchSeqByProvider.get(providerId) ?? 0) + 1;
    modelFetchSeqByProvider.set(providerId, requestSeq);
    set((state) => ({
      loadingModelsByProvider: { ...state.loadingModelsByProvider, [providerId]: true },
      modelFetchErrorByProvider: { ...state.modelFetchErrorByProvider, [providerId]: null }
    }));
    try {
      const res = await bridge.listModels({ providerId });
      if (modelFetchSeqByProvider.get(providerId) !== requestSeq) {
        return { ...res, stale: true };
      }
      if (res.ok) {
        set((state) => ({
          modelsByProvider: { ...state.modelsByProvider, [providerId]: res.models },
          loadingModelsByProvider: { ...state.loadingModelsByProvider, [providerId]: false },
          modelFetchErrorByProvider: { ...state.modelFetchErrorByProvider, [providerId]: null }
        }));
      } else {
        set((state) => ({
          loadingModelsByProvider: { ...state.loadingModelsByProvider, [providerId]: false },
          modelFetchErrorByProvider: {
            ...state.modelFetchErrorByProvider,
            [providerId]: res.errorMessage ?? res.errorCode ?? '获取模型失败'
          }
        }));
      }
      return res;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isStale = modelFetchSeqByProvider.get(providerId) !== requestSeq;
      if (!isStale) {
        set((state) => ({
          loadingModelsByProvider: { ...state.loadingModelsByProvider, [providerId]: false },
          modelFetchErrorByProvider: { ...state.modelFetchErrorByProvider, [providerId]: msg }
        }));
      }
      return {
        ok: false,
        providerId,
        models: [],
        latencyMs: 0,
        errorCode: 'IPC_ERROR',
        errorMessage: msg,
        ...(isStale ? { stale: true } : {})
      };
    }
  },

  clearProviderModels: (providerId) => {
    const nextSeq = (modelFetchSeqByProvider.get(providerId) ?? 0) + 1;
    modelFetchSeqByProvider.set(providerId, nextSeq);
    set((state) => {
      const nextModels = { ...state.modelsByProvider };
      const nextLoading = { ...state.loadingModelsByProvider };
      const nextErrors = { ...state.modelFetchErrorByProvider };
      delete nextModels[providerId];
      delete nextLoading[providerId];
      delete nextErrors[providerId];
      return {
        modelsByProvider: nextModels,
        loadingModelsByProvider: nextLoading,
        modelFetchErrorByProvider: nextErrors
      };
    });
  },

  refreshUsage: async () => {
    const bridge = window.novelFactory;
    if (!bridge) {
      return;
    }
    const seq = ++usageRefreshSeq;
    const targetBookId = get().activeBookId;
    const [todayUsage, totalUsage, usageLogs, bookUsage] = await Promise.all([
      bridge.getUsageSummary({ sinceMs: startOfTodayMs() }),
      bridge.getUsageSummary(),
      bridge.listUsageLogs({ limit: 80 }),
      targetBookId ? bridge.getUsageSummary({ bookId: targetBookId }) : Promise.resolve(null)
    ]);
    if (seq !== usageRefreshSeq) {
      return;
    }
    set({
      todayUsage,
      totalUsage,
      usageLogs,
      bookUsage: get().activeBookId === targetBookId ? bookUsage : get().bookUsage
    });
  },

  clearStreamingLogs: () =>
    set({
      reasoningLogs: [],
      eventLogs: [],
      styleWarningsByChapter: {}
    }),

  subscribePipelineEvents: () => {
    const bridge = window.novelFactory;
    if (!bridge || get().isSubscribedToEvents) {
      return () => {};
    }
    set({ isSubscribedToEvents: true });
    const unsub = bridge.onPipelineEvent((event) => {
      get().handlePipelineEvent(event);
    });
    return () => {
      unsub();
      set({ isSubscribedToEvents: false });
    };
  },

  handlePipelineEvent: (rawEvent) => {
    const parsed = PipelineStreamEventSchema.safeParse(rawEvent);
    if (!parsed.success) {
      return;
    }
    const evt = parsed.data;
    const activeBookId = get().activeBookId;
    if (activeBookId && evt.bookId !== activeBookId) {
      return;
    }

    const pushLog = (message: string, chapterIndex?: number, stage?: PipelineStage) => ({
      id: `${evt.timestamp}-${Math.random().toString(36).slice(2, 7)}`,
      type: evt.type,
      chapterIndex,
      stage,
      message,
      timestamp: evt.timestamp
    });

    switch (evt.type) {
      case 'run_status': {
        const isNewRunId = get().liveRun?.id !== evt.runId;
        set((state) => {
          const prev = state.liveRun;
          const nextRun: PipelineRunRecord = {
            id: evt.runId,
            volumeId: evt.volumeId,
            startChapterIndex: prev?.id === evt.runId ? prev.startChapterIndex : evt.currentChapterIndex,
            endChapterIndex: prev?.id === evt.runId ? prev.endChapterIndex : evt.currentChapterIndex,
            currentChapterIndex: evt.currentChapterIndex,
            currentStage: evt.currentStage,
            status: evt.status,
            pauseReason: evt.pauseReason,
            retryCount: prev?.id === evt.runId ? prev.retryCount : 0,
            spentUsd: evt.spentUsd,
            createdAt: prev?.id === evt.runId ? prev.createdAt : evt.timestamp,
            updatedAt: evt.timestamp
          };
          return {
            liveRun: nextRun,
            liveStage: evt.currentStage,
            ...(evt.status !== 'running' ? createEmptyStreamingMaps() : {}),
            eventLogs: [
              ...state.eventLogs.slice(-119),
              pushLog(
                `任务状态：${evt.status}（第${evt.currentChapterIndex}章 · ${evt.currentStage}）${evt.pauseReason ? ` — ${evt.pauseReason}` : ''}`,
                evt.currentChapterIndex,
                evt.currentStage
              )
            ]
          };
        });
        if (evt.status !== 'running') {
          void get().refreshActiveBook();
          void get().refreshUsage();
          void get().refreshChapterDetail();
        } else if (isNewRunId) {
          void get().refreshActiveBook();
        }
        break;
      }

      case 'stage_change': {
        set((state) => ({
          liveStage: evt.stage,
          liveAttempt: evt.attempt,
          ...(evt.stage === 'write'
            ? initChapterWriteStreamingState(state, evt.chapterId, evt.attempt)
            : {}),
          styleWarningsByChapter:
            evt.stage === 'write'
              ? { ...state.styleWarningsByChapter, [evt.chapterId]: [] }
              : state.styleWarningsByChapter,
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(
              `第${evt.chapterIndex}章进入阶段 [${evt.stage}]（第 ${evt.attempt} 次尝试）`,
              evt.chapterIndex,
              evt.stage
            )
          ]
        }));
        break;
      }

      case 'writer_text': {
        set((state) => applyWriterTextEvent(state, evt));
        break;
      }

      case 'writer_beat_reset': {
        set((state) => ({
          ...applyWriterBeatResetEvent(state, evt),
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(
              `第${evt.chapterIndex}章 节拍 ${evt.beatIndex} 中流重试（${evt.attempt}/${evt.maxAttempts}）：${evt.reason}，已清除该拍半截内容重新写入`,
              evt.chapterIndex,
              'write'
            )
          ]
        }));
        break;
      }

      case 'writer_reasoning': {
        set((state) => {
          const logs = [...state.reasoningLogs];
          const last = logs[logs.length - 1];
          if (last && last.runId === evt.runId && last.chapterIndex === evt.chapterIndex) {
            logs[logs.length - 1] = {
              ...last,
              text: last.text + evt.delta,
              timestamp: evt.timestamp
            };
          } else {
            logs.push({
              id: `${evt.runId}-${evt.chapterIndex}-${evt.timestamp}`,
              runId: evt.runId,
              chapterIndex: evt.chapterIndex,
              text: evt.delta,
              timestamp: evt.timestamp
            });
          }
          return { reasoningLogs: logs.slice(-20) };
        });
        break;
      }

      case 'writer_style_warning': {
        set((state) => ({
          styleWarningsByChapter: {
            ...state.styleWarningsByChapter,
            [evt.chapterId]: [
              ...(state.styleWarningsByChapter[evt.chapterId] ?? []).slice(-19),
              evt.message
            ]
          },
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(`风格警告（第${evt.chapterIndex}章）：${evt.message}`, evt.chapterIndex, 'write')
          ]
        }));
        break;
      }

      case 'critic_result': {
        set((state) => ({
          lastCriticByChapter: {
            ...state.lastCriticByChapter,
            [evt.chapterId]: {
              passed: evt.passed,
              totalScore: evt.totalScore,
              criticalCount: evt.criticalCount,
              attempt: evt.attempt
            }
          },
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(
              `质检结果（第${evt.chapterIndex}章 #${evt.attempt}）：${evt.totalScore}分 · ${evt.passed ? '通过' : '未通过'}${evt.blockReason ? `：${evt.blockReason}` : ''}`,
              evt.chapterIndex,
              'critic'
            )
          ]
        }));
        if (get().selectedChapterId === evt.chapterId) {
          void get().refreshChapterDetail(evt.chapterId);
        }
        break;
      }

      case 'chapter_committed': {
        set((state) => ({
          ...clearChapterStreamingState(state, evt.chapterId),
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(
              `第${evt.chapterIndex}章已原子落库定稿（${evt.wordCount} 字）`,
              evt.chapterIndex,
              'extract'
            )
          ]
        }));
        void get().refreshActiveBook();
        void get().refreshUsage();
        if (get().selectedChapterId === evt.chapterId) {
          void get().refreshChapterDetail(evt.chapterId);
        }
        break;
      }

      case 'summary_generated': {
        set((state) => ({
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(
              `已压缩${evt.kind === 'volume' ? '卷摘要' : '10章中观块摘要'}（第${evt.startChapter}–${evt.endChapter}章）`,
              evt.endChapter,
              'extract'
            )
          ]
        }));
        void get().refreshActiveBook();
        break;
      }

      case 'budget_update': {
        set((state) => ({
          liveRun: state.liveRun && state.liveRun.id === evt.runId
            ? { ...state.liveRun, spentUsd: evt.spentUsd, updatedAt: evt.timestamp }
            : state.liveRun
        }));
        void get().refreshUsage();
        break;
      }

      case 'error': {
        set((state) => ({
          eventLogs: [
            ...state.eventLogs.slice(-119),
            pushLog(`错误 [${evt.code}]：${evt.message}`, evt.chapterIndex, evt.stage)
          ]
        }));
        break;
      }
    }
  }
}));
