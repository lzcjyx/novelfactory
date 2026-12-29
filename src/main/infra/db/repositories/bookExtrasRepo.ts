import { randomUUID } from 'node:crypto';
import type { ClockPort } from '@main/domain/ports';
import type {
  LoreActivationState,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  StyleSampleRecord,
  StyleSampleTag,
  UniqueItemRecord
} from '@shared/types/domain';
import { mapUniqueItemRow, type UniqueItemRow } from './structuredStateHelpers';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';

export class BookExtrasRepo {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort
  ) {}

  private transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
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
