import {
  buildCriticRepairPrompt,
  buildTargetedPatchRepairPrompt,
  formatSceneBeats
} from '@main/domain/prompts';
import { countProseWords } from '@main/domain/style/styleGuard';
import { normalizeDelayMs } from './abortableSleep';
import {
  addUsage,
  computeWordRange,
  emptyUsage,
  formatRetryReason,
  isRetryableStreamError,
  isTruncatedFinishReason,
  resolveMinChapterWords,
  shouldAutoExpand
} from './sceneWriterHelpers';
import {
  consumeSceneStream,
  expandShortProseByChunks,
  makeCallbacksWithoutTextAppend,
  sleepInterCall,
  throwIfAborted,
  type SceneWriterRuntime
} from './sceneWriterStream';
import {
  BEAT_RETRY_BASE_DELAY_MS,
  MAX_BEAT_RETRY_ATTEMPTS,
  type CriticRepairInput,
  type SceneWriterOutput
} from './sceneWriterTypes';
import {
  applyTargetedPatches,
  hasEchoedBoundaryContext,
  planTargetedRepair,
  stripOuterCodeFence,
  type TargetedPatchReplacement
} from './targetedRepair';

export async function repairDraftImpl(
  runtime: SceneWriterRuntime,
  input: CriticRepairInput
): Promise<SceneWriterOutput> {
  const minChapterWords = resolveMinChapterWords(
    input.book.targetChapterWords,
    input.wordToleranceRatio,
    input.minChapterWords
  );
  const originalWords = countProseWords(input.originalDraft);
  const baseRange = computeWordRange(
    input.book.targetChapterWords,
    input.wordToleranceRatio,
    minChapterWords
  );
  const worldRulesAndLore = [
    input.promptVariables.p0_world_rules,
    input.promptVariables.p2_triggered_lore
  ]
    .filter(Boolean)
    .join('\n\n');

  let accruedReasoning = '';
  let accruedUsage = emptyUsage();
  let accruedCostUsd = 0;
  let accruedModel = 'unknown';
  let accruedProviderId = 'unknown';
  const accruedWarnings: string[] = [];

  const plan = planTargetedRepair({
    originalDraft: input.originalDraft,
    issues: input.criticIssues,
    overallRepairPrompt: input.overallRepairPrompt,
    minChapterWords,
    maxChapterWords: baseRange.maxWords,
    softMaxChapterWords: Math.ceil(baseRange.maxWords * 1.15),
    prevChapterTailProse: input.promptVariables.prev_chapter_tail_prose
  });

  let fallbackReason: string | null =
    plan.mode === 'full_rewrite' ? plan.reason : null;

  if (plan.mode === 'targeted_patch') {
    const startMsg = `已启用局部定向修补：共 ${plan.hunks.length} 处问题片段（约 ${plan.totalTargetWords}/${originalWords} 字），其余段落原样锁定。`;
    accruedWarnings.push(startMsg);
    input.callbacks?.onStyleWarning?.(startMsg);

    if (plan.unmatchedMinorIssues.length > 0) {
      const minorMsg = `提示：${plan.unmatchedMinorIssues.length} 项 minor 意见未精准定位到原句，已优先定点修补关键问题。`;
      accruedWarnings.push(minorMsg);
      input.callbacks?.onStyleWarning?.(minorMsg);
    }

    const patchCallbacks = makeCallbacksWithoutTextAppend(input.callbacks);
    const emittedKeys = new Set<string>();
    const replacements: TargetedPatchReplacement[] = [];
    let patchAbortedByAnomaly = false;

    for (let i = 0; i < plan.hunks.length; i += 1) {
      throwIfAborted(input.abortSignal);
      if (i > 0) {
        await sleepInterCall(runtime.sleepFn, input.interCallDelayMs, input.abortSignal);
      }
      const hunk = plan.hunks[i]!;
      const minHunkWords = Math.max(1, Math.floor(hunk.targetWords * 0.7));
      const maxHunkWords = Math.ceil(hunk.targetWords * 1.3) + 60;
      const writerOverride = runtime.promptResolver?.resolve('prose_scene_writer');
      const prompt = buildTargetedPatchRepairPrompt({
        povMode: input.book.povMode,
        bannedPhrasesList: input.promptVariables.banned_phrases_list,
        styleFewShotSamples: input.promptVariables.style_few_shot_samples,
        p0WorldRules: input.promptVariables.p0_world_rules,
        ...(writerOverride ? { systemTemplateOverride: writerOverride.systemTemplate } : {}),
        chapterIndex: input.chapter.chapterIndex,
        chapterTitle: input.chapter.title,
        hunkIndex: hunk.hunkIndex,
        totalHunks: plan.hunks.length,
        targetText: hunk.targetText,
        targetWords: hunk.targetWords,
        minWords: minHunkWords,
        maxWords: maxHunkWords,
        beforeContext: hunk.beforeContext,
        afterContext: hunk.afterContext,
        issues: hunk.issues,
        overallRepairPrompt: input.overallRepairPrompt,
        localRuleWarnings: input.localRuleWarnings,
        worldRulesAndLore: input.promptVariables.p2_triggered_lore,
        characterSnapshots: input.promptVariables.p1_character_cards_and_snapshots,
        humanFeedback: input.humanFeedback
      });

      let part:
        | (Omit<SceneWriterOutput, 'wordCount' | 'segmented'> & { finishReason?: string })
        | null = null;
      for (let hunkAttempt = 0; hunkAttempt <= MAX_BEAT_RETRY_ATTEMPTS; hunkAttempt += 1) {
        throwIfAborted(input.abortSignal);
        let receivedChunk = false;
        try {
          part = await consumeSceneStream(runtime, {
            systemPrompt: prompt.systemPrompt,
            userPrompt: prompt.userPrompt,
            book: input.book,
            chapter: input.chapter,
            runId: input.runId,
            abortSignal: input.abortSignal,
            povCharacterName: input.povCharacterName,
            nonPovCharacterNames: input.nonPovCharacterNames,
            customBannedPhrases: input.customBannedPhrases,
            cachedContentName: input.writerCachedContentName,
            emittedKeys,
            callbacks: patchCallbacks,
            onChunkReceived: () => {
              receivedChunk = true;
            }
          });
          break;
        } catch (err) {
          if (
            !receivedChunk ||
            !isRetryableStreamError(err, input.abortSignal) ||
            hunkAttempt >= MAX_BEAT_RETRY_ATTEMPTS
          ) {
            throw err;
          }
          const code =
            err && typeof err === 'object' && 'code' in err
              ? String((err as { code?: unknown }).code ?? 'ERROR')
              : 'ERROR';
          const reason = formatRetryReason(code, err);
          const retryMsg = `第 ${hunk.hunkIndex}/${plan.hunks.length} 处局部修补流式中断（${reason}），正在重试（第 ${hunkAttempt + 1}/${MAX_BEAT_RETRY_ATTEMPTS} 次）。`;
          accruedWarnings.push(retryMsg);
          input.callbacks?.onStyleWarning?.(retryMsg);
          await runtime.sleepFn(
            Math.max(
              normalizeDelayMs(input.interCallDelayMs),
              BEAT_RETRY_BASE_DELAY_MS * (hunkAttempt + 1)
            ),
            input.abortSignal
          );
        }
      }
      if (!part) {
        fallbackReason = `第 ${hunk.hunkIndex} 处局部修补未获得返回`;
        patchAbortedByAnomaly = true;
        break;
      }

      accruedReasoning += part.reasoningText;
      accruedUsage = addUsage(accruedUsage, part.usage);
      accruedCostUsd += part.costUsd;
      if (part.model !== 'unknown') accruedModel = part.model;
      if (part.providerId !== 'unknown') accruedProviderId = part.providerId;
      accruedWarnings.push(...part.styleWarnings);

      let patchedText = stripOuterCodeFence(part.contentMd, hunk.targetText);
      if (hunk.targetText.includes('\r\n') && !patchedText.includes('\r\n')) {
        patchedText = patchedText.replace(/\n/g, '\r\n');
      }
      const patchedWords = countProseWords(patchedText);
      const hardMin = Math.max(1, Math.floor(hunk.targetWords * 0.35));
      const hardMax = Math.min(
        hunk.targetWords + 300,
        Math.max(hunk.targetWords + 150, Math.ceil(hunk.targetWords * 1.8))
      );

      if (isTruncatedFinishReason(part.finishReason)) {
        fallbackReason = `第 ${hunk.hunkIndex} 处局部修补被截断（${part.finishReason}）`;
        patchAbortedByAnomaly = true;
        break;
      }
      if (!patchedText) {
        fallbackReason = `第 ${hunk.hunkIndex} 处局部修补返回空内容`;
        patchAbortedByAnomaly = true;
        break;
      }
      if (
        hasEchoedBoundaryContext({
          patchedText,
          targetText: hunk.targetText,
          beforeContext: hunk.beforeContext,
          afterContext: hunk.afterContext
        })
      ) {
        fallbackReason = `第 ${hunk.hunkIndex} 处局部修补疑似重复输出只读前后文`;
        patchAbortedByAnomaly = true;
        break;
      }
      if (patchedWords < hardMin || patchedWords > hardMax) {
        fallbackReason = `第 ${hunk.hunkIndex} 处局部修补字数异常（${hunk.targetWords} → ${patchedWords} 字）`;
        patchAbortedByAnomaly = true;
        break;
      }

      replacements.push({
        start: hunk.start,
        end: hunk.end,
        replacement: patchedText
      });
    }

    if (!patchAbortedByAnomaly) {
      let contentMd = applyTargetedPatches(input.originalDraft, replacements);
      const finalPatchedWords = countProseWords(contentMd);
      // A soft overage in the original is not itself patch growth. Count the 100-word
      // allowance once across all hunks, never once per hunk or on top of the soft max.
      const maxAllowedPatched = Math.max(baseRange.maxWords, originalWords + 100);
      if (finalPatchedWords > maxAllowedPatched) {
        fallbackReason = `局部修补累计膨胀导致全章字数超上限（${originalWords} → ${finalPatchedWords} 字，修补上限 ${maxAllowedPatched} 字）`;
        patchAbortedByAnomaly = true;
      } else {
        const doneMsg = `局部定向修补完成：${originalWords} 字 → ${finalPatchedWords} 字（改动 ${replacements.length} 处，免除整章重吐）。`;
        accruedWarnings.push(doneMsg);
        input.callbacks?.onStyleWarning?.(doneMsg);

        if (
          shouldAutoExpand(input.book.targetChapterWords, input.autoExpandUnderLength) &&
          finalPatchedWords < minChapterWords
        ) {
          const expanded = await expandShortProseByChunks(runtime, {
            prose: contentMd,
            minChapterWords,
            targetChapterWords: input.book.targetChapterWords,
            maxChapterWords: baseRange.maxWords,
            input,
            beatSummary: formatSceneBeats(input.beats)
          });
          contentMd = expanded.contentMd;
          accruedReasoning += expanded.reasoningText;
          accruedUsage = addUsage(accruedUsage, expanded.usage);
          accruedCostUsd += expanded.costUsd;
          if (expanded.model && expanded.model !== 'unknown') accruedModel = expanded.model;
          if (expanded.providerId && expanded.providerId !== 'unknown') {
            accruedProviderId = expanded.providerId;
          }
          accruedWarnings.push(...expanded.styleWarnings);
        }

        return {
          contentMd,
          reasoningText: accruedReasoning,
          model: accruedModel,
          providerId: accruedProviderId,
          usage: accruedUsage,
          costUsd: accruedCostUsd,
          wordCount: countProseWords(contentMd),
          styleWarnings: accruedWarnings,
          segmented: false,
          repairMode: 'targeted_patch'
        };
      }
    }

    await sleepInterCall(runtime.sleepFn, input.interCallDelayMs, input.abortSignal);
  }

  if (fallbackReason) {
    const fallbackMsg = `已安全回退为整章返修：${fallbackReason}。`;
    accruedWarnings.push(fallbackMsg);
    input.callbacks?.onStyleWarning?.(fallbackMsg);
  }

  const isOverLength = originalWords > baseRange.maxWords;
  const isUnderLength = originalWords < minChapterWords;
  const repairMinWords = isOverLength
    ? Math.min(
        baseRange.maxWords,
        Math.max(minChapterWords, Math.floor(input.book.targetChapterWords * 0.95))
      )
    : isUnderLength
      ? minChapterWords
      : Math.max(minChapterWords, Math.floor(originalWords * 0.92));
  const repairMaxWords = Math.max(repairMinWords, baseRange.maxWords);

  const writerOverride = runtime.promptResolver?.resolve('prose_scene_writer');
  const prompt = buildCriticRepairPrompt({
    povMode: input.book.povMode,
    bannedPhrasesList: input.promptVariables.banned_phrases_list,
    styleFewShotSamples: input.promptVariables.style_few_shot_samples,
    p0WorldRules: input.promptVariables.p0_world_rules,
    ...(writerOverride ? { systemTemplateOverride: writerOverride.systemTemplate } : {}),
    minWords: repairMinWords,
    maxWords: repairMaxWords,
    isOverLength,
    targetChapterWords: input.book.targetChapterWords,
    chapterIndex: input.chapter.chapterIndex,
    chapterTitle: input.chapter.title,
    originalDraft: input.originalDraft,
    criticIssues: input.criticIssues,
    overallRepairPrompt: input.overallRepairPrompt,
    localRuleWarnings: input.localRuleWarnings,
    worldRulesAndLore,
    characterSnapshots: input.promptVariables.p1_character_cards_and_snapshots,
    beatsFormatted: formatSceneBeats(input.beats),
    humanFeedback: input.humanFeedback
  });

  const streamed = await consumeSceneStream(runtime, {
    systemPrompt: prompt.systemPrompt,
    userPrompt: prompt.userPrompt,
    book: input.book,
    chapter: input.chapter,
    runId: input.runId,
    abortSignal: input.abortSignal,
    povCharacterName: input.povCharacterName,
    nonPovCharacterNames: input.nonPovCharacterNames,
    customBannedPhrases: input.customBannedPhrases,
    cachedContentName: input.writerCachedContentName,
    callbacks: input.callbacks
  });

  let contentMd = streamed.contentMd.trim();
  if (!contentMd) {
    throw new Error(
      `Writer returned empty prose during critic repair for chapter ${input.chapter.chapterIndex}.`
    );
  }

  let reasoningText = accruedReasoning + streamed.reasoningText;
  let model = streamed.model !== 'unknown' ? streamed.model : accruedModel;
  let providerId =
    streamed.providerId !== 'unknown' ? streamed.providerId : accruedProviderId;
  let usage = addUsage(accruedUsage, streamed.usage);
  let costUsd = accruedCostUsd + streamed.costUsd;
  const styleWarnings = [...accruedWarnings, ...streamed.styleWarnings];

  if (
    shouldAutoExpand(input.book.targetChapterWords, input.autoExpandUnderLength) &&
    countProseWords(contentMd) < minChapterWords
  ) {
    const expanded = await expandShortProseByChunks(runtime, {
      prose: contentMd,
      minChapterWords,
      targetChapterWords: input.book.targetChapterWords,
      maxChapterWords: repairMaxWords,
      input,
      beatSummary: formatSceneBeats(input.beats)
    });
    contentMd = expanded.contentMd;
    reasoningText += expanded.reasoningText;
    usage = addUsage(usage, expanded.usage);
    costUsd += expanded.costUsd;
    if (expanded.model && expanded.model !== 'unknown') model = expanded.model;
    if (expanded.providerId && expanded.providerId !== 'unknown') {
      providerId = expanded.providerId;
    }
    styleWarnings.push(...expanded.styleWarnings);
  }

  return {
    contentMd,
    reasoningText,
    model,
    providerId,
    usage,
    costUsd,
    wordCount: countProseWords(contentMd),
    styleWarnings,
    segmented: false,
    repairMode: 'full_rewrite'
  };
}
