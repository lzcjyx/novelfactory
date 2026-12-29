import type { ClockPort } from '@main/domain/ports';
import type {
  ArcChunkSummaryRecord,
  ForeshadowingImportance,
  ForeshadowingRecord,
  ForeshadowingStatus,
  LoreCandidateKind,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreEntryRecord,
  ReplanProposalRecord,
  ReplanProposalStatus,
  TimelineEventRecord
} from '@shared/types/domain';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';
import {
  mapLoreCandidateRow,
  mapLoreRow,
  mapReplanProposalRow,
  type ArcChunkSummaryRow,
  type ForeshadowingRow,
  type LoreCandidateRow,
  type LoreRow,
  type ReplanProposalRow,
  type TimelineRow
} from './bookRowMappers';

export class BookLoreAndPlanRepo {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort
  ) {}

  private transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
  }

  upsertLoreEntry(entry: LoreEntryRecord): LoreEntryRecord {
    const ownerCharacterId = entry.ownerCharacterId ?? null;
    const v2MetaJson = entry.v2MetaJson ?? '{}';
    this.db
      .prepare<
        [
          string,
          string,
          string,
          string,
          string,
          string,
          number,
          number,
          number,
          number,
          number,
          number,
          string | null,
          string
        ]
      >(
        `INSERT INTO lore_entries (
          id, category, title, keys_json, secondary_keys_json, content,
          constant, selective, insertion_order, token_estimate, unlocked_chapter_index, enabled,
          owner_character_id, v2_meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          category = excluded.category,
          title = excluded.title,
          keys_json = excluded.keys_json,
          secondary_keys_json = excluded.secondary_keys_json,
          content = excluded.content,
          constant = excluded.constant,
          selective = excluded.selective,
          insertion_order = excluded.insertion_order,
          token_estimate = excluded.token_estimate,
          unlocked_chapter_index = excluded.unlocked_chapter_index,
          enabled = excluded.enabled,
          owner_character_id = excluded.owner_character_id,
          v2_meta_json = excluded.v2_meta_json`
      )
      .run(
        entry.id,
        entry.category,
        entry.title,
        entry.keysJson,
        entry.secondaryKeysJson,
        entry.content,
        entry.constant ? 1 : 0,
        entry.selective ? 1 : 0,
        entry.insertionOrder,
        entry.tokenEstimate,
        entry.unlockedChapterIndex,
        entry.enabled ? 1 : 0,
        ownerCharacterId,
        v2MetaJson
      );
    return {
      ...entry,
      ownerCharacterId,
      v2MetaJson
    };
  }

  listLoreEntries(): LoreEntryRecord[] {
    const rows = this.db
      .prepare<[], LoreRow>(
        'SELECT * FROM lore_entries ORDER BY insertion_order ASC, title ASC'
      )
      .all();
    return rows.map((row) => mapLoreRow(row));
  }

  listLoreEntriesByCharacter(characterId: string): LoreEntryRecord[] {
    const rows = this.db
      .prepare<[string], LoreRow>(
        'SELECT * FROM lore_entries WHERE owner_character_id = ? ORDER BY insertion_order ASC, title ASC'
      )
      .all(characterId);
    return rows.map((row) => mapLoreRow(row));
  }

  deleteLoreEntriesByCharacter(characterId: string): number {
    const res = this.db
      .prepare<[string]>('DELETE FROM lore_entries WHERE owner_character_id = ?')
      .run(characterId);
    return res.changes;
  }

  upsertLoreCandidate(
    candidate: Omit<LoreCandidateRecord, 'createdAt' | 'updatedAt'>
  ): LoreCandidateRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const existing = this.getLoreCandidate(candidate.id);
      const createdAt = existing?.createdAt ?? now;
      const kind: LoreCandidateKind =
        candidate.kind ?? existing?.kind ?? 'new';
      const targetLoreId =
        candidate.targetLoreId !== undefined
          ? candidate.targetLoreId
          : existing?.targetLoreId ?? null;
      const appendKeysJson =
        candidate.appendKeysJson !== undefined
          ? candidate.appendKeysJson
          : existing?.appendKeysJson ?? '[]';
      const similarityScore =
        candidate.similarityScore !== undefined
          ? candidate.similarityScore
          : existing?.similarityScore ?? null;
      const similarLoreId =
        candidate.similarLoreId !== undefined
          ? candidate.similarLoreId
          : existing?.similarLoreId ?? null;
      const similarLoreTitle =
        candidate.similarLoreTitle !== undefined
          ? candidate.similarLoreTitle
          : existing?.similarLoreTitle ?? null;
      const similarityModel =
        candidate.similarityModel !== undefined
          ? candidate.similarityModel
          : existing?.similarityModel ?? null;

      this.db
        .prepare<
          [
            string,
            string,
            string | null,
            string,
            number | null,
            string | null,
            string | null,
            string | null,
            string,
            string,
            string,
            string,
            string,
            string | null,
            number,
            string,
            string | null,
            string,
            number,
            number
          ]
        >(
          `INSERT INTO lore_candidates (
            id, kind, target_lore_id, append_keys_json,
            similarity_score, similar_lore_id, similar_lore_title, similarity_model,
            category, title, keys_json, secondary_keys_json, content,
            source_chapter_id, source_chapter_index, status, resolved_lore_id,
            review_note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            target_lore_id = excluded.target_lore_id,
            append_keys_json = excluded.append_keys_json,
            similarity_score = excluded.similarity_score,
            similar_lore_id = excluded.similar_lore_id,
            similar_lore_title = excluded.similar_lore_title,
            similarity_model = excluded.similarity_model,
            category = excluded.category,
            title = excluded.title,
            keys_json = excluded.keys_json,
            secondary_keys_json = excluded.secondary_keys_json,
            content = excluded.content,
            source_chapter_id = excluded.source_chapter_id,
            source_chapter_index = excluded.source_chapter_index,
            status = excluded.status,
            resolved_lore_id = excluded.resolved_lore_id,
            review_note = excluded.review_note,
            updated_at = excluded.updated_at`
        )
        .run(
          candidate.id,
          kind,
          targetLoreId,
          appendKeysJson,
          similarityScore,
          similarLoreId,
          similarLoreTitle,
          similarityModel,
          candidate.category,
          candidate.title,
          candidate.keysJson,
          candidate.secondaryKeysJson,
          candidate.content,
          candidate.sourceChapterId,
          candidate.sourceChapterIndex,
          candidate.status,
          candidate.resolvedLoreId,
          candidate.reviewNote,
          createdAt,
          now
        );

      return {
        ...candidate,
        kind,
        targetLoreId,
        appendKeysJson,
        similarityScore,
        similarLoreId,
        similarLoreTitle,
        similarityModel,
        createdAt,
        updatedAt: now
      };
    });
  }

  getLoreCandidate(candidateId: string): LoreCandidateRecord | null {
    const row = this.db
      .prepare<[string], LoreCandidateRow>(
        'SELECT * FROM lore_candidates WHERE id = ?'
      )
      .get(candidateId);
    return row ? mapLoreCandidateRow(row) : null;
  }

  listLoreCandidates(status?: LoreCandidateStatus): LoreCandidateRecord[] {
    const rows = status
      ? this.db
          .prepare<[string], LoreCandidateRow>(
            `SELECT * FROM lore_candidates
             WHERE status = ?
             ORDER BY source_chapter_index DESC, created_at DESC`
          )
          .all(status)
      : this.db
          .prepare<[], LoreCandidateRow>(
            `SELECT * FROM lore_candidates
             ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
                      source_chapter_index DESC,
                      created_at DESC`
          )
          .all();
    return rows.map((row) => mapLoreCandidateRow(row));
  }

  deletePendingLoreCandidatesByChapter(
    chapterIndex: number,
    sourceChapterId?: string
  ): number {
    if (sourceChapterId !== undefined) {
      return this.db
        .prepare<[number, string]>(
          `DELETE FROM lore_candidates
           WHERE source_chapter_index = ? AND source_chapter_id = ? AND status = 'pending'`
        )
        .run(chapterIndex, sourceChapterId).changes;
    }
    return this.db
      .prepare<[number]>(
        `DELETE FROM lore_candidates
         WHERE source_chapter_index = ? AND status = 'pending'`
      )
      .run(chapterIndex).changes;
  }

  upsertReplanProposal(
    proposal: Omit<ReplanProposalRecord, 'createdAt' | 'updatedAt'>
  ): ReplanProposalRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const existing = this.getReplanProposal(proposal.id);
      const createdAt = existing?.createdAt ?? now;
      this.db
        .prepare<
          [
            string,
            string,
            number,
            number,
            number,
            string,
            string,
            string,
            number,
            number
          ]
        >(
          `INSERT INTO outline_replan_proposals (
            id, volume_id, trigger_chapter_index, start_chapter_index, end_chapter_index,
            rationale, items_json, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            start_chapter_index = excluded.start_chapter_index,
            end_chapter_index = excluded.end_chapter_index,
            rationale = excluded.rationale,
            items_json = excluded.items_json,
            status = excluded.status,
            updated_at = excluded.updated_at`
        )
        .run(
          proposal.id,
          proposal.volumeId,
          proposal.triggerChapterIndex,
          proposal.startChapterIndex,
          proposal.endChapterIndex,
          proposal.rationale,
          proposal.itemsJson,
          proposal.status,
          createdAt,
          now
        );

      return {
        ...proposal,
        createdAt,
        updatedAt: now
      };
    });
  }

  getReplanProposal(proposalId: string): ReplanProposalRecord | null {
    const row = this.db
      .prepare<[string], ReplanProposalRow>(
        'SELECT * FROM outline_replan_proposals WHERE id = ?'
      )
      .get(proposalId);
    return row ? mapReplanProposalRow(row) : null;
  }

  listReplanProposals(filter?: {
    volumeId?: string;
    status?: ReplanProposalStatus;
  }): ReplanProposalRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.volumeId) {
      clauses.push('volume_id = ?');
      params.push(filter.volumeId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare<unknown[], ReplanProposalRow>(
        `SELECT * FROM outline_replan_proposals ${whereClause}
         ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
                  created_at DESC`
      )
      .all(...params);
    return rows.map((row) => mapReplanProposalRow(row));
  }

  upsertForeshadowing(entry: ForeshadowingRecord): ForeshadowingRecord {
    this.db
      .prepare<
        [
          string,
          string,
          string,
          string,
          number,
          number | null,
          number | null,
          string,
          string,
          number
        ]
      >(
        `INSERT INTO foreshadowing_ledger (
          id, title, description, importance, planted_chapter_index,
          target_resolve_volume, resolved_chapter_index, status,
          related_character_ids_json, last_referenced_chapter
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          importance = excluded.importance,
          planted_chapter_index = excluded.planted_chapter_index,
          target_resolve_volume = excluded.target_resolve_volume,
          resolved_chapter_index = excluded.resolved_chapter_index,
          status = excluded.status,
          related_character_ids_json = excluded.related_character_ids_json,
          last_referenced_chapter = excluded.last_referenced_chapter`
      )
      .run(
        entry.id,
        entry.title,
        entry.description,
        entry.importance,
        entry.plantedChapterIndex,
        entry.targetResolveVolume,
        entry.resolvedChapterIndex,
        entry.status,
        entry.relatedCharacterIdsJson,
        entry.lastReferencedChapter
      );
    return entry;
  }

  listForeshadowing(): ForeshadowingRecord[] {
    const rows = this.db
      .prepare<[], ForeshadowingRow>(
        'SELECT * FROM foreshadowing_ledger ORDER BY planted_chapter_index ASC'
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      importance: row.importance as ForeshadowingImportance,
      plantedChapterIndex: row.planted_chapter_index,
      targetResolveVolume: row.target_resolve_volume,
      resolvedChapterIndex: row.resolved_chapter_index,
      status: row.status as ForeshadowingStatus,
      relatedCharacterIdsJson: row.related_character_ids_json,
      lastReferencedChapter: row.last_referenced_chapter
    }));
  }

  createTimelineEvent(event: TimelineEventRecord): TimelineEventRecord {
    const storyDayOffset = event.storyDayOffset ?? null;
    const timeSlot = event.timeSlot ?? null;
    this.db
      .prepare<[string, number, string, string, string, string, number | null, string | null]>(
        `INSERT INTO timeline_events (
          id, chapter_index, story_time_label, location, event_summary, participants_json,
          story_day_offset, time_slot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.id,
        event.chapterIndex,
        event.storyTimeLabel,
        event.location,
        event.eventSummary,
        event.participantsJson,
        storyDayOffset,
        timeSlot
      );
    return {
      ...event,
      storyDayOffset,
      timeSlot
    };
  }

  listTimelineEvents(maxChapterIndex?: number): TimelineEventRecord[] {
    const rows =
      maxChapterIndex !== undefined
        ? this.db
            .prepare<[number], TimelineRow>(
              'SELECT * FROM timeline_events WHERE chapter_index <= ? ORDER BY chapter_index ASC'
            )
            .all(maxChapterIndex)
        : this.db
            .prepare<[], TimelineRow>(
              'SELECT * FROM timeline_events ORDER BY chapter_index ASC'
            )
            .all();
    return rows.map((row) => ({
      id: row.id,
      chapterIndex: row.chapter_index,
      storyTimeLabel: row.story_time_label,
      location: row.location,
      eventSummary: row.event_summary,
      participantsJson: row.participants_json,
      storyDayOffset: row.story_day_offset ?? null,
      timeSlot: row.time_slot ?? null
    }));
  }

  deleteTimelineEventsByChapter(chapterIndex: number): number {
    return this.db
      .prepare<[number]>('DELETE FROM timeline_events WHERE chapter_index = ?')
      .run(chapterIndex).changes;
  }

  createArcChunkSummary(
    summary: Omit<ArcChunkSummaryRecord, 'createdAt'>
  ): ArcChunkSummaryRecord {
    const now = this.clock.nowMs();
    this.db
      .prepare<[string, string, number, number, string, number]>(
        `INSERT INTO arc_chunk_summaries (
          id, volume_id, start_chapter, end_chapter, summary_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        summary.id,
        summary.volumeId,
        summary.startChapter,
        summary.endChapter,
        summary.summaryText,
        now
      );
    return { ...summary, createdAt: now };
  }

  listArcChunkSummaries(volumeId: string): ArcChunkSummaryRecord[] {
    const rows = this.db
      .prepare<[string], ArcChunkSummaryRow>(
        'SELECT * FROM arc_chunk_summaries WHERE volume_id = ? ORDER BY start_chapter ASC'
      )
      .all(volumeId);
    return rows.map((row) => ({
      id: row.id,
      volumeId: row.volume_id,
      startChapter: row.start_chapter,
      endChapter: row.end_chapter,
      summaryText: row.summary_text,
      createdAt: row.created_at
    }));
  }

  listAllArcChunkSummaries(): ArcChunkSummaryRecord[] {
    const rows = this.db
      .prepare<[], ArcChunkSummaryRow>(
        'SELECT * FROM arc_chunk_summaries ORDER BY start_chapter ASC'
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      volumeId: row.volume_id,
      startChapter: row.start_chapter,
      endChapter: row.end_chapter,
      summaryText: row.summary_text,
      createdAt: row.created_at
    }));
  }
}
