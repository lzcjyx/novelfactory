import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import { buildBeatExpansionPrompt } from '@main/domain/prompts';
import { analyzeStyle, countProseWords } from '@main/domain/style/styleGuard';
import type { BookRecord, ChapterRecord } from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { normalizeDelayMs, type SleepFn } from './abortableSleep';
import {
  addUsage,
  emptyUsage,
  isTruncatedFinishReason,
  sliceHeadCodepoints,
  sliceTailCodepoints,
  splitProseIntoBalancedChunks
} from './sceneWriterHelpers';
import type {
  CriticRepairInput,
  SceneWriterCallbacks,
  SceneWriterInput,
  SceneWriterOutput
} from './sceneWriterTypes';

export interface SceneWriterRuntime {
  llm: LlmClientPort;
  sleepFn: SleepFn;
  promptResolver?: PromptTemplateResolverPort | null;
}

export function makeCallbacksWithoutTextAppend(
  callbacks?: SceneWriterCallbacks
): SceneWriterCallbacks | undefined {
  if (!callbacks) {
    return undefined;
  }
  return {
    onReasoningDelta: callbacks.onReasoningDelta,
    onStyleWarning: callbacks.onStyleWarning
  };
}

export function throwIfAborted(abortSignal?: AbortSignal): void {
  if (abortSignal?.aborted) {
    const err = new Error('Pipeline run aborted.');
    err.name = 'AbortError';
    throw err;
  }
}

export async function sleepInterCall(
  sleepFn: SleepFn,
  interCallDelayMs: number | undefined,
  abortSignal?: AbortSignal
): Promise<void> {
  const delayMs = normalizeDelayMs(interCallDelayMs);
  if (delayMs > 0) {
    await sleepFn(delayMs, abortSignal);
    throwIfAborted(abortSignal);
  }
}

export async function consumeSceneStream(
  runtime: SceneWriterRuntime,
  params: {
    systemPrompt: string;
    userPrompt: string;
    book: BookRecord;
    chapter: ChapterRecord;
    runId?: string;
    beatIndex?: number;
    totalBeats?: number;
    abortSignal?: AbortSignal;
    povCharacterName?: string;
    nonPovCharacterNames?: readonly string[];
    customBannedPhrases?: readonly string[];
    cachedContentName?: string | null;
    emittedKeys?: Set<string>;
    callbacks?: SceneWriterCallbacks;
    onChunkReceived?: () => void;
  }
): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'> & { finishReason?: string }> {
  const emittedKeys = params.emittedKeys ?? new Set<string>();
  const styleWarnings: string[] = [];
  let contentMd = '';
  let reasoningText = '';
  let model = 'unknown';
  let providerId = 'unknown';
  let usage = emptyUsage();
  let costUsd = 0;
  let finishReason: string | undefined;
  let lastCheckedLen = 0;

  const inspectLiveStyle = (force = false): void => {
    const currentLen = countProseWords(contentMd);
    if (!force && currentLen - lastCheckedLen < 200) {
      return;
    }
    lastCheckedLen = currentLen;
    const report = analyzeStyle({
      prose: contentMd,
      povMode: params.book.povMode,
      povCharacterName: params.povCharacterName,
      nonPovCharacterNames: params.nonPovCharacterNames,
      customBannedPhrases: params.customBannedPhrases
    });

    for (const hit of report.bannedPhraseHits) {
      const key = `banned:${hit.phrase}:${hit.count}`;
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        const message = `实时文风监测：命中禁词${formatCornerQuotedTitle(hit.phrase)}（累计 ${hit.count} 次）`;
        styleWarnings.push(message);
        params.callbacks?.onStyleWarning?.(message);
      }
    }
    for (const issue of report.povIssues) {
      const key = `pov:${issue.kind}:${issue.position}`;
      if (!emittedKeys.has(key)) {
        emittedKeys.add(key);
        styleWarnings.push(issue.message);
        params.callbacks?.onStyleWarning?.(issue.message);
      }
    }
  };

  const stream = runtime.llm.generateStreamForRole('writer', {
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    ...(params.cachedContentName ? { cachedContentName: params.cachedContentName } : {}),
    abortSignal: params.abortSignal,
    metadata: {
      bookId: params.book.id,
      chapterId: params.chapter.id,
      pipelineRunId: params.runId,
      agentRole: 'writer'
    }
  });

  for await (const event of stream) {
    if (event.type === 'reasoning') {
      params.onChunkReceived?.();
      reasoningText += event.delta;
      params.callbacks?.onReasoningDelta?.(event.delta);
    } else if (event.type === 'text') {
      params.onChunkReceived?.();
      contentMd += event.delta;
      params.callbacks?.onTextDelta?.(
        event.delta,
        params.beatIndex,
        params.totalBeats
      );
      inspectLiveStyle(false);
    } else if (event.type === 'usage') {
      usage = event.usage;
      costUsd = event.costUsd;
    } else if (event.type === 'done') {
      if (!contentMd && event.result.text) {
        contentMd = event.result.text;
        params.callbacks?.onTextDelta?.(
          event.result.text,
          params.beatIndex,
          params.totalBeats
        );
      }
      if (!reasoningText && event.result.reasoningText) {
        reasoningText = event.result.reasoningText;
      }
      model = event.result.model;
      providerId = event.result.providerId;
      usage = event.result.usage;
      costUsd = event.result.costUsd;
      finishReason = event.result.finishReason;
    }
  }

  if (isTruncatedFinishReason(finishReason)) {
    const prefix = params.beatIndex !== undefined ? `节拍 ${params.beatIndex} ` : '';
    const truncMsg = `${prefix}输出达到 token 上限被截断（finish_reason=${finishReason}），可能因思考耗尽或 maxOutputTokens 过小。`;
    styleWarnings.push(truncMsg);
    params.callbacks?.onStyleWarning?.(truncMsg);
  }

  inspectLiveStyle(true);

  return {
    contentMd: contentMd.trim(),
    reasoningText,
    model,
    providerId,
    usage,
    costUsd,
    styleWarnings,
    ...(finishReason ? { finishReason } : {})
  };
}

export async function expandSingleSegment(
  runtime: SceneWriterRuntime,
  params: {
    beatFormatted: string;
    currentDraft: string;
    currentWords: number;
    minWords: number;
    maxWords: number;
    prevContextTail?: string;
    nextContextHead?: string;
    chapterRoadmap?: string;
    input: Pick<
      SceneWriterInput,
      | 'book'
      | 'chapter'
      | 'promptVariables'
      | 'povCharacterName'
      | 'nonPovCharacterNames'
      | 'customBannedPhrases'
      | 'humanFeedback'
      | 'writerCachedContentName'
      | 'runId'
      | 'abortSignal'
      | 'callbacks'
    >;
    beatIndex?: number;
    emittedKeys?: Set<string>;
  }
): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'>> {
  const writerOverride = runtime.promptResolver?.resolve('prose_scene_writer');
  const prompt = buildBeatExpansionPrompt({
    povMode: params.input.book.povMode,
    bannedPhrasesList: params.input.promptVariables.banned_phrases_list,
    styleFewShotSamples: params.input.promptVariables.style_few_shot_samples,
    p0WorldRules: params.input.promptVariables.p0_world_rules,
    ...(writerOverride ? { systemTemplateOverride: writerOverride.systemTemplate } : {}),
    chapterIndex: params.input.chapter.chapterIndex,
    chapterTitle: params.input.chapter.title,
    beatFormatted: params.beatFormatted,
    currentDraft: params.currentDraft,
    currentWords: params.currentWords,
    minWords: params.minWords,
    maxWords: params.maxWords,
    prevContextTail: params.prevContextTail,
    nextContextHead: params.nextContextHead,
    chapterRoadmap: params.chapterRoadmap,
    worldRulesAndLore: params.input.promptVariables.p2_triggered_lore,
    characterSnapshots:
      params.input.promptVariables.p1_character_cards_and_snapshots,
    humanFeedback: params.input.humanFeedback
  });

  const callbacksWithoutTextAppend = makeCallbacksWithoutTextAppend(
    params.input.callbacks
  );

  return consumeSceneStream(runtime, {
    systemPrompt: prompt.systemPrompt,
    userPrompt: prompt.userPrompt,
    book: params.input.book,
    chapter: params.input.chapter,
    runId: params.input.runId,
    beatIndex: params.beatIndex,
    abortSignal: params.input.abortSignal,
    povCharacterName: params.input.povCharacterName,
    nonPovCharacterNames: params.input.nonPovCharacterNames,
    customBannedPhrases: params.input.customBannedPhrases,
    cachedContentName: params.input.writerCachedContentName,
    emittedKeys: params.emittedKeys,
    callbacks: callbacksWithoutTextAppend
  });
}

export async function expandShortProseByChunks(
  runtime: SceneWriterRuntime,
  params: {
    prose: string;
    minChapterWords: number;
    targetChapterWords: number;
    maxChapterWords: number;
    input: SceneWriterInput | CriticRepairInput;
    beatSummary: string;
  }
): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'>> {
  const desiredChunkCount = Math.min(
    4,
    Math.max(2, Math.ceil(params.targetChapterWords / 1800))
  );
  const chunks = splitProseIntoBalancedChunks(params.prose, desiredChunkCount);

  let totalUsage = emptyUsage();
  let totalCostUsd = 0;
  let reasoningText = '';
  let lastModel = 'unknown';
  let lastProviderId = 'unknown';
  const styleWarnings: string[] = [];
  const emittedKeys = new Set<string>();

  let currentTotal = chunks.reduce((acc, c) => acc + countProseWords(c), 0);
  const targetChunkMin = Math.ceil(params.minChapterWords / chunks.length);
  const maxChunkWords = Math.max(
    targetChunkMin + 300,
    Math.ceil(params.maxChapterWords / chunks.length)
  );

  for (let i = 0; i < chunks.length && currentTotal < params.minChapterWords; i += 1) {
    throwIfAborted(params.input.abortSignal);
    const chunkWords = countProseWords(chunks[i]!);
    if (chunkWords >= targetChunkMin) {
      continue;
    }

    const shortfall = params.minChapterWords - currentTotal;
    const desiredWords = Math.min(
      Math.max(targetChunkMin, chunkWords + Math.ceil(shortfall / (chunks.length - i)) + 150),
      maxChunkWords
    );
    const prevContextTail =
      i === 0
        ? params.input.promptVariables.prev_chapter_tail_prose
        : sliceTailCodepoints(chunks.slice(0, i).join('\n\n'), 1200);
    const nextContextHead =
      i < chunks.length - 1
        ? sliceHeadCodepoints(chunks.slice(i + 1).join('\n\n'), 600)
        : undefined;

    await sleepInterCall(runtime.sleepFn, params.input.interCallDelayMs, params.input.abortSignal);
    params.input.callbacks?.onStyleWarning?.(
      `章节当前 ${currentTotal} 字，低于最低要求 ${params.minChapterWords} 字，正在对第 ${i + 1}/${chunks.length} 段执行原地扩写。`
    );

    const expanded = await expandSingleSegment(runtime, {
      beatFormatted: params.beatSummary,
      currentDraft: chunks[i]!,
      currentWords: chunkWords,
      minWords: desiredWords,
      maxWords: Math.ceil(desiredWords * 1.2),
      prevContextTail,
      nextContextHead,
      input: params.input,
      emittedKeys
    });

    reasoningText += expanded.reasoningText;
    totalUsage = addUsage(totalUsage, expanded.usage);
    totalCostUsd += expanded.costUsd;
    if (expanded.model !== 'unknown') lastModel = expanded.model;
    if (expanded.providerId !== 'unknown') lastProviderId = expanded.providerId;
    styleWarnings.push(...expanded.styleWarnings);

    const expandedText = expanded.contentMd.trim();
    const newWords = countProseWords(expandedText);
    if (newWords > chunkWords) {
      chunks[i] = expandedText;
      currentTotal += newWords - chunkWords;
    }
  }

  return {
    contentMd: chunks.join('\n\n'),
    reasoningText,
    model: lastModel,
    providerId: lastProviderId,
    usage: totalUsage,
    costUsd: totalCostUsd,
    styleWarnings
  };
}
