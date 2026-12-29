import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { getSchemaVersion, runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { GLOBAL_MIGRATIONS } from '@main/infra/db/migrations/globalMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { GlobalRepository } from '@main/infra/db/repositories/globalRepository';
import {
  deconstructNarrativeDnaImpl,
  mountStyleSkillPackToBookImpl
} from '@main/app/workspace/narrativeDnaService';
import type { SecretVaultPort } from '@main/domain/ports';
import type { OpenedBookContext } from '@main/app/workspace/types';

const mockVault: SecretVaultPort = {
  isEncryptionAvailable: () => true,
  encrypt: (v) => `enc:${v}`,
  decrypt: (v) => v.replace(/^enc:/, '')
};

describe('V5 P2: Migration v8/v3 & Narrative DNA persistence/mounting', () => {
  it('upgrades a v7 book DB to v8 preserving snapshots/timeline and adding unique_items', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS.slice(0, 7));
      expect(getSchemaVersion(db)).toBe(7);

      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b1',
        title: '长夜录',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 5500,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'draft',
        styleProfileJson: '{}'
      });
      const char = repo.upsertCharacter({
        id: 'c1',
        name: '陆沉',
        aliasesJson: '[]',
        roleTier: 'protagonist',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });

      const applied = runSqliteMigrations(db, BOOK_MIGRATIONS);
      expect(applied.map((m) => m.version)).toContain(8);
      expect(getSchemaVersion(db)).toBe(BOOK_MIGRATIONS.length);

      const snap = repo.upsertCharacterSnapshot({
        id: 's1',
        characterId: char.id,
        effectiveChapterIndex: 1,
        location: '孤城',
        powerRealm: '筑基中期',
        physicalMentalStatus: '完好',
        inventoryJson: '["玄铁印"]',
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        permanentTraitsJson: JSON.stringify(['左臂断']),
        asymmetricBeliefsJson: JSON.stringify([
          { topic: '师父生死', beliefState: 'false_belief', note: '误以为师父已死' }
        ]),
        isAlive: true,
        sourceChapterId: null
      });
      expect(JSON.parse(snap.permanentTraitsJson ?? '[]')).toEqual(['左臂断']);
      expect(JSON.parse(snap.asymmetricBeliefsJson ?? '[]')[0].beliefState).toBe('false_belief');

      const ev = repo.createTimelineEvent({
        id: 'e1',
        chapterIndex: 1,
        storyTimeLabel: '冬月初一',
        location: '孤城',
        eventSummary: '出发',
        participantsJson: '["c1"]',
        storyDayOffset: 1,
        timeSlot: 'night'
      });
      expect(ev.storyDayOffset).toBe(1);
      expect(repo.listTimelineEvents()[0]?.timeSlot).toBe('night');

      const item = repo.upsertUniqueItem({
        id: 'i1',
        name: '玄铁印',
        description: '唯一掌门信物',
        isUnique: true,
        currentHolderId: char.id,
        holderHistoryJson: '[]',
        location: '孤城',
        lastChapterIndex: 1
      });
      expect(item.isUnique).toBe(true);
      expect(repo.listUniqueItems()).toHaveLength(1);
      expect(repo.deleteUniqueItem(item.id)).toBe(1);
      expect(repo.listUniqueItems()).toHaveLength(0);
      expect(book.id).toBe('b1');
    } finally {
      db.close();
    }
  });

  it('persists Narrative DNA pack in global.sqlite v3 and mounts it cleanly onto a book', async () => {
    const gDb = openSqliteDatabase(':memory:');
    const bDb = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(gDb, GLOBAL_MIGRATIONS);
      runSqliteMigrations(bDb, BOOK_MIGRATIONS);
      expect(getSchemaVersion(gDb)).toBe(GLOBAL_MIGRATIONS.length);

      const globalRepo = new GlobalRepository(gDb, mockVault);
      const bookRepo = new BookRepository(bDb);
      const book = bookRepo.createBook({
        id: 'b2',
        title: '新书',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 500_000,
        targetChapterWords: 5500,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'draft',
        styleProfileJson: '{}'
      });

      const sampleChapter =
        `第1章 雪夜\n\n` +
        `寒风卷着雪片砸进院子，他指节微微泛白，缓缓按住腰间铁尺冷笑道：“今晚谁都别想离开。”廊下灯笼摇曳不停，他指节微微泛白，眼底寒意一点点凝成薄霜，连呼吸都压得极轻。\n\n` +
        `第2章 暗巷\n\n` +
        `黑影一闪而过，他指节微微泛白，退入破庙深处屏住呼吸，指节微微泛白地盯着门缝外缓缓逼近的脚步声。冷雨顺着瓦檐滴进泥水，他指节微微泛白，到底是谁跟踪至此？\n\n`;

      const saved = await deconstructNarrativeDnaImpl({
        globalRepo,
        clock: { nowMs: () => 1000 },
        name: '冷峻雪夜包',
        sourceTitle: '参考样书',
        genreHint: '玄幻',
        sourceText: sampleChapter,
        useLlm: false
      });

      expect(globalRepo.listStyleSkillPacks()).toHaveLength(1);

      const mounted = mountStyleSkillPackToBookImpl({
        globalRepo,
        ctx: { repo: bookRepo } as OpenedBookContext,
        bookId: book.id,
        packId: saved.id
      });
      expect(mounted.addedSamples).toBeGreaterThanOrEqual(1);
      expect(mounted.mergedBannedPhrases).toBeGreaterThanOrEqual(1);

      const updatedBook = bookRepo.getBook(book.id)!;
      const profile = JSON.parse(updatedBook.styleProfileJson) as {
        mountedSkillPackId?: string;
        bannedPhrases?: string[];
      };
      expect(profile.mountedSkillPackId).toBe(saved.id);
      expect(profile.bannedPhrases?.some((p) => p.includes('指节'))).toBe(true);
    } finally {
      gDb.close();
      bDb.close();
    }
  });
});
