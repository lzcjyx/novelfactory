import type { ClockPort } from '@main/domain/ports';
import type {
  ChapterRecord,
  ChapterStatus,
  ChapterVersionRecord
} from '@shared/types/domain';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';
import {
  mapChapter,
  mapChapterVersion,
  type ChapterRow,
  type ChapterVersionRow
} from './bookRowMappers';

export function countNonWhitespaceChars(text: string): number {
  return text.replace(/\s+/g, '').length;
}

export class BookChapterRepo {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort
  ) {}

  private transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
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
    return row ? mapChapter(row) : null;
  }

  getChapterByIndex(chapterIndex: number): ChapterRecord | null {
    const row = this.db
      .prepare<[number], ChapterRow>(
        'SELECT * FROM chapters WHERE chapter_index = ?'
      )
      .get(chapterIndex);
    return row ? mapChapter(row) : null;
  }

  listChaptersByVolume(volumeId: string): ChapterRecord[] {
    const rows = this.db
      .prepare<[string], ChapterRow>(
        'SELECT * FROM chapters WHERE volume_id = ? ORDER BY chapter_index ASC'
      )
      .all(volumeId);
    return rows.map((row) => mapChapter(row));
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
    return rows.map((row) => mapChapter(row));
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
      return rows.reverse().map((row) => mapChapter(row));
    }

    const rows = this.db
      .prepare<[number], ChapterRow>(
        `SELECT * FROM chapters
         WHERE chapter_index < ?
         ORDER BY chapter_index ASC`
      )
      .all(chapterIndex);
    return rows.map((row) => mapChapter(row));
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
    return row ? mapChapterVersion(row) : null;
  }

  listChapterVersions(chapterId: string): ChapterVersionRecord[] {
    const rows = this.db
      .prepare<[string], ChapterVersionRow>(
        'SELECT * FROM chapter_versions WHERE chapter_id = ? ORDER BY version_no ASC'
      )
      .all(chapterId);
    return rows.map((row) => mapChapterVersion(row));
  }
}
