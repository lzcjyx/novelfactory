import type { PipelineStreamEvent } from '@shared/contracts/pipeline';

export interface StreamingSegment {
  key: string;
  text: string;
}

export interface StreamingProgressState {
  beatIndex: number | null;
  totalBeats: number | null;
  wordCount: number;
  retryAttempt: number;
  maxRetryAttempts: number;
  retryReason: string | null;
  isRepairPass: boolean;
}

export interface StreamingMapsState {
  streamingTextByChapter: Record<string, string>;
  streamingSegmentsByChapter: Record<string, StreamingSegment[]>;
  streamingProgressByChapter: Record<string, StreamingProgressState>;
}

export function createEmptyStreamingMaps(): StreamingMapsState {
  return {
    streamingTextByChapter: {},
    streamingSegmentsByChapter: {},
    streamingProgressByChapter: {}
  };
}

export function countStreamingWords(text: string): number {
  return text.replace(/\s+/g, '').length;
}

export function initChapterWriteStreamingState(
  state: StreamingMapsState,
  chapterId: string,
  attempt: number
): StreamingMapsState {
  return {
    streamingTextByChapter: { ...state.streamingTextByChapter, [chapterId]: '' },
    streamingSegmentsByChapter: { ...state.streamingSegmentsByChapter, [chapterId]: [] },
    streamingProgressByChapter: {
      ...state.streamingProgressByChapter,
      [chapterId]: {
        beatIndex: null,
        totalBeats: null,
        wordCount: 0,
        retryAttempt: 0,
        maxRetryAttempts: 0,
        retryReason: null,
        isRepairPass: attempt > 1
      }
    }
  };
}

export function applyWriterTextEvent(
  state: StreamingMapsState,
  evt: Extract<PipelineStreamEvent, { type: 'writer_text' }>
): StreamingMapsState {
  const key = evt.beatIndex !== undefined ? `beat:${evt.beatIndex}` : 'single';
  const prevSegments = state.streamingSegmentsByChapter[evt.chapterId] ?? [];
  const nextSegments = [...prevSegments];
  const existingIdx = nextSegments.findIndex((seg) => seg.key === key);
  if (existingIdx >= 0) {
    nextSegments[existingIdx] = {
      key,
      text: nextSegments[existingIdx]!.text + evt.delta
    };
  } else {
    nextSegments.push({ key, text: evt.delta });
  }
  const nextText = nextSegments.map((seg) => seg.text).join('');
  const prevProgress = state.streamingProgressByChapter[evt.chapterId];
  const isNewBeat =
    evt.beatIndex !== undefined && prevProgress?.beatIndex !== evt.beatIndex;
  const nextProgress: StreamingProgressState = {
    beatIndex: evt.beatIndex ?? prevProgress?.beatIndex ?? null,
    totalBeats: evt.totalBeats ?? prevProgress?.totalBeats ?? null,
    wordCount: (prevProgress?.wordCount ?? 0) + countStreamingWords(evt.delta),
    retryAttempt: isNewBeat ? 0 : (prevProgress?.retryAttempt ?? 0),
    maxRetryAttempts: isNewBeat ? 0 : (prevProgress?.maxRetryAttempts ?? 0),
    retryReason: isNewBeat ? null : (prevProgress?.retryReason ?? null),
    isRepairPass: prevProgress?.isRepairPass ?? false
  };
  return {
    streamingTextByChapter: {
      ...state.streamingTextByChapter,
      [evt.chapterId]: nextText
    },
    streamingSegmentsByChapter: {
      ...state.streamingSegmentsByChapter,
      [evt.chapterId]: nextSegments
    },
    streamingProgressByChapter: {
      ...state.streamingProgressByChapter,
      [evt.chapterId]: nextProgress
    }
  };
}

export function applyWriterBeatResetEvent(
  state: StreamingMapsState,
  evt: Extract<PipelineStreamEvent, { type: 'writer_beat_reset' }>
): StreamingMapsState {
  const resetKey = `beat:${evt.beatIndex}`;
  const prevSegments = state.streamingSegmentsByChapter[evt.chapterId] ?? [];
  const nextSegments = prevSegments.filter((seg) => seg.key !== resetKey);
  const nextText = nextSegments.map((seg) => seg.text).join('');
  const prevProgress = state.streamingProgressByChapter[evt.chapterId];
  const nextProgress: StreamingProgressState = {
    beatIndex: evt.beatIndex,
    totalBeats: evt.totalBeats ?? prevProgress?.totalBeats ?? null,
    wordCount: countStreamingWords(nextText),
    retryAttempt: evt.attempt,
    maxRetryAttempts: evt.maxAttempts,
    retryReason: evt.reason,
    isRepairPass: prevProgress?.isRepairPass ?? false
  };
  return {
    streamingTextByChapter: {
      ...state.streamingTextByChapter,
      [evt.chapterId]: nextText
    },
    streamingSegmentsByChapter: {
      ...state.streamingSegmentsByChapter,
      [evt.chapterId]: nextSegments
    },
    streamingProgressByChapter: {
      ...state.streamingProgressByChapter,
      [evt.chapterId]: nextProgress
    }
  };
}

export function clearChapterStreamingState(
  state: StreamingMapsState,
  chapterId: string
): StreamingMapsState {
  const nextStream = { ...state.streamingTextByChapter };
  const nextSegments = { ...state.streamingSegmentsByChapter };
  const nextProgress = { ...state.streamingProgressByChapter };
  delete nextStream[chapterId];
  delete nextSegments[chapterId];
  delete nextProgress[chapterId];
  return {
    streamingTextByChapter: nextStream,
    streamingSegmentsByChapter: nextSegments,
    streamingProgressByChapter: nextProgress
  };
}

/**
 * Resolves live run/stage during `refreshActiveBook` without letting an older DB run
 * clobber a newly started live run whose row has not yet been flushed or polled.
 */
export function resolveRefreshedLiveRun<
  T extends { id: string; status: string; updatedAt: number; currentStage: S },
  S
>(params: {
  latestDbRun: T | null;
  currentLiveRun: T | null;
  currentLiveStage: S | null;
}): { liveRun: T | null; liveStage: S | null } {
  const { latestDbRun, currentLiveRun, currentLiveStage } = params;
  const keepRunningLiveRun =
    currentLiveRun?.status === 'running' &&
    (!latestDbRun ||
      (latestDbRun.id !== currentLiveRun.id &&
        latestDbRun.updatedAt <= currentLiveRun.updatedAt));
  const liveRun = keepRunningLiveRun ? currentLiveRun : (latestDbRun ?? currentLiveRun);
  const liveStage = keepRunningLiveRun
    ? (currentLiveStage ?? currentLiveRun.currentStage)
    : latestDbRun && latestDbRun.status !== 'running'
      ? latestDbRun.currentStage
      : (currentLiveStage ?? latestDbRun?.currentStage ?? null);
  return { liveRun, liveStage };
}
