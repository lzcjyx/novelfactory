import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { exportCharacterToCharx, importCharxToBook } from '@main/infra/formats';

describe('V7 P0 Batch 1: CharX round-trip & snapshot traits/beliefs persistence', () => {
  it('round-trips a character with embedded PNG avatar and private lore through .charx', () => {
    const db1 = openSqliteDatabase(':memory:');
    const db2 = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db1, BOOK_MIGRATIONS);
      runSqliteMigrations(db2, BOOK_MIGRATIONS);
      const repo1 = new BookRepository(db1);
      const repo2 = new BookRepository(db2);
      repo1.createBook({
        id: 'b1',
        title: '雾都',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      repo2.createBook({
        id: 'b2',
        title: '导入目标书',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });

      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
      const char = repo1.upsertCharacter({
        id: 'c1',
        name: '沈烬',
        aliasesJson: '["执秤人"]',
        roleTier: 'protagonist',
        coreCardV2Json: JSON.stringify({ data: { name: '沈烬', description: '冷静账房' } }),
        avatarPng: new Uint8Array(fakePng),
        arcPlanJson: '{}',
        isActive: true
      });
      const lore = repo1.upsertLoreEntry({
        id: 'l1',
        category: 'item',
        title: '铜秤',
        keysJson: '["铜秤"]',
        secondaryKeysJson: '[]',
        content: '北街当铺信物。',
        constant: false,
        selective: false,
        insertionOrder: 10,
        tokenEstimate: 12,
        unlockedChapterIndex: 0,
        enabled: true,
        ownerCharacterId: char.id
      });

      const exported = exportCharacterToCharx({
        character: char,
        loreEntries: [lore],
        includeWorldBook: true
      });
      expect(exported.suggestedFileName).toBe('沈烬.charx');

      const imported = importCharxToBook(repo2, exported.buffer);
      expect(imported.character.name).toBe('沈烬');
      expect(imported.hasAvatar).toBe(true);
      expect(imported.importedLoreCount).toBe(1);
      expect(Buffer.from(imported.character.avatarPng ?? [])).toEqual(fakePng);
    } finally {
      db1.close();
      db2.close();
    }
  });

  it('persists permanentTraits and asymmetricBeliefs in character snapshots', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      repo.createBook({
        id: 'b-meta',
        title: '暗潮',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 80_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      const ch = repo.upsertCharacter({
        id: 'c-meta',
        name: '林渊',
        aliasesJson: '[]',
        roleTier: 'protagonist',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });
      repo.upsertCharacterSnapshot({
        id: 's-1',
        characterId: ch.id,
        effectiveChapterIndex: 3,
        location: '码头',
        powerRealm: '二阶',
        physicalMentalStatus: '疲惫',
        inventoryJson: '[]',
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        permanentTraitsJson: JSON.stringify(['左臂断肢']),
        asymmetricBeliefsJson: JSON.stringify([
          { topic: '账本失踪案', beliefState: 'false_belief', note: '误以为师兄叛变' }
        ]),
        isAlive: true,
        sourceChapterId: null
      });

      const list = repo.listCharacterSnapshots(ch.id);
      expect(list).toHaveLength(1);
      expect(JSON.parse(list[0]!.permanentTraitsJson ?? '[]')).toEqual(['左臂断肢']);
      expect(JSON.parse(list[0]!.asymmetricBeliefsJson ?? '[]')[0].beliefState).toBe('false_belief');
    } finally {
      db.close();
    }
  });
});
