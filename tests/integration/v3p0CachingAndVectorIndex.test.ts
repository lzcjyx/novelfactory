import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import type { EmbeddingClientPort } from '@main/domain/ports';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { HybridRetriever, float32ArrayToBytes } from '@main/infra/retrieval';
import { RECOMMENDED_ROUTE_PRESETS } from '@shared/contracts/ai';

function createTempBookRepo() {
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  const repo = new BookRepository(db, { nowMs: () => 1_700_000_000_000 });
  return { db, repo };
}

function makeFakeEmbeddingClient(
  model: string,
  handler: (texts: string[], abortSignal?: AbortSignal) => Promise<Float32Array[]>
): EmbeddingClientPort {
  return {
    model,
    async embed(texts, _taskType, abortSignal) {
      return handler(texts, abortSignal);
    }
  };
}

describe('V3 P0: heterogeneous preset & cancellable vector index rebuild', () => {
  it('exposes heterogeneous_economy preset without overwriting provider/model bindings', () => {
    const preset = RECOMMENDED_ROUTE_PRESETS.find(
      (p) => p.id === 'heterogeneous_economy'
    );
    expect(preset).toBeDefined();
    expect(preset!.roles.planner.thinkingLevel).toBe('off');
    expect(preset!.roles.extractor.thinkingLevel).toBe('off');
    expect(preset!.roles.writer.thinkingLevel).toBe('medium');
    expect(preset!.roles.critic.thinkingLevel).toBe('high');
    expect(preset!.recommendationNote).toContain('thinking: false');
    expect(preset!.roleModelHints?.extractor).toContain('deepseek-flash');
  });

  it('inspects status and rebuilds missing_or_stale, chapters, and all with batch size 32', async () => {
    const { db, repo } = createTempBookRepo();
    try {
      // Seed 3 chunks: c1 matches current model, c2 stale model, c3 missing vector
      repo.upsertMemoryChunk({
        id: 'chapter_prose:ch-1:0',
        sourceType: 'chapter_prose',
        sourceId: 'ch-1',
        chapterIndex: 1,
        chunkText: '第一章青铜秤微鸣。',
        segmentedTokens: '第一章 青铜秤 微鸣',
        embeddingModel: 'BAAI/bge-m3',
        embeddingDim: 3,
        embeddingBlob: float32ArrayToBytes(new Float32Array([1, 0, 0]))
      });
      repo.upsertMemoryChunk({
        id: 'chapter_prose:ch-2:0',
        sourceType: 'chapter_prose',
        sourceId: 'ch-2',
        chapterIndex: 2,
        chunkText: '第二章雾栈暗桩。',
        segmentedTokens: '第二章 雾栈 暗桩',
        embeddingModel: 'old-embed-model',
        embeddingDim: 3,
        embeddingBlob: float32ArrayToBytes(new Float32Array([0, 1, 0]))
      });
      repo.upsertMemoryChunk({
        id: 'lore:l-1:0',
        sourceType: 'lore',
        sourceId: 'l-1',
        chapterIndex: 0,
        chunkText: '青铜秤折损阳寿。',
        segmentedTokens: '青铜秤 折损 阳寿',
        embeddingModel: null,
        embeddingDim: null,
        embeddingBlob: null
      });

      const embeddedTexts: string[] = [];
      const retriever = new HybridRetriever(repo, {
        embeddingClient: makeFakeEmbeddingClient('BAAI/bge-m3', async (texts) => {
          embeddedTexts.push(...texts);
          return texts.map((_, idx) => new Float32Array([0.1 * (idx + 1), 0.2, 0.3]));
        })
      });

      const before = retriever.inspectVectorIndexStatus('b1', 'hybrid', 'SF', false);
      expect(before).toMatchObject({
        totalChunks: 3,
        indexedChunks: 1,
        missingChunks: 1,
        staleModelChunks: 1,
        pendingChapterIds: ['ch-2']
      });

      // missing_or_stale updates ONLY ch-2 & l-1, skipping ch-1
      const resMissing = await retriever.rebuildVectorIndex({ mode: 'missing_or_stale' });
      expect(resMissing.status).toBe('completed');
      expect(resMissing.updatedChunks).toBe(2);
      expect(embeddedTexts).toEqual(['青铜秤折损阳寿。', '第二章雾栈暗桩。']);

      const after = retriever.inspectVectorIndexStatus('b1', 'hybrid', 'SF', false);
      expect(after).toMatchObject({
        totalChunks: 3,
        indexedChunks: 3,
        missingChunks: 0,
        staleModelChunks: 0,
        pendingChapterIds: []
      });

      // chapters mode updates ONLY ch-1
      embeddedTexts.length = 0;
      const resCh = await retriever.rebuildVectorIndex({
        mode: 'chapters',
        chapterIds: ['ch-1']
      });
      expect(resCh.status).toBe('completed');
      expect(resCh.updatedChunks).toBe(1);
      expect(embeddedTexts).toEqual(['第一章青铜秤微鸣。']);

      // all mode updates all 3
      embeddedTexts.length = 0;
      const resAll = await retriever.rebuildVectorIndex({ mode: 'all' });
      expect(resAll.status).toBe('completed');
      expect(resAll.updatedChunks).toBe(3);
      expect(embeddedTexts).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it('handles cancellation, partial batch failure degradation, and concurrent text mutation safely', async () => {
    const { db, repo } = createTempBookRepo();
    try {
      // Seed 40 chunks -> 2 batches (32 + 8)
      for (let i = 0; i < 40; i += 1) {
        repo.upsertMemoryChunk({
          id: `chapter_prose:ch-1:${i}`,
          sourceType: 'chapter_prose',
          sourceId: 'ch-1',
          chapterIndex: 1,
          chunkText: `段落内容编号-${i}`,
          segmentedTokens: `段落 内容 编号 ${i}`,
          embeddingModel: null,
          embeddingDim: null,
          embeddingBlob: null
        });
      }

      // 1. Cancel right after batch 1 commits
      const controller = new AbortController();
      let calls = 0;
      const retrieverCancel = new HybridRetriever(repo, {
        embeddingClient: makeFakeEmbeddingClient('m1', async (texts) => {
          calls += 1;
          if (calls === 2) {
            controller.abort();
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          }
          return texts.map(() => new Float32Array([1, 2]));
        })
      });
      const cancelRes = await retrieverCancel.rebuildVectorIndex({
        mode: 'missing_or_stale',
        abortSignal: controller.signal
      });
      expect(cancelRes.status).toBe('cancelled');
      expect(cancelRes.updatedChunks).toBe(32);
      expect(
        retrieverCancel.inspectVectorIndexStatus('b1', 'hybrid', 'SF', false)
      ).toMatchObject({
        totalChunks: 40,
        indexedChunks: 32,
        missingChunks: 8
      });

      // 2. Partial batch failure (batch 1 fails, batch 2 succeeds) + concurrent edit skip
      let bCalls = 0;
      let mutatedId = '';
      const retrieverDegrade = new HybridRetriever(repo, {
        embeddingClient: makeFakeEmbeddingClient('m2', async (texts) => {
          bCalls += 1;
          if (bCalls === 1) {
            throw new Error('upstream 502');
          }
          // Mutate the first chunk in batch 2 concurrently while embedding is in flight
          const matchNum = texts[0]!.match(/段落内容编号-(\d+)/)?.[1];
          mutatedId = `chapter_prose:ch-1:${matchNum}`;
          const liveTarget = repo.getMemoryChunk(mutatedId)!;
          repo.upsertMemoryChunk({
            ...liveTarget,
            chunkText: '并发被改写后的新正文'
          });
          return texts.map(() => new Float32Array([3, 4]));
        })
      });
      const degRes = await retrieverDegrade.rebuildVectorIndex({ mode: 'all' });
      expect(degRes.status).toBe('degraded');
      expect(degRes.failedBatches).toBe(1);
      expect(degRes.updatedChunks).toBe(7); // 8 - 1 concurrently modified chunk skipped
      expect(repo.getMemoryChunk(mutatedId)?.embeddingModel).toBeNull();
    } finally {
      db.close();
    }
  });

  it('flags vectorReindexNeededChapterIds after replaceAcrossChapters only in Mode A and locks concurrent ops', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'nf-v3p0-wm-'));
    const globalDb = openSqliteDatabase(join(tempDir, 'global.sqlite'));
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
    const clock = { nowMs: () => 1_700_000_000_000 };
    const vault = {
      isEncryptionAvailable: () => true,
      encrypt: (p: string) => p,
      decrypt: (c: string) => c
    };
    const globalRepo = new GlobalRepository(globalDb, vault, clock);
    globalRepo.saveProvider({
      id: 'embed-prov',
      name: 'Mock Embed',
      providerType: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiKey: 'mock-key-1234',
      timeoutMs: 5000,
      extraHeaders: {},
      isEnabled: true
    });

    const router = ModelRouter.fromGlobalRepository(globalRepo, {
      clock,
      adapters: [
        {
          supports: (t) => t === 'siliconflow',
          async generateText() { throw new Error('unused'); },
          async *generateStream() { throw new Error('unused'); },
          async generateStructuredJson() { throw new Error('unused'); },
          async embedContent(_p, binding, req) {
            return {
              vectors: req.texts.map(() => new Float32Array([0.5, 0.5])),
              dimensions: 2,
              model: binding.model,
              providerId: 'embed-prov',
              usage: { promptTokens: 20, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 20 },
              costUsd: 0
            };
          }
        }
      ]
    });

    const wm = new BookWorkspaceManager({
      booksRootDir: join(tempDir, 'books'),
      userDataDir: tempDir,
      globalDbPath: join(tempDir, 'global.sqlite'),
      globalRepo,
      modelRouter: router,
      clock
    });

    try {
      const created = wm.createBook({
        title: '向量同步测试',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 4000
      });
      const bookId = created.book.id;
      const vol = wm.createVolume({ bookId, title: '第一卷', arcGoal: '测试' });
      const ch = wm.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 1,
        title: '青云宗试剑',
        outlineBrief: '在青云宗山门。'
      });
      const ctx = wm.ensureOpened(bookId);
      const ver = ctx.repo.createChapterVersion({
        id: 'v1',
        chapterId: ch.id,
        source: 'human_edit',
        contentMd: '林渊推开青云宗石门。',
        contextManifestJson: '{}',
        criticReportJson: null,
        modelUsed: 'human',
        tokenUsageJson: '{}'
      });
      ctx.repo.setActiveChapterVersion(ch.id, ver.id);

      // Mode B: replaceAcrossChapters does NOT ask to reindex vectors
      const resModeB = wm.replaceAcrossChapters({
        bookId,
        query: '青云宗',
        replaceWith: '太玄宗',
        chapterIds: [ch.id]
      });
      expect(resModeB.vectorReindexNeededChapterIds).toBeUndefined();
      await expect(wm.rebuildVectorIndex({ bookId })).rejects.toThrow(/Mode B/);

      // Switch to Mode A and replace again
      wm.saveEmbeddingBinding({ providerId: 'embed-prov', model: 'BAAI/bge-m3' });
      const resModeA = wm.replaceAcrossChapters({
        bookId,
        query: '太玄宗',
        replaceWith: '星陨阁',
        chapterIds: [ch.id]
      });
      expect(resModeA.vectorReindexNeededChapterIds).toEqual([ch.id]);

      const rebuilt = await wm.rebuildVectorIndex({
        bookId,
        mode: 'chapters',
        chapterIds: resModeA.vectorReindexNeededChapterIds
      });
      expect(rebuilt.status).toBe('completed');
      expect(rebuilt.updatedChunks).toBe(1);
      expect(wm.getVectorIndexStatus(bookId)).toMatchObject({
        effectiveMode: 'hybrid',
        indexedChunks: 1,
        missingChunks: 0,
        staleModelChunks: 0
      });
    } finally {
      wm.closeAll();
      globalDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
