import type {
  StyleSkillPackRecord,
  UniqueItemRecord
} from '@shared/types/domain';

export interface UniqueItemRow {
  id: string;
  name: string;
  description: string;
  is_unique: number;
  current_holder_id: string | null;
  holder_history_json: string;
  location: string;
  last_chapter_index: number;
  updated_at: number;
}

export interface StyleSkillPackRow {
  id: string;
  name: string;
  source_title: string;
  genre_hint: string;
  pack_json: string;
  created_at: number;
  updated_at: number;
}

export function mapUniqueItemRow(row: UniqueItemRow): UniqueItemRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isUnique: row.is_unique === 1,
    currentHolderId: row.current_holder_id,
    holderHistoryJson: row.holder_history_json,
    location: row.location,
    lastChapterIndex: row.last_chapter_index,
    updatedAt: row.updated_at
  };
}

export function mapStyleSkillPackRow(row: StyleSkillPackRow): StyleSkillPackRecord {
  return {
    id: row.id,
    name: row.name,
    sourceTitle: row.source_title,
    genreHint: row.genre_hint,
    packJson: row.pack_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function parseJsonArraySafe<T>(raw: string | null | undefined): T[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}
