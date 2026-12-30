import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import {
  downloadBytesFromWebDavImpl,
  sanitizeWebDavFileName
} from '@main/app/workspace/webdavSyncService';
import { BOOK_MIGRATIONS, BookRepository, openSqliteDatabase, runSqliteMigrations } from '@main/infra/db';
import { LocalMcpServer } from '@main/infra/mcp/localMcpServer';
import type { GlobalRepositoryPort, SecretVaultPort } from '@main/domain/ports';
import { computeLineDiff } from '@shared/utils/textDiff';

describe('V9 P0 closures', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTempBookRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'nf-v9p0-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const book = repo.createBook({
      id: 'b-v9',
      title: '校准测试书',
      genrePreset: 'mystery',
      povMode: 'third_limited',
      targetTotalWords: 100000,
      targetChapterWords: 3000,
      worldRulesJson: JSON.stringify({ era_and_geography: '寒铁关边塞雪夜，军需司与黑水驿暗流汹涌。' }),
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v-1',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '查清铜秤与副牌失窃案。',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const ch1 = repo.createChapter({
      id: 'c-1',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '雪夜断秤',
      outlineBrief: '林渊在黑水驿核查铜秤与暗红印泥。',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '林渊发现秤砣暗夹铁砂。',
      wordCount: 1200
    });
    const ver1 = repo.createChapterVersion({
      id: 'ver-1',
      chapterId: ch1.id,
      source: 'ai_initial',
      contentMd: '雪夜风急。林渊按住铜秤，发现暗红印泥里掺着细密铁砂。'.repeat(25),
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch1.id, ver1.id);
    repo.upsertMemoryChunk({
      id: 'mk-1',
      sourceType: 'chapter_prose',
      sourceId: ch1.id,
      chapterIndex: 1,
      chunkText: '林渊在第1章发现秤砣暗夹铁砂与缺角印泥。',
      segmentedTokens: '林渊 秤砣 铁砂 印泥',
      embeddingModel: null,
      embeddingDim: null,
      embeddingBlob: null
    });
    repo.upsertMemoryChunk({
      id: 'mk-5',
      sourceType: 'chapter_prose',
      sourceId: 'c-future',
      chapterIndex: 5,
      chunkText: '绝密剧透：主将才是铁砂案真凶。',
      segmentedTokens: '剧透 主将 铁砂',
      embeddingModel: null,
      embeddingDim: null,
      embeddingBlob: null
    });
    return { db, repo, book, vol, ch1 };
  }

  it('activates model-family token calibration in ContextAssembler and records baseline tokens', async () => {
    const { db, repo, book } = createTempBookRepo();
    try {
      const assembler = new ContextAssembler(repo);
      const baseRes = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        chapterTitle: '灰炉辨印',
        chapterOutlineBrief: '继续查验寒铁关铜秤铁砂与黑水驿暗账，揭开边军督造副牌去向。',
        totalInputBudgetTokens: 10000
      });
      const dsRes = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        chapterTitle: '灰炉辨印',
        chapterOutlineBrief: '继续查验寒铁关铜秤铁砂与黑水驿暗账，揭开边军督造副牌去向。',
        totalInputBudgetTokens: 10000,
        tokenModelId: 'deepseek-chat'
      });

      expect(baseRes.manifest.tokenModelFamily).toBeUndefined();
      expect(dsRes.manifest.tokenModelFamily).toBe('deepseek');
      expect(dsRes.manifest.tokenBaselineUsedTokens).toBeGreaterThan(dsRes.manifest.totalUsedTokens);
      expect(dsRes.manifest.totalUsedTokens).toBeLessThan(baseRes.manifest.totalUsedTokens);
      // Expect noticeable (>15%) savings on Chinese-heavy context
      const ratio = dsRes.manifest.totalUsedTokens / dsRes.manifest.tokenBaselineUsedTokens!;
      expect(ratio).toBeLessThan(0.85);
    } finally {
      db.close();
    }
  });

  it('computes inline char-level diff segments on paired del+add lines', () => {
    const ops = computeLineDiff(
      '林渊按住腰间青铜长剑，缓步走入黑水驿。',
      '林渊按住腰间残缺铜秤，缓步走入黑水驿。'
    );
    expect(ops).toHaveLength(2);
    const delOp = ops[0]!;
    const addOp = ops[1]!;
    expect(delOp.inlineSegments?.some((s) => s.changed && s.text.includes('青'))).toBe(true);
    expect(delOp.inlineSegments?.some((s) => s.changed && s.text.includes('长剑'))).toBe(true);
    expect(delOp.inlineSegments?.some((s) => !s.changed && s.text === '铜')).toBe(true);
    expect(delOp.inlineSegments?.some((s) => !s.changed && s.text.includes('缓步走入黑水驿'))).toBe(true);
    expect(addOp.inlineSegments?.some((s) => s.changed && s.text.includes('残缺'))).toBe(true);
    expect(addOp.inlineSegments?.some((s) => s.changed && s.text.includes('秤'))).toBe(true);
  });

  it('downloads files from WebDAV and blocks path traversal names', async () => {
    expect(() => sanitizeWebDavFileName('../secret.sqlite')).toThrow();
    expect(() => sanitizeWebDavFileName('dir/file.anfbook')).toThrow();
    const payload = Buffer.from('mock-anfbook-bytes', 'utf8');
    const mockFetch = vi.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => String(payload.byteLength) },
      arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
    }) as unknown as typeof fetch;

    const fakeGlobal = {
      getSetting: () => ({
        endpointUrl: 'https://dav.example.com/dav',
        username: 'author',
        encryptedPassword: 'enc',
        remoteDir: '/novels',
        autoSyncEnabled: false
      })
    } as unknown as GlobalRepositoryPort;
    const fakeVault = {
      decrypt: () => 'pw'
    } as unknown as SecretVaultPort;

    const res = await downloadBytesFromWebDavImpl({
      globalRepo: fakeGlobal,
      vault: fakeVault,
      fileName: 'book-2026.anfbook',
      fetchImpl: mockFetch
    });
    expect(res.fileName).toBe('book-2026.anfbook');
    expect(res.content.toString('utf8')).toBe('mock-anfbook-bytes');
    expect(mockFetch).toHaveBeenCalledWith(
      'https://dav.example.com/dav/novels/book-2026.anfbook',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('serves dynamic version, 8 MCP tools, anti-spoiler search_memory_rag, and get_chapter_excerpt', async () => {
    const { db, repo, book } = createTempBookRepo();
    const server = new LocalMcpServer({
      getBookId: () => book.id,
      getRepo: (id) => (id === book.id ? repo : null),
      getVersion: () => '0.9.0'
    });
    try {
      const status = await server.start(0);
      expect(status.running).toBe(true);
      expect(status.tools).toHaveLength(8);
      expect(status.tools).toContain('search_memory_rag');
      expect(status.tools).toContain('get_chapter_excerpt');

      const rpc = async (method: string, params?: Record<string, unknown>) => {
        const res = await fetch(status.endpoint!, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${status.token}`
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        });
        return res.json() as Promise<{ result: { serverInfo?: { version: string }; content?: Array<{ text: string }> } }>;
      };

      const init = await rpc('initialize');
      expect(init.result.serverInfo?.version).toBe('0.9.0');

      const rag = await rpc('tools/call', {
        name: 'search_memory_rag',
        arguments: { query: '铁砂', maxChapterIndex: 2 }
      });
      const ragData = JSON.parse(rag.result.content![0]!.text) as { hits: Array<{ chapterIndex: number }> };
      expect(ragData.hits.length).toBeGreaterThan(0);
      expect(ragData.hits.every((h) => h.chapterIndex <= 2)).toBe(true);

      const excerptRes = await rpc('tools/call', {
        name: 'get_chapter_excerpt',
        arguments: { chapterIndex: 1, maxChars: 120 }
      });
      const excerptData = JSON.parse(excerptRes.result.content![0]!.text) as { truncated: boolean; excerpt: string };
      expect(excerptData.truncated).toBe(true);
      expect(excerptData.excerpt.length).toBe(120);
    } finally {
      await server.stop();
      db.close();
    }
  });
});
