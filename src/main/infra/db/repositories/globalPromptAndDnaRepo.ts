import { randomUUID } from 'node:crypto';
import type { ClockPort } from '@main/domain/ports';
import type {
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  StyleSkillPackRecord
} from '@shared/types/domain';
import type { SqliteDatabase } from '../sqliteConnection';
import {
  mapStyleSkillPackRow,
  type StyleSkillPackRow
} from './structuredStateHelpers';

export function listPromptTemplatesImpl(db: SqliteDatabase): PromptTemplateRecord[] {
  const rows = db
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
    >('SELECT * FROM prompt_templates ORDER BY prompt_key ASC')
    .all();
  return rows.map((row) => ({
    promptKey: row.prompt_key as PromptTemplateKey,
    scope: 'global',
    presetId: row.preset_id as PromptPresetId,
    systemTemplate: row.system_template,
    userTemplate: row.user_template,
    versionNo: row.version_no,
    note: row.note,
    updatedAt: row.updated_at
  }));
}

export function getPromptTemplateImpl(
  db: SqliteDatabase,
  promptKey: PromptTemplateKey
): PromptTemplateRecord | null {
  const row = db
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
    >('SELECT * FROM prompt_templates WHERE prompt_key = ?')
    .get(promptKey);
  if (!row) return null;
  return {
    promptKey: row.prompt_key as PromptTemplateKey,
    scope: 'global',
    presetId: row.preset_id as PromptPresetId,
    systemTemplate: row.system_template,
    userTemplate: row.user_template,
    versionNo: row.version_no,
    note: row.note,
    updatedAt: row.updated_at
  };
}

export function savePromptTemplateImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  transaction: <T>(fn: () => T) => T,
  input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }
): PromptTemplateRecord {
  return transaction(() => {
    const now = clock.nowMs();
    const maxVerRow = db
      .prepare<[string], { max_ver: number | null }>(
        'SELECT MAX(version_no) AS max_ver FROM prompt_template_history WHERE prompt_key = ?'
      )
      .get(input.promptKey);
    const nextVersion = (maxVerRow?.max_ver ?? 0) + 1;
    const note = (input.note ?? '').trim();

    db.prepare<[string, string, string, string, number, string, number]>(
      `INSERT INTO prompt_templates (
        prompt_key, preset_id, system_template, user_template, version_no, note, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(prompt_key) DO UPDATE SET
        preset_id = excluded.preset_id,
        system_template = excluded.system_template,
        user_template = excluded.user_template,
        version_no = excluded.version_no,
        note = excluded.note,
        updated_at = excluded.updated_at`
    ).run(
      input.promptKey,
      input.presetId,
      input.systemTemplate,
      input.userTemplate,
      nextVersion,
      note,
      now
    );

    db.prepare<[string, string, string, number, string, string, string, number]>(
      `INSERT INTO prompt_template_history (
        id, prompt_key, preset_id, version_no, system_template, user_template, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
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
      scope: 'global',
      presetId: input.presetId,
      systemTemplate: input.systemTemplate,
      userTemplate: input.userTemplate,
      versionNo: nextVersion,
      note,
      updatedAt: now
    };
  });
}

export function deletePromptTemplateImpl(
  db: SqliteDatabase,
  promptKey: PromptTemplateKey
): number {
  return db
    .prepare<[string]>('DELETE FROM prompt_templates WHERE prompt_key = ?')
    .run(promptKey).changes;
}

export function listPromptTemplateHistoryImpl(
  db: SqliteDatabase,
  promptKey: PromptTemplateKey
): PromptTemplateHistoryRecord[] {
  const rows = db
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
      'SELECT * FROM prompt_template_history WHERE prompt_key = ? ORDER BY version_no DESC LIMIT 30'
    )
    .all(promptKey);
  return rows.map((row) => ({
    id: row.id,
    promptKey: row.prompt_key as PromptTemplateKey,
    scope: 'global',
    presetId: row.preset_id as PromptPresetId,
    versionNo: row.version_no,
    systemTemplate: row.system_template,
    userTemplate: row.user_template,
    note: row.note,
    createdAt: row.created_at
  }));
}

export function getPromptTemplateHistoryByIdImpl(
  db: SqliteDatabase,
  historyId: string
): PromptTemplateHistoryRecord | null {
  const row = db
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
    >('SELECT * FROM prompt_template_history WHERE id = ?')
    .get(historyId);
  if (!row) return null;
  return {
    id: row.id,
    promptKey: row.prompt_key as PromptTemplateKey,
    scope: 'global',
    presetId: row.preset_id as PromptPresetId,
    versionNo: row.version_no,
    systemTemplate: row.system_template,
    userTemplate: row.user_template,
    note: row.note,
    createdAt: row.created_at
  };
}

export function listStyleSkillPacksImpl(db: SqliteDatabase): StyleSkillPackRecord[] {
  const rows = db
    .prepare<[], StyleSkillPackRow>(
      'SELECT * FROM style_skill_packs ORDER BY updated_at DESC'
    )
    .all();
  return rows.map(mapStyleSkillPackRow);
}

export function getStyleSkillPackImpl(
  db: SqliteDatabase,
  packId: string
): StyleSkillPackRecord | null {
  const row = db
    .prepare<[string], StyleSkillPackRow>(
      'SELECT * FROM style_skill_packs WHERE id = ?'
    )
    .get(packId);
  return row ? mapStyleSkillPackRow(row) : null;
}

export function saveStyleSkillPackImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  input: Omit<StyleSkillPackRecord, 'createdAt' | 'updatedAt'>
): StyleSkillPackRecord {
  const now = clock.nowMs();
  const existing = getStyleSkillPackImpl(db, input.id);
  const createdAt = existing?.createdAt ?? now;
  db.prepare<[string, string, string, string, string, number, number]>(
    `INSERT INTO style_skill_packs (
      id, name, source_title, genre_hint, pack_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      source_title = excluded.source_title,
      genre_hint = excluded.genre_hint,
      pack_json = excluded.pack_json,
      updated_at = excluded.updated_at`
  ).run(
    input.id,
    input.name,
    input.sourceTitle,
    input.genreHint,
    input.packJson,
    createdAt,
    now
  );
  return {
    ...input,
    createdAt,
    updatedAt: now
  };
}

export function deleteStyleSkillPackImpl(
  db: SqliteDatabase,
  packId: string
): number {
  return db
    .prepare<[string]>('DELETE FROM style_skill_packs WHERE id = ?')
    .run(packId).changes;
}
