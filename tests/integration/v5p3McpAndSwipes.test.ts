import { describe, expect, it, vi } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { LocalMcpServer } from '@main/infra/mcp/localMcpServer';
import {
  adoptChapterSwipeImpl,
  generateChapterSwipesImpl
} from '@main/app/workspace/swipesService';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type { OpenedBookContext } from '@main/app/workspace/types';

describe('V5 P3: Local MCP Server & Critical-Node Swipes', () => {
  it('enforces Bearer token auth, exposes read-only Codex tools, and submits pending proposals only', async () => {
    const db = openSqliteDatabase(':memory:');
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const book = repo.createBook({
      id: 'b-mcp',
      title: 'MCP 测试书',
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
      arcGoal: '入门',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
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
    repo.upsertCharacterSnapshot({
      id: 's1',
      characterId: char.id,
      effectiveChapterIndex: 1,
      location: '孤城',
      powerRealm: '筑基',
      physicalMentalStatus: '完好',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });
    repo.upsertLoreEntry({
      id: 'l1',
      category: 'item',
      title: '玄铁印',
      keysJson: '["玄铁印"]',
      secondaryKeysJson: '[]',
      content: '掌门信物。',
      constant: false,
      selective: false,
      insertionOrder: 10,
      tokenEstimate: 8,
      unlockedChapterIndex: 0,
      enabled: true
    });

    const server = new LocalMcpServer({
      getBookId: () => book.id,
      getRepo: (id) => (id === book.id ? repo : null)
    });

    try {
      const status = await server.start(0);
      expect(status.running).toBe(true);
      expect(status.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(status.token).toBeTruthy();

      // Unauthorized request rejected
      const unauth = await fetch(status.endpoint!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
      expect(unauth.status).toBe(401);

      const callRpc = async (method: string, params?: Record<string, unknown>) => {
        const res = await fetch(status.endpoint!, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${status.token}`
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { result: { content?: Array<{ text: string }>; tools?: unknown[] } };
      };

      const listed = await callRpc('tools/list');
      expect((listed.result.tools ?? []).length).toBe(6);

      const search = await callRpc('tools/call', {
        name: 'search_codex',
        arguments: { query: '玄铁' }
      });
      expect(search.result.content![0]!.text).toContain('玄铁印');

      const snap = await callRpc('tools/call', {
        name: 'get_character_snapshot',
        arguments: { characterName: '陆沉', beforeChapterIndex: 5 }
      });
      expect(snap.result.content![0]!.text).toContain('孤城');

      const proposal = await callRpc('tools/call', {
        name: 'submit_lore_proposal',
        arguments: { title: '北境寒碑', category: 'location', content: '古代碑林。' }
      });
      expect(proposal.result.content![0]!.text).toContain('"status": "pending"');
      expect(repo.listLoreCandidates('pending')).toHaveLength(1);
      // Confirm live lore table was NOT directly mutated by external MCP caller
      expect(repo.listLoreEntries()).toHaveLength(1);

      const outlineProp = await callRpc('tools/call', {
        name: 'submit_outline_proposal',
        arguments: { volumeId: vol.id, rationale: '节奏加快', startChapterIndex: 2, endChapterIndex: 3 }
      });
      expect(outlineProp.result.content![0]!.text).toContain('"status": "pending"');
      expect(repo.listReplanProposals({ status: 'pending' })).toHaveLength(1);

      const stopped = await server.stop();
      expect(stopped.running).toBe(false);
    } finally {
      await server.stop();
      db.close();
    }
  });

  it('generates multiple Swipe candidates without mutating chapter, then adopts selected candidate', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b-swipe',
        title: '抽卡书',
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
        arcGoal: '破局',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: null
      });
      const ch = repo.createChapter({
        id: 'ch1',
        volumeId: vol.id,
        chapterIndex: 1,
        title: '开篇',
        outlineBrief: '冲突开场',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'finalized',
        summaryShort: '',
        wordCount: 10
      });
      const v1 = repo.createChapterVersion({
        id: 'ver1',
        chapterId: ch.id,
        source: 'ai_initial',
        contentMd: '旧正文。',
        contextManifestJson: '{}',
        criticReportJson: null,
        modelUsed: 'mock',
        tokenUsageJson: '{}'
      });
      repo.setActiveChapterVersion(ch.id, v1.id);

      const mockRouter = {
        generateTextForRole: vi
          .fn()
          .mockResolvedValueOnce({ text: '候选一：刀光骤然劈落。', model: 'mock-a', costUsd: 0.001 })
          .mockResolvedValueOnce({ text: '候选二：雪夜灯火熄灭。', model: 'mock-a', costUsd: 0.001 })
      } as unknown as ModelRouter;

      const cands = await generateChapterSwipesImpl({
        ctx: { repo } as OpenedBookContext,
        modelRouter: mockRouter,
        bookId: book.id,
        chapterId: ch.id,
        nodeType: 'golden_opening',
        count: 2
      });
      expect(cands).toHaveLength(2);
      // Chapter version untouched before adoption
      expect(repo.getChapter(ch.id)?.activeVersionId).toBe(v1.id);

      const adopted = adoptChapterSwipeImpl({
        ctx: { repo } as OpenedBookContext,
        chapterId: ch.id,
        contentMd: cands[1]!.contentMd,
        modelUsed: cands[1]!.modelUsed
      });
      expect(repo.getChapter(ch.id)?.activeVersionId).toBe(adopted.id);
      expect(repo.getChapterVersion(adopted.id)?.contentMd).toBe('候选二：雪夜灯火熄灭。');
    } finally {
      db.close();
    }
  });
});
