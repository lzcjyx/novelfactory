import type { ClockPort } from '@main/domain/ports';
import type { CharacterRecord, CharacterSnapshotRecord } from '@shared/types/domain';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';
import { mapCharacter, mapSnapshot, type CharacterRow, type CharacterSnapshotRow } from './bookRowMappers';

export function purgeCharacterReferences(db: SqliteDatabase, characterId: string): void {
  const snapshots = db
    .prepare<[string], { id: string; relationships_json: string }>(
      `SELECT id, relationships_json FROM character_snapshots
       WHERE instr(relationships_json, ?) > 0`
    )
    .all(characterId);
  const updateSnap = db.prepare<[string, string]>(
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

  const events = db
    .prepare<[string], { id: string; participants_json: string }>(
      `SELECT id, participants_json FROM timeline_events
       WHERE instr(participants_json, ?) > 0`
    )
    .all(characterId);
  const updateEvent = db.prepare<[string, string]>(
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

  const foreshadowRows = db
    .prepare<[string], { id: string; related_character_ids_json: string }>(
      `SELECT id, related_character_ids_json FROM foreshadowing_ledger
       WHERE instr(related_character_ids_json, ?) > 0`
    )
    .all(characterId);
  const updateForeshadow = db.prepare<[string, string]>(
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

export class BookCharacterRepo {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort
  ) {}

  private transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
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
    return row ? mapCharacter(row) : null;
  }

  listCharacters(): CharacterRecord[] {
    const rows = this.db
      .prepare<[], CharacterRow>('SELECT * FROM characters ORDER BY created_at ASC')
      .all();
    return rows.map((row) => mapCharacter(row));
  }

  deleteCharacter(characterId: string): number {
    return this.transaction(() => {
      const changes = this.db
        .prepare<[string]>('DELETE FROM characters WHERE id = ?')
        .run(characterId).changes;
      if (changes > 0) {
        purgeCharacterReferences(this.db, characterId);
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

      return mapSnapshot(stored);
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
    return row ? mapSnapshot(row) : null;
  }

  listCharacterSnapshots(characterId: string): CharacterSnapshotRecord[] {
    const rows = this.db
      .prepare<[string], CharacterSnapshotRow>(
        `SELECT * FROM character_snapshots
         WHERE character_id = ?
         ORDER BY effective_chapter_index ASC`
      )
      .all(characterId);
    return rows.map((row) => mapSnapshot(row));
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
    return rows.map((row) => mapSnapshot(row));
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
}
