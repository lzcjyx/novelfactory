import type {
  LlmClientPort,
  LoreSimilarityMatch,
  LoreSimilarityPort,
  MemoryChunkBuilderPort,
  PromptTemplateResolverPort
} from '@main/domain/ports';
import {
  buildHierarchicalSummarizerPrompt,
  buildStateExtractorPrompt
} from '@main/domain/prompts';
import { CharacterStateService } from '@main/domain/state';
import { itemsBeforeChapter, visibleInventory } from '@main/domain/state/itemTimeline';
import { countProseWords } from '@main/domain/style/styleGuard';
import { StateExtractionSchema } from '@shared/contracts/pipeline';
import type { ChapterRecord, MemoryChunkRecord } from '@shared/types/domain';
import { abortableSleep, normalizeDelayMs, type SleepFn } from './abortableSleep';
import { commitExtractionTransaction } from './stateExtractorCommit';
import {
  addUsage,
  formatExistingLoreSummary,
  normalizeLoreTitleKey,
  preparePendingLoreCandidates,
  preparePendingLoreUpdates,
  type StateExtractorInput,
  type StateExtractorOutput
} from './stateExtractorHelpers';

export { normalizeLoreTitleKey, type StateExtractorInput, type StateExtractorOutput };

export class StateExtractor {
  private readonly sleepFn: SleepFn;

  constructor(
    private readonly llm: LlmClientPort,
    private readonly options: {
      characterStateService?: CharacterStateService;
      chunkBuilder?: MemoryChunkBuilderPort | null;
      loreSimilarity?: LoreSimilarityPort | null;
      promptResolver?: PromptTemplateResolverPort | null;
      sleep?: SleepFn;
    } = {}
  ) {
    this.sleepFn = options.sleep ?? abortableSleep;
  }

  async extractAndCommit(input: StateExtractorInput): Promise<StateExtractorOutput> {
    const stateService =
      this.options.characterStateService ?? new CharacterStateService();
    const arcChunkSize = Math.max(2, input.arcChunkSize ?? 10);

    const characters = input.repo.listCharacters();
    const charIdSet = new Set(characters.map((c) => c.id));
    const charNameById = new Map(characters.map((c) => [c.id, c.name]));

    const openForeshadowing = input.repo
      .listForeshadowing()
      .filter((f) => f.plantedChapterIndex < input.chapter.chapterIndex &&
        (f.status === 'open' || f.status === 'hinted'));

    const preSnapshots = stateService.getAllCharacterStatesBeforeChapter(
      input.repo,
      input.chapter.chapterIndex
    );

    const charMapText = characters
      .map((c) => `- ${c.id}: ${c.name} [${c.roleTier}]`)
      .join('\n');
    const foreshadowMapText = openForeshadowing
      .map((f) => `- ${f.id}: 《${f.title}》(${f.status}, 第${f.plantedChapterIndex}章)`)
      .join('\n');
    const priorItems = itemsBeforeChapter(input.repo.listUniqueItems?.() ?? [], input.chapter.chapterIndex);
    const snapshotLines = Array.from(preSnapshots.values())
      .map((snap) => {
        const name = charNameById.get(snap.characterId) ?? snap.characterId;
        const beliefs = (snap.asymmetricBeliefs ?? []).map((b) => `${b.beliefState}「${b.topic}」${b.note}`).join('；');
        const inventory = visibleInventory(snap, priorItems);
        return `- ${name}(${snap.characterId}): 地点=${snap.location || '未知'}, 境界=${snap.powerRealm || '未知'}, 状态=${snap.physicalMentalStatus || '正常'}, 存活=${snap.isAlive ? '是' : '否'}, 物品=[${inventory.join('、')}], 已知秘密=[${snap.knownSecrets.join('；')}]${beliefs ? `，认知=[${beliefs}]` : ''}`;
      });
    for (const item of priorItems) {
      if (!input.finalProse.includes(item.name)) continue;
      snapshotLines.push(`- 唯一道具「${item.name}」：持有人ID=${item.currentHolderId ?? '无'}，位置=${item.location || '未知'}`);
    }
    const snapshotSummaryText = snapshotLines.join('\n');

    const existingLoreSummary = formatExistingLoreSummary(
      input.repo,
      input.chapter.chapterIndex,
      input.chapter.id,
      input.finalProse
    );

    const extractOverride = this.options.promptResolver?.resolve(
      'post_chapter_state_extractor'
    );
    const extractPrompt = buildStateExtractorPrompt({
      chapterIndex: input.chapter.chapterIndex,
      characterIdNameMap: charMapText,
      openForeshadowingIdMap: foreshadowMapText,
      preChapterSnapshotsSummary: snapshotSummaryText,
      existingLoreSummary,
      finalChapterProse: input.finalProse,
      ...(extractOverride
        ? {
            systemTemplateOverride: extractOverride.systemTemplate,
            userTemplateOverride: extractOverride.userTemplate
          }
        : {})
    });

    // 1. Async LLM extraction (strictly BEFORE synchronous SQLite TX)
    const extractRes = await this.llm.generateStructuredJsonForRole('extractor', {
      systemPrompt: extractPrompt.systemPrompt,
      userPrompt: extractPrompt.userPrompt,
      schema: StateExtractionSchema,
      schemaName: 'post_chapter_state_extraction',
      schemaDescription:
        'Incremental character deltas, timeline event, foreshadowing updates, and chapter summary.',
      abortSignal: input.abortSignal,
      metadata: {
        bookId: input.book.id,
        chapterId: input.chapter.id,
        pipelineRunId: input.runId,
        agentRole: 'extractor'
      }
    });

    let totalCostUsd = extractRes.costUsd;
    let totalUsage = extractRes.usage;
    input.onCostAccrued?.(extractRes.costUsd);

    const extraction = extractRes.data;
    const summaryShort = extraction.chapter_summary_short.trim();

    // 2. Optional 10-chapter arc chunk summary
    const volumeChapters = input.repo.listChaptersByVolume(input.volume.id);
    const existingArcSummaries = input.repo.listArcChunkSummaries(input.volume.id);
    const coveredByArc = new Set<number>();
    for (const arc of existingArcSummaries) {
      for (let ch = arc.startChapter; ch <= arc.endChapter; ch += 1) {
        coveredByArc.add(ch);
      }
    }

    const uncoveredFinalized = volumeChapters
      .filter(
        (ch) =>
          ch.chapterIndex <= input.chapter.chapterIndex &&
          (ch.id === input.chapter.id || ch.status === 'finalized') &&
          !coveredByArc.has(ch.chapterIndex)
      )
      .sort((a, b) => a.chapterIndex - b.chapterIndex);

    let contiguousBlock: ChapterRecord[] | null = null;
    let currentRun: ChapterRecord[] = [];
    for (const ch of uncoveredFinalized) {
      if (
        currentRun.length === 0 ||
        ch.chapterIndex === currentRun[currentRun.length - 1]!.chapterIndex + 1
      ) {
        currentRun.push(ch);
      } else {
        currentRun = [ch];
      }
      if (currentRun.length >= arcChunkSize) {
        contiguousBlock = currentRun.slice(0, arcChunkSize);
        break;
      }
    }

    let pendingArcSummary: {
      startChapter: number;
      endChapter: number;
      summaryText: string;
    } | null = null;

    if (contiguousBlock) {
      const startChapter = contiguousBlock[0]!.chapterIndex;
      const endChapter = contiguousBlock[contiguousBlock.length - 1]!.chapterIndex;
      const alreadyExists = existingArcSummaries.some(
        (arc) => arc.startChapter === startChapter && arc.endChapter === endChapter
      );
      if (!alreadyExists) {
        const delayMs = normalizeDelayMs(input.interCallDelayMs);
        if (delayMs > 0) {
          await this.sleepFn(delayMs, input.abortSignal);
          if (input.abortSignal?.aborted) {
            const err = new Error('Pipeline run aborted.');
            err.name = 'AbortError';
            throw err;
          }
        }
        const summariesBlock = contiguousBlock
          .map((ch) => {
            const text = ch.id === input.chapter.id ? summaryShort : ch.summaryShort.trim();
            return `第${ch.chapterIndex}章《${ch.title}》：${text || '（无摘要）'}`;
          })
          .join('\n');
        const arcPrompt = buildHierarchicalSummarizerPrompt({
          mode: 'arc_chunk',
          startChapter,
          endChapter,
          chapterSummariesBlock: summariesBlock
        });
        const arcRes = await this.llm.generateTextForRole('extractor', {
          systemPrompt: arcPrompt.systemPrompt,
          userPrompt: arcPrompt.userPrompt,
          abortSignal: input.abortSignal,
          metadata: {
            bookId: input.book.id,
            chapterId: input.chapter.id,
            pipelineRunId: input.runId,
            agentRole: 'extractor'
          }
        });
        totalCostUsd += arcRes.costUsd;
        totalUsage = addUsage(totalUsage, arcRes.usage);
        input.onCostAccrued?.(arcRes.costUsd);
        if (arcRes.text.trim()) {
          pendingArcSummary = { startChapter, endChapter, summaryText: arcRes.text.trim() };
        }
      }
    }

    // 3. Optional volume summary
    const isVolumeNowComplete =
      (input.enableVolumeSummary ?? true) &&
      volumeChapters.length > 0 &&
      volumeChapters.every((ch) => ch.id === input.chapter.id || ch.status === 'finalized');

    let pendingVolumeSummary: string | null = null;
    if (isVolumeNowComplete) {
      const sortedVolumeChapters = [...volumeChapters].sort(
        (a, b) => a.chapterIndex - b.chapterIndex
      );
      const allArcs = [
        ...existingArcSummaries.map((arc) => ({
          startChapter: arc.startChapter,
          endChapter: arc.endChapter,
          summaryText: arc.summaryText
        })),
        ...(pendingArcSummary ? [pendingArcSummary] : [])
      ].sort((a, b) => a.startChapter - b.startChapter);

      const coveredForVolume = new Set<number>();
      for (const arc of allArcs) {
        for (let ch = arc.startChapter; ch <= arc.endChapter; ch += 1) {
          coveredForVolume.add(ch);
        }
      }

      const volumeParts: string[] = [];
      for (const arc of allArcs) {
        volumeParts.push(`【第${arc.startChapter}-${arc.endChapter}章阶段摘要】\n${arc.summaryText}`);
      }
      for (const ch of sortedVolumeChapters) {
        if (coveredForVolume.has(ch.chapterIndex)) continue;
        const text = ch.id === input.chapter.id ? summaryShort : ch.summaryShort.trim();
        volumeParts.push(`第${ch.chapterIndex}章《${ch.title}》：${text || '（无摘要）'}`);
      }

      const delayMs = normalizeDelayMs(input.interCallDelayMs);
      if (delayMs > 0) {
        await this.sleepFn(delayMs, input.abortSignal);
        if (input.abortSignal?.aborted) {
          const err = new Error('Pipeline run aborted.');
          err.name = 'AbortError';
          throw err;
        }
      }
      const volPrompt = buildHierarchicalSummarizerPrompt({
        mode: 'volume',
        volumeIndex: input.volume.volumeIndex,
        volumeTitle: input.volume.title,
        startChapter: sortedVolumeChapters[0]!.chapterIndex,
        endChapter: sortedVolumeChapters[sortedVolumeChapters.length - 1]!.chapterIndex,
        chapterSummariesBlock: volumeParts.join('\n\n')
      });
      const volRes = await this.llm.generateTextForRole('extractor', {
        systemPrompt: volPrompt.systemPrompt,
        userPrompt: volPrompt.userPrompt,
        abortSignal: input.abortSignal,
        metadata: {
          bookId: input.book.id,
          chapterId: input.chapter.id,
          pipelineRunId: input.runId,
          agentRole: 'extractor'
        }
      });
      totalCostUsd += volRes.costUsd;
      totalUsage = addUsage(totalUsage, volRes.usage);
      input.onCostAccrued?.(volRes.costUsd);
      if (volRes.text.trim()) pendingVolumeSummary = volRes.text.trim();
    }

    // 4. Prepare retrieval chunks asynchronously (embeddings before TX)
    const entityTerms = [
      ...characters
        .filter((c) => c.isActive)
        .flatMap((c) => {
          try {
            const parsed = JSON.parse(c.aliasesJson);
            return Array.isArray(parsed)
              ? [c.name, ...parsed.filter((a): a is string => typeof a === 'string')]
              : [c.name];
          } catch {
            return [c.name];
          }
        }),
      ...extraction.new_characters.flatMap((c) => [c.name.trim(), ...c.aliases.map((a) => a.trim())])
    ].filter(Boolean);

    let proseChunks: MemoryChunkRecord[] = [];
    let summaryChunks: MemoryChunkRecord[] = [];
    if (this.options.chunkBuilder) {
      proseChunks = await this.options.chunkBuilder.prepareTextChunks({
        sourceType: 'chapter_prose',
        sourceId: input.chapter.id,
        chapterIndex: input.chapter.chapterIndex,
        text: input.finalProse,
        extraTerms: entityTerms,
        bestEffortEmbedding: true,
        abortSignal: input.abortSignal
      });
      summaryChunks = await this.options.chunkBuilder.prepareTextChunks({
        sourceType: 'chapter_summary',
        sourceId: input.chapter.id,
        chapterIndex: input.chapter.chapterIndex,
        text: summaryShort,
        extraTerms: entityTerms,
        bestEffortEmbedding: true,
        abortSignal: input.abortSignal
      });
    }

    const pendingLoreCandidates = preparePendingLoreCandidates(extraction);
    let similarityMatches: Array<LoreSimilarityMatch | null> = pendingLoreCandidates.map(() => null);
    if (this.options.loreSimilarity && pendingLoreCandidates.length > 0) {
      similarityMatches = await this.options.loreSimilarity.findSimilarFormalLore(
        pendingLoreCandidates.map((c) => ({ title: c.title, content: c.content, keys: c.keys })),
        { abortSignal: input.abortSignal }
      );
    }

    const { pendingUpdateByTargetId, preSkippedUpdateReasons } =
      preparePendingLoreUpdates(input.repo, extraction);

    if (input.abortSignal?.aborted) {
      const err = new Error('Pipeline run aborted.');
      err.name = 'AbortError';
      throw err;
    }

    const skippedReferences: string[] = [...preSkippedUpdateReasons];
    const committed = commitExtractionTransaction({
      input,
      stateService,
      extraction,
      charIdSet,
      summaryShort,
      wordCount: countProseWords(input.finalProse),
      pendingArcSummary,
      pendingVolumeSummary,
      isVolumeNowComplete,
      hasChunkBuilder: Boolean(this.options.chunkBuilder),
      proseChunks,
      summaryChunks,
      pendingLoreCandidates,
      similarityMatches,
      pendingUpdateByTargetId,
      skippedReferences
    });

    return {
      extraction,
      ...committed,
      skippedReferences,
      costUsd: totalCostUsd,
      usage: totalUsage
    };
  }
}
