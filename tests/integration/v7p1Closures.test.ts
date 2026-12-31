import { describe, expect, it, vi } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { GLOBAL_MIGRATIONS } from '@main/infra/db/migrations/globalMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { GlobalRepository } from '@main/infra/db/repositories/globalRepository';
import {
  workshopChatImpl,
  workshopCreateOutlineProposalImpl
} from '@main/app/workspace/workshopChatService';
import { importBatchResultJsonlImpl } from '@main/app/workspace/batchJobService';
import { OffPeakAutoRunner } from '@main/app/workspace/offPeakAutoRunner';
import { WebDavAutoSyncScheduler } from '@main/app/workspace/webdavSyncService';
import { GeminiCacheManager } from '@main/infra/ai/geminiCacheManager';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type { SecretVaultPort } from '@main/domain/ports';
import type { OpenedBookContext } from '@main/app/workspace/types';

const mockVault: SecretVaultPort = {
  isEncryptionAvailable: () => true,
  encrypt: (s) => `enc:${s}`,
  decrypt: (s) => s.replace(/^enc:/, '')
};

describe('V7 P1: Workshop RAG & Outline Proposal, Batch Import, Off-Peak Runner, WebDAV AutoSync & Gemini REST Cache', () => {
  it('injects RAG memory in brainstorm mode and persists outline proposal as pending', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b-v7p1',
        title: '雾都旧账',
        genrePreset: 'mystery',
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
        arcGoal: '查账',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: null
      });
      const ch = repo.createChapter({
        id: 'ch2',
        volumeId: vol.id,
        chapterIndex: 2,
        title: '暗门',
        outlineBrief: '原细纲',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      const generateTextForRole = vi.fn().mockResolvedValue({
        text: '建议加入暗门反锁反转。',
        model: 'mock-arch',
        costUsd: 0.0002
      });
      const retriever = {
        retrieve: vi.fn().mockResolvedValue({
          mode: 'fts5',
          hits: [
            {
              chunk: {
                id: 'm1',
                sourceType: 'chapter_prose',
                sourceId: 'ch1',
                chapterIndex: 1,
                chunkText: '第一章埋下生锈铜钥匙线索。',
                segmentedTokens: '第一章 埋下 生锈 铜钥匙 线索',
                embeddingModel: null,
                embeddingDim: null,
                embeddingBlob: null
              },
              score: 0.9,
              reasons: []
            }
          ]
        })
      };

      await workshopChatImpl({
        ctx: { repo, retriever } as unknown as OpenedBookContext,
        modelRouter: { generateTextForRole } as unknown as ModelRouter,
        bookId: book.id,
        mode: 'brainstorm',
        chapterIndex: 2,
        messages: [{ role: 'user', content: '暗门线索怎么收？' }]
      });
      const sentReq = generateTextForRole.mock.calls[0]![1] as { systemPrompt: string };
      expect(sentReq.systemPrompt).toContain('生锈铜钥匙');

      const rp = workshopCreateOutlineProposalImpl({
        ctx: { repo } as OpenedBookContext,
        bookId: book.id,
        chapterId: ch.id,
        proposedOutlineBrief: '改为用第一章生锈铜钥匙打开暗门并触发警铃。'
      });
      expect(rp.status).toBe('pending');
      expect(repo.listReplanProposals({ volumeId: vol.id })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('imports OpenAI & Gemini Batch JSONL results back into chapter_versions', () => {
    const gdb = openSqliteDatabase(':memory:');
    const bdb = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(gdb, GLOBAL_MIGRATIONS);
      runSqliteMigrations(bdb, BOOK_MIGRATIONS);
      const grepo = new GlobalRepository(gdb, mockVault);
      const brepo = new BookRepository(bdb);
      const book = brepo.createBook({
        id: 'b-imp',
        title: '长夜',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      const vol = brepo.createVolume({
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
      const ch1 = brepo.createChapter({
        id: 'ch1',
        volumeId: vol.id,
        chapterIndex: 1,
        title: '风雪',
        outlineBrief: '',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
      const ch2 = brepo.createChapter({
        id: 'ch2',
        volumeId: vol.id,
        chapterIndex: 2,
        title: '灰烬',
        foreshadowingActionsJson: JSON.stringify([{ action: 'plant', title: '缺角副牌', note: '[必现:副牌]' }]),
        outlineBrief: '',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      grepo.upsertBatchJob({
        id: 'job-1',
        bookId: book.id,
        volumeId: vol.id,
        providerType: 'openai',
        status: 'exported',
        jsonlPath: '/tmp/job.jsonl',
        chapterCount: 2,
        estimatedCostUsd: 0.01
      });

      const rawJsonl = [
        JSON.stringify({
          custom_id: `ch-1-${ch1.id}`,
          response: {
            body: { model: 'gpt-4o-mini', choices: [{ message: { content: '第一章回填正文。' } }] }
          }
        }),
        JSON.stringify({
          key: `ch-2-${ch2.id}`,
          response: {
            modelVersion: 'gemini-2.5-flash',
            candidates: [{ content: { parts: [{ text: '第二章 Gemini 回填正文。' }] } }]
          }
        })
      ].join('\n');

      const summary = importBatchResultJsonlImpl({
        ctx: { repo: brepo } as OpenedBookContext,
        globalRepo: grepo,
        bookId: book.id,
        rawJsonl,
        jobId: 'job-1'
      });
      expect(summary.importedCount).toBe(2);
      expect(brepo.getChapter(ch1.id)?.status).toBe('approved');
      expect(brepo.getChapter(ch2.id)?.activeVersionId).toBeTruthy();
      expect(brepo.getChapter(ch2.id)?.status).toBe('critic_paused');
      expect(summary.plantPausedChapters).toEqual([2]);
      expect(grepo.listBatchJobs(book.id)[0]?.status).toBe('completed');
    } finally {
      gdb.close();
      bdb.close();
    }
  });

  it('triggers OffPeakAutoRunner immediately in discount window, debounces WebDAV sync, and calls Gemini cachedContents REST API', async () => {
    const onTrigger = vi.fn();
    const runner = new OffPeakAutoRunner(onTrigger, {
      nowMs: () => Date.UTC(2026, 11, 29, 18, 0, 0) // inside UTC 16:30–00:30
    });
    const res = runner.schedule('b1', 'v1');
    expect(res.status).toBe('triggered');
    expect(onTrigger).toHaveBeenCalledWith('b1', 'v1');
    runner.dispose();

    vi.useFakeTimers();
    try {
      const upload = vi.fn().mockResolvedValue(undefined);
      const sync = new WebDavAutoSyncScheduler(upload, () => true, 1000);
      sync.notifyBookChanged('b1');
      sync.notifyBookChanged('b1');
      await vi.advanceTimersByTimeAsync(1100);
      expect(upload).toHaveBeenCalledTimes(1);
      sync.dispose();
    } finally {
      vi.useRealTimers();
    }

    const gdb = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(gdb, GLOBAL_MIGRATIONS);
      const grepo = new GlobalRepository(gdb, mockVault);
      const mgr = new GeminiCacheManager(grepo);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            name: 'cachedContents/demo-123',
            expireTime: new Date(Date.now() + 3600_000).toISOString(),
            usageMetadata: { totalTokenCount: 5200 }
          })
        })
        .mockResolvedValueOnce({ ok: true, status: 200 });

      const created = await mgr.createRemoteCache({
        apiKey: 'fake-key',
        providerId: 'gem',
        model: 'gemini-2.5-flash',
        bookId: 'b1',
        displayName: 'demo',
        systemInstruction: '长'.repeat(6000),
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(created.skipped).toBe(false);
      expect(mgr.listAll('b1')).toHaveLength(1);

      const deleted = await mgr.deleteRemoteCache({
        apiKey: 'fake-key',
        name: 'cachedContents/demo-123',
        fetchImpl: fetchMock as unknown as typeof fetch
      });
      expect(deleted.deletedRemote).toBe(true);
      expect(mgr.listAll('b1')).toHaveLength(0);
    } finally {
      gdb.close();
    }
  });
});
