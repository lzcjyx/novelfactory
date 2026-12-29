import type { ClockPort } from '@main/domain/ports';
import type {
  BatchJobRecord,
  GeminiContextCacheRecord,
  SeriesBookLink,
  SeriesRecord,
  SeriesWithBooks
} from '@shared/types/domain';
import type { SqliteDatabase } from '../sqliteConnection';
import {
  mapBatchJobRow,
  mapGeminiCacheRow,
  mapSeriesBookRow,
  mapSeriesRow,
  type BatchJobRow,
  type GeminiCacheRow,
  type SeriesBookRow,
  type SeriesRow
} from './seriesAndSyncHelpers';

export function listSeriesImpl(db: SqliteDatabase): SeriesWithBooks[] {
  const seriesRows = db
    .prepare<[], SeriesRow>('SELECT * FROM series ORDER BY updated_at DESC')
    .all();
  const linkRows = db
    .prepare<[], SeriesBookRow>(
      'SELECT * FROM series_books ORDER BY reading_order ASC, added_at ASC'
    )
    .all();
  const linksBySeries = new Map<string, SeriesBookLink[]>();
  for (const row of linkRows) {
    const list = linksBySeries.get(row.series_id) ?? [];
    list.push(mapSeriesBookRow(row));
    linksBySeries.set(row.series_id, list);
  }
  return seriesRows.map((row) => ({
    ...mapSeriesRow(row),
    books: linksBySeries.get(row.id) ?? []
  }));
}

export function upsertSeriesImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  input: {
    id: string;
    name: string;
    description: string;
    sharedTimelineJson: string;
  }
): SeriesRecord {
  const now = clock.nowMs();
  const existing = db
    .prepare<[string], SeriesRow>('SELECT * FROM series WHERE id = ?')
    .get(input.id);
  const createdAt = existing?.created_at ?? now;
  db.prepare<[string, string, string, string, number, number]>(
    `INSERT INTO series (id, name, description, shared_timeline_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       description = excluded.description,
       shared_timeline_json = excluded.shared_timeline_json,
       updated_at = excluded.updated_at`
  ).run(input.id, input.name, input.description, input.sharedTimelineJson, createdAt, now);
  return {
    id: input.id,
    name: input.name,
    description: input.description,
    sharedTimelineJson: input.sharedTimelineJson,
    createdAt,
    updatedAt: now
  };
}

export function deleteSeriesImpl(db: SqliteDatabase, seriesId: string): number {
  return db
    .prepare<[string]>('DELETE FROM series WHERE id = ?')
    .run(seriesId).changes;
}

export function linkBookToSeriesImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  link: Omit<SeriesBookLink, 'addedAt'>
): void {
  const now = clock.nowMs();
  db.prepare<[string, string, number, string, number]>(
    `INSERT INTO series_books (series_id, book_id, reading_order, role_label, added_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(series_id, book_id) DO UPDATE SET
       reading_order = excluded.reading_order,
       role_label = excluded.role_label`
  ).run(link.seriesId, link.bookId, link.readingOrder, link.roleLabel, now);
}

export function unlinkBookFromSeriesImpl(
  db: SqliteDatabase,
  seriesId: string,
  bookId: string
): number {
  return db
    .prepare<[string, string]>('DELETE FROM series_books WHERE series_id = ? AND book_id = ?')
    .run(seriesId, bookId).changes;
}

export function listGeminiCachesImpl(
  db: SqliteDatabase,
  bookId?: string
): GeminiContextCacheRecord[] {
  const rows = bookId
    ? db
        .prepare<[string], GeminiCacheRow>(
          'SELECT * FROM gemini_context_caches WHERE book_id = ? ORDER BY expires_at DESC'
        )
        .all(bookId)
    : db
        .prepare<[], GeminiCacheRow>(
          'SELECT * FROM gemini_context_caches ORDER BY expires_at DESC'
        )
        .all();
  return rows.map(mapGeminiCacheRow);
}

export function upsertGeminiCacheImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  record: Omit<GeminiContextCacheRecord, 'createdAt'>
): GeminiContextCacheRecord {
  const now = clock.nowMs();
  const existing = db
    .prepare<[string], GeminiCacheRow>('SELECT * FROM gemini_context_caches WHERE name = ?')
    .get(record.name);
  const createdAt = existing?.created_at ?? now;
  db.prepare<[string, string, string, string, number, number, number]>(
    `INSERT INTO gemini_context_caches (
      name, provider_id, model, book_id, token_count, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      token_count = excluded.token_count,
      expires_at = excluded.expires_at`
  ).run(
    record.name,
    record.providerId,
    record.model,
    record.bookId,
    record.tokenCount,
    record.expiresAt,
    createdAt
  );
  return { ...record, createdAt };
}

export function deleteExpiredGeminiCachesImpl(
  db: SqliteDatabase,
  nowMs: number
): number {
  return db
    .prepare<[number]>('DELETE FROM gemini_context_caches WHERE expires_at <= ?')
    .run(nowMs).changes;
}

export function deleteGeminiCacheByNameImpl(
  db: SqliteDatabase,
  name: string
): number {
  return db
    .prepare<[string]>('DELETE FROM gemini_context_caches WHERE name = ?')
    .run(name).changes;
}

export function listBatchJobsImpl(
  db: SqliteDatabase,
  bookId?: string
): BatchJobRecord[] {
  const rows = bookId
    ? db
        .prepare<[string], BatchJobRow>(
          'SELECT * FROM batch_jobs WHERE book_id = ? ORDER BY created_at DESC'
        )
        .all(bookId)
    : db
        .prepare<[], BatchJobRow>('SELECT * FROM batch_jobs ORDER BY created_at DESC')
        .all();
  return rows.map(mapBatchJobRow);
}

export function upsertBatchJobImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  record: Omit<BatchJobRecord, 'createdAt' | 'updatedAt'>
): BatchJobRecord {
  const now = clock.nowMs();
  const existing = db
    .prepare<[string], BatchJobRow>('SELECT * FROM batch_jobs WHERE id = ?')
    .get(record.id);
  const createdAt = existing?.created_at ?? now;
  db.prepare<[string, string, string, string, string, string, number, number, number, number]>(
    `INSERT INTO batch_jobs (
      id, book_id, volume_id, provider_type, status, jsonl_path,
      chapter_count, estimated_cost_usd, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      jsonl_path = excluded.jsonl_path,
      chapter_count = excluded.chapter_count,
      estimated_cost_usd = excluded.estimated_cost_usd,
      updated_at = excluded.updated_at`
  ).run(
    record.id,
    record.bookId,
    record.volumeId,
    record.providerType,
    record.status,
    record.jsonlPath,
    record.chapterCount,
    record.estimatedCostUsd,
    createdAt,
    now
  );
  return { ...record, createdAt, updatedAt: now };
}
