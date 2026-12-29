import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, LoreSimilarityMatch } from '@main/domain/ports';
import {
  buildDraftCharaCardV2Object,
  type CharacterStateService
} from '@main/domain/state';
import type {
  NewCharacterDraftOutput,
  StateExtraction
} from '@shared/contracts/pipeline';
import type {
  ArcChunkSummaryRecord,
  ChapterCharacterDelta,
  MemoryChunkRecord
} from '@shared/types/domain';
import {
  normalizeLoreTitleKey,
  normalizeTitleKey,
  parseStringArraySafe,
  type PendingLoreCandidate,
  type PendingLoreUpdate,
  type StateExtractorInput
} from './stateExtractorHelpers';

export function commitExtractionTransaction(params: {
  input: StateExtractorInput;
  stateService: CharacterStateService;
  extraction: StateExtraction;
  charIdSet: Set<string>;
  summaryShort: string;
  wordCount: number;
  pendingArcSummary: { startChapter: number; endChapter: number; summaryText: string } | null;
  pendingVolumeSummary: string | null;
  isVolumeNowComplete: boolean;
  hasChunkBuilder: boolean;
  proseChunks: MemoryChunkRecord[];
  summaryChunks: MemoryChunkRecord[];
  pendingLoreCandidates: PendingLoreCandidate[];
  similarityMatches: Array<LoreSimilarityMatch | null>;
  pendingUpdateByTargetId: Map<string, PendingLoreUpdate>;
  skippedReferences: string[];
}) {
  const { input, stateService, extraction, charIdSet, skippedReferences } = params;

  return input.repo.transaction(() => {
    input.repo.deleteCharacterSnapshotsByChapter(
      input.chapter.chapterIndex,
      input.chapter.id
    );
    input.repo.deleteTimelineEventsByChapter(input.chapter.chapterIndex);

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
      if (!nameKey) continue;
      const existingId = existingCharIdByName.get(nameKey);
      if (existingId) {
        if (draft.temp_id) tempIdToRealId.set(draft.temp_id, existingId);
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
      if (draft.temp_id) tempIdToRealId.set(draft.temp_id, charId);
      newDraftPlans.push({ id: charId, draft });
      createdDraftCharacterCount += 1;
    }

    const resolveCharId = (rawId: string): string | null => {
      if (charIdSet.has(rawId)) return rawId;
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
          ...(prev.inventoryAdd ?? []).filter((item) => !nextRemoveSet.has(item.trim())),
          ...(delta.inventoryAdd ?? [])
        ],
        inventoryRemove: [
          ...(prev.inventoryRemove ?? []).filter((item) => !nextAddSet.has(item.trim())),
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
        if (targetId === charId) return [];
        return [{
          targetCharacterId: targetId,
          attitudeDelta: rel.attitude_delta,
          newLabel: rel.new_label,
          reason: rel.reason
        }];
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
        skippedReferences.push(`忽略未知角色ID "${delta.character_id}" 的状态增量`);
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
        if (targetId === resolvedId) return [];
        return [{
          targetCharacterId: targetId,
          attitudeDelta: rel.attitude_delta,
          newLabel: rel.new_label,
          reason: rel.reason
        }];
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
        if (plantedAtChapterKeys.has(titleKey)) continue;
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
    for (let idx = 0; idx < params.pendingLoreCandidates.length; idx += 1) {
      const candidate = params.pendingLoreCandidates[idx]!;
      const simMatch = params.similarityMatches[idx] ?? null;
      if (reservedLoreTitlesInTx.has(candidate.titleKey)) continue;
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
    for (const upd of params.pendingUpdateByTargetId.values()) {
      const formalTarget = formalLoreByIdInTx.get(upd.targetLoreId);
      if (!formalTarget) continue;
      const mergedContent = upd.contents.join('\n');
      const resolvedKey = `${upd.targetLoreId}::${mergedContent.replace(/\s+/g, '')}`;
      if (sameChapterResolvedUpdateKeys.has(resolvedKey)) continue;
      const reviewNote = upd.reasons.join('；');
      const existingPendingUpdate = sameChapterPendingUpdateByTargetId.get(upd.targetLoreId);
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

    let indexedChunkCount = 0;
    if (params.hasChunkBuilder) {
      input.repo.deleteMemoryChunksBySource('chapter_prose', input.chapter.id);
      for (const chunk of params.proseChunks) {
        input.repo.upsertMemoryChunk(chunk);
        indexedChunkCount += 1;
      }
      input.repo.deleteMemoryChunksBySource('chapter_summary', input.chapter.id);
      for (const chunk of params.summaryChunks) {
        input.repo.upsertMemoryChunk(chunk);
        indexedChunkCount += 1;
      }
    }

    const updatedChapter = input.repo.updateChapter(input.chapter.id, {
      activeVersionId: input.versionId,
      status: 'finalized',
      summaryShort: params.summaryShort,
      wordCount: params.wordCount
    });

    let arcSummaryCreated: ArcChunkSummaryRecord | null = null;
    if (params.pendingArcSummary) {
      const dupe = input.repo
        .listArcChunkSummaries(input.volume.id)
        .some(
          (arc) =>
            arc.startChapter === params.pendingArcSummary!.startChapter &&
            arc.endChapter === params.pendingArcSummary!.endChapter
        );
      if (!dupe) {
        arcSummaryCreated = input.repo.createArcChunkSummary({
          id: randomUUID(),
          volumeId: input.volume.id,
          startChapter: params.pendingArcSummary.startChapter,
          endChapter: params.pendingArcSummary.endChapter,
          summaryText: params.pendingArcSummary.summaryText
        });
      }
    }

    let volumeSummaryCreated = false;
    if (params.isVolumeNowComplete) {
      input.repo.updateVolume(input.volume.id, {
        ...(params.pendingVolumeSummary ? { summaryText: params.pendingVolumeSummary } : {}),
        outlineStatus: 'completed'
      });
      volumeSummaryCreated = Boolean(params.pendingVolumeSummary);
    }

    input.onCommitInTransaction?.({ wordCount: params.wordCount, versionId: input.versionId });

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
}
