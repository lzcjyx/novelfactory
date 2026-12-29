import { randomUUID } from 'node:crypto';
import type {
  BookRepositoryPort,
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
import {
  buildDraftCharaCardV2Object,
  CharacterStateService
} from '@main/domain/state';
import { countProseWords } from '@main/domain/style/styleGuard';
import {
  StateExtractionSchema,
  type NewCharacterDraftOutput,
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
  createdDraftCharacterCount: number;
  plantedForeshadowingCount: number;
  updatedForeshadowingCount: number;
  createdLoreCount: number;
  createdLoreCandidateCount: number;
  createdLoreUpdateCandidateCount?: number;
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

export function normalizeLoreTitleKey(title: string): string {
  return title
    .trim()
    .replace(/[《》「」『』“”"'‘’【】\[\]\s]+/g, '')
    .toLowerCase();
}

function parseStringArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

function formatExistingLoreSummary(
  repo: BookRepositoryPort,
  chapterIndex: number,
  chapterId: string,
  finalProse: string
): string {
  const proseLower = finalProse.toLowerCase();
  const matchesProse = (title: string, keys: readonly string[]): boolean => {
    const cleanTitle = normalizeLoreTitleKey(title);
    if (cleanTitle && proseLower.includes(cleanTitle)) {
      return true;
    }
    return keys.some((k) => {
      const normalized = k.trim().toLowerCase();
      return normalized.length >= 2 && proseLower.includes(normalized);
    });
  };

  const formalEntries = repo.listLoreEntries().map((entry) => {
    const keys = parseStringArraySafe(entry.keysJson);
    return {
      entry,
      keys,
      hit: matchesProse(entry.title, keys)
    };
  });
  formalEntries.sort((a, b) => {
    if (a.hit !== b.hit) return a.hit ? -1 : 1;
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1;
    return b.entry.unlockedChapterIndex - a.entry.unlockedChapterIndex;
  });

  const seenFormalKeys = new Set<string>();
  for (const { entry } of formalEntries) {
    const key = normalizeLoreTitleKey(entry.title);
    if (key) {
      seenFormalKeys.add(key);
    }
  }

  const lines: string[] = [];
  for (const { entry, keys } of formalEntries.slice(0, 60)) {
    const keyHint = keys.length > 0 ? `（关键词：${keys.slice(0, 4).join('/')}）` : '';
    lines.push(`- [正式/${entry.category}] ${entry.title}${keyHint} [id=${entry.id}]`);
  }

  const candidateEntries = repo
    .listLoreCandidates()
    .filter((c) => {
      const sameChapter =
        c.sourceChapterIndex === chapterIndex && c.sourceChapterId === chapterId;
      if (c.status === 'pending') return true;
      if (c.status === 'rejected' && sameChapter) return true;
      if (c.status === 'approved' && (c.kind ?? 'new') === 'new') {
        return !seenFormalKeys.has(normalizeLoreTitleKey(c.title));
      }
      return false;
    })
    .map((candidate) => {
      const keys = parseStringArraySafe(candidate.keysJson);
      return {
        candidate,
        keys,
        hit: matchesProse(candidate.title, keys),
        sameChapter:
          candidate.sourceChapterIndex === chapterIndex &&
          candidate.sourceChapterId === chapterId
      };
    });
  candidateEntries.sort((a, b) => {
    if (a.hit !== b.hit) return a.hit ? -1 : 1;
    return b.candidate.sourceChapterIndex - a.candidate.sourceChapterIndex;
  });

  for (const { candidate, keys, sameChapter } of candidateEntries.slice(0, 40)) {
    const isUpdate = candidate.kind === 'update';
    const tag = isUpdate
      ? candidate.status === 'rejected'
        ? '本章已驳回增补'
        : sameChapter
          ? '本章待审增补'
          : '待审增补'
      : candidate.status === 'rejected'
        ? '本章已驳回'
        : candidate.status === 'approved'
          ? '已批准'
          : sameChapter
            ? '本章待审'
            : '待审';
    const keyHint = keys.length > 0 ? `（关键词：${keys.slice(0, 4).join('/')}）` : '';
    lines.push(`- [${tag}/${candidate.category}] ${candidate.title}${keyHint}`);
  }

  return lines.join('\n');
}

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

    // Normalize and de-duplicate new lore candidates within this batch.
    // Final collision checks against formal lore and reviewed candidates run inside
    // the commit transaction below so concurrent approve/reject actions cannot race.
    const seenBatchLoreKeys = new Set<string>();
    const pendingLoreCandidates: Array<{
      id: string;
      titleKey: string;
      category: LoreCategory;
      title: string;
      keys: string[];
      content: string;
    }> = [];

    for (const candidate of extraction.new_lore_candidates) {
      const key = normalizeLoreTitleKey(candidate.title);
      if (!key || seenBatchLoreKeys.has(key)) {
        continue;
      }
      seenBatchLoreKeys.add(key);
      const trimmedTitle = candidate.title.trim();
      const trimmedKeys = Array.from(
        new Set(
          (candidate.keys.length > 0 ? candidate.keys : [trimmedTitle])
            .map((k) => k.trim())
            .filter(Boolean)
        )
      );
      pendingLoreCandidates.push({
        id: randomUUID(),
        titleKey: key,
        category: candidate.category as LoreCategory,
        title: trimmedTitle,
        keys: trimmedKeys.length > 0 ? trimmedKeys : [trimmedTitle],
        content: candidate.content.trim()
      });
    }

    // Async Mode A embedding cosine similarity check (gracefully returns nulls in Mode B).
    let similarityMatches: Array<LoreSimilarityMatch | null> = pendingLoreCandidates.map(
      () => null
    );
    if (this.options.loreSimilarity && pendingLoreCandidates.length > 0) {
      similarityMatches = await this.options.loreSimilarity.findSimilarFormalLore(
        pendingLoreCandidates.map((c) => ({
          title: c.title,
          content: c.content,
          keys: c.keys
        })),
        {
          abortSignal: input.abortSignal
        }
      );
    }

    // Prepare incremental lore update proposals (validated against formal lore inside TX too).
    const formalLoreMapForPrep = new Map(
      input.repo.listLoreEntries().map((entry) => [entry.id, entry])
    );
    const pendingUpdateByTargetId = new Map<
      string,
      {
        id: string;
        targetLoreId: string;
        category: LoreCategory;
        title: string;
        appendKeys: string[];
        contents: string[];
        reasons: string[];
      }
    >();
    const preSkippedUpdateReasons: string[] = [];

    for (const upd of extraction.update_lore_candidates ?? []) {
      const target = formalLoreMapForPrep.get(upd.target_lore_id);
      if (!target) {
        preSkippedUpdateReasons.push(
          `忽略未知正式词条ID "${upd.target_lore_id}" 的增补提案`
        );
        continue;
      }
      const addition = upd.additional_content.trim();
      if (!addition) {
        continue;
      }
      const normalizedAdd = addition.replace(/\s+/g, '');
      const normalizedExisting = target.content.replace(/\s+/g, '');
      if (normalizedAdd && normalizedExisting.includes(normalizedAdd)) {
        continue;
      }
      const existingKeys = new Set(
        parseStringArraySafe(target.keysJson).map((k) => k.trim().toLowerCase())
      );
      const extraKeys = upd.new_keys
        .map((k) => k.trim())
        .filter((k) => k && !existingKeys.has(k.toLowerCase()));
      const bucket = pendingUpdateByTargetId.get(target.id);
      if (bucket) {
        const seenContent = bucket.contents.some(
          (c) => c.replace(/\s+/g, '') === normalizedAdd
        );
        if (!seenContent) {
          bucket.contents.push(addition);
        }
        for (const k of extraKeys) {
          if (!bucket.appendKeys.some((ek) => ek.toLowerCase() === k.toLowerCase())) {
            bucket.appendKeys.push(k);
          }
        }
        const cleanReason = upd.reason.trim();
        if (cleanReason && !bucket.reasons.includes(cleanReason)) {
          bucket.reasons.push(cleanReason);
        }
      } else {
        pendingUpdateByTargetId.set(target.id, {
          id: randomUUID(),
          targetLoreId: target.id,
          category: target.category,
          title: target.title,
          appendKeys: Array.from(new Set(extraKeys)),
          contents: [addition],
          reasons: upd.reason.trim() ? [upd.reason.trim()] : []
        });
      }
    }

    // Abort guard right before synchronous atomic commit
    if (input.abortSignal?.aborted) {
      const err = new Error('Pipeline run aborted.');
      err.name = 'AbortError';
      throw err;
    }

    // 5. Commit EVERYTHING atomically in ONE SQLite transaction
    const wordCount = countProseWords(input.finalProse);
    const skippedReferences: string[] = [...preSkippedUpdateReasons];

    const committed = input.repo.transaction(() => {
      // Replace chapter-sourced snapshots and timeline events for idempotent re-extraction
      input.repo.deleteCharacterSnapshotsByChapter(
        input.chapter.chapterIndex,
        input.chapter.id
      );
      input.repo.deleteTimelineEventsByChapter(input.chapter.chapterIndex);

      // 5a. Auto-extract newly introduced named characters as draft cards
      const existingCharIdByName = new Map<string, string>();
      const existingCharById = new Map(
        input.repo.listCharacters().map((existingChar) => [existingChar.id, existingChar])
      );
      for (const existingChar of existingCharById.values()) {
        const mainKey = normalizeTitleKey(existingChar.name);
        if (mainKey && !existingCharIdByName.has(mainKey)) {
          existingCharIdByName.set(mainKey, existingChar.id);
        }
        for (const alias of parseStringArraySafe(existingChar.aliasesJson)) {
          const aliasKey = normalizeTitleKey(alias);
          if (aliasKey && !existingCharIdByName.has(aliasKey)) {
            existingCharIdByName.set(aliasKey, existingChar.id);
          }
        }
      }

      const tempIdToRealId = new Map<string, string>();
      const newDraftPlans: Array<{ id: string; draft: NewCharacterDraftOutput }> = [];
      const reappliedSameChapterDraftIds = new Set<string>();
      let createdDraftCharacterCount = 0;

      for (const draft of extraction.new_characters) {
        const trimmedName = draft.name.trim();
        const nameKey = normalizeTitleKey(trimmedName);
        if (!nameKey) {
          continue;
        }
        const existingId = existingCharIdByName.get(nameKey);
        if (existingId) {
          if (draft.temp_id) {
            tempIdToRealId.set(draft.temp_id, existingId);
          }
          // Idempotent re-extraction of the same chapter: re-apply initial state
          // for an unpromoted draft character created in this chapter so its
          // deleted chapter snapshot is restored.
          const existingChar = existingCharById.get(existingId);
          if (
            existingChar?.isDraft &&
            existingChar.sourceChapterIndex === input.chapter.chapterIndex &&
            !reappliedSameChapterDraftIds.has(existingId)
          ) {
            reappliedSameChapterDraftIds.add(existingId);
            newDraftPlans.push({ id: existingId, draft });
          }
          continue;
        }

        const charId = randomUUID();
        const cleanAliases = Array.from(
          new Set(
            draft.aliases
              .map((a) => a.trim())
              .filter((a) => a && normalizeTitleKey(a) !== nameKey)
          )
        );
        const v2Card = buildDraftCharaCardV2Object({
          name: trimmedName,
          aliases: cleanAliases,
          roleTier: draft.role_tier,
          description: draft.description,
          personality: draft.personality,
          speechStyle: draft.speech_style,
          sourceChapterIndex: input.chapter.chapterIndex,
          autoExtracted: true
        });

        input.repo.upsertCharacter({
          id: charId,
          name: trimmedName,
          aliasesJson: JSON.stringify(cleanAliases),
          roleTier: draft.role_tier,
          coreCardV2Json: JSON.stringify(v2Card),
          avatarPng: null,
          arcPlanJson: JSON.stringify({
            extractedFromChapter: input.chapter.chapterIndex,
            extractedFromChapterId: input.chapter.id
          }),
          isActive: true,
          isDraft: true,
          sourceChapterIndex: input.chapter.chapterIndex
        });

        charIdSet.add(charId);
        existingCharIdByName.set(nameKey, charId);
        for (const alias of cleanAliases) {
          const aliasKey = normalizeTitleKey(alias);
          if (aliasKey && !existingCharIdByName.has(aliasKey)) {
            existingCharIdByName.set(aliasKey, charId);
          }
        }
        if (draft.temp_id) {
          tempIdToRealId.set(draft.temp_id, charId);
        }
        newDraftPlans.push({ id: charId, draft });
        createdDraftCharacterCount += 1;
      }

      const resolveCharId = (rawId: string): string | null => {
        if (charIdSet.has(rawId)) {
          return rawId;
        }
        return tempIdToRealId.get(rawId) ?? null;
      };

      const validDeltaByCharId = new Map<string, ChapterCharacterDelta>();
      const deltaOrder: string[] = [];

      const queueDelta = (delta: ChapterCharacterDelta): void => {
        const prev = validDeltaByCharId.get(delta.characterId);
        if (!prev) {
          validDeltaByCharId.set(delta.characterId, delta);
          deltaOrder.push(delta.characterId);
          return;
        }
        const nextRemoveSet = new Set(
          (delta.inventoryRemove ?? []).map((item) => item.trim()).filter(Boolean)
        );
        const nextAddSet = new Set(
          (delta.inventoryAdd ?? []).map((item) => item.trim()).filter(Boolean)
        );
        validDeltaByCharId.set(delta.characterId, {
          characterId: delta.characterId,
          location: delta.location ?? prev.location,
          powerRealm: delta.powerRealm ?? prev.powerRealm,
          physicalMentalStatus:
            delta.physicalMentalStatus ?? prev.physicalMentalStatus,
          isAlive: delta.isAlive ?? prev.isAlive,
          inventoryAdd: [
            ...(prev.inventoryAdd ?? []).filter(
              (item) => !nextRemoveSet.has(item.trim())
            ),
            ...(delta.inventoryAdd ?? [])
          ],
          inventoryRemove: [
            ...(prev.inventoryRemove ?? []).filter(
              (item) => !nextAddSet.has(item.trim())
            ),
            ...(delta.inventoryRemove ?? [])
          ],
          relationshipChanges: [
            ...(prev.relationshipChanges ?? []),
            ...(delta.relationshipChanges ?? [])
          ],
          newlyLearnedSecrets: [
            ...(prev.newlyLearnedSecrets ?? []),
            ...(delta.newlyLearnedSecrets ?? [])
          ]
        });
      };

      for (const { id: charId, draft } of newDraftPlans) {
        const validRels = draft.relationships.flatMap((rel) => {
          const targetId = resolveCharId(rel.target_character_id);
          if (!targetId) {
            skippedReferences.push(
              `忽略新角色 "${draft.name}" 指向未知角色ID "${rel.target_character_id}" 的关系变动`
            );
            return [];
          }
          if (targetId === charId) {
            return [];
          }
          return [
            {
              targetCharacterId: targetId,
              attitudeDelta: rel.attitude_delta,
              newLabel: rel.new_label,
              reason: rel.reason
            }
          ];
        });

        const hasMeaningfulInitialState =
          Boolean(draft.initial_location.trim()) ||
          Boolean(draft.initial_power_realm.trim()) ||
          Boolean(draft.physical_mental_status.trim()) ||
          draft.inventory.length > 0 ||
          draft.known_secrets.length > 0 ||
          validRels.length > 0 ||
          draft.is_alive === false;

        if (hasMeaningfulInitialState) {
          queueDelta({
            characterId: charId,
            location: draft.initial_location.trim() || null,
            powerRealm: draft.initial_power_realm.trim() || null,
            physicalMentalStatus: draft.physical_mental_status.trim() || null,
            isAlive: draft.is_alive,
            inventoryAdd: draft.inventory,
            inventoryRemove: [],
            relationshipChanges: validRels,
            newlyLearnedSecrets: draft.known_secrets
          });
        }
      }

      for (const delta of extraction.character_deltas) {
        const resolvedId = resolveCharId(delta.character_id);
        if (!resolvedId) {
          skippedReferences.push(
            `忽略未知角色ID "${delta.character_id}" 的状态增量`
          );
          continue;
        }
        const validRelChanges = delta.relationship_changes.flatMap((rel) => {
          const targetId = resolveCharId(rel.target_character_id);
          if (!targetId) {
            skippedReferences.push(
              `忽略角色 "${delta.character_id}" 指向未知角色ID "${rel.target_character_id}" 的关系变动`
            );
            return [];
          }
          if (targetId === resolvedId) {
            return [];
          }
          return [
            {
              targetCharacterId: targetId,
              attitudeDelta: rel.attitude_delta,
              newLabel: rel.new_label,
              reason: rel.reason
            }
          ];
        });

        queueDelta({
          characterId: resolvedId,
          location: delta.location,
          powerRealm: delta.power_realm,
          physicalMentalStatus: delta.physical_mental_status,
          isAlive: delta.is_alive,
          inventoryAdd: delta.inventory_add,
          inventoryRemove: delta.inventory_remove,
          relationshipChanges: validRelChanges,
          newlyLearnedSecrets: delta.newly_learned_secrets,
          permanentTraitsAdd: delta.permanent_traits_add ?? [],
          asymmetricBeliefs: (delta.asymmetric_beliefs ?? []).map((b) => ({
            topic: b.topic,
            beliefState: b.belief_state,
            note: b.note
          })),
          uniqueItemTransfers: (delta.unique_item_transfers ?? []).map((t) => ({
            itemName: t.item_name,
            action: t.action,
            description: t.description
          }))
        });

        // Sync unique_items ledger when Extractor detects unique-item transfers
        if (
          input.repo.listUniqueItems &&
          input.repo.upsertUniqueItem &&
          delta.unique_item_transfers &&
          delta.unique_item_transfers.length > 0
        ) {
          const existingItems = input.repo.listUniqueItems();
          for (const transfer of delta.unique_item_transfers) {
            const cleanName = transfer.item_name.trim();
            if (!cleanName) continue;
            const found = existingItems.find((i) => i.name.trim() === cleanName);
            let history: Array<{ chapterIndex: number; holderId: string | null; action: string }> = [];
            if (found?.holderHistoryJson) {
              try {
                const parsed = JSON.parse(found.holderHistoryJson);
                if (Array.isArray(parsed)) history = parsed;
              } catch {
                history = [];
              }
            }
            const nextHolderId =
              transfer.action === 'acquire'
                ? resolvedId
                : transfer.action === 'lose' && found?.currentHolderId === resolvedId
                  ? null
                  : transfer.action === 'transfer'
                    ? null
                    : found?.currentHolderId ?? null;
            history.push({
              chapterIndex: input.chapter.chapterIndex,
              holderId: nextHolderId,
              action: transfer.action
            });
            input.repo.upsertUniqueItem({
              id: found?.id ?? randomUUID(),
              name: cleanName,
              description: transfer.description || found?.description || '',
              isUnique: found?.isUnique ?? true,
              currentHolderId: nextHolderId,
              holderHistoryJson: JSON.stringify(history),
              location: delta.location ?? found?.location ?? '',
              lastChapterIndex: input.chapter.chapterIndex
            });
          }
        }
      }

      const validDeltas = deltaOrder.map((id) => validDeltaByCharId.get(id)!);
      const deltaResult = stateService.applyChapterCharacterDeltas(
        input.repo,
        input.chapter.chapterIndex,
        input.chapter.id,
        validDeltas
      );

      // Timeline event
      const validParticipants = Array.from(
        new Set(
          extraction.timeline_event.participant_character_ids
            .map((id) => resolveCharId(id))
            .filter((id): id is string => id !== null)
        )
      );
      input.repo.createTimelineEvent({
        id: randomUUID(),
        chapterIndex: input.chapter.chapterIndex,
        storyTimeLabel: extraction.timeline_event.story_time_label || '承接前章',
        location: extraction.timeline_event.location || '',
        eventSummary: extraction.timeline_event.event_summary,
        participantsJson: JSON.stringify(validParticipants),
        storyDayOffset: extraction.timeline_event.story_day_offset ?? null,
        timeSlot: extraction.timeline_event.time_slot ?? null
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
          const validRelated = Array.from(
            new Set(
              update.related_character_ids
                .map((id) => resolveCharId(id))
                .filter((id): id is string => id !== null)
            )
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

      // Queue new lore candidates and incremental update proposals into the human review zone
      // (never auto-write formal lorebook). Preserve unreviewed same-chapter pending candidates
      // across re-extraction so LLM variance cannot silently drop them.
      const formalLoreEntriesInTx = input.repo.listLoreEntries();
      const formalLoreByIdInTx = new Map(formalLoreEntriesInTx.map((l) => [l.id, l]));
      const reservedLoreTitlesInTx = new Set(
        formalLoreEntriesInTx.map((l) => normalizeLoreTitleKey(l.title))
      );
      const sameChapterPendingByKey = new Map<
        string,
        ReturnType<BookRepositoryPort['listLoreCandidates']>[number]
      >();
      const sameChapterPendingUpdateByTargetId = new Map<
        string,
        ReturnType<BookRepositoryPort['listLoreCandidates']>[number]
      >();
      const sameChapterResolvedUpdateKeys = new Set<string>();

      for (const existingCandidate of input.repo.listLoreCandidates()) {
        const sameChapter =
          existingCandidate.sourceChapterIndex === input.chapter.chapterIndex &&
          existingCandidate.sourceChapterId === input.chapter.id;
        if (existingCandidate.kind === 'update') {
          if (sameChapter && existingCandidate.targetLoreId) {
            if (existingCandidate.status === 'pending') {
              sameChapterPendingUpdateByTargetId.set(
                existingCandidate.targetLoreId,
                existingCandidate
              );
            } else {
              sameChapterResolvedUpdateKeys.add(
                `${existingCandidate.targetLoreId}::${existingCandidate.content.replace(/\s+/g, '')}`
              );
            }
          }
          continue;
        }
        const normalizedKey = normalizeLoreTitleKey(existingCandidate.title);
        if (
          existingCandidate.status === 'approved' ||
          (existingCandidate.status === 'pending' && !sameChapter) ||
          (existingCandidate.status === 'rejected' && sameChapter)
        ) {
          reservedLoreTitlesInTx.add(normalizedKey);
        } else if (
          existingCandidate.status === 'pending' &&
          sameChapter &&
          normalizedKey &&
          !sameChapterPendingByKey.has(normalizedKey)
        ) {
          sameChapterPendingByKey.set(normalizedKey, existingCandidate);
        }
      }

      let createdLoreCandidateCount = 0;
      for (let idx = 0; idx < pendingLoreCandidates.length; idx += 1) {
        const candidate = pendingLoreCandidates[idx]!;
        const simMatch = similarityMatches[idx] ?? null;
        if (reservedLoreTitlesInTx.has(candidate.titleKey)) {
          continue;
        }
        reservedLoreTitlesInTx.add(candidate.titleKey);
        const existingPending = sameChapterPendingByKey.get(candidate.titleKey);
        const simFields =
          simMatch && formalLoreByIdInTx.has(simMatch.loreId)
            ? {
                similarityScore: simMatch.score,
                similarLoreId: simMatch.loreId,
                similarLoreTitle: simMatch.title,
                similarityModel: simMatch.model
              }
            : {
                similarityScore: null,
                similarLoreId: null,
                similarLoreTitle: null,
                similarityModel: null
              };
        if (existingPending) {
          input.repo.upsertLoreCandidate({
            id: existingPending.id,
            kind: 'new',
            targetLoreId: null,
            appendKeysJson: '[]',
            ...simFields,
            category: candidate.category,
            title: candidate.title,
            keysJson: JSON.stringify(candidate.keys),
            secondaryKeysJson: existingPending.secondaryKeysJson,
            content: candidate.content,
            sourceChapterId: existingPending.sourceChapterId,
            sourceChapterIndex: existingPending.sourceChapterIndex,
            status: 'pending',
            resolvedLoreId: null,
            reviewNote: existingPending.reviewNote
          });
          continue;
        }
        input.repo.upsertLoreCandidate({
          id: candidate.id,
          kind: 'new',
          targetLoreId: null,
          appendKeysJson: '[]',
          ...simFields,
          category: candidate.category,
          title: candidate.title,
          keysJson: JSON.stringify(candidate.keys),
          secondaryKeysJson: '[]',
          content: candidate.content,
          sourceChapterId: input.chapter.id,
          sourceChapterIndex: input.chapter.chapterIndex,
          status: 'pending',
          resolvedLoreId: null,
          reviewNote: ''
        });
        createdLoreCandidateCount += 1;
      }

      let createdLoreUpdateCandidateCount = 0;
      for (const upd of pendingUpdateByTargetId.values()) {
        const formalTarget = formalLoreByIdInTx.get(upd.targetLoreId);
        if (!formalTarget) {
          continue;
        }
        const mergedContent = upd.contents.join('\n');
        const resolvedKey = `${upd.targetLoreId}::${mergedContent.replace(/\s+/g, '')}`;
        if (sameChapterResolvedUpdateKeys.has(resolvedKey)) {
          continue;
        }
        const reviewNote = upd.reasons.join('；');
        const existingPendingUpdate = sameChapterPendingUpdateByTargetId.get(
          upd.targetLoreId
        );
        if (existingPendingUpdate) {
          input.repo.upsertLoreCandidate({
            id: existingPendingUpdate.id,
            kind: 'update',
            targetLoreId: formalTarget.id,
            appendKeysJson: JSON.stringify(upd.appendKeys),
            similarityScore: null,
            similarLoreId: null,
            similarLoreTitle: null,
            similarityModel: null,
            category: formalTarget.category,
            title: formalTarget.title,
            keysJson: formalTarget.keysJson,
            secondaryKeysJson: formalTarget.secondaryKeysJson,
            content: mergedContent,
            sourceChapterId: existingPendingUpdate.sourceChapterId,
            sourceChapterIndex: existingPendingUpdate.sourceChapterIndex,
            status: 'pending',
            resolvedLoreId: null,
            reviewNote: existingPendingUpdate.reviewNote || reviewNote
          });
          continue;
        }
        input.repo.upsertLoreCandidate({
          id: upd.id,
          kind: 'update',
          targetLoreId: formalTarget.id,
          appendKeysJson: JSON.stringify(upd.appendKeys),
          similarityScore: null,
          similarLoreId: null,
          similarLoreTitle: null,
          similarityModel: null,
          category: formalTarget.category,
          title: formalTarget.title,
          keysJson: formalTarget.keysJson,
          secondaryKeysJson: formalTarget.secondaryKeysJson,
          content: mergedContent,
          sourceChapterId: input.chapter.id,
          sourceChapterIndex: input.chapter.chapterIndex,
          status: 'pending',
          resolvedLoreId: null,
          reviewNote
        });
        createdLoreCandidateCount += 1;
        createdLoreUpdateCandidateCount += 1;
      }

      // Memory chunks for chapter prose & summary
      let indexedChunkCount = 0;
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
        createdDraftCharacterCount,
        plantedForeshadowingCount,
        updatedForeshadowingCount,
        createdLoreCount: 0,
        createdLoreCandidateCount,
        createdLoreUpdateCandidateCount,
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
