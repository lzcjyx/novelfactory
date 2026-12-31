import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import { buildProseWriterPrompt, formatSceneBeats } from '@main/domain/prompts';
import { countProseWords } from '@main/domain/style/styleGuard';
import { abortableSleep, type SleepFn } from './abortableSleep';
import {
  addUsage,
  computeWordRange,
  resolveMinChapterWords,
  shouldAutoExpand
} from './sceneWriterHelpers';
import { repairDraftImpl } from './sceneWriterRepair';
import { writeSegmentedImpl } from './sceneWriterSegmented';
import {
  consumeSceneStream,
  expandShortProseByChunks,
  type SceneWriterRuntime
} from './sceneWriterStream';
import type {
  CriticRepairInput,
  SceneWriterBeatResetInfo,
  SceneWriterCallbacks,
  SceneWriterInput,
  SceneWriterOutput
} from './sceneWriterTypes';

export type {
  CriticRepairInput,
  SceneWriterBeatResetInfo,
  SceneWriterCallbacks,
  SceneWriterInput,
  SceneWriterOutput
};

/** The live single-pass writer and the A/B preview render the same prompt without doing I/O. */
export function buildSinglePassWriterPrompt(
  input: SceneWriterInput,
  writerOverride?: { systemTemplate: string; userTemplate: string } | null,
  beatText = formatSceneBeats(input.beats)
) {
  const minChapterWords = resolveMinChapterWords(
    input.book.targetChapterWords,
    input.wordToleranceRatio,
    input.minChapterWords
  );
  const { minWords, maxWords } = computeWordRange(
    input.book.targetChapterWords,
    input.wordToleranceRatio,
    minChapterWords
  );
  const beatsFormatted = `${beatText}\n\n【字数上限收束提醒】本章目标约 ${input.book.targetChapterWords} 字，请严格落在 ${minWords}–${maxWords} 字内；进入收尾节拍请果断落钩，避免发散超长。`;

  const prompt = buildProseWriterPrompt({
    povMode: input.book.povMode,
    bannedPhrasesList: input.promptVariables.banned_phrases_list,
    minWords,
    maxWords,
    styleFewShotSamples: input.promptVariables.style_few_shot_samples,
    dynamicStyleSamples: input.promptVariables.dynamic_style_samples,
    dnaHookProtectionDirective:
      input.promptVariables.dna_hook_protection_directive,
    antiMotifDirective: input.promptVariables.anti_motif_directive,
    antiInfoLeakDirective: input.promptVariables.anti_info_leak_directive,
    plantTasks: input.promptVariables.plant_tasks,
    p0WorldRules: input.promptVariables.p0_world_rules,
    p2TriggeredLore: input.promptVariables.p2_triggered_lore,
    p1CharacterCardsAndSnapshots:
      input.promptVariables.p1_character_cards_and_snapshots,
    p2RollingSummaries: input.promptVariables.p2_rolling_summaries,
    p3RagMemories: input.promptVariables.p3_rag_memories,
    p1OpenForeshadowing: input.promptVariables.p1_open_foreshadowing,
    prevChapterTailProse: input.promptVariables.prev_chapter_tail_prose,
    chapterIndex: input.chapter.chapterIndex,
    chapterTitle: input.chapter.title,
    chapterBeatsFormatted: beatsFormatted,
    humanFeedback: input.humanFeedback,
    ...(writerOverride
      ? {
          systemTemplateOverride: writerOverride.systemTemplate,
          userTemplateOverride: writerOverride.userTemplate
        }
      : {})
  });
  return { prompt, beatsFormatted, minChapterWords, maxWords };
}

export class SceneWriter {
  private readonly runtime: SceneWriterRuntime;

  constructor(
    llm: LlmClientPort,
    options: {
      sleep?: SleepFn;
      promptResolver?: PromptTemplateResolverPort | null;
    } = {}
  ) {
    this.runtime = {
      llm,
      sleepFn: options.sleep ?? abortableSleep,
      promptResolver: options.promptResolver
    };
  }

  async writeChapter(input: SceneWriterInput): Promise<SceneWriterOutput> {
    const threshold = input.segmentedThresholdWords ?? 4000;
    const useSegmented =
      input.beats.length >= 2 &&
      (input.segmented === true ||
        (input.segmented !== false && input.book.targetChapterWords >= threshold));

    if (useSegmented) {
      return writeSegmentedImpl(this.runtime, input);
    }

    const writerOverride = this.runtime.promptResolver?.resolve('prose_scene_writer');
    const { prompt, beatsFormatted, minChapterWords, maxWords } = buildSinglePassWriterPrompt(
      input, writerOverride
    );

    const streamed = await consumeSceneStream(this.runtime, {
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
        `Writer returned empty prose for chapter ${input.chapter.chapterIndex}.`
      );
    }

    let reasoningText = streamed.reasoningText;
    let model = streamed.model;
    let providerId = streamed.providerId;
    let usage = streamed.usage;
    let costUsd = streamed.costUsd;
    const styleWarnings = [...streamed.styleWarnings];

    if (
      shouldAutoExpand(input.book.targetChapterWords, input.autoExpandUnderLength) &&
      countProseWords(contentMd) < minChapterWords
    ) {
      const expanded = await expandShortProseByChunks(this.runtime, {
        prose: contentMd,
        minChapterWords,
        targetChapterWords: input.book.targetChapterWords,
        maxChapterWords: maxWords,
        input,
        beatSummary: beatsFormatted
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
      segmented: false
    };
  }

  async repairDraft(input: CriticRepairInput): Promise<SceneWriterOutput> {
    return repairDraftImpl(this.runtime, input);
  }
}
