import type {
  BatchJobRecord,
  GeminiContextCacheRecord,
  SeriesBookLink,
  SeriesRecord
} from '@shared/types/domain';

export interface SeriesRow {
  id: string;
  name: string;
  description: string;
  shared_timeline_json: string;
  created_at: number;
  updated_at: number;
}

export interface SeriesBookRow {
  series_id: string;
  book_id: string;
  reading_order: number;
  role_label: string;
  added_at: number;
}

export interface GeminiCacheRow {
  name: string;
  provider_id: string;
  model: string;
  book_id: string;
  token_count: number;
  expires_at: number;
  created_at: number;
}

export interface BatchJobRow {
  id: string;
  book_id: string;
  volume_id: string;
  provider_type: string;
  status: string;
  jsonl_path: string;
  chapter_count: number;
  estimated_cost_usd: number;
  created_at: number;
  updated_at: number;
}

export function mapSeriesRow(row: SeriesRow): SeriesRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sharedTimelineJson: row.shared_timeline_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapSeriesBookRow(row: SeriesBookRow): SeriesBookLink {
  return {
    seriesId: row.series_id,
    bookId: row.book_id,
    readingOrder: row.reading_order,
    roleLabel: row.role_label,
    addedAt: row.added_at
  };
}

export function mapGeminiCacheRow(row: GeminiCacheRow): GeminiContextCacheRecord {
  return {
    name: row.name,
    providerId: row.provider_id,
    model: row.model,
    bookId: row.book_id,
    tokenCount: row.token_count,
    expiresAt: row.expires_at,
    createdAt: row.created_at
  };
}

export function mapBatchJobRow(row: BatchJobRow): BatchJobRecord {
  return {
    id: row.id,
    bookId: row.book_id,
    volumeId: row.volume_id,
    providerType: row.provider_type === 'gemini' ? 'gemini' : 'openai',
    status:
      row.status === 'submitted' || row.status === 'completed' || row.status === 'failed'
        ? row.status
        : 'exported',
    jsonlPath: row.jsonl_path,
    chapterCount: row.chapter_count,
    estimatedCostUsd: row.estimated_cost_usd,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
