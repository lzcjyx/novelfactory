import type { LlmClientPort, PromptTemplateResolverPort } from '@main/domain/ports';
import type { AssembledPromptVariables } from '@main/domain/memory/contextAssembler';
import {
  buildBeatExpansionPrompt,
  buildCriticRepairPrompt,
  buildProseWriterPrompt,
  buildTargetedPatchRepairPrompt,
  formatSceneBeats
} from '@main/domain/prompts';
import { selectDynamicStyleSamples } from '@main/domain/style/fewShotBuilder';
import { analyzeStyle, countProseWords } from '@main/domain/style/styleGuard';
import { LONG_CHAPTER_WORD_THRESHOLD } from '@shared/presets/genres';
import type { CriticIssue, SceneBeat } from '@shared/contracts/pipeline';
import type {
  BookRecord,
  ChapterRecord,
  StyleSampleRecord,
  TokenUsage
} from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { abortableSleep, normalizeDelayMs, type SleepFn } from './abortableSleep';
import {
  applyTargetedPatches,
  hasEchoedBoundaryContext,
  planTargetedRepair,
  stripOuterCodeFence,
  type TargetedPatchReplacement
} from './targetedRepair';

export interface SceneWriterBeatResetInfo {
  beatIndex: number;
  totalBeats: number;
  attempt: number;
  maxAttempts: number;
  reason: string;
}

export interface SceneWriterCallbacks {
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string, beatIndex?: number, totalBeats?: number) => void;
  onBeatReset?: (info: SceneWriterBeatResetInfo) => void;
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
  styleSamples?: readonly StyleSampleRecord[];
  dynamicStyleMaxTokens?: number;
  wordToleranceRatio?: number;
  segmented?: boolean;
  segmentedThresholdWords?: number;
  autoExpandUnderLength?: boolean;
  minChapterWords?: number;
  interCallDelayMs?: number;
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
  autoExpandUnderLength?: boolean;
  minChapterWords?: number;
  interCallDelayMs?: number;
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
  repairMode?: 'targeted_patch' | 'full_rewrite';
}

const MAX_BEAT_EXPAND_ATTEMPTS = 2;
const MAX_BEAT_RETRY_ATTEMPTS = 2;
const MAX_POST_ASSEMBLY_EXPAND_PASSES = 3;
const BEAT_RETRY_BASE_DELAY_MS = 800;
const RELAY_TAIL_CODEPOINTS = 1800;
const OPENING_ANCHOR_CODEPOINTS = 350;

function isRetryableStreamError(err: unknown, abortSignal?: AbortSignal): boolean {
  if (abortSignal?.aborted || !err || typeof err !== 'object') {
    return false;
  }
  const candidate = err as { retryable?: unknown; code?: unknown; name?: unknown };
  if (candidate.code === 'ABORTED' || candidate.name === 'AbortError') {
    return false;
  }
  return candidate.retryable === true;
}

function isTruncatedFinishReason(finishReason?: string): boolean {
  return typeof finishReason === 'string' && /^(length|max_tokens)$/i.test(finishReason);
}

function redactRetryReasonMessage(input: string): string {
  return input
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1***REDACTED***')
    .replace(
      /(\b(?:x-goog-api-key|x-api-key|api[_-]?key|access[_-]?token)\b["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi,
      '$1***REDACTED***'
    )
    .replace(/([?&](?:key|api[_-]?key|token)=)([^&\s"']+)/gi, '$1***REDACTED***')
    .replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, 'AIza***REDACTED***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***REDACTED***')
    .replace(/\bpk-[A-Za-z0-9_-]{8,}\b/g, 'pk-***REDACTED***');
}

function formatRetryReason(code: string, err: unknown): string {
  const rawMessage =
    err instanceof Error
      ? err.message
      : err && typeof err === 'object' && 'message' in err
        ? String((err as { message?: unknown }).message ?? '')
        : '';
  const compact = redactRetryReasonMessage(rawMessage.replace(/\s+/g, ' ').trim());
  if (!compact || compact === code) {
    return code;
  }
  const clipped = Array.from(compact).slice(0, 80).join('');
  return `${code}（${clipped}）`;
}

function makeCallbacksWithoutTextAppend(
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

function sliceTailCodepoints(text: string, count: number): string {
  const cp = Array.from(text);
  return cp.length > count ? cp.slice(-count).join('') : text;
}

function sliceHeadCodepoints(text: string, count: number): string {
  const cp = Array.from(text);
  return cp.length > count ? cp.slice(0, count).join('') : text;
}

function computeWordRange(
  targetWords: number,
  toleranceRatio = 0.25,
  floorMinWords?: number
): { minWords: number; maxWords: number } {
  const safeTarget = Math.max(200, targetWords);
  const computedMin = Math.max(100, Math.floor(safeTarget * (1 - toleranceRatio)));
  const minWords =
    floorMinWords !== undefined && floorMinWords > 0
      ? Math.max(computedMin, Math.round(floorMinWords))
      : computedMin;
  const maxWords = Math.max(minWords, Math.ceil(safeTarget * (1 + toleranceRatio)));
  return { minWords, maxWords };
}

function resolveMinChapterWords(
  targetChapterWords: number,
  toleranceRatio = 0.25,
  explicitMinWords?: number
): number {
  if (explicitMinWords !== undefined && explicitMinWords > 0) {
    return Math.round(explicitMinWords);
  }
  const { minWords } = computeWordRange(targetChapterWords, toleranceRatio);
  return targetChapterWords >= LONG_CHAPTER_WORD_THRESHOLD
    ? Math.max(LONG_CHAPTER_WORD_THRESHOLD, minWords)
    : minWords;
}

function shouldAutoExpand(
  targetChapterWords: number,
  explicitAutoExpand?: boolean
): boolean {
  if (explicitAutoExpand !== undefined) {
    return explicitAutoExpand;
  }
  return targetChapterWords >= LONG_CHAPTER_WORD_THRESHOLD;
}

function formatChapterRoadmap(
  beats: readonly SceneBeat[],
  currentIndex: number
): string {
  return beats
    .map((b, idx) => {
      const status =
        idx < currentIndex
          ? '[已完成]'
          : idx === currentIndex
            ? '[当前正在撰写]'
            : '[待写，严禁提前消耗]';
      return `${status} 节拍${b.beat_index}（${b.scene_location}，约${b.target_words}字）：${b.goal_and_conflict}`;
    })
    .join('\n');
}

function splitProseIntoBalancedChunks(
  prose: string,
  targetChunkCount: number
): string[] {
  const rawParagraphs = prose
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const paragraphs =
    rawParagraphs.length >= targetChunkCount
      ? rawParagraphs
      : prose
          .split(/\n+/)
          .map((p) => p.trim())
          .filter(Boolean);

  if (paragraphs.length <= 1 || targetChunkCount <= 1) {
    return [prose.trim()];
  }

  const chunkCount = Math.min(targetChunkCount, paragraphs.length);
  const totalWords = paragraphs.reduce((acc, p) => acc + countProseWords(p), 0);
  const targetPerChunk = totalWords / chunkCount;

  const chunks: string[] = [];
  let current: string[] = [];
  let currentWords = 0;

  for (let i = 0; i < paragraphs.length; i += 1) {
    const p = paragraphs[i]!;
    const pWords = countProseWords(p);
    current.push(p);
    currentWords += pWords;

    const remainingParagraphs = paragraphs.length - (i + 1);
    const remainingChunks = chunkCount - (chunks.length + 1);
    if (
      remainingChunks > 0 &&
      (currentWords >= targetPerChunk || remainingParagraphs === remainingChunks)
    ) {
      chunks.push(current.join('\n\n'));
      current = [];
      currentWords = 0;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join('\n\n'));
  }
  return chunks;
}

export class SceneWriter {
  private readonly sleepFn: SleepFn;
  private readonly promptResolver?: PromptTemplateResolverPort | null;

  constructor(
    private readonly llm: LlmClientPort,
    options: {
      sleep?: SleepFn;
      promptResolver?: PromptTemplateResolverPort | null;
    } = {}
  ) {
    this.sleepFn = options.sleep ?? abortableSleep;
    this.promptResolver = options.promptResolver;
  }

  async writeChapter(input: SceneWriterInput): Promise<SceneWriterOutput> {
    const threshold = input.segmentedThresholdWords ?? 4000;
    const useSegmented =
      input.beats.length >= 2 &&
      (input.segmented === true ||
        (input.segmented !== false && input.book.targetChapterWords >= threshold));

    if (useSegmented) {
      return this.writeSegmented(input);
    }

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
    const beatsFormatted = formatSceneBeats(input.beats);

    const writerOverride = this.promptResolver?.resolve('prose_scene_writer');
    const prompt = buildProseWriterPrompt({
      povMode: input.book.povMode,
      bannedPhrasesList: input.promptVariables.banned_phrases_list,
      minWords,
      maxWords,
      styleFewShotSamples: input.promptVariables.style_few_shot_samples,
      dynamicStyleSamples: input.promptVariables.dynamic_style_samples,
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
      const expanded = await this.expandShortProseByChunks({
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
        this.throwIfAborted(input.abortSignal);
        if (i > 0) {
          await this.sleepInterCall(input.interCallDelayMs, input.abortSignal);
        }
        const hunk = plan.hunks[i]!;
        const minHunkWords = Math.max(1, Math.floor(hunk.targetWords * 0.7));
        const maxHunkWords = Math.ceil(hunk.targetWords * 1.3) + 60;
        const writerOverride = this.promptResolver?.resolve('prose_scene_writer');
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
          this.throwIfAborted(input.abortSignal);
          let receivedChunk = false;
          try {
            part = await this.consumeStream({
              systemPrompt: prompt.systemPrompt,
              userPrompt: prompt.userPrompt,
              book: input.book,
              chapter: input.chapter,
              runId: input.runId,
              abortSignal: input.abortSignal,
              povCharacterName: input.povCharacterName,
              nonPovCharacterNames: input.nonPovCharacterNames,
              customBannedPhrases: input.customBannedPhrases,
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
            await this.sleepFn(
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
        if (
          finalPatchedWords > baseRange.maxWords &&
          finalPatchedWords > originalWords + 100
        ) {
          fallbackReason = `局部修补累计膨胀导致全章字数超上限（${originalWords} → ${finalPatchedWords} 字，上限 ${baseRange.maxWords} 字）`;
          patchAbortedByAnomaly = true;
        } else {
          const doneMsg = `局部定向修补完成：${originalWords} 字 → ${finalPatchedWords} 字（改动 ${replacements.length} 处，免除整章重吐）。`;
          accruedWarnings.push(doneMsg);
          input.callbacks?.onStyleWarning?.(doneMsg);

          if (
            shouldAutoExpand(input.book.targetChapterWords, input.autoExpandUnderLength) &&
            finalPatchedWords < minChapterWords
          ) {
            const expanded = await this.expandShortProseByChunks({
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

      await this.sleepInterCall(input.interCallDelayMs, input.abortSignal);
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

    const prompt = buildCriticRepairPrompt({
      povMode: input.book.povMode,
      bannedPhrasesList: input.promptVariables.banned_phrases_list,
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
      const expanded = await this.expandShortProseByChunks({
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

  private async writeSegmented(input: SceneWriterInput): Promise<SceneWriterOutput> {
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
      this.throwIfAborted(input.abortSignal);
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
      // Never trim so aggressively that remaining beats + current beat drop below minChapterWords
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
        autoExpand &&
        surplus > Math.round(beat.target_words * 0.15) &&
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

      const writerOverride = this.promptResolver?.resolve('prose_scene_writer');
      const prompt = buildProseWriterPrompt({
        povMode: input.book.povMode,
        bannedPhrasesList: input.promptVariables.banned_phrases_list,
        minWords: beatRange.minWords,
        maxWords: beatRange.maxWords,
        styleFewShotSamples: input.promptVariables.style_few_shot_samples,
        dynamicStyleSamples: beatDynamicStyleSamples,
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
        await this.sleepInterCall(input.interCallDelayMs, input.abortSignal);
      }

      const totalBeats = input.beats.length;
      const hasBeatReset = Boolean(input.callbacks?.onBeatReset);
      let beatProse = '';
      let emittedTextForBeat = false;
      for (let beatAttempt = 0; beatAttempt <= MAX_BEAT_RETRY_ATTEMPTS; beatAttempt += 1) {
        this.throwIfAborted(input.abortSignal);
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
          const part = await this.consumeStream({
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
            await this.sleepFn(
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
          // Only retry mid-stream failures here; pre-chunk retries are already handled by ModelRouter.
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
          await this.sleepFn(
            Math.max(
              normalizeDelayMs(input.interCallDelayMs),
              BEAT_RETRY_BASE_DELAY_MS * (beatAttempt + 1)
            ),
            input.abortSignal
          );
        }
      }

      // In-place beat expansion if under-length and autoExpand is enabled
      if (autoExpand && beatProse.length > 0) {
        let expandAttempt = 0;
        while (
          countProseWords(beatProse) < beatRange.minWords &&
          expandAttempt < MAX_BEAT_EXPAND_ATTEMPTS
        ) {
          expandAttempt += 1;
          await this.sleepInterCall(input.interCallDelayMs, input.abortSignal);
          const currentWords = countProseWords(beatProse);
          input.callbacks?.onStyleWarning?.(
            `节拍 ${beat.beat_index} 当前 ${currentWords} 字，低于目标下限 ${beatRange.minWords} 字，正在执行第 ${expandAttempt} 次原地深耕扩写。`
          );

          const expanded = await this.expandSingleSegment({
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

    // Post-assembly floor guarantee: if total words still fall below minChapterWords,
    // expand the beat segment(s) with the largest shortfall using both boundary anchors.
    if (autoExpand) {
      let totalWords = segments.reduce((acc, s) => acc + countProseWords(s), 0);
      const touchedBeatIndices = new Set<number>();
      let postPass = 0;

      while (
        totalWords < minChapterWords &&
        postPass < MAX_POST_ASSEMBLY_EXPAND_PASSES
      ) {
        this.throwIfAborted(input.abortSignal);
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

        await this.sleepInterCall(input.interCallDelayMs, input.abortSignal);
        input.callbacks?.onStyleWarning?.(
          `全章合稿当前 ${totalWords} 字，低于最低要求 ${minChapterWords} 字，正在针对节拍 ${target.beat.beat_index} 执行补足扩写（第 ${postPass} 轮）。`
        );

        const expanded = await this.expandSingleSegment({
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

  private async expandSingleSegment(params: {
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
      | 'runId'
      | 'abortSignal'
      | 'callbacks'
    >;
    beatIndex?: number;
    emittedKeys?: Set<string>;
  }): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'>> {
    const writerOverride = this.promptResolver?.resolve('prose_scene_writer');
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

    // Skip forwarding text deltas during in-place rewrite so live preview does not concatenate old + new prose.
    const callbacksWithoutTextAppend = makeCallbacksWithoutTextAppend(
      params.input.callbacks
    );

    return this.consumeStream({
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
      emittedKeys: params.emittedKeys,
      callbacks: callbacksWithoutTextAppend
    });
  }

  private async expandShortProseByChunks(params: {
    prose: string;
    minChapterWords: number;
    targetChapterWords: number;
    maxChapterWords: number;
    input: SceneWriterInput | CriticRepairInput;
    beatSummary: string;
  }): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'>> {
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
      this.throwIfAborted(params.input.abortSignal);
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

      await this.sleepInterCall(params.input.interCallDelayMs, params.input.abortSignal);
      params.input.callbacks?.onStyleWarning?.(
        `章节当前 ${currentTotal} 字，低于最低要求 ${params.minChapterWords} 字，正在对第 ${i + 1}/${chunks.length} 段执行原地扩写。`
      );

      const expanded = await this.expandSingleSegment({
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

  private throwIfAborted(abortSignal?: AbortSignal): void {
    if (abortSignal?.aborted) {
      const err = new Error('Pipeline run aborted.');
      err.name = 'AbortError';
      throw err;
    }
  }

  private async sleepInterCall(
    interCallDelayMs: number | undefined,
    abortSignal?: AbortSignal
  ): Promise<void> {
    const delayMs = normalizeDelayMs(interCallDelayMs);
    if (delayMs > 0) {
      await this.sleepFn(delayMs, abortSignal);
      this.throwIfAborted(abortSignal);
    }
  }

  private async consumeStream(params: {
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
    emittedKeys?: Set<string>;
    callbacks?: SceneWriterCallbacks;
    onChunkReceived?: () => void;
  }): Promise<Omit<SceneWriterOutput, 'wordCount' | 'segmented'> & { finishReason?: string }> {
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
}
