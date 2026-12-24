import { randomUUID } from 'node:crypto';
import type {
  BookRepositoryPort,
  LlmClientPort,
  MemoryChunkBuilderPort
} from '@main/domain/ports';
import {
  buildHierarchicalSummarizerPrompt,
  buildStateExtractorPrompt
} from '@main/domain/prompts';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { countProseWords } from '@main/domain/style/styleGuard';
import {
  StateExtractionSchema,
  type StateExtraction
} from '@shared/contracts/pipeline';
import type {
  ArcChunkSummaryRecord,
  BookRecord,
  ChapterCharacterDelta,
  ChapterRecord,
  LoreCategory,
  MemoryChunkRecord,
  TokenUsage,
  VolumeRecord
} from '@shared/types/domain';
import { abortableSleep, normalizeDelayMs, type SleepFn } from './abortableSleep';

export interface StateExtractorInput {
  repo: BookRepositoryPort;
  book: BookRecord;
  volume: VolumeRecord;
  chapter: ChapterRecord;
  versionId: string;
  finalProse: string;
  runId?: string;
  abortSignal?: AbortSignal;
  arcChunkSize?: number;
  enableVolumeSummary?: boolean;
  interCallDelayMs?: number;
  onCostAccrued?: (costUsd: number) => void;
  onCommitInTransaction?: (committed: { wordCount: number; versionId: string }) => void;
}

export interface StateExtractorOutput {
  extraction: StateExtraction;
  chapter: ChapterRecord;
  updatedSnapshotCount: number;
  plantedForeshadowingCount: number;
  updatedForeshadowingCount: number;
  createdLoreCount: number;
  indexedChunkCount: number;
  arcSummaryCreated: ArcChunkSummaryRecord | null;
  volumeSummaryCreated: boolean;
  skippedReferences: string[];
  costUsd: number;
  usage: TokenUsage;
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

function normalizeTitleKey(title: string): string {
  return title.trim().toLowerCase();
}

export class StateExtractor {
  private readonly sleepFn: SleepFn;

  constructor(
    private readonly llm: LlmClientPort,
    private readonly options: {
      characterStateService?: CharacterStateService;
      chunkBuilder?: MemoryChunkBuilderPort | null;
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

    const allForeshadowing = input.repo.listForeshadowing();
    const openForeshadowing = allForeshadowing.filter(
      (f) => f.status === 'open' || f.status === 'hinted'
    );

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

    const snapshotSummaryText = Array.from(preSnapshots.values())
      .map((snap) => {
        const name = charNameById.get(snap.characterId) ?? snap.characterId;
        return `- ${name}(${snap.characterId}): 地点=${snap.location || '未知'}, 境界=${snap.powerRealm || '未知'}, 状态=${snap.physicalMentalStatus || '正常'}, 存活=${snap.isAlive ? '是' : '否'}, 物品=[${snap.inventory.join('、')}], 已知秘密=[${snap.knownSecrets.join('；')}]`;
      })
      .join('\n');

    const extractPrompt = buildStateExtractorPrompt({
      chapterIndex: input.chapter.chapterIndex,
      characterIdNameMap: charMapText,
      openForeshadowingIdMap: foreshadowMapText,
      preChapterSnapshotsSummary: snapshotSummaryText,
      finalChapterProse: input.finalProse
    });

    // 1. Async LLM extraction (strictly BEFORE opening synchronous SQLite transaction)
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

    // 2. Check if 10-chapter arc chunk summary should be generated (async LLM before TX)
    const volumeChapters = input.repo.listChaptersByVolume(input.volume.id);
    const existingArcSummaries = input.repo.listArcChunkSummaries(input.volume.id);
    const coveredByArc = new Set<number>();
    for (const arc of existingArcSummaries) {
      for (let ch = arc.startChapter; ch <= arc.endChapter; ch += 1) {
        coveredByArc.add(ch);
      }
    }

    const finalizedWithCurrent = volumeChapters
      .filter(
        (ch) =>
          ch.chapterIndex <= input.chapter.chapterIndex &&
          (ch.id === input.chapter.id || ch.status === 'finalized')
      )
      .sort((a, b) => a.chapterIndex - b.chapterIndex);

    const uncoveredFinalized = finalizedWithCurrent.filter(
      (ch) => !coveredByArc.has(ch.chapterIndex)
    );

    let pendingArcSummary: {
      startChapter: number;
      endChapter: number;
      summaryText: string;
    } | null = null;

    // Require a contiguous run of `arcChunkSize` finalized chapters so unfinalized
    // gaps are never falsely marked as covered by an arc summary range.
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

    if (contiguousBlock) {
      const block = contiguousBlock;
      const startChapter = block[0]!.chapterIndex;
      const endChapter = block[block.length - 1]!.chapterIndex;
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
        const summariesBlock = block
          .map((ch) => {
            const text =
              ch.id === input.chapter.id ? summaryShort : ch.summaryShort.trim();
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
          pendingArcSummary = {
            startChapter,
            endChapter,
            summaryText: arcRes.text.trim()
          };
        }
      }
    }

    // 3. Check if volume summary should be generated (async LLM before TX)
    const isVolumeNowComplete =
      (input.enableVolumeSummary ?? true) &&
      volumeChapters.length > 0 &&
      volumeChapters.every(
        (ch) => ch.id === input.chapter.id || ch.status === 'finalized'
      );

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
        volumeParts.push(
          `【第${arc.startChapter}-${arc.endChapter}章阶段摘要】\n${arc.summaryText}`
        );
      }
      for (const ch of sortedVolumeChapters) {
        if (coveredForVolume.has(ch.chapterIndex)) {
          continue;
        }
        const text =
          ch.id === input.chapter.id ? summaryShort : ch.summaryShort.trim();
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

      if (volRes.text.trim()) {
        pendingVolumeSummary = volRes.text.trim();
      }
    }

    // 4. Prepare retrieval chunks asynchronously (embeddings run before TX)
    const entityTerms = characters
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
      });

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

    // Pre-filter new lore candidates and prepare optional lore chunks before TX
    const existingLoreTitles = new Set(
      input.repo.listLoreEntries().map((l) => normalizeTitleKey(l.title))
    );
    const pendingLoreItems: Array<{
      id: string;
      category: LoreCategory;
      title: string;
      keys: string[];
      content: string;
      chunks: MemoryChunkRecord[];
    }> = [];

    for (const candidate of extraction.new_lore_candidates) {
      const key = normalizeTitleKey(candidate.title);
      if (!key || existingLoreTitles.has(key)) {
        continue;
      }
      existingLoreTitles.add(key);
      const loreId = randomUUID();
      const chunks = this.options.chunkBuilder
        ? await this.options.chunkBuilder.prepareTextChunks({
            sourceType: 'lore',
            sourceId: loreId,
            chapterIndex: input.chapter.chapterIndex,
            text: `${candidate.title}\n${candidate.content}`,
            extraTerms: candidate.keys,
            bestEffortEmbedding: true,
            abortSignal: input.abortSignal
          })
        : [];
      pendingLoreItems.push({
        id: loreId,
        category: candidate.category as LoreCategory,
        title: candidate.title.trim(),
        keys: candidate.keys.length > 0 ? candidate.keys : [candidate.title.trim()],
        content: candidate.content.trim(),
        chunks
      });
    }

    // Abort guard right before synchronous atomic commit
    if (input.abortSignal?.aborted) {
      const err = new Error('Pipeline run aborted.');
      err.name = 'AbortError';
      throw err;
    }

    // 5. Commit EVERYTHING atomically in ONE SQLite transaction
    const wordCount = countProseWords(input.finalProse);
    const skippedReferences: string[] = [];

    const committed = input.repo.transaction(() => {
      // Replace chapter-sourced snapshots and timeline events for idempotent re-extraction
      input.repo.deleteCharacterSnapshotsByChapter(
        input.chapter.chapterIndex,
        input.chapter.id
      );
      input.repo.deleteTimelineEventsByChapter(input.chapter.chapterIndex);

      const validDeltas: ChapterCharacterDelta[] = [];
      for (const delta of extraction.character_deltas) {
        if (!charIdSet.has(delta.character_id)) {
          skippedReferences.push(
            `忽略未知角色ID "${delta.character_id}" 的状态增量`
          );
          continue;
        }
        const validRelChanges = delta.relationship_changes.filter((rel) => {
          if (!charIdSet.has(rel.target_character_id)) {
            skippedReferences.push(
              `忽略角色 "${delta.character_id}" 指向未知角色ID "${rel.target_character_id}" 的关系变动`
            );
            return false;
          }
          return true;
        });

        validDeltas.push({
          characterId: delta.character_id,
          location: delta.location,
          powerRealm: delta.power_realm,
          physicalMentalStatus: delta.physical_mental_status,
          isAlive: delta.is_alive,
          inventoryAdd: delta.inventory_add,
          inventoryRemove: delta.inventory_remove,
          relationshipChanges: validRelChanges.map((rel) => ({
            targetCharacterId: rel.target_character_id,
            attitudeDelta: rel.attitude_delta,
            newLabel: rel.new_label,
            reason: rel.reason
          })),
          newlyLearnedSecrets: delta.newly_learned_secrets
        });
      }

      const deltaResult = stateService.applyChapterCharacterDeltas(
        input.repo,
        input.chapter.chapterIndex,
        input.chapter.id,
        validDeltas
      );

      // Timeline event
      const validParticipants =
        extraction.timeline_event.participant_character_ids.filter((id) =>
          charIdSet.has(id)
        );
      input.repo.createTimelineEvent({
        id: randomUUID(),
        chapterIndex: input.chapter.chapterIndex,
        storyTimeLabel: extraction.timeline_event.story_time_label || '承接前章',
        location: extraction.timeline_event.location || '',
        eventSummary: extraction.timeline_event.event_summary,
        participantsJson: JSON.stringify(validParticipants)
      });

      // Foreshadowing updates
      const currentForeshadowing = input.repo.listForeshadowing();
      const foreshadowById = new Map(currentForeshadowing.map((f) => [f.id, f]));
      const plantedAtChapterKeys = new Set(
        currentForeshadowing
          .filter((f) => f.plantedChapterIndex === input.chapter.chapterIndex)
          .map((f) => normalizeTitleKey(f.title))
      );

      let plantedForeshadowingCount = 0;
      let updatedForeshadowingCount = 0;

      for (const update of extraction.foreshadowing_updates) {
        if (update.action === 'plant') {
          const titleKey = normalizeTitleKey(update.title);
          if (plantedAtChapterKeys.has(titleKey)) {
            continue;
          }
          plantedAtChapterKeys.add(titleKey);
          const validRelated = update.related_character_ids.filter((id) =>
            charIdSet.has(id)
          );
          input.repo.upsertForeshadowing({
            id: randomUUID(),
            title: update.title.trim(),
            description: update.description.trim(),
            importance: update.importance,
            plantedChapterIndex: input.chapter.chapterIndex,
            targetResolveVolume: update.target_resolve_volume ?? null,
            resolvedChapterIndex: null,
            status: 'open',
            relatedCharacterIdsJson: JSON.stringify(validRelated),
            lastReferencedChapter: input.chapter.chapterIndex
          });
          plantedForeshadowingCount += 1;
          continue;
        }

        const existing = foreshadowById.get(update.foreshadowing_id);
        if (!existing) {
          skippedReferences.push(
            `忽略未知伏笔ID "${update.foreshadowing_id}" 的 ${update.action} 更新`
          );
          continue;
        }

        const nextLastRef = Math.max(
          existing.lastReferencedChapter,
          input.chapter.chapterIndex
        );
        if (update.action === 'hint') {
          input.repo.upsertForeshadowing({
            ...existing,
            status: existing.status === 'resolved' ? 'resolved' : 'hinted',
            lastReferencedChapter: nextLastRef
          });
          updatedForeshadowingCount += 1;
        } else if (update.action === 'resolve') {
          input.repo.upsertForeshadowing({
            ...existing,
            status: 'resolved',
            resolvedChapterIndex: input.chapter.chapterIndex,
            lastReferencedChapter: nextLastRef
          });
          updatedForeshadowingCount += 1;
        }
      }

      // New lore entries
      let createdLoreCount = 0;
      let indexedChunkCount = 0;
      for (const lore of pendingLoreItems) {
        input.repo.upsertLoreEntry({
          id: lore.id,
          category: lore.category,
          title: lore.title,
          keysJson: JSON.stringify(lore.keys),
          secondaryKeysJson: '[]',
          content: lore.content,
          constant: false,
          selective: true,
          insertionOrder: 100,
          tokenEstimate: estimateTokenCount(lore.content),
          unlockedChapterIndex: input.chapter.chapterIndex,
          enabled: true
        });
        createdLoreCount += 1;
        if (lore.chunks.length > 0) {
          input.repo.deleteMemoryChunksBySource('lore', lore.id);
          for (const chunk of lore.chunks) {
            input.repo.upsertMemoryChunk(chunk);
            indexedChunkCount += 1;
          }
        }
      }

      // Memory chunks for chapter prose & summary
      if (this.options.chunkBuilder) {
        input.repo.deleteMemoryChunksBySource('chapter_prose', input.chapter.id);
        for (const chunk of proseChunks) {
          input.repo.upsertMemoryChunk(chunk);
          indexedChunkCount += 1;
        }
        input.repo.deleteMemoryChunksBySource('chapter_summary', input.chapter.id);
        for (const chunk of summaryChunks) {
          input.repo.upsertMemoryChunk(chunk);
          indexedChunkCount += 1;
        }
      }

      // Chapter finalized update
      const updatedChapter = input.repo.updateChapter(input.chapter.id, {
        activeVersionId: input.versionId,
        status: 'finalized',
        summaryShort,
        wordCount
      });

      // Optional 10-chapter arc summary
      let arcSummaryCreated: ArcChunkSummaryRecord | null = null;
      if (pendingArcSummary) {
        const dupe = input.repo
          .listArcChunkSummaries(input.volume.id)
          .some(
            (arc) =>
              arc.startChapter === pendingArcSummary.startChapter &&
              arc.endChapter === pendingArcSummary.endChapter
          );
        if (!dupe) {
          arcSummaryCreated = input.repo.createArcChunkSummary({
            id: randomUUID(),
            volumeId: input.volume.id,
            startChapter: pendingArcSummary.startChapter,
            endChapter: pendingArcSummary.endChapter,
            summaryText: pendingArcSummary.summaryText
          });
        }
      }

      // Optional volume summary
      let volumeSummaryCreated = false;
      if (isVolumeNowComplete) {
        input.repo.updateVolume(input.volume.id, {
          ...(pendingVolumeSummary ? { summaryText: pendingVolumeSummary } : {}),
          outlineStatus: 'completed'
        });
        volumeSummaryCreated = Boolean(pendingVolumeSummary);
      }

      // Atomic pipeline checkpoint advance hook
      input.onCommitInTransaction?.({ wordCount, versionId: input.versionId });

      return {
        chapter: updatedChapter,
        updatedSnapshotCount: deltaResult.updatedSnapshots.length,
        plantedForeshadowingCount,
        updatedForeshadowingCount,
        createdLoreCount,
        indexedChunkCount,
        arcSummaryCreated,
        volumeSummaryCreated
      };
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
