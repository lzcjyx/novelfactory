import type { ClockPort } from '@main/domain/ports';
import type {
  LoreEntryRecord,
  MemoryChunkRecord,
  MemoryChunkSourceType,
  PipelineRunRecord,
  PipelineRunStatus,
  PipelineStage,
  RollbackReport
} from '@shared/types/domain';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';
import {
  mapMemoryChunkRow,
  type MemoryChunkRow,
  type PipelineRunRow
} from './bookRowMappers';
import { purgeCharacterReferences } from './bookCharacterRepo';

export class BookMemoryRepo {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort,
    private readonly listLoreEntriesByCharacterFn: (characterId: string) => LoreEntryRecord[]
  ) {}

  private transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
  }

  upsertMemoryChunk(chunk: MemoryChunkRecord): MemoryChunkRecord {
    return this.transaction(() => {
      this.db
        .prepare<[string]>('DELETE FROM memory_chunks_fts WHERE chunk_id = ?')
        .run(chunk.id);

      this.db
        .prepare<
          [
            string,
            string,
            string,
            number,
            string,
            string,
            string | null,
            number | null,
            Buffer | null
          ]
        >(
          `INSERT INTO memory_chunks (
            id, source_type, source_id, chapter_index, chunk_text, segmented_tokens,
            embedding_model, embedding_dim, embedding_blob
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            source_type = excluded.source_type,
            source_id = excluded.source_id,
            chapter_index = excluded.chapter_index,
            chunk_text = excluded.chunk_text,
            segmented_tokens = excluded.segmented_tokens,
            embedding_model = excluded.embedding_model,
            embedding_dim = excluded.embedding_dim,
            embedding_blob = excluded.embedding_blob`
        )
        .run(
          chunk.id,
          chunk.sourceType,
          chunk.sourceId,
          chunk.chapterIndex,
          chunk.chunkText,
          chunk.segmentedTokens,
          chunk.embeddingModel,
          chunk.embeddingDim,
          chunk.embeddingBlob ? Buffer.from(chunk.embeddingBlob) : null
        );

      this.db
        .prepare<[string, string]>(
          'INSERT INTO memory_chunks_fts (chunk_id, segmented_tokens) VALUES (?, ?)'
        )
        .run(chunk.id, chunk.segmentedTokens);

      return chunk;
    });
  }

  getMemoryChunk(chunkId: string): MemoryChunkRecord | null {
    const row = this.db
      .prepare<[string], MemoryChunkRow>('SELECT * FROM memory_chunks WHERE id = ?')
      .get(chunkId);
    return row ? mapMemoryChunkRow(row) : null;
  }

  getMemoryChunksByIds(ids: string[]): MemoryChunkRecord[] {
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare<string[], MemoryChunkRow>(
        `SELECT * FROM memory_chunks WHERE id IN (${placeholders})`
      )
      .all(...ids);
    const map = new Map(rows.map((row) => [row.id, mapMemoryChunkRow(row)]));
    return ids
      .map((id) => map.get(id))
      .filter((item): item is MemoryChunkRecord => item !== undefined);
  }

  listMemoryChunks(filter?: {
    maxChapterIndex?: number;
    minChapterIndex?: number;
    sourceTypes?: MemoryChunkSourceType[];
  }): MemoryChunkRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.maxChapterIndex !== undefined) {
      clauses.push('chapter_index <= ?');
      params.push(filter.maxChapterIndex);
    }
    if (filter?.minChapterIndex !== undefined) {
      clauses.push('chapter_index >= ?');
      params.push(filter.minChapterIndex);
    }
    if (filter?.sourceTypes && filter.sourceTypes.length > 0) {
      const placeholders = filter.sourceTypes.map(() => '?').join(', ');
      clauses.push(`source_type IN (${placeholders})`);
      params.push(...filter.sourceTypes);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare<unknown[], MemoryChunkRow>(
        `SELECT * FROM memory_chunks ${whereClause} ORDER BY chapter_index ASC, id ASC`
      )
      .all(...params);
    return rows.map((row) => mapMemoryChunkRow(row));
  }

  deleteMemoryChunksBySource(
    sourceType: MemoryChunkSourceType,
    sourceId: string
  ): number {
    return this.transaction(() => {
      this.db
        .prepare<[string, string]>(
          `DELETE FROM memory_chunks_fts
           WHERE chunk_id IN (
             SELECT id FROM memory_chunks WHERE source_type = ? AND source_id = ?
           )`
        )
        .run(sourceType, sourceId);

      return this.db
        .prepare<[string, string]>(
          'DELETE FROM memory_chunks WHERE source_type = ? AND source_id = ?'
        )
        .run(sourceType, sourceId).changes;
    });
  }

  rollbackToChapter(
    chapterIndex: number,
    options: {
      resetChapters?: boolean;
      deleteFutureVersions?: boolean;
    } = {}
  ): RollbackReport {
    if (!Number.isInteger(chapterIndex) || chapterIndex < 1) {
      throw new Error(
        `Invalid rollback chapterIndex "${chapterIndex}". Expected integer >= 1.`
      );
    }

    return this.transaction(() => {
      const now = this.clock.nowMs();
      const maxRemainingChapter = chapterIndex - 1;

      const deletedSnapshots = this.db
        .prepare<[number]>(
          'DELETE FROM character_snapshots WHERE effective_chapter_index >= ?'
        )
        .run(chapterIndex).changes;

      const deletedTimelineEvents = this.db
        .prepare<[number]>('DELETE FROM timeline_events WHERE chapter_index >= ?')
        .run(chapterIndex).changes;

      const deletedForeshadowing = this.db
        .prepare<[number]>(
          'DELETE FROM foreshadowing_ledger WHERE planted_chapter_index >= ?'
        )
        .run(chapterIndex).changes;

      const reopenedForeshadowing = this.db
        .prepare<[number, number, number]>(
          `UPDATE foreshadowing_ledger
           SET status = 'open',
               resolved_chapter_index = NULL,
               last_referenced_chapter = MIN(last_referenced_chapter, ?)
           WHERE planted_chapter_index < ? AND resolved_chapter_index >= ?`
        )
        .run(maxRemainingChapter, chapterIndex, chapterIndex).changes;

      const clampedForeshadowingReferences = this.db
        .prepare<[number, number]>(
          `UPDATE foreshadowing_ledger
           SET last_referenced_chapter = ?
           WHERE last_referenced_chapter >= ?`
        )
        .run(maxRemainingChapter, chapterIndex).changes;

      this.db
        .prepare<[number]>(
          `DELETE FROM memory_chunks_fts
           WHERE chunk_id IN (SELECT id FROM memory_chunks WHERE chapter_index >= ?)`
        )
        .run(chapterIndex);

      const deletedMemoryChunks = this.db
        .prepare<[number]>('DELETE FROM memory_chunks WHERE chapter_index >= ?')
        .run(chapterIndex).changes;

      const deletedArcSummaries = this.db
        .prepare<[number]>('DELETE FROM arc_chunk_summaries WHERE end_chapter >= ?')
        .run(chapterIndex).changes;

      const draftCharIdsToDelete = this.db
        .prepare<[number], { id: string }>(
          `SELECT id FROM characters
           WHERE is_draft = 1 AND source_chapter_index IS NOT NULL AND source_chapter_index >= ?`
        )
        .all(chapterIndex)
        .map((row) => row.id);

      for (const draftId of draftCharIdsToDelete) {
        for (const lore of this.listLoreEntriesByCharacterFn(draftId)) {
          this.deleteMemoryChunksBySource('lore', lore.id);
        }
      }

      const deletedDraftCharacters = this.db
        .prepare<[number]>(
          `DELETE FROM characters
           WHERE is_draft = 1 AND source_chapter_index IS NOT NULL AND source_chapter_index >= ?`
        )
        .run(chapterIndex).changes;

      for (const draftId of draftCharIdsToDelete) {
        purgeCharacterReferences(this.db, draftId);
      }

      const deletedLoreCandidates = this.db
        .prepare<[number]>(
          'DELETE FROM lore_candidates WHERE source_chapter_index >= ?'
        )
        .run(chapterIndex).changes;

      const deletedReplanProposals = this.db
        .prepare<[number]>(
          'DELETE FROM outline_replan_proposals WHERE trigger_chapter_index >= ?'
        )
        .run(chapterIndex).changes;

      let resetChapters = 0;
      let deletedChapterVersions = 0;
      let resetVolumes = 0;

      if (options.resetChapters !== false) {
        const affectedVolumeIds = this.db
          .prepare<[number], { volume_id: string }>(
            'SELECT DISTINCT volume_id FROM chapters WHERE chapter_index >= ?'
          )
          .all(chapterIndex)
          .map((row) => row.volume_id);

        if (options.deleteFutureVersions) {
          deletedChapterVersions = this.db
            .prepare<[number]>(
              `DELETE FROM chapter_versions
               WHERE chapter_id IN (SELECT id FROM chapters WHERE chapter_index >= ?)`
            )
            .run(chapterIndex).changes;
        }

        resetChapters = this.db
          .prepare<[number, number]>(
            `UPDATE chapters
             SET active_version_id = NULL,
                 beats_json = '[]',
                 status = 'planned',
                 summary_short = '',
                 word_count = 0,
                 updated_at = ?
             WHERE chapter_index >= ?`
          )
          .run(now, chapterIndex).changes;

        if (affectedVolumeIds.length > 0) {
          const placeholders = affectedVolumeIds.map(() => '?').join(', ');
          resetVolumes = this.db
            .prepare<string[]>(
              `UPDATE volumes
               SET summary_text = '',
                   outline_status = CASE
                     WHEN outline_status = 'completed' THEN 'approved'
                     ELSE outline_status
                   END
               WHERE id IN (${placeholders})
                 AND (summary_text != '' OR outline_status = 'completed')`
            )
            .run(...affectedVolumeIds).changes;
        }

        this.db
          .prepare<[string, number, number, number, number, number, number]>(
            `UPDATE pipeline_runs
             SET status = 'paused_user',
                 pause_reason = ?,
                 current_chapter_index = CASE
                   WHEN current_chapter_index >= ? THEN MAX(start_chapter_index, ?)
                   ELSE current_chapter_index
                 END,
                 current_stage = CASE
                   WHEN current_chapter_index >= ? THEN 'beat'
                   ELSE current_stage
                 END,
                 retry_count = CASE
                   WHEN current_chapter_index >= ? THEN 0
                   ELSE retry_count
                 END,
                 updated_at = ?
             WHERE status IN ('running', 'paused_critic', 'paused_budget', 'paused_user', 'failed')
               AND end_chapter_index >= ?`
          )
          .run(
            `Rolled back to chapter ${chapterIndex}`,
            chapterIndex,
            chapterIndex,
            chapterIndex,
            chapterIndex,
            now,
            chapterIndex
          );
      }

      return {
        targetChapterIndex: chapterIndex,
        deletedSnapshots,
        deletedTimelineEvents,
        deletedForeshadowing,
        reopenedForeshadowing,
        clampedForeshadowingReferences,
        deletedMemoryChunks,
        deletedArcSummaries,
        resetChapters,
        deletedChapterVersions,
        resetVolumes,
        deletedDraftCharacters,
        deletedLoreCandidates,
        deletedReplanProposals
      };
    });
  }

  searchMemoryChunksFts(
    ftsQuery: string,
    limit = 20,
    filter?: {
      maxChapterIndex?: number;
      minChapterIndex?: number;
      excludeChapterIndices?: number[];
      excludeLoreIds?: string[];
      sourceTypes?: MemoryChunkSourceType[];
    }
  ): Array<{ chunkId: string; rank: number }> {
    const clean = ftsQuery.trim();
    const safeLimit = Number.isFinite(limit) ? Math.floor(limit) : 0;
    if (!clean || safeLimit <= 0) {
      return [];
    }

    const isBoolOp = (t: string): boolean =>
      t === 'AND' || t === 'OR' || t === 'NOT';
    const hasWordChar = (t: string): boolean => /[\p{L}\p{N}]/u.test(t);

    const rawTerms = clean
      .split(/\s+/)
      .map((term) => term.trim())
      .filter((term) => Boolean(term) && (isBoolOp(term) || hasWordChar(term)));
    if (rawTerms.length === 0) {
      return [];
    }

    const nonOperatorCount = rawTerms.filter((t) => !isBoolOp(t)).length;
    let safeQuery: string;
    if (nonOperatorCount === 0) {
      safeQuery = rawTerms.map((term) => `"${term}"`).join(' ');
    } else {
      const safeParts: string[] = [];
      let expectOperand = true;
      for (let i = 0; i < rawTerms.length; i += 1) {
        const term = rawTerms[i]!;
        if (isBoolOp(term)) {
          const hasRemainingOperand = rawTerms
            .slice(i + 1)
            .some((next) => !isBoolOp(next));
          if (!expectOperand && hasRemainingOperand) {
            safeParts.push(term);
            expectOperand = true;
          }
          continue;
        }
        safeParts.push(`"${term.replace(/"/g, '""')}"`);
        expectOperand = false;
      }
      safeQuery = safeParts.join(' ');
    }

    if (!safeQuery) {
      return [];
    }

    if (!filter) {
      const rows = this.db
        .prepare<[string, number], { chunk_id: string; rank: number }>(
          `SELECT chunk_id, bm25(memory_chunks_fts) AS rank
           FROM memory_chunks_fts
           WHERE memory_chunks_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`
        )
        .all(safeQuery, safeLimit);

      return rows.map((row) => ({
        chunkId: row.chunk_id,
        rank: row.rank
      }));
    }

    const clauses: string[] = ['memory_chunks_fts MATCH ?'];
    const params: unknown[] = [safeQuery];

    if (filter.maxChapterIndex !== undefined) {
      clauses.push('memory_chunks.chapter_index <= ?');
      params.push(filter.maxChapterIndex);
    }
    if (filter.minChapterIndex !== undefined) {
      clauses.push('memory_chunks.chapter_index >= ?');
      params.push(filter.minChapterIndex);
    }
    if (filter.sourceTypes && filter.sourceTypes.length > 0) {
      const placeholders = filter.sourceTypes.map(() => '?').join(', ');
      clauses.push(`memory_chunks.source_type IN (${placeholders})`);
      params.push(...filter.sourceTypes);
    }

    const excludeChapters = filter.excludeChapterIndices ?? [];
    const excludeLore = filter.excludeLoreIds ?? [];
    const postExcludeChapters = excludeChapters.length > 500 ? new Set(excludeChapters) : null;
    const postExcludeLore = excludeLore.length > 500 ? new Set(excludeLore) : null;

    if (!postExcludeChapters && excludeChapters.length > 0) {
      const placeholders = excludeChapters.map(() => '?').join(', ');
      clauses.push(`memory_chunks.chapter_index NOT IN (${placeholders})`);
      params.push(...excludeChapters);
    }
    if (!postExcludeLore && excludeLore.length > 0) {
      const placeholders = excludeLore.map(() => '?').join(', ');
      clauses.push(
        `NOT (memory_chunks.source_type = 'lore' AND memory_chunks.source_id IN (${placeholders}))`
      );
      params.push(...excludeLore);
    }

    const sqlLimit =
      postExcludeChapters || postExcludeLore ? Math.max(safeLimit * 6, 500) : safeLimit;
    params.push(sqlLimit);

    const rows = this.db
      .prepare<
        unknown[],
        {
          chunk_id: string;
          rank: number;
          chapter_index: number;
          source_type: string;
          source_id: string;
        }
      >(
        `SELECT memory_chunks_fts.chunk_id,
                bm25(memory_chunks_fts) AS rank,
                memory_chunks.chapter_index,
                memory_chunks.source_type,
                memory_chunks.source_id
         FROM memory_chunks_fts
         INNER JOIN memory_chunks ON memory_chunks.id = memory_chunks_fts.chunk_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY rank ASC
         LIMIT ?`
      )
      .all(...params);

    const results: Array<{ chunkId: string; rank: number }> = [];
    for (const row of rows) {
      if (postExcludeChapters && postExcludeChapters.has(row.chapter_index)) {
        continue;
      }
      if (
        postExcludeLore &&
        row.source_type === 'lore' &&
        postExcludeLore.has(row.source_id)
      ) {
        continue;
      }
      results.push({ chunkId: row.chunk_id, rank: row.rank });
      if (results.length >= safeLimit) {
        break;
      }
    }
    return results;
  }

  upsertPipelineRun(
    run: Omit<PipelineRunRecord, 'createdAt' | 'updatedAt'>
  ): PipelineRunRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const existing = this.getPipelineRun(run.id);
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
            string | null,
            number,
            number,
            number,
            number
          ]
        >(
          `INSERT INTO pipeline_runs (
            id, volume_id, start_chapter_index, end_chapter_index, current_chapter_index,
            current_stage, status, pause_reason, retry_count, spent_usd, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            current_chapter_index = excluded.current_chapter_index,
            current_stage = excluded.current_stage,
            status = excluded.status,
            pause_reason = excluded.pause_reason,
            retry_count = excluded.retry_count,
            spent_usd = excluded.spent_usd,
            updated_at = excluded.updated_at`
        )
        .run(
          run.id,
          run.volumeId,
          run.startChapterIndex,
          run.endChapterIndex,
          run.currentChapterIndex,
          run.currentStage,
          run.status,
          run.pauseReason,
          run.retryCount,
          run.spentUsd,
          createdAt,
          now
        );

      return {
        ...run,
        createdAt,
        updatedAt: now
      };
    });
  }

  getPipelineRun(runId: string): PipelineRunRecord | null {
    const row = this.db
      .prepare<[string], PipelineRunRow>('SELECT * FROM pipeline_runs WHERE id = ?')
      .get(runId);
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      volumeId: row.volume_id,
      startChapterIndex: row.start_chapter_index,
      endChapterIndex: row.end_chapter_index,
      currentChapterIndex: row.current_chapter_index,
      currentStage: row.current_stage as PipelineStage,
      status: row.status as PipelineRunStatus,
      pauseReason: row.pause_reason,
      retryCount: row.retry_count,
      spentUsd: row.spent_usd,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listPipelineRuns(volumeId?: string): PipelineRunRecord[] {
    const rows = volumeId
      ? this.db
          .prepare<[string], PipelineRunRow>(
            'SELECT * FROM pipeline_runs WHERE volume_id = ? ORDER BY created_at DESC'
          )
          .all(volumeId)
      : this.db
          .prepare<[], PipelineRunRow>(
            'SELECT * FROM pipeline_runs ORDER BY created_at DESC'
          )
          .all();
    return rows.map((row) => ({
      id: row.id,
      volumeId: row.volume_id,
      startChapterIndex: row.start_chapter_index,
      endChapterIndex: row.end_chapter_index,
      currentChapterIndex: row.current_chapter_index,
      currentStage: row.current_stage as PipelineStage,
      status: row.status as PipelineRunStatus,
      pauseReason: row.pause_reason,
      retryCount: row.retry_count,
      spentUsd: row.spent_usd,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }
}
