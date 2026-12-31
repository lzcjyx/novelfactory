import { buildProseWriterPrompt, formatSceneBeats } from '@main/domain/prompts';
import { selectDynamicStyleSamples } from '@main/domain/style/fewShotBuilder';
import { countProseWords } from '@main/domain/style/styleGuard';
import { normalizeDelayMs } from './abortableSleep';
import {
  addUsage,
  computeWordRange,
  emptyUsage,
  formatChapterRoadmap,
  formatRetryReason,
  isRetryableStreamError,
  isTruncatedFinishReason,
  resolveMinChapterWords,
  shouldAutoExpand,
  sliceHeadCodepoints,
  sliceTailCodepoints
} from './sceneWriterHelpers';
import {
  consumeSceneStream,
  expandSingleSegment,
  makeCallbacksWithoutTextAppend,
  sleepInterCall,
  throwIfAborted,
  type SceneWriterRuntime
} from './sceneWriterStream';
import {
  BEAT_RETRY_BASE_DELAY_MS,
  MAX_BEAT_EXPAND_ATTEMPTS,
  MAX_BEAT_RETRY_ATTEMPTS,
  MAX_POST_ASSEMBLY_EXPAND_PASSES,
  OPENING_ANCHOR_CODEPOINTS,
  RELAY_TAIL_CODEPOINTS,
  type SceneWriterCallbacks,
  type SceneWriterInput,
  type SceneWriterOutput
} from './sceneWriterTypes';

export async function writeSegmentedImpl(
  runtime: SceneWriterRuntime,
  input: SceneWriterInput
): Promise<SceneWriterOutput> {
  const autoExpand = shouldAutoExpand(
    input.book.targetChapterWords,
    input.autoExpandUnderLength
  );
  const minChapterWords = resolveMinChapterWords(
    input.book.targetChapterWords,
    input.wordToleranceRatio,
    input.minChapterWords
  );
  const segments: string[] = [];
  let accumulatedReasoning = '';
  let totalUsage = emptyUsage();
  let totalCostUsd = 0;
  let lastModel = 'unknown';
  let lastProviderId = 'unknown';
  const allWarnings: string[] = [];
  const emittedKeys = new Set<string>();

  const totalPlannedWords = input.beats.reduce(
    (acc, b) => acc + b.target_words,
    0
  );
  let cumulativeTarget = 0;
  let cumulativeActual = 0;

  for (let i = 0; i < input.beats.length; i += 1) {
    throwIfAborted(input.abortSignal);
    const beat = input.beats[i]!;
    const deficit = Math.max(0, cumulativeTarget - cumulativeActual);
    const surplus = Math.max(0, cumulativeActual - cumulativeTarget);
    const remainingPlannedAfterCurrent = input.beats
      .slice(i + 1)
      .reduce((acc, b) => acc + b.target_words, 0);
    const carryoverBoost = autoExpand
      ? Math.min(Math.round(beat.target_words * 0.25), deficit)
      : 0;
    const rawTrim = autoExpand
      ? Math.min(Math.round(beat.target_words * 0.25), surplus)
      : 0;
    const minSafeCurrentTarget = Math.max(
      100,
      minChapterWords - cumulativeActual - remainingPlannedAfterCurrent
    );
    const effectiveBeatTarget = Math.max(
      rawTrim > 0
        ? Math.min(
            beat.target_words,
            Math.max(minSafeCurrentTarget, Math.round(beat.target_words * 0.75))
          )
        : beat.target_words,
      beat.target_words + carryoverBoost - rawTrim
    );
    const beatRange = autoExpand
      ? {
          minWords: Math.max(100, Math.floor(effectiveBeatTarget * 0.9)),
          maxWords: Math.max(
            Math.max(100, Math.floor(effectiveBeatTarget * 0.9)),
            Math.ceil(effectiveBeatTarget * 1.12)
          )
        }
      : computeWordRange(beat.target_words, input.wordToleranceRatio);

    const relayTail =
      segments.length === 0
        ? input.promptVariables.prev_chapter_tail_prose
        : segments.length === 1
          ? sliceTailCodepoints(segments[0]!, RELAY_TAIL_CODEPOINTS)
          : [
              `【本章开篇锚点（节拍1开头，用于保持全章人设/环境/道具前后一致）】\n${sliceHeadCodepoints(segments[0]!, OPENING_ANCHOR_CODEPOINTS)}`,
              `【紧邻上一段正文尾段】\n${sliceTailCodepoints(segments.join('\n\n'), RELAY_TAIL_CODEPOINTS)}`
            ].join('\n\n');

    const paceTightenNote =
      (autoExpand || totalPlannedWords > 0) &&
      surplus > Math.round(beat.target_words * 0.1) &&
      totalPlannedWords > 0
        ? `\n\n【字数节奏收束提醒】前序节拍累计已超出预算 ${surplus} 字。本节拍请保持干脆紧致，严格控制在 ${beatRange.minWords}–${beatRange.maxWords} 字以内，严禁铺陈冗长、重复描写环境或拖慢推进节奏！`
        : '';
    const antiRepeatNote =
      i > 0
        ? '\n\n【无缝接力防复读】严禁在开头重新铺陈上一段尾段已写过的环境灯光、伤势清单、门外声响或人物站位，必须直接从最后一秒的动作或台词往下推进新情节！'
        : '';
    const roadmapBlock = `\n\n【全章节拍路线图】\n${formatChapterRoadmap(input.beats, i)}`;
    const remainingNote =
      i < input.beats.length - 1
        ? `${roadmapBlock}${antiRepeatNote}${paceTightenNote}\n\n【接力约束】本章尚有后续节拍（第 ${i + 2} 至 ${input.beats.length} 节拍），请在本节拍自然收束但不要提前写完章末高潮。`
        : `${roadmapBlock}${antiRepeatNote}${paceTightenNote}\n\n【接力约束】本节拍为本章最终节拍，请完成章节收束并自然留下章末钩子。`;

    let beatDynamicStyleSamples = input.promptVariables.dynamic_style_samples;
    if (input.styleSamples !== undefined) {
      const budgetCap =
        input.dynamicStyleMaxTokens !== undefined
          ? Math.max(0, Math.floor(input.dynamicStyleMaxTokens))
          : 900;
      if (input.styleSamples.length === 0 || budgetCap < 120) {
        beatDynamicStyleSamples = undefined;
      } else {
        const beatSeedText = [beat.goal_and_conflict, beat.scene_location]
          .filter(Boolean)
          .join('\n');
        const beatDynamicSelection = selectDynamicStyleSamples({
          samples: input.styleSamples,
          seedText: beatSeedText,
          maxCount: 2,
          maxTokens: budgetCap
        });
        beatDynamicStyleSamples =
          beatDynamicSelection.tokenCount > 0 &&
          beatDynamicSelection.tokenCount <= budgetCap &&
          beatDynamicSelection.formattedBlock
            ? beatDynamicSelection.formattedBlock
            : undefined;
      }
    }

    const writerOverride = runtime.promptResolver?.resolve('prose_scene_writer');
    const prompt = buildProseWriterPrompt({
      povMode: input.book.povMode,
      bannedPhrasesList: input.promptVariables.banned_phrases_list,
      minWords: beatRange.minWords,
      maxWords: beatRange.maxWords,
      styleFewShotSamples: input.promptVariables.style_few_shot_samples,
      dynamicStyleSamples: beatDynamicStyleSamples,
      dnaHookProtectionDirective:
        input.promptVariables.dna_hook_protection_directive,
      antiMotifDirective: input.promptVariables.anti_motif_directive,
      antiInfoLeakDirective: input.promptVariables.anti_info_leak_directive,
      plantTasks: input.promptVariables.plant_tasks,
      plantSegment: { priorProse: segments.join('\n\n'), last: i === input.beats.length - 1 },
      p0WorldRules: input.promptVariables.p0_world_rules,
      p2TriggeredLore: input.promptVariables.p2_triggered_lore,
      p1CharacterCardsAndSnapshots:
        input.promptVariables.p1_character_cards_and_snapshots,
      p2RollingSummaries: input.promptVariables.p2_rolling_summaries,
      p3RagMemories: input.promptVariables.p3_rag_memories,
      p1OpenForeshadowing: input.promptVariables.p1_open_foreshadowing,
      prevChapterTailProse: relayTail,
      chapterIndex: input.chapter.chapterIndex,
      chapterTitle: input.chapter.title,
      chapterBeatsFormatted: `${formatSceneBeats([beat])}${remainingNote}`,
      humanFeedback: input.humanFeedback,
      ...(writerOverride
        ? {
            systemTemplateOverride: writerOverride.systemTemplate,
            userTemplateOverride: writerOverride.userTemplate
          }
        : {})
    });

    if (i > 0) {
      await sleepInterCall(runtime.sleepFn, input.interCallDelayMs, input.abortSignal);
    }

    const totalBeats = input.beats.length;
    const hasBeatReset = Boolean(input.callbacks?.onBeatReset);
    let beatProse = '';
    let emittedTextForBeat = false;
    for (let beatAttempt = 0; beatAttempt <= MAX_BEAT_RETRY_ATTEMPTS; beatAttempt += 1) {
      throwIfAborted(input.abortSignal);
      let receivedChunk = false;
      let emittedTextThisAttempt = false;
      let emittedSepThisAttempt = false;
      const baseCallbacks = emittedTextForBeat
        ? makeCallbacksWithoutTextAppend(input.callbacks)
        : input.callbacks;
      const attemptCallbacks: SceneWriterCallbacks | undefined = baseCallbacks
        ? {
            ...baseCallbacks,
            onReasoningDelta: (delta) => {
              receivedChunk = true;
              baseCallbacks.onReasoningDelta?.(delta);
            },
            onTextDelta: baseCallbacks.onTextDelta
              ? (delta, beatIndex, nextTotalBeats) => {
                  receivedChunk = true;
                  if (!delta) {
                    return;
                  }
                  emittedTextThisAttempt = true;
                  emittedTextForBeat = true;
                  if (i > 0 && !emittedSepThisAttempt) {
                    emittedSepThisAttempt = true;
                    baseCallbacks.onTextDelta?.('\n\n', beat.beat_index, totalBeats);
                  }
                  baseCallbacks.onTextDelta?.(
                    delta,
                    beatIndex,
                    nextTotalBeats ?? totalBeats
                  );
                }
              : undefined
          }
        : undefined;

      try {
        const part = await consumeSceneStream(runtime, {
          systemPrompt: prompt.systemPrompt,
          userPrompt: prompt.userPrompt,
          book: input.book,
          chapter: input.chapter,
          runId: input.runId,
          beatIndex: beat.beat_index,
          totalBeats,
          abortSignal: input.abortSignal,
          povCharacterName: input.povCharacterName,
          nonPovCharacterNames: input.nonPovCharacterNames,
          customBannedPhrases: input.customBannedPhrases,
          cachedContentName: input.writerCachedContentName,
          emittedKeys,
          callbacks: attemptCallbacks,
          onChunkReceived: () => {
            receivedChunk = true;
          }
        });

        accumulatedReasoning += part.reasoningText;
        totalUsage = addUsage(totalUsage, part.usage);
        totalCostUsd += part.costUsd;
        if (part.model !== 'unknown') lastModel = part.model;
        if (part.providerId !== 'unknown') lastProviderId = part.providerId;
        allWarnings.push(...part.styleWarnings);
        beatProse = part.contentMd.trim();

        if (beatProse.length > 0) {
          break;
        }
        if (beatAttempt < MAX_BEAT_RETRY_ATTEMPTS) {
          const emptyReason = isTruncatedFinishReason(part.finishReason)
            ? `输出达 token 上限（${part.finishReason}）`
            : '返回空正文';
          const emptyMsg = isTruncatedFinishReason(part.finishReason)
            ? `节拍 ${beat.beat_index} 因达到 token 上限未产出正文（finish_reason=${part.finishReason}），正在重试（第 ${beatAttempt + 1}/${MAX_BEAT_RETRY_ATTEMPTS} 次）。`
            : `节拍 ${beat.beat_index} 返回空正文，正在重试（第 ${beatAttempt + 1}/${MAX_BEAT_RETRY_ATTEMPTS} 次）。`;
          allWarnings.push(emptyMsg);
          input.callbacks?.onStyleWarning?.(emptyMsg);
          if (hasBeatReset) {
            input.callbacks?.onBeatReset?.({
              beatIndex: beat.beat_index,
              totalBeats,
              attempt: beatAttempt + 1,
              maxAttempts: MAX_BEAT_RETRY_ATTEMPTS,
              reason: emptyReason
            });
            emittedTextForBeat = false;
          }
          await runtime.sleepFn(
            Math.max(
              normalizeDelayMs(input.interCallDelayMs),
              BEAT_RETRY_BASE_DELAY_MS * (beatAttempt + 1)
            ),
            input.abortSignal
          );
          continue;
        }
        throw new Error(
          `Writer returned empty prose for chapter ${input.chapter.chapterIndex} beat ${beat.beat_index} after ${MAX_BEAT_RETRY_ATTEMPTS + 1} attempts.`
        );
      } catch (err) {
        if (
          !receivedChunk ||
          !isRetryableStreamError(err, input.abortSignal) ||
          beatAttempt >= MAX_BEAT_RETRY_ATTEMPTS
        ) {
          throw err;
        }
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code ?? 'ERROR')
            : 'ERROR';
        const reason = formatRetryReason(code, err);
        const retryMsg = `节拍 ${beat.beat_index} 流式生成中断（${code}），正在单节拍重试（第 ${beatAttempt + 1}/${MAX_BEAT_RETRY_ATTEMPTS} 次）以保留已生成节拍。`;
        allWarnings.push(retryMsg);
        input.callbacks?.onStyleWarning?.(retryMsg);
        if (hasBeatReset) {
          input.callbacks?.onBeatReset?.({
            beatIndex: beat.beat_index,
            totalBeats,
            attempt: beatAttempt + 1,
            maxAttempts: MAX_BEAT_RETRY_ATTEMPTS,
            reason
          });
          emittedTextForBeat = false;
        } else if (emittedTextThisAttempt) {
          emittedTextForBeat = true;
        }
        await runtime.sleepFn(
          Math.max(
            normalizeDelayMs(input.interCallDelayMs),
            BEAT_RETRY_BASE_DELAY_MS * (beatAttempt + 1)
          ),
          input.abortSignal
        );
      }
    }

    if (autoExpand && beatProse.length > 0) {
      let expandAttempt = 0;
      while (
        countProseWords(beatProse) < beatRange.minWords &&
        expandAttempt < MAX_BEAT_EXPAND_ATTEMPTS
      ) {
        expandAttempt += 1;
        await sleepInterCall(runtime.sleepFn, input.interCallDelayMs, input.abortSignal);
        const currentWords = countProseWords(beatProse);
        input.callbacks?.onStyleWarning?.(
          `节拍 ${beat.beat_index} 当前 ${currentWords} 字，低于目标下限 ${beatRange.minWords} 字，正在执行第 ${expandAttempt} 次原地深耕扩写。`
        );

        const expanded = await expandSingleSegment(runtime, {
          beatFormatted: formatSceneBeats([beat]),
          currentDraft: beatProse,
          currentWords,
          minWords: beatRange.minWords,
          maxWords: beatRange.maxWords,
          prevContextTail: relayTail,
          chapterRoadmap: formatChapterRoadmap(input.beats, i),
          input,
          beatIndex: beat.beat_index,
          emittedKeys
        });
        accumulatedReasoning += expanded.reasoningText;
        totalUsage = addUsage(totalUsage, expanded.usage);
        totalCostUsd += expanded.costUsd;
        if (expanded.model !== 'unknown') lastModel = expanded.model;
        if (expanded.providerId !== 'unknown') lastProviderId = expanded.providerId;
        allWarnings.push(...expanded.styleWarnings);

        const expandedText = expanded.contentMd.trim();
        if (countProseWords(expandedText) > currentWords) {
          beatProse = expandedText;
        } else {
          break;
        }
      }
    }

    segments.push(beatProse);
    cumulativeTarget += beat.target_words;
    cumulativeActual += countProseWords(beatProse);
  }

  if (autoExpand) {
    let totalWords = segments.reduce((acc, s) => acc + countProseWords(s), 0);
    const touchedBeatIndices = new Set<number>();
    let postPass = 0;

    while (
      totalWords < minChapterWords &&
      postPass < MAX_POST_ASSEMBLY_EXPAND_PASSES
    ) {
      throwIfAborted(input.abortSignal);
      const candidates = input.beats
        .map((beat, idx) => ({
          beat,
          idx,
          words: countProseWords(segments[idx] ?? ''),
          deficit: beat.target_words - countProseWords(segments[idx] ?? '')
        }))
        .filter((c) => c.words > 0 && !touchedBeatIndices.has(c.idx))
        .sort((a, b) => b.deficit - a.deficit || a.words - b.words);

      const target = candidates[0];
      if (!target) {
        break;
      }
      touchedBeatIndices.add(target.idx);
      postPass += 1;

      const shortfall = minChapterWords - totalWords;
      const remainingPasses = MAX_POST_ASSEMBLY_EXPAND_PASSES - postPass + 1;
      const shareDenominator = Math.max(
        1,
        Math.min(candidates.length, remainingPasses)
      );
      const maxPerBeat = Math.max(
        target.words + 400,
        Math.round(target.beat.target_words * 1.35)
      );
      const boostTarget =
        shareDenominator === 1
          ? target.words + shortfall + 150
          : Math.min(
              maxPerBeat,
              target.words + Math.ceil(shortfall / shareDenominator) + 150
            );
      const maxExpand = Math.ceil(boostTarget * 1.15);
      const prevContextTail =
        target.idx === 0
          ? input.promptVariables.prev_chapter_tail_prose
          : sliceTailCodepoints(
              segments.slice(0, target.idx).join('\n\n'),
              1200
            );
      const nextContextHead =
        target.idx < segments.length - 1
          ? sliceHeadCodepoints(segments.slice(target.idx + 1).join('\n\n'), 600)
          : undefined;

      await sleepInterCall(runtime.sleepFn, input.interCallDelayMs, input.abortSignal);
      input.callbacks?.onStyleWarning?.(
        `全章合稿当前 ${totalWords} 字，低于最低要求 ${minChapterWords} 字，正在针对节拍 ${target.beat.beat_index} 执行补足扩写（第 ${postPass} 轮）。`
      );

      const expanded = await expandSingleSegment(runtime, {
        beatFormatted: formatSceneBeats([target.beat]),
        currentDraft: segments[target.idx]!,
        currentWords: target.words,
        minWords: boostTarget,
        maxWords: maxExpand,
        prevContextTail,
        nextContextHead,
        chapterRoadmap: formatChapterRoadmap(input.beats, target.idx),
        input,
        beatIndex: target.beat.beat_index,
        emittedKeys
      });

      accumulatedReasoning += expanded.reasoningText;
      totalUsage = addUsage(totalUsage, expanded.usage);
      totalCostUsd += expanded.costUsd;
      if (expanded.model !== 'unknown') lastModel = expanded.model;
      if (expanded.providerId !== 'unknown') lastProviderId = expanded.providerId;
      allWarnings.push(...expanded.styleWarnings);

      const expandedText = expanded.contentMd.trim();
      const newWords = countProseWords(expandedText);
      if (newWords > target.words) {
        segments[target.idx] = expandedText;
        totalWords += newWords - target.words;
      }
    }
  }

  const contentMd = segments.filter(Boolean).join('\n\n');
  if (!contentMd) {
    throw new Error(
      `Writer returned empty segmented prose for chapter ${input.chapter.chapterIndex}.`
    );
  }
  return {
    contentMd,
    reasoningText: accumulatedReasoning,
    model: lastModel,
    providerId: lastProviderId,
    usage: totalUsage,
    costUsd: totalCostUsd,
    wordCount: countProseWords(contentMd),
    styleWarnings: allWarnings,
    segmented: true
  };
}
