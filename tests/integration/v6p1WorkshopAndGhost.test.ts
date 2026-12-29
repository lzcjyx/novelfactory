import { describe, expect, it, vi } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import {
  ghostCompleteProseImpl,
  workshopChatImpl,
  workshopCreateLoreCandidateImpl
} from '@main/app/workspace/workshopChatService';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type { OpenedBookContext } from '@main/app/workspace/types';

describe('V6 P1: Workshop Chat (anti-spoiler) & CodeMirror Ghost Text completion', () => {
  it('mounts strictly pre-chapter snapshot in character interview mode and excludes future spoilers', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b-ws',
        title: '雾都旧账',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        worldRulesJson: '{"rule":"严禁穿越"}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      const char = repo.upsertCharacter({
        id: 'c1',
        name: '沈烬',
        aliasesJson: '[]',
        roleTier: 'protagonist',
        coreCardV2Json: JSON.stringify({ data: { description: '冷静账房' } }),
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });
      repo.upsertCharacterSnapshot({
        id: 's1',
        characterId: char.id,
        effectiveChapterIndex: 2,
        location: '北街当铺',
        powerRealm: '凡人',
        physicalMentalStatus: '右腕灼痛',
        inventoryJson: '["铜秤"]',
        relationshipsJson: '[]',
        knownSecretsJson: '["旧账缺页"]',
        isAlive: true,
        sourceChapterId: null
      });
      repo.upsertCharacterSnapshot({
        id: 's2',
        characterId: char.id,
        effectiveChapterIndex: 10,
        location: '皇城地牢',
        powerRealm: '宗师',
        physicalMentalStatus: '重伤',
        inventoryJson: '[]',
        relationshipsJson: '[]',
        knownSecretsJson: '["终极大反转剧透"]',
        isAlive: true,
        sourceChapterId: null
      });

      const generateTextForRole = vi.fn().mockResolvedValue({
        text: '“这页账，还轮不到外人翻。”',
        model: 'mock-writer',
        costUsd: 0.0004
      });
      const res = await workshopChatImpl({
        ctx: { repo } as OpenedBookContext,
        modelRouter: { generateTextForRole } as unknown as ModelRouter,
        bookId: book.id,
        mode: 'character_interview',
        chapterIndex: 5,
        characterId: char.id,
        messages: [{ role: 'user', content: '你现在在哪里，知道什么秘密？' }]
      });

      expect(res.reply).toContain('这页账');
      const sentReq = generateTextForRole.mock.calls[0]![1] as { systemPrompt: string };
      expect(sentReq.systemPrompt).toContain('北街当铺');
      expect(sentReq.systemPrompt).toContain('旧账缺页');
      expect(sentReq.systemPrompt).not.toContain('皇城地牢');
      expect(sentReq.systemPrompt).not.toContain('终极大反转剧透');
    } finally {
      db.close();
    }
  });

  it('generates concise inline ghost completion from cursor prefix', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b-ghost',
        title: '长夜',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      const vol = repo.createVolume({
        id: 'v1',
        bookId: book.id,
        volumeIndex: 1,
        title: '卷一',
        arcGoal: '开篇',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: null
      });
      const ch = repo.createChapter({
        id: 'ch1',
        volumeId: vol.id,
        chapterIndex: 1,
        title: '断灯',
        outlineBrief: '',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      const mockRouter = {
        generateTextForRole: vi.fn().mockResolvedValue({
          text: '灯芯噼啪一爆，门缝外骤然浮出半截沾血的铁尺。',
          model: 'mock-fast',
          costUsd: 0.0001
        })
      } as unknown as ModelRouter;

      const out = await ghostCompleteProseImpl({
        ctx: { repo } as OpenedBookContext,
        modelRouter: mockRouter,
        bookId: book.id,
        chapterId: ch.id,
        prefixText: '雨声越砸越急，陆沉缓缓抬手按住了桌角那盏孤灯。'
      });
      expect(out.completion).toContain('灯芯');
    } finally {
      db.close();
    }
  });

  it('persists Workshop Chat insight as a pending LoreCandidate for human review', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b-lc',
        title: '雾都',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 80_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      const created = workshopCreateLoreCandidateImpl({
        ctx: { repo } as OpenedBookContext,
        bookId: book.id,
        chapterIndex: 4,
        title: '铜秤铁律',
        category: 'rule',
        content: '北街当铺的铜秤只在子夜校对死账。'
      });
      expect(created.status).toBe('pending');
      expect(created.title).toBe('铜秤铁律');
      expect(repo.listLoreCandidates('pending')).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
