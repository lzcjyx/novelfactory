import type { LlmClientPort } from '@main/domain/ports';
import type { AssembledPromptVariables } from '@main/domain/memory/contextAssembler';
import {
  buildCriticRepairPrompt,
  buildProseWriterPrompt,
  formatSceneBeats
} from '@main/domain/prompts';
import { analyzeStyle, countProseWords } from '@main/domain/style/styleGuard';
import type { CriticIssue, SceneBeat } from '@shared/contracts/pipeline';
import type { BookRecord, ChapterRecord, TokenUsage } from '@shared/types/domain';

export interface SceneWriterCallbacks {
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string, beatIndex?: number) => void;
  onStyleWarning?: (message: string) => void;
}

export interface SceneWriterInput {
  book: BookRecord;
  chapter: ChapterRecord;
  promptVariables: AssembledPromptVariables;
  beats: readonly SceneBeat[];
  povCharacterName?: string;
  nonPovCharacterNames?: readonly string[];
  customBannedPhrases?: readonly string[];
  wordToleranceRatio?: number;
  segmented?: boolean;
  segmentedThresholdWords?: number;
  humanFeedback?: string;
  runId?: string;
  abortSignal?: AbortSignal;
  callbacks?: SceneWriterCallbacks;
}

export interface CriticRepairInput {
  book: BookRecord;
  chapter: ChapterRecord;
  promptVariables: AssembledPromptVariables;
  beats: readonly SceneBeat[];
  originalDraft: string;
  criticIssues: readonly CriticIssue[];
  overallRepairPrompt: string | null;
  localRuleWarnings: readonly string[];
  povCharacterName?: string;
  nonPovCharacterNames?: readonly string[];
  customBannedPhrases?: readonly string[];
  wordToleranceRatio?: number;
  humanFeedback?: string;
  runId?: string;
  abortSignal?: AbortSignal;
  callbacks?: SceneWriterCallbacks;
}

export interface SceneWriterOutput {
  contentMd: string;
  reasoningText: string;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  wordCount: number;
  styleWarnings: string[];
  segmented: boolean;
}

function emptyUsage(): TokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0
  };
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens
  };
}

function computeWordRange(
  targetWords: number,
  toleranceRatio = 0.25
): { minWords: number; maxWords: number } {
  const safeTarget = Math.max(200, targetWords);
  return {
    minWords: Math.max(100, Math.floor(safeTarget * (1 - toleranceRatio))),
    maxWords: Math.ceil(safeTarget * (1 + toleranceRatio))
  };
}

export class SceneWriter {
  constructor(private readonly llm: LlmClientPort) {}

  async writeChapter(input: SceneWriterInput): Promise<SceneWriterOutput> {
    const threshold = input.segmentedThresholdWords ?? 4000;
    const useSegmented =
      input.beats.length >= 2 &&
      (input.segmented === true ||
        (input.segmented !== false && input.book.targetChapterWords >= threshold));

    if (useSegmented) {
      return this.writeSegmented(input);
    }

    const { minWords, maxWords } = computeWordRange(
      input.book.targetChapterWords,
      input.wordToleranceRatio
    );
    const beatsFormatted = formatSceneBeats(input.beats);

    const prompt = buildProseWriterPrompt({
      povMode: input.book.povMode,
      bannedPhrasesList: input.promptVariables.banned_phrases_list,
      minWords,
      maxWords,
      styleFewShotSamples: input.promptVariables.style_few_shot_samples,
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
      humanFeedback: input.humanFeedback
    });

    const streamed = await this.consumeStream({
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      book: input.book,
      chapter: input.chapter,
      runId: input.runId,
      abortSignal: input.abortSignal,
      povCharacterName: input.povCharacterName,
      nonPovCharacterNames: input.nonPovCharacterNames,
      customBannedPhrases: input.customBannedPhrases,
      callbacks: input.callbacks
    });

    const contentMd = streamed.contentMd.trim();
    if (!contentMd) {
      throw new Error(
        `Writer returned empty prose for chapter ${input.chapter.chapterIndex}.`
      );
    }

    return {
      ...streamed,
      contentMd,
      wordCount: countProseWords(contentMd),
      segmented: false
    };
  }

  async repairDraft(input: CriticRepairInput): Promise<SceneWriterOutput> {
    const { minWords, maxWords } = computeWordRange(
      input.book.targetChapterWords,
      input.wordToleranceRatio
    );

    const prompt = buildCriticRepairPrompt({
      povMode: input.book.povMode,
      bannedPhrasesList: input.promptVariables.banned_phrases_list,
      minWords,
      maxWords,
      chapterIndex: input.chapter.chapterIndex,
      chapterTitle: input.chapter.title,
      originalDraft: input.originalDraft,
      criticIssues: input.criticIssues,
      overallRepairPrompt: input.overallRepairPrompt,
      localRuleWarnings: input.localRuleWarnings,
      worldRulesAndLore: [
        input.promptVariables.p0_world_rules,
        input.promptVariables.p2_triggered_lore
      ]
        .filter(Boolean)
        .join('\n\n'),
      characterSnapshots: input.promptVariables.p1_character_cards_and_snapshots,
      beatsFormatted: formatSceneBeats(input.beats),
      humanFeedback: input.humanFeedback
    });

    const streamed = await this.consumeStream({
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      book: input.book,
      chapter: input.chapter,
      runId: input.runId,
      abortSignal: input.abortSignal,
      povCharacterName: input.povCharacterName,
      nonPovCharacterNames: input.nonPovCharacterNames,
      customBannedPhrases: input.customBannedPhrases,
      callbacks: input.callbacks
    });

    const contentMd = streamed.contentMd.trim();
    if (!contentMd) {
      throw new Error(
        `Writer returned empty prose during critic repair for chapter ${input.chapter.chapterIndex}.`
      );
    }

    return {
      ...streamed,
      contentMd,
      wordCount: countProseWords(contentMd),
      segmented: false
    };
  }

  private async writeSegmented(input: SceneWriterInput): Promise<SceneWriterOutput> {
    const segments: string[] = [];
    let accumulatedReasoning = '';
    let totalUsage = emptyUsage();
    let totalCostUsd = 0;
    let lastModel = 'unknown';
    let lastProviderId = 'unknown';
    const allWarnings: string[] = [];
    const emittedKeys = new Set<string>();

    for (let i = 0; i < input.beats.length; i += 1) {
      if (input.abortSignal?.aborted) {
        const err = new Error('Pipeline run aborted.');
        err.name = 'AbortError';
        throw err;
      }
      const beat = input.beats[i]!;
      const beatRange = computeWordRange(beat.target_words, input.wordToleranceRatio);
      const relayTail =
        segments.length === 0
          ? input.promptVariables.prev_chapter_tail_prose
          : Array.from(segments.join('\n\n')).slice(-700).join('');

      const remainingNote =
        i < input.beats.length - 1
          ? `\n\n【接力约束】本章尚有后续节拍（第 ${i + 2} 至 ${input.beats.length} 节拍），请在本节拍自然收束但不要提前写完章末高潮。`
          : '\n\n【接力约束】本节拍为本章最终节拍，请完成章节收束并自然留下章末钩子。';

      const prompt = buildProseWriterPrompt({
        povMode: input.book.povMode,
        bannedPhrasesList: input.promptVariables.banned_phrases_list,
        minWords: beatRange.minWords,
        maxWords: beatRange.maxWords,
        styleFewShotSamples: input.promptVariables.style_few_shot_samples,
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
        humanFeedback: input.humanFeedback
      });

      if (i > 0) {
        input.callbacks?.onTextDelta?.('\n\n', beat.beat_index);
      }

      const part = await this.consumeStream({
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        book: input.book,
        chapter: input.chapter,
        runId: input.runId,
        beatIndex: beat.beat_index,
        abortSignal: input.abortSignal,
        povCharacterName: input.povCharacterName,
        nonPovCharacterNames: input.nonPovCharacterNames,
        customBannedPhrases: input.customBannedPhrases,
        emittedKeys,
        callbacks: input.callbacks
      });

      segments.push(part.contentMd.trim());
      accumulatedReasoning += part.reasoningText;
      totalUsage = addUsage(totalUsage, part.usage);
      totalCostUsd += part.costUsd;
      lastModel = part.model;
      lastProviderId = part.providerId;
      allWarnings.push(...part.styleWarnings);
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

  private async consumeStream(params: {
    systemPrompt: string;
    userPrompt: string;
    book: BookRecord;
    chapter: ChapterRecord;
    runId?: string;
    beatIndex?: number;
    abortSignal?: AbortSignal;
    povCharacterName?: string;
    nonPovCharacterNames?: readonly string[];
    customBannedPhrases?: readonly string[];
    emittedKeys?: Set<string>;
    callbacks?: SceneWriterCallbacks;
  }): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'>> {
    const emittedKeys = params.emittedKeys ?? new Set<string>();
    const styleWarnings: string[] = [];
    let contentMd = '';
    let reasoningText = '';
    let model = 'unknown';
    let providerId = 'unknown';
    let usage = emptyUsage();
    let costUsd = 0;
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
          const message = `实时文风监测：命中禁词「${hit.phrase}」（累计 ${hit.count} 次）`;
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

    const stream = this.llm.generateStreamForRole('writer', {
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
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
        reasoningText += event.delta;
        params.callbacks?.onReasoningDelta?.(event.delta);
      } else if (event.type === 'text') {
        contentMd += event.delta;
        params.callbacks?.onTextDelta?.(event.delta, params.beatIndex);
        inspectLiveStyle(false);
      } else if (event.type === 'usage') {
        usage = event.usage;
        costUsd = event.costUsd;
      } else if (event.type === 'done') {
        if (!contentMd && event.result.text) {
          contentMd = event.result.text;
          params.callbacks?.onTextDelta?.(event.result.text, params.beatIndex);
        }
        if (!reasoningText && event.result.reasoningText) {
          reasoningText = event.result.reasoningText;
        }
        model = event.result.model;
        providerId = event.result.providerId;
        usage = event.result.usage;
        costUsd = event.result.costUsd;
      }
    }

    inspectLiveStyle(true);

    return {
      contentMd: contentMd.trim(),
      reasoningText,
      model,
      providerId,
      usage,
      costUsd,
      styleWarnings
    };
  }
}
