import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import {
  applyPromptPresetImpl,
  auditStyleV2Impl,
  createPromptResolverImpl,
  addBannedPhraseImpl,
  listPromptTemplatesImpl,
  resetPromptTemplateImpl,
  rollbackPromptTemplateImpl,
  savePromptTemplateImpl
} from '@main/app/workspace/promptAndStyleService';
import { ChapterPipeline } from '@main/domain/pipeline';
import { analyzeVolumePacing } from '@main/domain/state';
import { HybridRetriever } from '@main/infra/retrieval';
import type { LlmClientPort, RerankerClientPort, SecretVaultPort } from '@main/domain/ports';
import type { ModelRouter } from '@main/infra/ai/modelRouter';

const fakeVault: SecretVaultPort = {
  isEncryptionAvailable: () => true,
  encrypt: (p) => `dpapi:v1:${Buffer.from(p).toString('base64')}`,
  decrypt: (c) => Buffer.from(c.replace('dpapi:v1:', ''), 'base64').toString('utf8')
};

const fakeClock = { nowMs: () => 1_700_000_000_000 };

describe('V5 P1 integration: Prompt Library, Reranker, Beta Reader & StyleAuditV2', () => {
  it('supports global/book prompt overrides, presets, validation, history, and rollback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-v5p1-'));
    try {
      const globalDb = openSqliteDatabase(join(dir, 'global.sqlite'));
      runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
      const globalRepo = new GlobalRepository(globalDb, fakeVault, fakeClock);

      const bookDb = openSqliteDatabase(join(dir, 'novel.sqlite'));
      runSqliteMigrations(bookDb, BOOK_MIGRATIONS);
      const bookRepo = new BookRepository(bookDb, fakeClock);
      bookRepo.createBook({
        id: 'b1',
        title: '书一',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 5500,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });

      const ctx = {
        bookId: 'b1',
        dbPath: join(dir, 'novel.sqlite'),
        db: bookDb,
        repo: bookRepo,
        retriever: new HybridRetriever(bookRepo),
        gateService: {} as never,
        pipelineRunner: {} as never,
        lastBackedUpTotalChanges: 0
      };

      const resolver = createPromptResolverImpl(globalRepo, bookRepo);
      expect(resolver.resolve('prose_scene_writer')).toBeNull();

      applyPromptPresetImpl({
        globalRepo,
        ctx,
        scope: 'global',
        presetId: 'qidian_heavy'
      });
      expect(resolver.resolve('prose_scene_writer')?.presetId).toBe('qidian_heavy');
      expect(resolver.resolve('prose_scene_writer')?.scope).toBe('global');

      const viewsBefore = listPromptTemplatesImpl(globalRepo, ctx);
      const writerView = viewsBefore.find((v) => v.promptKey === 'prose_scene_writer')!;
      expect(writerView.hasGlobalOverride).toBe(true);
      expect(writerView.hasBookOverride).toBe(false);

      // Unknown placeholder rejected
      expect(() =>
        savePromptTemplateImpl({
          globalRepo,
          ctx,
          scope: 'book',
          promptKey: 'prose_scene_writer',
          presetId: 'fanqie_fast',
          systemTemplate: `${writerView.builtin.systemTemplate}\n{{bad_var}}`,
          userTemplate: writerView.builtin.userTemplate
        })
      ).toThrow(/未知占位符/);

      const savedBookV1 = savePromptTemplateImpl({
        globalRepo,
        ctx,
        scope: 'book',
        promptKey: 'prose_scene_writer',
        presetId: 'fanqie_fast',
        systemTemplate: `${writerView.builtin.systemTemplate}\n\n自定义v1`,
        userTemplate: writerView.builtin.userTemplate,
        note: 'v1'
      });
      savePromptTemplateImpl({
        globalRepo,
        ctx,
        scope: 'book',
        promptKey: 'prose_scene_writer',
        presetId: 'fanqie_fast',
        systemTemplate: `${writerView.builtin.systemTemplate}\n\n自定义v2`,
        userTemplate: writerView.builtin.userTemplate,
        note: 'v2'
      });
      expect(resolver.resolve('prose_scene_writer')?.scope).toBe('book');
      expect(resolver.resolve('prose_scene_writer')?.systemTemplate).toContain('自定义v2');

      const history = bookRepo.listPromptOverrideHistory('prose_scene_writer');
      const v1History = history.find((h) => h.versionNo === savedBookV1.versionNo)!;
      const rolled = rollbackPromptTemplateImpl({
        globalRepo,
        ctx,
        scope: 'book',
        promptKey: 'prose_scene_writer',
        historyId: v1History.id
      });
      expect(rolled.systemTemplate).toContain('自定义v1');

      resetPromptTemplateImpl({
        globalRepo,
        ctx,
        scope: 'book',
        promptKey: 'prose_scene_writer'
      });
      expect(resolver.resolve('prose_scene_writer')?.scope).toBe('global');

      bookDb.close();
      globalDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('reranks retrieval hits via RerankerClientPort and degrades gracefully on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-v5p1-rerank-'));
    try {
      const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db, fakeClock);
      const retriever = new HybridRetriever(repo);
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: 'ch1',
        chapterIndex: 1,
        text: '赤铁星盘藏在黑水驿的地窖中，铁牌编号为七。'
      });
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: 'ch2',
        chapterIndex: 2,
        text: '赤铁星盘再次出现，掌柜暗示背后还有边军势力。'
      });

      const okReranker: RerankerClientPort = {
        model: 'bge-reranker-v2-m3',
        rerank: vi.fn(async (_q: string, docs: string[]) =>
          docs.map((_d: string, i: number) => ({
            index: docs.length - 1 - i,
            relevanceScore: 0.9 - i * 0.1
          }))
        )
      };
      retriever.setRerankerClient(okReranker);
      const res = await retriever.retrieve({
        queryText: '赤铁星盘',
        currentChapterIndex: 5,
        topK: 2
      });
      expect(res.hits.length).toBeGreaterThanOrEqual(2);
      expect(res.hits[0]?.reasons.some((r) => r.includes('rerank('))).toBe(true);

      retriever.setRerankerClient({
        model: 'broken-reranker',
        rerank: vi.fn().mockRejectedValue(new Error('503 unavailable'))
      });
      const fallback = await retriever.retrieve({
        queryText: '赤铁星盘',
        currentChapterIndex: 5,
        topK: 2
      });
      expect(fallback.hits.length).toBeGreaterThanOrEqual(2);
      expect(fallback.notice).toContain('Reranker 暂不可用');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('runs ChapterPipeline with custom prompt override + BetaReader + pacing + StyleAuditV2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-v5p1-pipe-'));
    let globalDb: ReturnType<typeof openSqliteDatabase> | null = null;
    let bookDb: ReturnType<typeof openSqliteDatabase> | null = null;
    try {
      globalDb = openSqliteDatabase(join(dir, 'global.sqlite'));
      runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
      const globalRepo = new GlobalRepository(globalDb, fakeVault, fakeClock);

      bookDb = openSqliteDatabase(join(dir, 'novel.sqlite'));
      runSqliteMigrations(bookDb, BOOK_MIGRATIONS);
      const bookRepo = new BookRepository(bookDb, fakeClock);
      const book = bookRepo.createBook({
        id: 'b1',
        title: '追读测试',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 50_000,
        targetChapterWords: 400,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      const vol = bookRepo.createVolume({
        id: 'v1',
        bookId: 'b1',
        volumeIndex: 1,
        title: '第一卷',
        arcGoal: '破局',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: null
      });
      const ch1 = bookRepo.createChapter({
        id: 'c1',
        volumeId: 'v1',
        chapterIndex: 1,
        title: '雪夜断秤',
        outlineBrief: '验铁起冲突',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      const capturedWriterSystems: string[] = [];
      const zeroUsage = {
        promptTokens: 100,
        completionTokens: 80,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens: 180
      };
      const mockLlm: LlmClientPort = {
        generateTextForRole: vi.fn().mockResolvedValue({
          text: '卷摘要。',
          model: 'mock',
          providerId: 'p1',
          usage: zeroUsage,
          costUsd: 0.0005
        }),
        async *generateStreamForRole(_role, req) {
          capturedWriterSystems.push(req.systemPrompt ?? '');
          const prose = '雪沫打在灯笼纸上。林渊握住秤杆，指节微微泛白。周虎冷哼一声推门而入，巷口灯火骤灭。';
          yield { type: 'text', delta: prose };
          yield {
            type: 'done',
            result: {
              text: prose,
              model: 'mock',
              providerId: 'p1',
              usage: zeroUsage,
              costUsd: 0.001
            }
          };
        },
        async generateStructuredJsonForRole(_role, req) {
          if (req.schemaName === 'chapter_beat_plan') {
            return {
              data: {
                continuity_warning: null,
                beats: [
                  {
                    beat_index: 1,
                    scene_location: '黑水驿',
                    pov_character: '林渊',
                    characters_present: ['林渊'],
                    goal_and_conflict: '验秤起疑',
                    information_delta: '秤砣夹铅',
                    forbidden_spoilers: [],
                    target_words: 400
                  }
                ]
              } as never,
              rawText: '{}',
              repaired: false,
              model: 'mock',
              providerId: 'p1',
              usage: zeroUsage,
              costUsd: 0.001
            };
          }
          if (req.schemaName === 'chapter_critic_report') {
            return {
              data: {
                total_score: 84,
                passed: true,
                dimension_scores: {
                  world_consistency: 26,
                  character_ooc_and_info_gap: 21,
                  pacing_and_transition: 20,
                  prose_style_and_pov: 17
                },
                issues: [],
                overall_repair_prompt: null
              } as never,
              rawText: '{}',
              repaired: false,
              model: 'mock',
              providerId: 'p1',
              usage: zeroUsage,
              costUsd: 0.001
            };
          }
          if (req.schemaName === 'beta_reader_report') {
            return {
              data: {
                total_score: 80,
                platform_taste: 'fanqie',
                is_golden_three: true,
                drop_off_risk: 'low',
                dimension_scores: {
                  opening_grip: 20,
                  anticipation_tension: 20,
                  payoff_density: 18,
                  hook_strength: 22
                },
                reader_verdict: '开篇干脆抓人。',
                suggestions: []
              } as never,
              rawText: '{}',
              repaired: false,
              model: 'mock',
              providerId: 'p1',
              usage: zeroUsage,
              costUsd: 0.0005
            };
          }
          return {
            data: {
              chapter_summary_short: '验秤发现夹铅。',
              timeline_event: {
                story_time_label: '雪夜',
                location: '黑水驿',
                event_summary: '发现夹铅',
                participant_character_ids: []
              },
              new_characters: [],
              character_deltas: [],
              foreshadowing_updates: [],
              new_lore_candidates: [],
              update_lore_candidates: []
            } as never,
            rawText: '{}',
            repaired: false,
            model: 'mock',
            providerId: 'p1',
            usage: zeroUsage,
            costUsd: 0.001
          };
        }
      };

      const ctx = {
        bookId: 'b1',
        dbPath: join(dir, 'novel.sqlite'),
        db: bookDb,
        repo: bookRepo,
        retriever: new HybridRetriever(bookRepo),
        gateService: {} as never,
        pipelineRunner: {} as never,
        lastBackedUpTotalChanges: 0
      };
      const writerBuiltin = listPromptTemplatesImpl(globalRepo, ctx).find(
        (e) => e.promptKey === 'prose_scene_writer'
      )!;
      savePromptTemplateImpl({
        globalRepo,
        ctx,
        scope: 'book',
        promptKey: 'prose_scene_writer',
        presetId: 'fanqie_fast',
        systemTemplate: `${writerBuiltin.builtin.systemTemplate}\n\n【BOOK_OVERRIDE_MARKER】`,
        userTemplate: writerBuiltin.builtin.userTemplate
      });

      const pipeline = new ChapterPipeline(mockLlm, {
        promptResolver: createPromptResolverImpl(globalRepo, bookRepo)
      });
      const out = await pipeline.runChapter({
        repo: bookRepo,
        book,
        volume: vol,
        chapter: ch1,
        runId: 'r1',
        options: {
          enforceMinWords: false,
          betaReader: {
            enabled: true,
            platformTaste: 'fanqie',
            blockingThreshold: 70,
            role: 'extractor'
          }
        }
      });

      expect(out.outcome).toBe('finalized');
      expect(capturedWriterSystems[0]).toContain('BOOK_OVERRIDE_MARKER');
      const savedVer = bookRepo.getChapterVersion(out.version!.id)!;
      const parsedReport = JSON.parse(savedVer.criticReportJson!);
      expect(parsedReport.betaReaderReport.total_score).toBe(80);

      const versionsMap = new Map([[savedVer.id, savedVer]]);
      const pacing = analyzeVolumePacing({
        volumeId: vol.id,
        targetChapterWords: 400,
        chapters: [bookRepo.getChapter(ch1.id)!],
        versionsById: versionsMap,
        foreshadowing: []
      });
      expect(pacing.avgBetaReaderScore).toBe(80);
      expect(pacing.points[0]?.betaReaderScore).toBe(80);

      // Quick StyleAuditV2 + addBannedPhrase check
      const banned = addBannedPhraseImpl(ctx, 'b1', '指节微微泛白');
      expect(banned.bannedPhrases).toContain('指节微微泛白');
      const audit = await auditStyleV2Impl({
        ctx,
        bookId: 'b1',
        globalRepo,
        modelRouter: {} as ModelRouter,
        clock: fakeClock,
        platformPreset: 'fanqie'
      });
      expect(audit.scannedChapters).toEqual([1]);
    } finally {
      if (bookDb?.open) bookDb.close();
      if (globalDb?.open) globalDb.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
