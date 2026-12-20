import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import {
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import type { AiProviderAdapterPort, SecretVaultPort } from '@main/domain/ports';

const memoryVault: SecretVaultPort = {
  isEncryptionAvailable: () => true,
  encrypt: (plain) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
  decrypt: (cipher) => Buffer.from(cipher.slice(4), 'base64').toString('utf8')
};

describe('Phase 4 Workspace Extensions (Embedding Binding & Manual Outlines)', () => {
  const dirs: string[] = [];
  const dbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      const db = dbs.pop();
      if (db?.open) db.close();
    }
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('switches open book HybridRetriever between Mode B and Mode A immediately on saveEmbeddingBinding', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'nf-phase4-ws-'));
    dirs.push(tempDir);
    const globalDb = openSqliteDatabase(join(tempDir, 'global.sqlite'));
    dbs.push(globalDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);

    const globalRepo = new GlobalRepository(globalDb, memoryVault);
    globalRepo.saveProvider({
      id: 'emb-p',
      name: 'Mock Embedding Provider',
      providerType: 'openai',
      apiKey: 'sk-mock-1234567890',
      isEnabled: true
    });

    const embedSpy = vi.fn(async () => ({
      vectors: [new Float32Array([0.8, 0.2, 0.1])],
      dimensions: 3,
      model: 'text-embedding-3-small',
      providerId: 'emb-p',
      usage: { promptTokens: 5, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 5 },
      costUsd: 0.0001
    }));

    const fakeAdapter: AiProviderAdapterPort = {
      supports: (t) => t === 'openai',
      generateText: vi.fn(),
      generateStream: vi.fn(),
      generateStructuredJson: vi.fn(),
      embedContent: embedSpy
    };

    const router = ModelRouter.fromGlobalRepository(globalRepo, {
      adapters: [fakeAdapter]
    });
    const wm = new BookWorkspaceManager({
      booksRootDir: join(tempDir, 'books'),
      globalRepo,
      modelRouter: router
    });

    try {
      const state = wm.createBook({
        title: '嵌入切换验证',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100000,
        targetChapterWords: 3000
      });

      const ctx = wm.ensureOpened(state.book.id);
      expect(wm.getEmbeddingBindingStatus().effectiveMode).toBe('fts_fallback');

      const chunksModeB = await ctx.retriever.prepareTextChunks({
        sourceType: 'chapter_summary',
        sourceId: 'c1',
        chapterIndex: 1,
        text: '青铜秤在矿坑深处微光一闪。'
      });
      expect(chunksModeB[0]?.embeddingModel).toBeNull();
      expect(embedSpy).toHaveBeenCalledTimes(0);

      const enabledStatus = wm.saveEmbeddingBinding({
        providerId: 'emb-p',
        model: 'text-embedding-3-small'
      });
      expect(enabledStatus.effectiveMode).toBe('hybrid');

      const chunksModeA = await ctx.retriever.prepareTextChunks({
        sourceType: 'chapter_summary',
        sourceId: 'c2',
        chapterIndex: 2,
        text: '沈烬踏出黑铁矿区。'
      });
      expect(chunksModeA[0]?.embeddingModel).toBe('text-embedding-3-small');
      expect(embedSpy).toHaveBeenCalledTimes(1);

      // Clearing drops live open retriever back to Mode B cleanly
      const clearedStatus = wm.saveEmbeddingBinding(null);
      expect(clearedStatus.effectiveMode).toBe('fts_fallback');
      const chunksCleared = await ctx.retriever.prepareTextChunks({
        sourceType: 'chapter_summary',
        sourceId: 'c3',
        chapterIndex: 3,
        text: '灰烬飘落。'
      });
      expect(chunksCleared[0]?.embeddingModel).toBeNull();
      expect(embedSpy).toHaveBeenCalledTimes(1);

      // Reject non-existent provider cleanly
      expect(() =>
        wm.saveEmbeddingBinding({ providerId: 'missing-id', model: 'foo' })
      ).toThrow(/does not exist/i);

      // Disabling bound provider falls back automatically on refresh
      wm.saveEmbeddingBinding({
        providerId: 'emb-p',
        model: 'text-embedding-3-small'
      });
      globalRepo.saveProvider({
        id: 'emb-p',
        name: 'Mock Embedding Provider',
        providerType: 'openai',
        isEnabled: false
      });
      wm.refreshAllEmbeddingClients();
      expect(wm.getEmbeddingBindingStatus().effectiveMode).toBe('fts_fallback');

      // Manual volume + chapter creation + export
      const vol = wm.createVolume({
        bookId: state.book.id,
        title: '手建第一卷',
        arcGoal: '测试手动结构'
      });
      const ch = wm.createChapter({
        bookId: state.book.id,
        volumeId: vol.id,
        title: '手建第一章',
        outlineBrief: '测试细纲'
      });
      expect(ch.chapterIndex).toBe(1);
      const exported = wm.exportManuscript({
        bookId: state.book.id,
        format: 'md',
        includeUnwrittenOutline: true
      });
      expect(exported.chapterCount).toBe(1);
      expect(Buffer.from(exported.contentBase64, 'base64').toString('utf8')).toContain(
        '测试细纲'
      );
    } finally {
      wm.closeAll();
    }
  });
});
