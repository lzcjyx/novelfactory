import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, ClockPort } from '@main/domain/ports';
import type {
  ApprovalStatus,
  ArcChunkSummaryRecord,
  BookRecord,
  ChapterRecord,
  ChapterStatus,
  ChapterVersionRecord,
  ChapterVersionSource,
  CharacterRecord,
  CharacterSnapshotRecord,
  ForeshadowingImportance,
  ForeshadowingRecord,
  ForeshadowingStatus,
  GenrePresetId,
  LoreCandidateKind,
  LoreActivationState,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreCategory,
  LoreEntryRecord,
  MemoryChunkRecord,
  MemoryChunkSourceType,
  PipelineRunRecord,
  PipelineRunStatus,
  PipelineStage,
  PovMode,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  ReplanProposalRecord,
  ReplanProposalStatus,
  RoleTier,
  RollbackReport,
  StyleSampleRecord,
  StyleSampleTag,
  TimelineEventRecord,
  UniqueItemRecord,
  VolumeRecord
} from '@shared/types/domain';
import {
  mapUniqueItemRow,
  type UniqueItemRow
} from './structuredStateHelpers';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';

interface BookRow {
  id: string;
  title: string;
  genre_preset: string;
  pov_mode: string;
  target_total_words: number;
  target_chapter_words: number;
  world_rules_json: string;
  master_outline_json: string;
  master_outline_status: string;
  style_profile_json: string;
  created_at: number;
  updated_at: number;
}

interface VolumeRow {
  id: string;
  book_id: string;
  volume_index: number;
  title: string;
  arc_goal: string;
  outline_json: string;
  outline_status: string;
  summary_text: string;
  budget_limit_usd: number | null;
}

interface ChapterRow {
  id: string;
  volume_id: string;
  chapter_index: number;
  title: string;
  outline_brief: string;
  chapter_hook: string;
  featured_characters_json: string;
  foreshadowing_actions_json: string;
  beats_json: string;
  active_version_id: string | null;
  status: string;
  summary_short: string;
  word_count: number;
  created_at: number;
  updated_at: number;
}

interface ChapterVersionRow {
  id: string;
  chapter_id: string;
  version_no: number;
  source: string;
  content_md: string;
  context_manifest_json: string;
  critic_report_json: string | null;
  model_used: string;
  token_usage_json: string;
  created_at: number;
}

interface CharacterRow {
  id: string;
  name: string;
  aliases_json: string;
  role_tier: string;
  core_card_v2_json: string;
  avatar_png: Buffer | null;
  arc_plan_json: string;
  is_active: number;
  is_draft: number;
  source_chapter_index: number | null;
  created_at: number;
  updated_at: number;
}

interface CharacterSnapshotRow {
  id: string;
  character_id: string;
  effective_chapter_index: number;
  location: string;
  power_realm: string;
  physical_mental_status: string;
  inventory_json: string;
  relationships_json: string;
  known_secrets_json: string;
  permanent_traits_json?: string;
  asymmetric_beliefs_json?: string;
  is_alive: number;
  source_chapter_id: string | null;
  created_at: number;
}

interface LoreRow {
  id: string;
  category: string;
  title: string;
  keys_json: string;
  secondary_keys_json: string;
  content: string;
  constant: number;
  selective: number;
  insertion_order: number;
  token_estimate: number;
  unlocked_chapter_index: number;
  enabled: number;
  owner_character_id: string | null;
  v2_meta_json: string;
}

interface LoreCandidateRow {
  id: string;
  kind: string;
  target_lore_id: string | null;
  append_keys_json: string;
  similarity_score: number | null;
  similar_lore_id: string | null;
  similar_lore_title: string | null;
  similarity_model: string | null;
  category: string;
  title: string;
  keys_json: string;
  secondary_keys_json: string;
  content: string;
  source_chapter_id: string | null;
  source_chapter_index: number;
  status: string;
  resolved_lore_id: string | null;
  review_note: string;
  created_at: number;
  updated_at: number;
}

interface ReplanProposalRow {
  id: string;
  volume_id: string;
  trigger_chapter_index: number;
  start_chapter_index: number;
  end_chapter_index: number;
  rationale: string;
  items_json: string;
  status: string;
  created_at: number;
  updated_at: number;
}

interface ForeshadowingRow {
  id: string;
  title: string;
  description: string;
  importance: string;
  planted_chapter_index: number;
  target_resolve_volume: number | null;
  resolved_chapter_index: number | null;
  status: string;
  related_character_ids_json: string;
  last_referenced_chapter: number;
}

interface TimelineRow {
  id: string;
  chapter_index: number;
  story_time_label: string;
  location: string;
  event_summary: string;
  participants_json: string;
  story_day_offset?: number | null;
  time_slot?: string | null;
}

interface ArcChunkSummaryRow {
  id: string;
  volume_id: string;
  start_chapter: number;
  end_chapter: number;
  summary_text: string;
  created_at: number;
}

interface MemoryChunkRow {
  id: string;
  source_type: string;
  source_id: string;
  chapter_index: number;
  chunk_text: string;
  segmented_tokens: string;
  embedding_model: string | null;
  embedding_dim: number | null;
  embedding_blob: Buffer | null;
}

interface PipelineRunRow {
  id: string;
  volume_id: string;
  start_chapter_index: number;
  end_chapter_index: number;
  current_chapter_index: number;
  current_stage: string;
  status: string;
  pause_reason: string | null;
  retry_count: number;
  spent_usd: number;
  created_at: number;
  updated_at: number;
}

export function countNonWhitespaceChars(text: string): number {
  return text.replace(/\s+/g, '').length;
}

export class BookRepository implements BookRepositoryPort {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort = { nowMs: () => Date.now() }
  ) {}

  transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
  }

  createBook(input: Omit<BookRecord, 'createdAt' | 'updatedAt'>): BookRecord {
    const now = this.clock.nowMs();
    this.db
      .prepare<
        [
          string,
          string,
          string,
          string,
          number,
          number,
          string,
          string,
          string,
          string,
          number,
          number
        ]
      >(
        `INSERT INTO books (
          id, title, genre_preset, pov_mode, target_total_words, target_chapter_words,
          world_rules_json, master_outline_json, master_outline_status, style_profile_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.title,
        input.genrePreset,
        input.povMode,
        input.targetTotalWords,
        input.targetChapterWords,
        input.worldRulesJson,
        input.masterOutlineJson,
        input.masterOutlineStatus,
        input.styleProfileJson,
        now,
        now
      );

    return { ...input, createdAt: now, updatedAt: now };
  }

  getBook(bookId: string): BookRecord | null {
    const row = this.db
      .prepare<[string], BookRow>('SELECT * FROM books WHERE id = ?')
      .get(bookId);
    return row ? this.mapBook(row) : null;
  }

  updateBook(
    bookId: string,
    patch: Partial<Omit<BookRecord, 'id' | 'createdAt'>>
  ): BookRecord {
    return this.transaction(() => {
      const existing = this.getBook(bookId);
      if (!existing) {
        throw new Error(`Book "${bookId}" not found`);
      }
      const now = patch.updatedAt ?? this.clock.nowMs();
      const next: BookRecord = {
        ...existing,
        ...patch,
        updatedAt: now
      };

      this.db
        .prepare<
          [
            string,
            string,
            string,
            number,
            number,
            string,
            string,
            string,
            string,
            number,
            string
          ]
        >(
          `UPDATE books SET
            title = ?,
            genre_preset = ?,
            pov_mode = ?,
            target_total_words = ?,
            target_chapter_words = ?,
            world_rules_json = ?,
            master_outline_json = ?,
            master_outline_status = ?,
            style_profile_json = ?,
            updated_at = ?
          WHERE id = ?`
        )
        .run(
          next.title,
          next.genrePreset,
          next.povMode,
          next.targetTotalWords,
          next.targetChapterWords,
          next.worldRulesJson,
          next.masterOutlineJson,
          next.masterOutlineStatus,
          next.styleProfileJson,
          next.updatedAt,
          bookId
        );

      return next;
    });
  }

  createVolume(volume: VolumeRecord): VolumeRecord {
    this.db
      .prepare<
        [string, string, number, string, string, string, string, string, number | null]
      >(
        `INSERT INTO volumes (
          id, book_id, volume_index, title, arc_goal,
          outline_json, outline_status, summary_text, budget_limit_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        volume.id,
        volume.bookId,
        volume.volumeIndex,
        volume.title,
        volume.arcGoal,
        volume.outlineJson,
        volume.outlineStatus,
        volume.summaryText,
        volume.budgetLimitUsd
      );
    return volume;
  }

  getVolume(volumeId: string): VolumeRecord | null {
    const row = this.db
      .prepare<[string], VolumeRow>('SELECT * FROM volumes WHERE id = ?')
      .get(volumeId);
    return row ? this.mapVolume(row) : null;
  }

  listVolumes(bookId: string): VolumeRecord[] {
    const rows = this.db
      .prepare<[string], VolumeRow>(
        'SELECT * FROM volumes WHERE book_id = ? ORDER BY volume_index ASC'
      )
      .all(bookId);
    return rows.map((row) => this.mapVolume(row));
  }

  updateVolume(
    volumeId: string,
    patch: Partial<Omit<VolumeRecord, 'id' | 'bookId' | 'volumeIndex'>>
  ): VolumeRecord {
    return this.transaction(() => {
      const existing = this.getVolume(volumeId);
      if (!existing) {
        throw new Error(`Volume "${volumeId}" not found`);
      }
      const next: VolumeRecord = { ...existing, ...patch };
      this.db
        .prepare<[string, string, string, string, string, number | null, string]>(
          `UPDATE volumes SET
            title = ?,
            arc_goal = ?,
            outline_json = ?,
            outline_status = ?,
            summary_text = ?,
            budget_limit_usd = ?
          WHERE id = ?`
        )
        .run(
          next.title,
          next.arcGoal,
          next.outlineJson,
          next.outlineStatus,
          next.summaryText,
          next.budgetLimitUsd,
          volumeId
        );
      return next;
    });
  }

  createChapter(
    chapter: Omit<ChapterRecord, 'createdAt' | 'updatedAt'>
  ): ChapterRecord {
    const now = this.clock.nowMs();
    const chapterHook = chapter.chapterHook ?? '';
    const featuredCharactersJson = chapter.featuredCharactersJson ?? '[]';
    const foreshadowingActionsJson = chapter.foreshadowingActionsJson ?? '[]';
    this.db
      .prepare<
        [
          string,
          string,
          number,
          string,
          string,
          string,
          string,
          string,
          string,
          string | null,
          string,
          string,
          number,
          number,
          number
        ]
      >(
        `INSERT INTO chapters (
          id, volume_id, chapter_index, title, outline_brief,
          chapter_hook, featured_characters_json, foreshadowing_actions_json,
          beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        chapter.id,
        chapter.volumeId,
        chapter.chapterIndex,
        chapter.title,
        chapter.outlineBrief,
        chapterHook,
        featuredCharactersJson,
        foreshadowingActionsJson,
        chapter.beatsJson,
        chapter.activeVersionId,
        chapter.status,
        chapter.summaryShort,
        chapter.wordCount,
        now,
        now
      );

    return {
      ...chapter,
      chapterHook,
      featuredCharactersJson,
      foreshadowingActionsJson,
      createdAt: now,
      updatedAt: now
    };
  }

  getChapter(chapterId: string): ChapterRecord | null {
    const row = this.db
      .prepare<[string], ChapterRow>('SELECT * FROM chapters WHERE id = ?')
      .get(chapterId);
    return row ? this.mapChapter(row) : null;
  }

  getChapterByIndex(chapterIndex: number): ChapterRecord | null {
    const row = this.db
      .prepare<[number], ChapterRow>(
        'SELECT * FROM chapters WHERE chapter_index = ?'
      )
      .get(chapterIndex);
    return row ? this.mapChapter(row) : null;
  }

  listChaptersByVolume(volumeId: string): ChapterRecord[] {
    const rows = this.db
      .prepare<[string], ChapterRow>(
        'SELECT * FROM chapters WHERE volume_id = ? ORDER BY chapter_index ASC'
      )
      .all(volumeId);
    return rows.map((row) => this.mapChapter(row));
  }

  listChaptersByBook(bookId: string): ChapterRecord[] {
    const rows = this.db
      .prepare<[string], ChapterRow>(
        `SELECT c.* FROM chapters c
         INNER JOIN volumes v ON v.id = c.volume_id
         WHERE v.book_id = ?
         ORDER BY c.chapter_index ASC`
      )
      .all(bookId);
    return rows.map((row) => this.mapChapter(row));
  }

  listChaptersBefore(chapterIndex: number, limit?: number): ChapterRecord[] {
    if (limit !== undefined) {
      const safeLimit = Math.max(0, Math.floor(limit));
      if (safeLimit === 0) {
        return [];
      }
      const rows = this.db
        .prepare<[number, number], ChapterRow>(
          `SELECT * FROM chapters
           WHERE chapter_index < ?
           ORDER BY chapter_index DESC
           LIMIT ?`
        )
        .all(chapterIndex, safeLimit);
      return rows.reverse().map((row) => this.mapChapter(row));
    }

    const rows = this.db
      .prepare<[number], ChapterRow>(
        `SELECT * FROM chapters
         WHERE chapter_index < ?
         ORDER BY chapter_index ASC`
      )
      .all(chapterIndex);
    return rows.map((row) => this.mapChapter(row));
  }

  updateChapter(
    chapterId: string,
    patch: Partial<
      Pick<
        ChapterRecord,
        | 'title'
        | 'outlineBrief'
        | 'chapterHook'
        | 'featuredCharactersJson'
        | 'foreshadowingActionsJson'
        | 'beatsJson'
        | 'activeVersionId'
        | 'status'
        | 'summaryShort'
        | 'wordCount'
      >
    >
  ): ChapterRecord {
    return this.transaction(() => {
      const existing = this.getChapter(chapterId);
      if (!existing) {
        throw new Error(`Chapter "${chapterId}" not found`);
      }
      const now = this.clock.nowMs();
      const next: ChapterRecord = {
        ...existing,
        ...patch,
        chapterHook: patch.chapterHook ?? existing.chapterHook ?? '',
        featuredCharactersJson:
          patch.featuredCharactersJson ?? existing.featuredCharactersJson ?? '[]',
        foreshadowingActionsJson:
          patch.foreshadowingActionsJson ?? existing.foreshadowingActionsJson ?? '[]',
        updatedAt: now
      };
      this.db
        .prepare<
          [
            string,
            string,
            string,
            string,
            string,
            string,
            string | null,
            string,
            string,
            number,
            number,
            string
          ]
        >(
          `UPDATE chapters SET
            title = ?,
            outline_brief = ?,
            chapter_hook = ?,
            featured_characters_json = ?,
            foreshadowing_actions_json = ?,
            beats_json = ?,
            active_version_id = ?,
            status = ?,
            summary_short = ?,
            word_count = ?,
            updated_at = ?
          WHERE id = ?`
        )
        .run(
          next.title,
          next.outlineBrief,
          next.chapterHook ?? '',
          next.featuredCharactersJson ?? '[]',
          next.foreshadowingActionsJson ?? '[]',
          next.beatsJson,
          next.activeVersionId,
          next.status,
          next.summaryShort,
          next.wordCount,
          next.updatedAt,
          chapterId
        );
      return next;
    });
  }

  updateChapterStatus(chapterId: string, status: ChapterStatus): void {
    const now = this.clock.nowMs();
    const res = this.db
      .prepare<[string, number, string]>(
        'UPDATE chapters SET status = ?, updated_at = ? WHERE id = ?'
      )
      .run(status, now, chapterId);
    if (res.changes === 0) {
      throw new Error(`Chapter "${chapterId}" not found`);
    }
  }

  deleteChapter(chapterId: string): number {
    return this.db
      .prepare<[string]>('DELETE FROM chapters WHERE id = ?')
      .run(chapterId).changes;
  }

  /**
   * Shifts all chapters in `bookId` with `chapter_index > afterChapterIndex` by `delta`
   * inside a single transaction, ordering updates so UNIQUE(chapter_index) never collides.
   */
  shiftChapterIndicesAfter(
    bookId: string,
    afterChapterIndex: number,
    delta: number
  ): Array<{ id: string; volumeId: string; oldIndex: number; newIndex: number }> {
    const safeDelta = Math.trunc(delta);
    if (safeDelta === 0) {
      return [];
    }
    return this.transaction(() => {
      const rows = this.db
        .prepare<[string, number], { id: string; volume_id: string; chapter_index: number }>(
          `SELECT c.id, c.volume_id, c.chapter_index
           FROM chapters c
           INNER JOIN volumes v ON v.id = c.volume_id
           WHERE v.book_id = ? AND c.chapter_index > ?
           ORDER BY c.chapter_index ${safeDelta > 0 ? 'DESC' : 'ASC'}`
        )
        .all(bookId, afterChapterIndex);
      const now = this.clock.nowMs();
      const stmt = this.db.prepare<[number, number, string]>(
        'UPDATE chapters SET chapter_index = ?, updated_at = ? WHERE id = ?'
      );
      const moved: Array<{ id: string; volumeId: string; oldIndex: number; newIndex: number }> = [];
      for (const row of rows) {
        const nextIndex = row.chapter_index + safeDelta;
        stmt.run(nextIndex, now, row.id);
        moved.push({
          id: row.id,
          volumeId: row.volume_id,
          oldIndex: row.chapter_index,
          newIndex: nextIndex
        });
      }
      return moved;
    });
  }

  setActiveChapterVersion(chapterId: string, versionId: string): void {
    this.transaction(() => {
      const version = this.getChapterVersion(versionId);
      if (!version || version.chapterId !== chapterId) {
        throw new Error(
          `Version "${versionId}" does not belong to chapter "${chapterId}"`
        );
      }

      const now = this.clock.nowMs();
      const wordCount = countNonWhitespaceChars(version.contentMd);
      const res = this.db
        .prepare<[string, number, number, string]>(
          'UPDATE chapters SET active_version_id = ?, word_count = ?, updated_at = ? WHERE id = ?'
        )
        .run(versionId, wordCount, now, chapterId);

      if (res.changes === 0) {
        throw new Error(`Chapter "${chapterId}" not found`);
      }
    });
  }

  createChapterVersion(
    version: Omit<ChapterVersionRecord, 'versionNo' | 'createdAt'> & {
      versionNo?: number;
    }
  ): ChapterVersionRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const row = this.db
        .prepare<[string], { max_v: number | null }>(
          'SELECT MAX(version_no) AS max_v FROM chapter_versions WHERE chapter_id = ?'
        )
        .get(version.chapterId);
      const nextVersionNo = version.versionNo ?? (row?.max_v ?? 0) + 1;

      this.db
        .prepare<
          [
            string,
            string,
            number,
            string,
            string,
            string,
            string | null,
            string,
            string,
            number
          ]
        >(
          `INSERT INTO chapter_versions (
            id, chapter_id, version_no, source, content_md,
            context_manifest_json, critic_report_json, model_used, token_usage_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          version.id,
          version.chapterId,
          nextVersionNo,
          version.source,
          version.contentMd,
          version.contextManifestJson,
          version.criticReportJson,
          version.modelUsed,
          version.tokenUsageJson,
          now
        );

      return {
        ...version,
        versionNo: nextVersionNo,
        createdAt: now
      };
    });
  }

  updateChapterVersionCriticReport(
    versionId: string,
    criticReportJson: string
  ): void {
    const res = this.db
      .prepare<[string, string]>(
        'UPDATE chapter_versions SET critic_report_json = ? WHERE id = ?'
      )
      .run(criticReportJson, versionId);
    if (res.changes === 0) {
      throw new Error(`Chapter version "${versionId}" not found`);
    }
  }

  getChapterVersion(versionId: string): ChapterVersionRecord | null {
    const row = this.db
      .prepare<[string], ChapterVersionRow>(
        'SELECT * FROM chapter_versions WHERE id = ?'
      )
      .get(versionId);
    return row ? this.mapChapterVersion(row) : null;
  }

  listChapterVersions(chapterId: string): ChapterVersionRecord[] {
    const rows = this.db
      .prepare<[string], ChapterVersionRow>(
        'SELECT * FROM chapter_versions WHERE chapter_id = ? ORDER BY version_no ASC'
      )
      .all(chapterId);
    return rows.map((row) => this.mapChapterVersion(row));
  }

  upsertCharacter(
    character: Omit<CharacterRecord, 'createdAt' | 'updatedAt'>
  ): CharacterRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const existing = this.getCharacter(character.id);
      const createdAt = existing?.createdAt ?? now;
      const isDraft = character.isDraft ?? existing?.isDraft ?? false;
      const sourceChapterIndex =
        character.sourceChapterIndex !== undefined
          ? character.sourceChapterIndex
          : existing?.sourceChapterIndex ?? null;

      this.db
        .prepare<
          [
            string,
            string,
            string,
            string,
            string,
            Buffer | null,
            string,
            number,
            number,
            number | null,
            number,
            number
          ]
        >(
          `INSERT INTO characters (
            id, name, aliases_json, role_tier, core_card_v2_json,
            avatar_png, arc_plan_json, is_active, is_draft, source_chapter_index,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            aliases_json = excluded.aliases_json,
            role_tier = excluded.role_tier,
            core_card_v2_json = excluded.core_card_v2_json,
            avatar_png = excluded.avatar_png,
            arc_plan_json = excluded.arc_plan_json,
            is_active = excluded.is_active,
            is_draft = excluded.is_draft,
            source_chapter_index = excluded.source_chapter_index,
            updated_at = excluded.updated_at`
        )
        .run(
          character.id,
          character.name,
          character.aliasesJson,
          character.roleTier,
          character.coreCardV2Json,
          character.avatarPng ? Buffer.from(character.avatarPng) : null,
          character.arcPlanJson,
          character.isActive ? 1 : 0,
          isDraft ? 1 : 0,
          sourceChapterIndex,
          createdAt,
          now
        );

      return {
        ...character,
        isDraft,
        sourceChapterIndex,
        createdAt,
        updatedAt: now
      };
    });
  }

  getCharacter(characterId: string): CharacterRecord | null {
    const row = this.db
      .prepare<[string], CharacterRow>('SELECT * FROM characters WHERE id = ?')
      .get(characterId);
    return row ? this.mapCharacter(row) : null;
  }

  listCharacters(): CharacterRecord[] {
    const rows = this.db
      .prepare<[], CharacterRow>('SELECT * FROM characters ORDER BY created_at ASC')
      .all();
    return rows.map((row) => this.mapCharacter(row));
  }

  private purgeCharacterReferences(characterId: string): void {
    const snapshots = this.db
      .prepare<[string], { id: string; relationships_json: string }>(
        `SELECT id, relationships_json FROM character_snapshots
         WHERE instr(relationships_json, ?) > 0`
      )
      .all(characterId);
    const updateSnap = this.db.prepare<[string, string]>(
      'UPDATE character_snapshots SET relationships_json = ? WHERE id = ?'
    );
    for (const row of snapshots) {
      try {
        const parsed = JSON.parse(row.relationships_json);
        if (!Array.isArray(parsed)) continue;
        const filtered = parsed.filter(
          (rel) =>
            !(rel && typeof rel === 'object' && (rel as { targetId?: unknown }).targetId === characterId)
        );
        if (filtered.length !== parsed.length) {
          updateSnap.run(JSON.stringify(filtered), row.id);
        }
      } catch {
        // leave malformed JSON untouched
      }
    }

    const events = this.db
      .prepare<[string], { id: string; participants_json: string }>(
        `SELECT id, participants_json FROM timeline_events
         WHERE instr(participants_json, ?) > 0`
      )
      .all(characterId);
    const updateEvent = this.db.prepare<[string, string]>(
      'UPDATE timeline_events SET participants_json = ? WHERE id = ?'
    );
    for (const row of events) {
      try {
        const parsed = JSON.parse(row.participants_json);
        if (!Array.isArray(parsed)) continue;
        const filtered = parsed.filter((id) => id !== characterId);
        if (filtered.length !== parsed.length) {
          updateEvent.run(JSON.stringify(filtered), row.id);
        }
      } catch {
        // leave malformed JSON untouched
      }
    }

    const foreshadowRows = this.db
      .prepare<[string], { id: string; related_character_ids_json: string }>(
        `SELECT id, related_character_ids_json FROM foreshadowing_ledger
         WHERE instr(related_character_ids_json, ?) > 0`
      )
      .all(characterId);
    const updateForeshadow = this.db.prepare<[string, string]>(
      'UPDATE foreshadowing_ledger SET related_character_ids_json = ? WHERE id = ?'
    );
    for (const row of foreshadowRows) {
      try {
        const parsed = JSON.parse(row.related_character_ids_json);
        if (!Array.isArray(parsed)) continue;
        const filtered = parsed.filter((id) => id !== characterId);
        if (filtered.length !== parsed.length) {
          updateForeshadow.run(JSON.stringify(filtered), row.id);
        }
      } catch {
        // leave malformed JSON untouched
      }
    }
  }

  deleteCharacter(characterId: string): number {
    return this.transaction(() => {
      const changes = this.db
        .prepare<[string]>('DELETE FROM characters WHERE id = ?')
        .run(characterId).changes;
      if (changes > 0) {
        this.purgeCharacterReferences(characterId);
      }
      return changes;
    });
  }

  upsertCharacterSnapshot(
    snapshot: Omit<CharacterSnapshotRecord, 'createdAt'>
  ): CharacterSnapshotRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const permanentTraitsJson = snapshot.permanentTraitsJson ?? '[]';
      const asymmetricBeliefsJson = snapshot.asymmetricBeliefsJson ?? '[]';
      this.db
        .prepare<
          [
            string,
            string,
            number,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            string,
            number,
            string | null,
            number
          ]
        >(
          `INSERT INTO character_snapshots (
            id, character_id, effective_chapter_index, location, power_realm,
            physical_mental_status, inventory_json, relationships_json, known_secrets_json,
            permanent_traits_json, asymmetric_beliefs_json,
            is_alive, source_chapter_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(character_id, effective_chapter_index) DO UPDATE SET
            location = excluded.location,
            power_realm = excluded.power_realm,
            physical_mental_status = excluded.physical_mental_status,
            inventory_json = excluded.inventory_json,
            relationships_json = excluded.relationships_json,
            known_secrets_json = excluded.known_secrets_json,
            permanent_traits_json = excluded.permanent_traits_json,
            asymmetric_beliefs_json = excluded.asymmetric_beliefs_json,
            is_alive = excluded.is_alive,
            source_chapter_id = excluded.source_chapter_id`
        )
        .run(
          snapshot.id,
          snapshot.characterId,
          snapshot.effectiveChapterIndex,
          snapshot.location,
          snapshot.powerRealm,
          snapshot.physicalMentalStatus,
          snapshot.inventoryJson,
          snapshot.relationshipsJson,
          snapshot.knownSecretsJson,
          permanentTraitsJson,
          asymmetricBeliefsJson,
          snapshot.isAlive ? 1 : 0,
          snapshot.sourceChapterId,
          now
        );

      const stored = this.db
        .prepare<[string, number], CharacterSnapshotRow>(
          `SELECT * FROM character_snapshots
           WHERE character_id = ? AND effective_chapter_index = ?`
        )
        .get(snapshot.characterId, snapshot.effectiveChapterIndex);

      if (!stored) {
        throw new Error(
          `Failed to reload saved snapshot for character "${snapshot.characterId}" at chapter ${snapshot.effectiveChapterIndex}`
        );
      }

      return this.mapSnapshot(stored);
    });
  }

  getLatestSnapshotBeforeChapter(
    characterId: string,
    chapterIndex: number
  ): CharacterSnapshotRecord | null {
    const row = this.db
      .prepare<[string, number], CharacterSnapshotRow>(
        `SELECT * FROM character_snapshots
         WHERE character_id = ? AND effective_chapter_index < ?
         ORDER BY effective_chapter_index DESC
         LIMIT 1`
      )
      .get(characterId, chapterIndex);
    return row ? this.mapSnapshot(row) : null;
  }

  listCharacterSnapshots(characterId: string): CharacterSnapshotRecord[] {
    const rows = this.db
      .prepare<[string], CharacterSnapshotRow>(
        `SELECT * FROM character_snapshots
         WHERE character_id = ?
         ORDER BY effective_chapter_index ASC`
      )
      .all(characterId);
    return rows.map((row) => this.mapSnapshot(row));
  }

  listLatestSnapshotsBeforeChapter(
    chapterIndex: number
  ): CharacterSnapshotRecord[] {
    const rows = this.db
      .prepare<[number], CharacterSnapshotRow>(
        `SELECT s.* FROM character_snapshots s
         INNER JOIN (
           SELECT character_id, MAX(effective_chapter_index) AS max_ch
           FROM character_snapshots
           WHERE effective_chapter_index < ?
           GROUP BY character_id
         ) latest
           ON s.character_id = latest.character_id
          AND s.effective_chapter_index = latest.max_ch
         ORDER BY s.character_id ASC`
      )
      .all(chapterIndex);
    return rows.map((row) => this.mapSnapshot(row));
  }

  deleteCharacterSnapshotsByChapter(
    chapterIndex: number,
    sourceChapterId?: string
  ): number {
    if (sourceChapterId !== undefined) {
      return this.db
        .prepare<[number, string]>(
          `DELETE FROM character_snapshots
           WHERE effective_chapter_index = ? AND source_chapter_id = ?`
        )
        .run(chapterIndex, sourceChapterId).changes;
    }
    return this.db
      .prepare<[number]>(
        'DELETE FROM character_snapshots WHERE effective_chapter_index = ?'
      )
      .run(chapterIndex).changes;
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
    return rows.map((row) => this.mapLoreRow(row));
  }

  listLoreEntriesByCharacter(characterId: string): LoreEntryRecord[] {
    const rows = this.db
      .prepare<[string], LoreRow>(
        'SELECT * FROM lore_entries WHERE owner_character_id = ? ORDER BY insertion_order ASC, title ASC'
      )
      .all(characterId);
    return rows.map((row) => this.mapLoreRow(row));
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
    return row ? this.mapLoreCandidateRow(row) : null;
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
    return rows.map((row) => this.mapLoreCandidateRow(row));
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
    return row ? this.mapReplanProposalRow(row) : null;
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
    return rows.map((row) => this.mapReplanProposalRow(row));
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
    return row ? this.mapMemoryChunkRow(row) : null;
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
    const map = new Map(rows.map((row) => [row.id, this.mapMemoryChunkRow(row)]));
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
    return rows.map((row) => this.mapMemoryChunkRow(row));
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
        for (const lore of this.listLoreEntriesByCharacter(draftId)) {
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
        this.purgeCharacterReferences(draftId);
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

  private mapBook(row: BookRow): BookRecord {
    return {
      id: row.id,
      title: row.title,
      genrePreset: row.genre_preset as GenrePresetId,
      povMode: row.pov_mode as PovMode,
      targetTotalWords: row.target_total_words,
      targetChapterWords: row.target_chapter_words,
      worldRulesJson: row.world_rules_json,
      masterOutlineJson: row.master_outline_json,
      masterOutlineStatus: row.master_outline_status as 'draft' | 'approved',
      styleProfileJson: row.style_profile_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapVolume(row: VolumeRow): VolumeRecord {
    return {
      id: row.id,
      bookId: row.book_id,
      volumeIndex: row.volume_index,
      title: row.title,
      arcGoal: row.arc_goal,
      outlineJson: row.outline_json,
      outlineStatus: row.outline_status as ApprovalStatus,
      summaryText: row.summary_text,
      budgetLimitUsd: row.budget_limit_usd
    };
  }

  private mapChapter(row: ChapterRow): ChapterRecord {
    return {
      id: row.id,
      volumeId: row.volume_id,
      chapterIndex: row.chapter_index,
      title: row.title,
      outlineBrief: row.outline_brief,
      chapterHook: row.chapter_hook ?? '',
      featuredCharactersJson: row.featured_characters_json ?? '[]',
      foreshadowingActionsJson: row.foreshadowing_actions_json ?? '[]',
      beatsJson: row.beats_json,
      activeVersionId: row.active_version_id,
      status: row.status as ChapterStatus,
      summaryShort: row.summary_short,
      wordCount: row.word_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapChapterVersion(row: ChapterVersionRow): ChapterVersionRecord {
    return {
      id: row.id,
      chapterId: row.chapter_id,
      versionNo: row.version_no,
      source: row.source as ChapterVersionSource,
      contentMd: row.content_md,
      contextManifestJson: row.context_manifest_json,
      criticReportJson: row.critic_report_json,
      modelUsed: row.model_used,
      tokenUsageJson: row.token_usage_json,
      createdAt: row.created_at
    };
  }

  private mapCharacter(row: CharacterRow): CharacterRecord {
    return {
      id: row.id,
      name: row.name,
      aliasesJson: row.aliases_json,
      roleTier: row.role_tier as RoleTier,
      coreCardV2Json: row.core_card_v2_json,
      avatarPng: row.avatar_png ? new Uint8Array(row.avatar_png) : null,
      arcPlanJson: row.arc_plan_json,
      isActive: row.is_active === 1,
      isDraft: row.is_draft === 1,
      sourceChapterIndex: row.source_chapter_index,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapSnapshot(row: CharacterSnapshotRow): CharacterSnapshotRecord {
    return {
      id: row.id,
      characterId: row.character_id,
      effectiveChapterIndex: row.effective_chapter_index,
      location: row.location,
      powerRealm: row.power_realm,
      physicalMentalStatus: row.physical_mental_status,
      inventoryJson: row.inventory_json,
      relationshipsJson: row.relationships_json,
      knownSecretsJson: row.known_secrets_json,
      permanentTraitsJson: row.permanent_traits_json ?? '[]',
      asymmetricBeliefsJson: row.asymmetric_beliefs_json ?? '[]',
      isAlive: row.is_alive === 1,
      sourceChapterId: row.source_chapter_id,
      createdAt: row.created_at
    };
  }

  private mapLoreRow(row: LoreRow): LoreEntryRecord {
    return {
      id: row.id,
      category: row.category as LoreCategory,
      title: row.title,
      keysJson: row.keys_json,
      secondaryKeysJson: row.secondary_keys_json,
      content: row.content,
      constant: row.constant === 1,
      selective: row.selective === 1,
      insertionOrder: row.insertion_order,
      tokenEstimate: row.token_estimate,
      unlockedChapterIndex: row.unlocked_chapter_index,
      enabled: row.enabled === 1,
      ownerCharacterId: row.owner_character_id,
      v2MetaJson: row.v2_meta_json
    };
  }

  private mapLoreCandidateRow(row: LoreCandidateRow): LoreCandidateRecord {
    return {
      id: row.id,
      kind: row.kind === 'update' ? 'update' : 'new',
      targetLoreId: row.target_lore_id,
      appendKeysJson: row.append_keys_json,
      similarityScore: row.similarity_score,
      similarLoreId: row.similar_lore_id,
      similarLoreTitle: row.similar_lore_title,
      similarityModel: row.similarity_model,
      category: row.category as LoreCategory,
      title: row.title,
      keysJson: row.keys_json,
      secondaryKeysJson: row.secondary_keys_json,
      content: row.content,
      sourceChapterId: row.source_chapter_id,
      sourceChapterIndex: row.source_chapter_index,
      status: row.status as LoreCandidateStatus,
      resolvedLoreId: row.resolved_lore_id,
      reviewNote: row.review_note,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapReplanProposalRow(row: ReplanProposalRow): ReplanProposalRecord {
    return {
      id: row.id,
      volumeId: row.volume_id,
      triggerChapterIndex: row.trigger_chapter_index,
      startChapterIndex: row.start_chapter_index,
      endChapterIndex: row.end_chapter_index,
      rationale: row.rationale,
      itemsJson: row.items_json,
      status: row.status as ReplanProposalStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapMemoryChunkRow(row: MemoryChunkRow): MemoryChunkRecord {
    return {
      id: row.id,
      sourceType: row.source_type as MemoryChunkSourceType,
      sourceId: row.source_id,
      chapterIndex: row.chapter_index,
      chunkText: row.chunk_text,
      segmentedTokens: row.segmented_tokens,
      embeddingModel: row.embedding_model,
      embeddingDim: row.embedding_dim,
      embeddingBlob: row.embedding_blob ? new Uint8Array(row.embedding_blob) : null
    };
  }

  listStyleSamples(): StyleSampleRecord[] {
    const rows = this.db
      .prepare<
        [],
        {
          id: string;
          title: string;
          scene_tag: string;
          content: string;
          source_chapter_index: number | null;
          pinned: number;
          enabled: number;
          created_at: number;
          updated_at: number;
        }
      >(
        'SELECT * FROM style_samples ORDER BY pinned DESC, updated_at DESC, id ASC'
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      sceneTag: row.scene_tag as StyleSampleTag,
      content: row.content,
      sourceChapterIndex: row.source_chapter_index,
      pinned: row.pinned === 1,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  upsertStyleSample(
    sample: Omit<StyleSampleRecord, 'createdAt' | 'updatedAt'>
  ): StyleSampleRecord {
    const now = this.clock.nowMs();
    const existing = this.db
      .prepare<[string], { created_at: number }>(
        'SELECT created_at FROM style_samples WHERE id = ?'
      )
      .get(sample.id);
    const createdAt = existing?.created_at ?? now;

    this.db
      .prepare<
        [string, string, string, string, number | null, number, number, number, number]
      >(
        `INSERT INTO style_samples (
          id, title, scene_tag, content, source_chapter_index, pinned, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          scene_tag = excluded.scene_tag,
          content = excluded.content,
          source_chapter_index = excluded.source_chapter_index,
          pinned = excluded.pinned,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`
      )
      .run(
        sample.id,
        sample.title,
        sample.sceneTag,
        sample.content,
        sample.sourceChapterIndex,
        sample.pinned ? 1 : 0,
        sample.enabled ? 1 : 0,
        createdAt,
        now
      );

    return {
      ...sample,
      createdAt,
      updatedAt: now
    };
  }

  deleteStyleSample(sampleId: string): number {
    return this.db
      .prepare<[string]>('DELETE FROM style_samples WHERE id = ?')
      .run(sampleId).changes;
  }

  listPromptOverrides(): PromptTemplateRecord[] {
    const rows = this.db
      .prepare<
        [],
        {
          prompt_key: string;
          preset_id: string;
          system_template: string;
          user_template: string;
          version_no: number;
          note: string;
          updated_at: number;
        }
      >('SELECT * FROM book_prompt_overrides ORDER BY prompt_key ASC')
      .all();
    return rows.map((row) => ({
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'book',
      presetId: row.preset_id as PromptPresetId,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      versionNo: row.version_no,
      note: row.note,
      updatedAt: row.updated_at
    }));
  }

  getPromptOverride(promptKey: PromptTemplateKey): PromptTemplateRecord | null {
    const row = this.db
      .prepare<
        [string],
        {
          prompt_key: string;
          preset_id: string;
          system_template: string;
          user_template: string;
          version_no: number;
          note: string;
          updated_at: number;
        }
      >('SELECT * FROM book_prompt_overrides WHERE prompt_key = ?')
      .get(promptKey);
    if (!row) return null;
    return {
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'book',
      presetId: row.preset_id as PromptPresetId,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      versionNo: row.version_no,
      note: row.note,
      updatedAt: row.updated_at
    };
  }

  savePromptOverride(input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const maxVerRow = this.db
        .prepare<[string], { max_ver: number | null }>(
          'SELECT MAX(version_no) AS max_ver FROM book_prompt_history WHERE prompt_key = ?'
        )
        .get(input.promptKey);
      const nextVersion = (maxVerRow?.max_ver ?? 0) + 1;
      const note = (input.note ?? '').trim();

      this.db
        .prepare<
          [string, string, string, string, number, string, number]
        >(
          `INSERT INTO book_prompt_overrides (
            prompt_key, preset_id, system_template, user_template, version_no, note, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(prompt_key) DO UPDATE SET
            preset_id = excluded.preset_id,
            system_template = excluded.system_template,
            user_template = excluded.user_template,
            version_no = excluded.version_no,
            note = excluded.note,
            updated_at = excluded.updated_at`
        )
        .run(
          input.promptKey,
          input.presetId,
          input.systemTemplate,
          input.userTemplate,
          nextVersion,
          note,
          now
        );

      this.db
        .prepare<
          [string, string, string, number, string, string, string, number]
        >(
          `INSERT INTO book_prompt_history (
            id, prompt_key, preset_id, version_no, system_template, user_template, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          randomUUID(),
          input.promptKey,
          input.presetId,
          nextVersion,
          input.systemTemplate,
          input.userTemplate,
          note,
          now
        );

      return {
        promptKey: input.promptKey,
        scope: 'book',
        presetId: input.presetId,
        systemTemplate: input.systemTemplate,
        userTemplate: input.userTemplate,
        versionNo: nextVersion,
        note,
        updatedAt: now
      };
    });
  }

  deletePromptOverride(promptKey: PromptTemplateKey): number {
    return this.db
      .prepare<[string]>('DELETE FROM book_prompt_overrides WHERE prompt_key = ?')
      .run(promptKey).changes;
  }

  listPromptOverrideHistory(
    promptKey: PromptTemplateKey
  ): PromptTemplateHistoryRecord[] {
    const rows = this.db
      .prepare<
        [string],
        {
          id: string;
          prompt_key: string;
          preset_id: string;
          version_no: number;
          system_template: string;
          user_template: string;
          note: string;
          created_at: number;
        }
      >(
        'SELECT * FROM book_prompt_history WHERE prompt_key = ? ORDER BY version_no DESC LIMIT 30'
      )
      .all(promptKey);
    return rows.map((row) => ({
      id: row.id,
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'book',
      presetId: row.preset_id as PromptPresetId,
      versionNo: row.version_no,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      note: row.note,
      createdAt: row.created_at
    }));
  }

  getPromptOverrideHistoryById(
    historyId: string
  ): PromptTemplateHistoryRecord | null {
    const row = this.db
      .prepare<
        [string],
        {
          id: string;
          prompt_key: string;
          preset_id: string;
          version_no: number;
          system_template: string;
          user_template: string;
          note: string;
          created_at: number;
        }
      >('SELECT * FROM book_prompt_history WHERE id = ?')
      .get(historyId);
    if (!row) return null;
    return {
      id: row.id,
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'book',
      presetId: row.preset_id as PromptPresetId,
      versionNo: row.version_no,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      note: row.note,
      createdAt: row.created_at
    };
  }

  listUniqueItems(): UniqueItemRecord[] {
    const rows = this.db
      .prepare<[], UniqueItemRow>('SELECT * FROM unique_items ORDER BY updated_at DESC')
      .all();
    return rows.map(mapUniqueItemRow);
  }

  upsertUniqueItem(item: Omit<UniqueItemRecord, 'updatedAt'>): UniqueItemRecord {
    const now = this.clock.nowMs();
    this.db
      .prepare<[string, string, string, number, string | null, string, string, number, number]>(
        `INSERT INTO unique_items (
          id, name, description, is_unique, current_holder_id, holder_history_json,
          location, last_chapter_index, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          is_unique = excluded.is_unique,
          current_holder_id = excluded.current_holder_id,
          holder_history_json = excluded.holder_history_json,
          location = excluded.location,
          last_chapter_index = excluded.last_chapter_index,
          updated_at = excluded.updated_at`
      )
      .run(
        item.id,
        item.name,
        item.description,
        item.isUnique ? 1 : 0,
        item.currentHolderId,
        item.holderHistoryJson,
        item.location,
        item.lastChapterIndex,
        now
      );
    return { ...item, updatedAt: now };
  }

  deleteUniqueItem(itemId: string): number {
    return this.db
      .prepare<[string]>('DELETE FROM unique_items WHERE id = ?')
      .run(itemId).changes;
  }

  getLoreActivationStateMap(): Record<string, LoreActivationState> {
    const rows = this.db
      .prepare<
        [],
        {
          lore_id: string;
          last_activated_chapter: number;
          sticky_until_chapter: number | null;
          cooldown_until_chapter: number | null;
        }
      >('SELECT * FROM lore_activation_state')
      .all();
    const out: Record<string, LoreActivationState> = {};
    for (const row of rows) {
      out[row.lore_id] = {
        lastActivatedChapter: row.last_activated_chapter,
        ...(row.sticky_until_chapter !== null
          ? { stickyUntilChapter: row.sticky_until_chapter }
          : {}),
        ...(row.cooldown_until_chapter !== null
          ? { cooldownUntilChapter: row.cooldown_until_chapter }
          : {})
      };
    }
    return out;
  }

  saveLoreActivationStateMap(state: Readonly<Record<string, LoreActivationState>>): void {
    this.transaction(() => {
      const stmt = this.db.prepare<
        [string, number, number | null, number | null]
      >(
        `INSERT INTO lore_activation_state (
          lore_id, last_activated_chapter, sticky_until_chapter, cooldown_until_chapter
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(lore_id) DO UPDATE SET
          last_activated_chapter = excluded.last_activated_chapter,
          sticky_until_chapter = excluded.sticky_until_chapter,
          cooldown_until_chapter = excluded.cooldown_until_chapter`
      );
      for (const [loreId, entry] of Object.entries(state)) {
        stmt.run(
          loreId,
          entry.lastActivatedChapter,
          entry.stickyUntilChapter ?? null,
          entry.cooldownUntilChapter ?? null
        );
      }
    });
  }
}
