import { describe, expect, it } from 'vitest';
import {
  buildBeatExpansionPrompt,
  buildCriticRepairPrompt,
  buildProseWriterPrompt,
  buildTargetedPatchRepairPrompt
} from '@main/domain/prompts';
import {
  exportCharacterToCharx,
  importCharxToBook
} from '@main/infra/formats/charxArchive';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';

describe('V6 P0: Full 4-way cache prefix parity & CharX ZIP round-trip', () => {
  it('produces byte-identical systemPrompt across initial write, beat expand, patch repair, and full critic repair', () => {
    const shared = {
      povMode: 'third_limited' as const,
      bannedPhrasesList: '仿佛、不由得',
      styleFewShotSamples: '【固定样章】\n雨砸青石，他攥紧铁尺不语。',
      p0WorldRules: '禁用法术无代价瞬移。'
    };

    const write = buildProseWriterPrompt({
      ...shared,
      minWords: 2000,
      maxWords: 3000,
      p2TriggeredLore: '',
      p1CharacterCardsAndSnapshots: '',
      p1OpenForeshadowing: '',
      p2RollingSummaries: '',
      p3RagMemories: '',
      prevChapterTailProse: '',
      chapterIndex: 1,
      chapterTitle: '开篇',
      chapterBeatsFormatted: '1. 冲突'
    });
    const expand = buildBeatExpansionPrompt({
      ...shared,
      chapterIndex: 1,
      chapterTitle: '开篇',
      beatFormatted: '1. 冲突',
      currentDraft: '旧句',
      currentWords: 2,
      minWords: 200,
      maxWords: 400,
      worldRulesAndLore: '',
      characterSnapshots: ''
    });
    const patch = buildTargetedPatchRepairPrompt({
      ...shared,
      chapterIndex: 1,
      chapterTitle: '开篇',
      hunkIndex: 1,
      totalHunks: 1,
      targetText: '旧句',
      targetWords: 2,
      minWords: 1,
      maxWords: 20,
      issues: [],
      localRuleWarnings: [],
      worldRulesAndLore: '',
      characterSnapshots: ''
    });
    const fullRepair = buildCriticRepairPrompt({
      ...shared,
      minWords: 2000,
      maxWords: 3000,
      chapterIndex: 1,
      chapterTitle: '开篇',
      originalDraft: '旧稿',
      criticIssues: [],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      worldRulesAndLore: '',
      characterSnapshots: '',
      beatsFormatted: '1. 冲突'
    });

    expect(expand.systemPrompt).toBe(write.systemPrompt);
    expect(patch.systemPrompt).toBe(write.systemPrompt);
    expect(fullRepair.systemPrompt).toBe(write.systemPrompt);
  });

  it('round-trips a SillyTavern CharX (.charx) ZIP archive with embedded avatar and timed lore', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const char = repo.upsertCharacter({
        id: 'c1',
        name: '林晚照',
        aliasesJson: '["晚照"]',
        roleTier: 'major',
        coreCardV2Json: JSON.stringify({ data: { description: '剑修', first_mes: '“出剑吧。”' } }),
        avatarPng: fakePng,
        arcPlanJson: '{}',
        isActive: true
      });
      repo.upsertLoreEntry({
        id: 'l1',
        category: 'magic_tech',
        title: '残雪剑诀',
        keysJson: '["残雪"]',
        secondaryKeysJson: '[]',
        content: '极寒剑法。',
        constant: false,
        selective: false,
        insertionOrder: 20,
        tokenEstimate: 10,
        unlockedChapterIndex: 0,
        enabled: true,
        ownerCharacterId: char.id,
        v2MetaJson: JSON.stringify({ sticky: 2, cooldown: 3, prevent_recursion: true })
      });

      const exported = exportCharacterToCharx({
        character: char,
        loreEntries: repo.listLoreEntriesByCharacter(char.id),
        includeWorldBook: true
      });
      expect(exported.suggestedFileName.endsWith('.charx')).toBe(true);

      const imported = importCharxToBook(repo, exported.buffer, { unlockedChapterIndex: 1 });
      expect(imported.character.name).toBe('林晚照');
      expect(imported.hasAvatar).toBe(true);
      expect(imported.importedLoreCount).toBe(1);
    } finally {
      db.close();
    }
  });
});
