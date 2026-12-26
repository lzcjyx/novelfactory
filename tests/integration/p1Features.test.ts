import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LlmBaseRequest,
  LlmClientPort,
  LlmStreamEvent,
  LlmStructuredJsonRequest,
  LlmStructuredJsonResponse,
  LlmTextResponse
} from '@main/domain/ports';
import {
  buildImportPreview,
  MAX_IMPORT_ANALYSIS_CHARS,
  parseManuscriptImportSource
} from '@main/domain/import';
import { StateExtractor } from '@main/domain/pipeline';
import {
  auditBookConsistency,
  buildDraftCharaCardV2Object
} from '@main/domain/state';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  AuditConsistencyInputSchema,
  CheckLoreCandidateSimilaritiesInputSchema,
  ImportBookFromTextInputSchema,
  ReverseBookImportResultSchema,
  StateExtractionSchema
} from '@shared/contracts/pipeline';

const USAGE = {
  promptTokens: 100,
  completionTokens: 50,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 150
};

function createFakeLlm(handlers: {
  onJson?: (
    role: string,
    req: LlmStructuredJsonRequest<unknown>
  ) => Promise<LlmStructuredJsonResponse<unknown>>;
  onText?: (role: string, req: LlmBaseRequest) => Promise<LlmTextResponse>;
}): LlmClientPort {
  return {
    async generateTextForRole(role, req) {
      if (!handlers.onText) {
        throw new Error(`Unexpected text call for role ${role}`);
      }
      return handlers.onText(role, req);
    },
    async generateStructuredJsonForRole(role, req) {
      if (!handlers.onJson) {
        throw new Error(`Unexpected JSON call for role ${role}`);
      }
      const res = await handlers.onJson(
        role,
        req as LlmStructuredJsonRequest<unknown>
      );
      return {
        ...res,
        data: req.schema.parse(res.data)
      };
    },
    generateStreamForRole(role): AsyncIterable<LlmStreamEvent> {
      throw new Error(`Unexpected stream call for role ${role}`);
    }
  };
}

describe('P1 Features: Lore Dedup & Incremental Update, Consistency Audit, Reverse Import', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];
  const managers: BookWorkspaceManager[] = [];

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()!.closeAll();
    }
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createWorkspace(fakeLlm?: LlmClientPort | ModelRouter) {
    const rootDir = mkdtempSync(join(tmpdir(), 'nf-p1-'));
    tempDirs.push(rootDir);
    const globalDbPath = join(rootDir, 'global.sqlite');
    const globalDb = openSqliteDatabase(globalDbPath);
    openDbs.push(globalDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
    const globalRepo = new GlobalRepository(globalDb, {
      isEncryptionAvailable: () => false,
      encrypt: (v) => v,
      decrypt: (v) => v
    });
    const modelRouter = (fakeLlm ?? {
      generateTextForRole: vi.fn(),
      generateStructuredJsonForRole: vi.fn(),
      generateStreamForRole: vi.fn()
    }) as unknown as ModelRouter;
    const booksRootDir = join(rootDir, 'books');
    const manager = new BookWorkspaceManager({
      booksRootDir,
      userDataDir: rootDir,
      globalDbPath,
      globalRepo,
      modelRouter
    });
    managers.push(manager);
    const state = manager.createBook({
      title: '测试书',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 200_000,
      targetChapterWords: 3000
    });
    const ctx = manager.ensureOpened(state.book.id);
    return { rootDir, booksRootDir, globalRepo, manager, ctx, book: state.book };
  }

  it('migrates v3 book schema cleanly to v4 with backwards-compatible lore_candidates defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-mig-v4-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);

    runSqliteMigrations(db, BOOK_MIGRATIONS.slice(0, 3));
    const now = Date.now();
    db.prepare(
      `INSERT INTO lore_candidates (
        id, category, title, keys_json, secondary_keys_json, content,
        source_chapter_id, source_chapter_index, status, resolved_lore_id,
        review_note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'cand-v3',
      'rule',
      '旧版规则',
      '["旧词"]',
      '[]',
      '旧版说明',
      null,
      1,
      'pending',
      null,
      '',
      now,
      now
    );

    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const loaded = repo.getLoreCandidate('cand-v3');
    expect(loaded).not.toBeNull();
    expect(loaded?.kind).toBe('new');
    expect(loaded?.targetLoreId).toBeNull();
    expect(loaded?.appendKeysJson).toBe('[]');
    expect(loaded?.similarityScore).toBeNull();
    expect(loaded?.similarLoreId).toBeNull();
  });

  it('validates P1 Zod contract boundaries', () => {
    expect(
      StateExtractionSchema.parse({
        chapter_summary_short: '摘要',
        timeline_event: { event_summary: '事件' }
      }).update_lore_candidates
    ).toEqual([]);
    expect(() =>
      CheckLoreCandidateSimilaritiesInputSchema.parse({ bookId: 'b1', threshold: 0.1 })
    ).toThrow();
    expect(() =>
      AuditConsistencyInputSchema.parse({ bookId: 'b1', overdueChapterThreshold: 0 })
    ).toThrow();
    expect(() =>
      ImportBookFromTextInputSchema.parse({ title: '  ', rawText: '正文' })
    ).toThrow();
    expect(() =>
      ReverseBookImportResultSchema.parse({ world_rules: {} })
    ).toThrow();
  });

  it('detects semantic similarity duplicates in Mode A, degrades cleanly in Mode B, and guards batch approve', async () => {
    const vectorBySubstring: ReadonlyArray<[string, number[]]> = [
      ['雾夜封卷律', [0.99, 0.1, 0, 0]],
      ['封卷戒条', [0.97, 0.2, 0, 0]],
      ['赤铜星盘', [0, 1, 0, 0]]
    ];
    let embedShouldFail = false;
    const mockEmbedRouter = {
      generateTextForRole: vi.fn(),
      generateStructuredJsonForRole: vi.fn(),
      generateStreamForRole: vi.fn(),
      embedContent: vi.fn(async (_binding: unknown, req: { texts: string[] }) => {
        if (embedShouldFail) {
          throw new Error('502 Bad Gateway');
        }
        const vectors = req.texts.map((text) => {
          for (const [sub, vec] of vectorBySubstring) {
            if (text.includes(sub)) {
              return new Float32Array(vec);
            }
          }
          return new Float32Array([0, 0, 1, 0]);
        });
        return {
          vectors,
          dimensions: 4,
          model: 'test-embed-v1',
          providerId: 'embed-p1',
          usage: USAGE,
          costUsd: 0
        };
      })
    };
    const { globalRepo, manager, ctx, book } = createWorkspace(
      mockEmbedRouter as unknown as ModelRouter
    );
    globalRepo.saveProvider({
      id: 'embed-p1',
      name: 'EmbedTest',
      providerType: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-test-embed-key',
      isEnabled: true
    });
    manager.saveEmbeddingBinding({
      providerId: 'embed-p1',
      model: 'test-embed-v1'
    });

    // Formal lore entry indexed with Mode A embedding via real workspace wiring
    const formalLore = await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'rule',
      title: '雾夜封卷律',
      keysJson: JSON.stringify(['封卷律']),
      secondaryKeysJson: '[]',
      content: '雾夜钟响后所有档案库必须落锁封卷，严禁外带抄录。',
      constant: false,
      selective: true,
      insertionOrder: 100,
      unlockedChapterIndex: 0,
      enabled: true
    });

    const vol = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch = manager.createChapter({
      bookId: book.id,
      volumeId: vol.id,
      chapterIndex: 1,
      title: '夜钟'
    });

    const extractor = new StateExtractor(
      createFakeLlm({
        onJson: async () => ({
          data: {
            chapter_summary_short: '主角发现封卷戒条和赤铜星盘。',
            timeline_event: {
              story_time_label: '亥时',
              location: '档案库',
              event_summary: '夜钟封卷',
              participant_character_ids: []
            },
            new_characters: [],
            character_deltas: [],
            foreshadowing_updates: [],
            new_lore_candidates: [
              {
                category: 'rule',
                title: '封卷戒条',
                keys: ['戒条'],
                content: '入夜雾起后藏书阁一律封锁，不得携卷离阁。'
              },
              {
                category: 'item',
                title: '赤铜星盘',
                keys: ['星盘'],
                content: '可测算潮汐与暗流方位的青铜器物。'
              }
            ],
            update_lore_candidates: []
          },
          rawText: '{}',
          repaired: false,
          model: 'extractor-test',
          providerId: 'mock',
          usage: USAGE,
          costUsd: 0.001
        })
      }),
      { chunkBuilder: ctx.retriever, loreSimilarity: ctx.retriever }
    );

    await extractor.extractAndCommit({
      repo: ctx.repo,
      book,
      volume: vol,
      chapter: ch,
      versionId: 'v1',
      finalProse: '夜钟敲响，封卷戒条严苛无比，他袖中藏着一枚赤铜星盘。',
      enableVolumeSummary: false
    });

    const pending = ctx.repo.listLoreCandidates('pending');
    const flagged = pending.find((c) => c.title === '封卷戒条');
    const unique = pending.find((c) => c.title === '赤铜星盘');
    expect(flagged?.similarLoreId).toBe(formalLore.id);
    expect(flagged?.similarLoreTitle).toBe('雾夜封卷律');
    expect((flagged?.similarityScore ?? 0)).toBeGreaterThan(0.9);
    expect(unique?.similarLoreId).toBeNull();
    expect(unique?.similarityScore).toBeNull();

    // Re-checking via explicit API refreshes scores and flags cleanly
    const recheck = await manager.checkLoreCandidateSimilarities({ bookId: book.id });
    expect(recheck.mode).toBe('hybrid');
    expect(recheck.flaggedCount).toBe(1);

    // Non-abort embedding provider failure also degrades safely
    embedShouldFail = true;
    const brokenMatches = await ctx.retriever.findSimilarFormalLore([
      { title: '封卷戒条', content: '入夜雾起后藏书阁一律封锁。' }
    ]);
    expect(brokenMatches).toEqual([null]);
    embedShouldFail = false;

    // Batch approve skips flagged duplicate while approving clean entry
    const batchRes = await manager.batchReviewLoreCandidates({
      bookId: book.id,
      candidateIds: pending.map((c) => c.id),
      action: 'approve'
    });
    expect(batchRes.reviewedCount).toBe(1);
    expect(batchRes.createdLoreCount).toBe(1);
    expect(batchRes.skipped).toHaveLength(1);
    expect(batchRes.skipped[0]?.candidateId).toBe(flagged!.id);
    expect(batchRes.skipped[0]?.reason).toContain('雾夜封卷律');

    // Explicit human merge converts flagged candidate into append on formal lore
    const merged = await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: flagged!.id,
      action: 'approve',
      mergeIntoLoreId: formalLore.id
    });
    expect(merged.loreEntry?.id).toBe(formalLore.id);
    expect(merged.loreEntry?.content).toContain('不得携卷离阁');
    expect(JSON.parse(merged.loreEntry!.keysJson)).toContain('戒条');

    // Mode B fallback: clearing embedding binding never throws and returns fts_fallback
    manager.saveEmbeddingBinding(null);
    const modeBRes = await manager.checkLoreCandidateSimilarities({ bookId: book.id });
    expect(modeBRes.mode).toBe('fts_fallback');
    expect(modeBRes.flaggedCount).toBe(0);
  });

  it('queues update_lore_candidates without mutating formal lore until human approval, handles re-extract & rejection', async () => {
    let extractPromptUser = '';
    const { manager, ctx, book } = createWorkspace();
    const formal = await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'item',
      title: '青铜秤',
      keysJson: JSON.stringify(['青铜秤']),
      secondaryKeysJson: '[]',
      content: '每次称量因果需折损阳寿。',
      constant: false,
      selective: true,
      insertionOrder: 50,
      unlockedChapterIndex: 0,
      enabled: true,
      v2MetaJson: JSON.stringify({ customKey: 'keep-me' })
    });

    const vol = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch = manager.createChapter({
      bookId: book.id,
      volumeId: vol.id,
      chapterIndex: 2,
      title: '秤盘裂纹'
    });

    const extractor = new StateExtractor(
      createFakeLlm({
        onJson: async (_role, req) => {
          extractPromptUser = req.userPrompt ?? '';
          return {
            data: {
              chapter_summary_short: '发现青铜秤遇火会浮现铭文，且无名id被忽略。',
              timeline_event: {
                story_time_label: '子时',
                location: '旧祠',
                event_summary: '铭文显现',
                participant_character_ids: []
              },
              new_characters: [],
              character_deltas: [],
              foreshadowing_updates: [],
              new_lore_candidates: [],
              update_lore_candidates: [
                {
                  target_lore_id: formal.id,
                  title_hint: '青铜秤',
                  new_keys: ['残秤', '青铜秤'],
                  additional_content: '遇赤焰炙烤时秤杆背面会浮现旧历铭文。',
                  reason: '第2章新揭示特性'
                },
                {
                  target_lore_id: formal.id,
                  title_hint: '青铜秤',
                  new_keys: ['铭文秤'],
                  additional_content: '每次称量因果需折损阳寿。', // verbatim existing content -> deduped
                  reason: '重复内容'
                },
                {
                  target_lore_id: 'non-existent-id',
                  title_hint: '鬼影',
                  new_keys: [],
                  additional_content: '会被安全跳过',
                  reason: '测试非法id'
                }
              ]
            },
            rawText: '{}',
            repaired: false,
            model: 'extractor-test',
            providerId: 'mock',
            usage: USAGE,
            costUsd: 0.001
          };
        }
      })
    );

    const firstOut = await extractor.extractAndCommit({
      repo: ctx.repo,
      book,
      volume: vol,
      chapter: ch,
      versionId: 'v2',
      finalProse: '火焰舔舐青铜秤，杆背缓缓亮起旧历铭文。',
      enableVolumeSummary: false
    });
    expect(extractPromptUser).toContain(`[正式/item] 青铜秤`);
    expect(extractPromptUser).toContain(`[id=${formal.id}]`);
    expect(firstOut.createdLoreUpdateCandidateCount).toBe(1);
    expect(firstOut.skippedReferences.some((r) => r.includes('non-existent-id'))).toBe(true);

    // Formal lore MUST remain untouched before human approval
    const loreBeforeApprove = ctx.repo.listLoreEntries().find((l) => l.id === formal.id)!;
    expect(loreBeforeApprove.content).toBe('每次称量因果需折损阳寿。');

    // Re-extracting same chapter updates the pending update proposal idempotently (no dupes)
    await extractor.extractAndCommit({
      repo: ctx.repo,
      book,
      volume: vol,
      chapter: ch,
      versionId: 'v2',
      finalProse: '火焰舔舐青铜秤，杆背缓缓亮起旧历铭文。',
      enableVolumeSummary: false
    });
    const pendingUpdates = ctx.repo.listLoreCandidates('pending');
    expect(pendingUpdates).toHaveLength(1);
    expect(pendingUpdates[0]?.kind).toBe('update');
    expect(pendingUpdates[0]?.targetLoreId).toBe(formal.id);

    // Rejecting leaves formal lore untouched
    await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: pendingUpdates[0]!.id,
      action: 'reject',
      reviewNote: '暂不采纳'
    });
    expect(ctx.repo.listLoreEntries().find((l) => l.id === formal.id)!.content).toBe(
      '每次称量因果需折损阳寿。'
    );

    // Queue a new update proposal and approve it -> appends cleanly, merges keys, preserves v2Meta
    const approvedCand = ctx.repo.upsertLoreCandidate({
      id: 'upd-approve-1',
      kind: 'update',
      targetLoreId: formal.id,
      appendKeysJson: JSON.stringify(['残秤', '青铜秤']),
      category: formal.category,
      title: formal.title,
      keysJson: formal.keysJson,
      secondaryKeysJson: formal.secondaryKeysJson,
      content: '秤盘失衡时会倒吸持秤人精血。',
      sourceChapterId: ch.id,
      sourceChapterIndex: 2,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: '第2章实测副作用'
    });
    const approveRes = await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: approvedCand.id,
      action: 'approve'
    });
    expect(approveRes.candidate.status).toBe('approved');
    expect(approveRes.candidate.resolvedLoreId).toBe(formal.id);
    expect(approveRes.loreEntry?.content).toContain('每次称量因果需折损阳寿。');
    expect(approveRes.loreEntry?.content).toContain('【补充·第2章】');
    expect(approveRes.loreEntry?.content).toContain('秤盘失衡时会倒吸持秤人精血。');
    expect(JSON.parse(approveRes.loreEntry!.keysJson)).toEqual(['青铜秤', '残秤']);
    const meta = JSON.parse(approveRes.loreEntry!.v2MetaJson ?? '{}');
    expect(meta.customKey).toBe('keep-me');
    expect(Array.isArray(meta.appendHistory)).toBe(true);
    expect(ctx.repo.listMemoryChunks({ sourceTypes: ['lore'] }).length).toBeGreaterThan(0);

    // Deleted target formal lore (ON DELETE SET NULL) raises clean error instead of creating orphan new entry
    const tempTarget = await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'rule',
      title: '临时词条',
      keysJson: '["临时"]',
      secondaryKeysJson: '[]',
      content: '稍后删除',
      constant: false,
      selective: true,
      insertionOrder: 100,
      unlockedChapterIndex: 0,
      enabled: true
    });
    const dangling = ctx.repo.upsertLoreCandidate({
      id: 'upd-dangling',
      kind: 'update',
      targetLoreId: tempTarget.id,
      appendKeysJson: '[]',
      category: 'rule',
      title: '已删词条',
      keysJson: '[]',
      secondaryKeysJson: '[]',
      content: '补充内容',
      sourceChapterId: null,
      sourceChapterIndex: 3,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    ctx.db.prepare('DELETE FROM lore_entries WHERE id = ?').run(tempTarget.id);
    expect(ctx.repo.getLoreCandidate(dangling.id)?.targetLoreId).toBeNull();
    const loreCountBefore = ctx.repo.listLoreEntries().length;
    await expect(
      manager.reviewLoreCandidate({
        bookId: book.id,
        candidateId: dangling.id,
        action: 'approve'
      })
    ).rejects.toThrow(/不存在|已删除/);
    expect(ctx.repo.listLoreEntries()).toHaveLength(loreCountBefore);
  });

  it('audits cross-volume consistency with zero tokens covering all 4 rules and edge cases', () => {
    // Empty book reports zero issues
    const emptyReport = auditBookConsistency({
      volumes: [],
      chapters: [],
      characters: [],
      snapshots: [],
      loreEntries: [],
      foreshadowing: [],
      nowMs: 100
    });
    expect(emptyReport.summary.totalIssues).toBe(0);

    const now = 1_700_000_000_000;
    const report = auditBookConsistency({
      volumes: [
        {
          id: 'v1',
          bookId: 'b1',
          volumeIndex: 1,
          title: '第一卷',
          arcGoal: '',
          outlineJson: '{}',
          outlineStatus: 'completed',
          summaryText: '',
          budgetLimitUsd: null
        },
        {
          id: 'v2',
          bookId: 'b1',
          volumeIndex: 2,
          title: '第二卷',
          arcGoal: '',
          outlineJson: JSON.stringify({
            chapters: [
              { chapter_index: 15, featured_character_names: ['周老'] }
            ]
          }),
          outlineStatus: 'approved',
          summaryText: '',
          budgetLimitUsd: null
        }
      ],
      chapters: [
        {
          id: 'c12',
          volumeId: 'v2',
          chapterIndex: 12,
          title: '入城',
          outlineBrief: '',
          beatsJson: '[]',
          activeVersionId: 'ver12',
          status: 'finalized',
          summaryShort: '',
          wordCount: 3000,
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'c13',
          volumeId: 'v2',
          chapterIndex: 13,
          title: '故地',
          outlineBrief: '众人祭奠周老生前留下的旧剑。',
          beatsJson: '[]',
          activeVersionId: null,
          status: 'planned',
          summaryShort: '',
          wordCount: 0,
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'c14',
          volumeId: 'v2',
          chapterIndex: 14,
          title: '复活疑云',
          outlineBrief: '林影现身商讨对策。',
          beatsJson: '[]',
          activeVersionId: null,
          status: 'planned',
          summaryShort: '',
          wordCount: 0,
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'c15',
          volumeId: 'v2',
          chapterIndex: 15,
          title: '突围',
          outlineBrief: '周老带人从东门冲杀出来。',
          beatsJson: '[]',
          activeVersionId: null,
          status: 'planned',
          summaryShort: '',
          wordCount: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      characters: [
        {
          id: 'hero',
          name: '沈烬',
          aliasesJson: '[]',
          roleTier: 'protagonist',
          coreCardV2Json: JSON.stringify(
            buildDraftCharaCardV2Object({
              name: '沈烬',
              roleTier: 'protagonist',
              speechStyle: '  暂无  ' // placeholder -> should be flagged!
            })
          ),
          avatarPng: null,
          arcPlanJson: '{}',
          isActive: true,
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'zhou',
          name: '周老',
          aliasesJson: '["守灯老周"]',
          roleTier: 'supporting',
          coreCardV2Json: JSON.stringify(
            buildDraftCharaCardV2Object({
              name: '周老',
              roleTier: 'supporting',
              speechStyle: '' // supporting -> NOT flagged for missing voice
            })
          ),
          avatarPng: null,
          arcPlanJson: '{}',
          isActive: true,
          createdAt: now,
          updatedAt: now
        },
        {
          id: 'lin',
          name: '林影',
          aliasesJson: '[]',
          roleTier: 'major',
          coreCardV2Json: JSON.stringify(
            buildDraftCharaCardV2Object({
              name: '林影',
              roleTier: 'major',
              speechStyle: '“这局棋还没下完。”'
            })
          ),
          avatarPng: null,
          arcPlanJson: '{}',
          isActive: true,
          createdAt: now,
          updatedAt: now
        }
      ],
      snapshots: [
        {
          id: 's1',
          characterId: 'zhou',
          effectiveChapterIndex: 5,
          location: '废矿',
          powerRealm: '',
          physicalMentalStatus: '身死',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          isAlive: false,
          sourceChapterId: null,
          createdAt: now
        },
        {
          id: 's2',
          characterId: 'lin',
          effectiveChapterIndex: 4,
          location: '悬崖',
          powerRealm: '',
          physicalMentalStatus: '坠崖',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          isAlive: false,
          sourceChapterId: null,
          createdAt: now
        },
        {
          id: 's3',
          characterId: 'lin',
          effectiveChapterIndex: 10,
          location: '隐谷',
          powerRealm: '',
          physicalMentalStatus: '获救复生',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          isAlive: true,
          sourceChapterId: null,
          createdAt: now
        }
      ],
      loreEntries: [
        {
          id: 'dead-1',
          category: 'item',
          title: '断刃残剑',
          keysJson: '["  ", ""]',
          secondaryKeysJson: '[]',
          content: '无触发词',
          constant: false,
          selective: true,
          insertionOrder: 100,
          tokenEstimate: 10,
          unlockedChapterIndex: 0,
          enabled: true
        },
        {
          id: 'const-1',
          category: 'rule',
          title: '常驻规则',
          keysJson: '[]',
          secondaryKeysJson: '[]',
          content: '常驻不需要触发词',
          constant: true,
          selective: false,
          insertionOrder: 1,
          tokenEstimate: 10,
          unlockedChapterIndex: 0,
          enabled: true
        },
        {
          id: 'off-1',
          category: 'item',
          title: '禁用词条',
          keysJson: '[]',
          secondaryKeysJson: '[]',
          content: '已禁用',
          constant: false,
          selective: false,
          insertionOrder: 100,
          tokenEstimate: 10,
          unlockedChapterIndex: 0,
          enabled: false
        }
      ],
      foreshadowing: [
        {
          id: 'f-main-overdue',
          title: '铜匣真身',
          description: '主角父母留下的线索。',
          importance: 'main_arc',
          plantedChapterIndex: 1,
          targetResolveVolume: 1,
          resolvedChapterIndex: null,
          status: 'open',
          relatedCharacterIdsJson: '[]',
          lastReferencedChapter: 1
        },
        {
          id: 'f-sub-old',
          title: '酒馆支线',
          description: '非主线伏笔。',
          importance: 'sub_plot',
          plantedChapterIndex: 1,
          targetResolveVolume: 1,
          resolvedChapterIndex: null,
          status: 'open',
          relatedCharacterIdsJson: '[]',
          lastReferencedChapter: 1
        },
        {
          id: 'f-main-resolved',
          title: '已回收主线',
          description: '已完成。',
          importance: 'main_arc',
          plantedChapterIndex: 1,
          targetResolveVolume: 1,
          resolvedChapterIndex: 8,
          status: 'resolved',
          relatedCharacterIdsJson: '[]',
          lastReferencedChapter: 8
        }
      ],
      overdueChapterThreshold: 10,
      nowMs: now
    });

    // 1 overdue main foreshadowing (ignores sub_plot & resolved)
    expect(report.summary.overdueMainForeshadowingCount).toBe(1);
    expect(report.issues.find((i) => i.entityId === 'f-main-overdue')?.severity).toBe(
      'critical'
    );

    // Dead char: Zhou flagged in ch15 (critical) and ch13 (info retrospective); Lin resurrected -> NOT flagged!
    const deadIssues = report.issues.filter(
      (i) => i.kind === 'dead_character_in_future_outline'
    );
    expect(deadIssues).toHaveLength(2);
    expect(deadIssues.find((i) => i.chapterIndex === 15)?.severity).toBe('critical');
    expect(deadIssues.find((i) => i.chapterIndex === 13)?.severity).toBe('info');

    // Missing voice sample: protagonist with placeholder flagged; supporting & valid major NOT flagged
    const voiceIssues = report.issues.filter((i) => i.kind === 'missing_voice_sample');
    expect(voiceIssues).toHaveLength(1);
    expect(voiceIssues[0]?.entityId).toBe('hero');

    // Dead lore entry: only enabled non-constant with blank keys flagged
    const loreIssues = report.issues.filter((i) => i.kind === 'dead_lore_entry');
    expect(loreIssues).toHaveLength(1);
    expect(loreIssues[0]?.entityId).toBe('dead-1');
  });

  it('parses Chinese/Arabic/Markdown chapters, re-indexes duplicates, detects outline, and warns on truncation', () => {
    const parsed = parseManuscriptImportSource({
      files: [
        {
          fileName: 'ch02.md',
          content: '\uFEFF# 第二章 风起\n雨夜灯熄，长街寂静。'
        },
        {
          fileName: 'ch01.txt',
          content: '前置世界设定摘要。\n\n序章 矿坑余烬\n灰烬落在铁轨上。\n\n第1章 验秤\n沈烬打开青铜匣。\n\nChapter 1 重复章号\n补充场景。'
        }
      ],
      mode: 'auto'
    });
    expect(parsed.detectedMode).toBe('chapters');
    expect(parsed.chapters).toHaveLength(4);
    expect(parsed.chapters.map((c) => c.chapterIndex)).toEqual([1, 2, 3, 4]);
    expect(parsed.outlineText).toContain('前置世界设定摘要');
    expect(parsed.warnings.some((w) => w.includes('重复章号'))).toBe(true);

    const preview = buildImportPreview(parsed);
    expect(preview.chapters[0]?.title).toContain('序章');

    const outlineOnly = parseManuscriptImportSource({
      rawText: `# 世界观设定\n- 核心冲突：封海\n- 力量体系：听潮境\n- 势力：渡海盟\n- 主角：顾舟\n# 第一卷大纲\n寻回罗盘。`,
      mode: 'auto'
    });
    expect(outlineOnly.detectedMode).toBe('outline');
    expect(outlineOnly.chapters).toHaveLength(0);

    const huge = parseManuscriptImportSource({
      rawText: '第一章 超长\n' + '甲'.repeat(MAX_IMPORT_ANALYSIS_CHARS + 500),
      mode: 'chapters'
    });
    expect(huge.truncatedForAnalysis).toBe(true);
    expect(huge.chapters[0]!.contentMd.length).toBeGreaterThan(MAX_IMPORT_ANALYSIS_CHARS);

    expect(() => parseManuscriptImportSource({ rawText: '   ' })).toThrow();
    expect(() =>
      parseManuscriptImportSource({
        files: [{ fileName: 'bad.txt', content: 'abc\0def' }]
      })
    ).toThrow(/空字节/);
  });

  it('reverse-imports a new isolated book without mutating existing books, preserving draft/pending closed loop, and cleans up on LLM failure', async () => {
    let shouldFail = true;
    const fakeLlm = createFakeLlm({
      onJson: async () => {
        if (shouldFail) {
          throw new Error('upstream extraction failed');
        }
        return {
          data: {
            world_rules: {
              era_and_geography: '寒雾纪元，铁港群城。',
              power_or_tech_system: [
                {
                  tier_order: 1,
                  name: '淬火境',
                  capability_boundary: '操控炉火',
                  scarce_resource: '烬晶'
                }
              ],
              factions: [
                {
                  name: '司炉会',
                  alignment: '守序',
                  core_interest: '垄断燃料',
                  keys: ['司炉会']
                }
              ],
              hard_taboos: ['严禁私开古炉']
            },
            master_outline: {
              logline: '少年陆沉在铁港揭开古炉封锁真相。',
              central_conflict: '司炉会封港与平民生存危机。',
              volumes: [
                {
                  volume_index: 1,
                  title: '寒港余烬',
                  estimated_chapters: 20,
                  arc_goal: '点燃废弃一号炉',
                  protagonist_growth: '突破淬火境',
                  key_foreshadowing_to_plant: ['黑铁钥匙'],
                  transition_hook: '北境来信'
                }
              ]
            },
            volume_title: '寒港余烬',
            volume_arc_goal: '点燃废弃一号炉',
            characters: [
              {
                name: '陆沉',
                aliases: ['小沉'],
                role_tier: 'protagonist',
                description: '码头学徒，擅长辨识矿砂。',
                personality: '克制警觉',
                speech_style: '“火未熄，人先别退。”',
                initial_location: '三号铁港',
                initial_power_realm: '凡人',
                physical_mental_status: '左掌灼伤',
                inventory: ['黑铁钥匙'],
                known_secrets: ['一号炉地底有暗道'],
                is_alive: true,
                arc_goal: '查清父辈失踪'
              }
            ],
            lore_candidates: [
              {
                category: 'faction',
                title: '司炉会',
                keys: ['司炉会'],
                content: '把控铁港燃料分配的商会组织。',
                source_chapter_index: 1
              }
            ],
            chapter_summaries: [
              { chapter_index: 1, summary_short: '陆沉在废炉旁拾得黑铁钥匙。' },
              { chapter_index: 2, summary_short: '司炉会封锁码头搜查私矿。' }
            ],
            timeline_events: [
              {
                chapter_index: 1,
                story_time_label: '霜降夜',
                location: '一号废炉',
                event_summary: '拾得黑铁钥匙',
                participant_names: ['陆沉']
              }
            ],
            foreshadowing: [
              {
                title: '黑铁钥匙',
                description: '钥匙上刻着三号暗闸编号。',
                importance: 'main_arc',
                planted_chapter_index: 1,
                target_resolve_volume: 1,
                related_character_names: ['陆沉']
              }
            ],
            upcoming_chapters: [
              {
                chapter_index: 3,
                title: '暗闸试探',
                outline_brief: '陆沉趁换防潜入三号暗闸，试探钥匙机关并与巡夜队交锋。',
                featured_character_names: ['陆沉'],
                chapter_hook: '闸门后传来金属敲击声'
              },
              {
                chapter_index: 4,
                title: '炉底回响',
                outline_brief: '暗道尽头发现沉睡古炉与旧日账册残页。',
                featured_character_names: ['陆沉'],
                chapter_hook: '账册上印着父亲的名字'
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'arch-test',
          providerId: 'mock',
          usage: USAGE,
          costUsd: 0.005
        };
      }
    });

    const { booksRootDir, manager, ctx, book: existingBook } = createWorkspace(fakeLlm);
    await manager.upsertLoreEntry({
      bookId: existingBook.id,
      category: 'rule',
      title: '旧书独有规则',
      keysJson: '["旧书"]',
      secondaryKeysJson: '[]',
      content: '绝不应被导入污染',
      constant: false,
      selective: true,
      insertionOrder: 100,
      unlockedChapterIndex: 0,
      enabled: true
    });
    const dirsBefore = readdirSync(booksRootDir).sort();

    // 1. Failure BEFORE disk creation leaves zero orphan dirs & no new index entry
    await expect(
      manager.importBookFromText({
        title: '失败导入',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        rawText: '第一章 失败\n测试文本。',
        mode: 'chapters',
        upcomingChapterCount: 2
      })
    ).rejects.toThrow(/upstream extraction failed/);
    expect(readdirSync(booksRootDir).sort()).toEqual(dirsBefore);
    expect(manager.listBooks()).toHaveLength(1);

    // 2. Successful reverse import creates brand-new isolated book
    shouldFail = false;
    const imported = await manager.importBookFromText({
      title: '寒港余烬录',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 300_000,
      targetChapterWords: 3500,
      rawText:
        '# 第一章 炉旁拾钥\n霜降夜，陆沉在废炉下摸到一把黑铁钥匙。\n\n# 第二章 封港搜矿\n司炉会的铁甲巡队封锁了码头。',
      mode: 'chapters',
      upcomingChapterCount: 2
    });

    expect(manager.listBooks()).toHaveLength(2);
    expect(imported.importedChapterCount).toBe(2);
    expect(imported.draftCharacterCount).toBe(1);
    expect(imported.loreCandidateCount).toBe(1);
    expect(imported.timelineEventCount).toBe(1);
    expect(imported.foreshadowingCount).toBe(1);
    expect(imported.upcomingChapterCount).toBe(2);

    const ws = imported.workspace;
    expect(ws.book.id).not.toBe(existingBook.id);
    expect(ws.book.masterOutlineStatus).toBe('draft');
    expect(ws.volumes[0]?.outlineStatus).toBe('draft');
    expect(ws.characters[0]?.isDraft).toBe(true);
    // Formal lorebook MUST stay empty until human reviews candidates!
    expect(ws.loreEntries).toHaveLength(0);
    expect(ws.loreCandidates).toHaveLength(1);
    expect(ws.loreCandidates[0]?.status).toBe('pending');
    expect(ws.chapters.map((c) => [c.chapterIndex, c.status])).toEqual([
      [1, 'finalized'],
      [2, 'finalized'],
      [3, 'planned'],
      [4, 'planned']
    ]);
    expect(ws.timelineEvents).toHaveLength(1);
    expect(ws.foreshadowing).toHaveLength(1);

    const newCtx = manager.ensureOpened(ws.book.id);
    expect(existsSync(newCtx.dbPath)).toBe(true);
    expect(
      newCtx.repo.listMemoryChunks({ sourceTypes: ['chapter_prose', 'chapter_summary'] })
        .length
    ).toBeGreaterThanOrEqual(4);

    // Existing book MUST be completely untouched
    expect(ctx.repo.listLoreEntries()).toHaveLength(1);
    expect(ctx.repo.listLoreEntries()[0]?.title).toBe('旧书独有规则');
    expect(ctx.repo.listCharacters()).toHaveLength(0);
    expect(ctx.repo.listLoreCandidates()).toHaveLength(0);
  });

  it('guards degraded embedding rechecks, preserves merged candidate titles, handles deleted similarity targets, and closes audit/import edge cases', async () => {
    let embedCalls = 0;
    let embedFail = false;
    const mockEmbedRouter = {
      generateTextForRole: vi.fn(),
      generateStructuredJsonForRole: vi.fn(),
      generateStreamForRole: vi.fn(),
      embedContent: vi.fn(async (_binding: unknown, req: { texts: string[] }) => {
        embedCalls += 1;
        if (embedFail) {
          throw new Error('503 Service Unavailable');
        }
        return {
          vectors: req.texts.map((text) =>
            text.includes('司炉') || text.includes('古炉')
              ? new Float32Array([0.99, 0.1, 0, 0])
              : new Float32Array([0, 1, 0, 0])
          ),
          dimensions: 4,
          model: 'batch-embed-v1',
          providerId: 'embed-p1',
          usage: USAGE,
          costUsd: 0
        };
      })
    };
    const { globalRepo, manager, ctx, book } = createWorkspace(
      mockEmbedRouter as unknown as ModelRouter
    );
    globalRepo.saveProvider({
      id: 'embed-p1',
      name: 'EmbedTest',
      providerType: 'openai',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-test-embed-key',
      isEnabled: true
    });
    // Create two formal entries while in Mode B (no embeddings yet)
    const loreA = await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'rule',
      title: '司炉总则',
      keysJson: '["司炉总则"]',
      secondaryKeysJson: '[]',
      content: '入夜封炉。',
      constant: false,
      selective: true,
      insertionOrder: 10,
      unlockedChapterIndex: 0,
      enabled: true
    });
    await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'item',
      title: '冷铁灯',
      keysJson: '["冷铁灯"]',
      secondaryKeysJson: '[]',
      content: '可照透寒雾。',
      constant: false,
      selective: true,
      insertionOrder: 20,
      unlockedChapterIndex: 0,
      enabled: true
    });
    manager.saveEmbeddingBinding({
      providerId: 'embed-p1',
      model: 'batch-embed-v1'
    });

    ctx.repo.upsertLoreCandidate({
      id: 'cand-dup-1',
      kind: 'new',
      targetLoreId: null,
      appendKeysJson: '[]',
      category: 'rule',
      title: '古炉铁律',
      keysJson: '["古炉"]',
      secondaryKeysJson: '[]',
      content: '入夜后古炉禁止私开。',
      sourceChapterId: null,
      sourceChapterIndex: 1,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });

    // Missing formal lore entries are embedded in a single batch call (1 formal batch + 1 candidate batch = 2)
    embedCalls = 0;
    const firstCheck = await manager.checkLoreCandidateSimilarities({ bookId: book.id });
    expect(firstCheck.degraded).toBe(false);
    expect(firstCheck.flaggedCount).toBe(1);
    expect(embedCalls).toBe(2);

    // Provider outage must report degraded=true AND preserve existing similarity flags!
    embedFail = true;
    const degradedCheck = await manager.checkLoreCandidateSimilarities({ bookId: book.id });
    expect(degradedCheck.degraded).toBe(true);
    expect(degradedCheck.flaggedCount).toBe(1);
    expect(degradedCheck.notice).toContain('保留原有查重标记');
    expect(ctx.repo.getLoreCandidate('cand-dup-1')?.similarLoreId).toBe(loreA.id);
    embedFail = false;

    // Merging a `new` candidate preserves original title/category and records `已并入`
    const mergedRes = await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: 'cand-dup-1',
      action: 'approve',
      mergeIntoLoreId: loreA.id
    });
    expect(mergedRes.candidate.title).toBe('古炉铁律');
    expect(mergedRes.candidate.targetLoreId).toBe(loreA.id);
    expect(mergedRes.candidate.resolvedLoreId).toBe(loreA.id);
    expect(mergedRes.candidate.reviewNote).toContain('已并入「司炉总则」');

    // Deleting a formal lore entry stops batchReviewLoreCandidates from skipping flagged candidate forever
    const tempLore = await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'rule',
      title: '可删词条',
      keysJson: '["可删"]',
      secondaryKeysJson: '[]',
      content: '测试删除后不再拦截批量审核。',
      constant: false,
      selective: true,
      insertionOrder: 50,
      unlockedChapterIndex: 0,
      enabled: true
    });
    ctx.repo.upsertLoreCandidate({
      id: 'cand-stale-sim',
      kind: 'new',
      targetLoreId: null,
      appendKeysJson: '[]',
      similarityScore: 0.96,
      similarLoreId: tempLore.id,
      similarLoreTitle: '可删词条',
      similarityModel: 'batch-embed-v1',
      category: 'rule',
      title: '独立新规',
      keysJson: '["独立新规"]',
      secondaryKeysJson: '[]',
      content: '关联词条已删除，应允许通过。',
      sourceChapterId: null,
      sourceChapterIndex: 2,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    ctx.db.prepare('DELETE FROM lore_entries WHERE id = ?').run(tempLore.id);
    const batchAfterDelete = await manager.batchReviewLoreCandidates({
      bookId: book.id,
      candidateIds: ['cand-stale-sim'],
      action: 'approve'
    });
    expect(batchAfterDelete.skipped).toHaveLength(0);
    expect(batchAfterDelete.reviewedCount).toBe(1);

    // Consistency audit: mixed retrospective + active mention stays critical; 1-char exact featured matches; ellipsis placeholder flagged; no markdown backticks
    const audit = auditBookConsistency({
      volumes: [
        {
          id: 'v1',
          bookId: 'b1',
          volumeIndex: 1,
          title: '第一卷',
          arcGoal: '',
          outlineJson: JSON.stringify({
            chapters: [{ chapter_index: 3, featured_character_names: ['林'] }]
          }),
          outlineStatus: 'approved',
          summaryText: '',
          budgetLimitUsd: null
        }
      ],
      chapters: [
        {
          id: 'c1',
          volumeId: 'v1',
          chapterIndex: 1,
          title: '开篇',
          outlineBrief: '',
          beatsJson: '[]',
          activeVersionId: 'ver1',
          status: 'finalized',
          summaryShort: '',
          wordCount: 1000,
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'c3',
          volumeId: 'v1',
          chapterIndex: 3,
          title: '双现',
          outlineBrief: '沈烬想起周老的遗言后，周老却突然现身暗道。',
          beatsJson: '[]',
          activeVersionId: null,
          status: 'planned',
          summaryShort: '',
          wordCount: 0,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      characters: [
        {
          id: 'zhou',
          name: '周老',
          aliasesJson: '[]',
          roleTier: 'major',
          coreCardV2Json: JSON.stringify(
            buildDraftCharaCardV2Object({
              name: '周老',
              roleTier: 'major',
              speechStyle: '……'
            })
          ),
          avatarPng: null,
          arcPlanJson: '{}',
          isActive: true,
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'lin1',
          name: '林',
          aliasesJson: '[]',
          roleTier: 'supporting',
          coreCardV2Json: JSON.stringify(
            buildDraftCharaCardV2Object({ name: '林', roleTier: 'supporting' })
          ),
          avatarPng: null,
          arcPlanJson: '{}',
          isActive: true,
          createdAt: 1,
          updatedAt: 1
        }
      ],
      snapshots: [
        {
          id: 'sz',
          characterId: 'zhou',
          effectiveChapterIndex: 1,
          location: '',
          powerRealm: '',
          physicalMentalStatus: '死亡',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          isAlive: false,
          sourceChapterId: null,
          createdAt: 1
        },
        {
          id: 'sl',
          characterId: 'lin1',
          effectiveChapterIndex: 1,
          location: '',
          powerRealm: '',
          physicalMentalStatus: '死亡',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          isAlive: false,
          sourceChapterId: null,
          createdAt: 1
        }
      ],
      loreEntries: [],
      foreshadowing: []
    });
    expect(
      audit.issues.find(
        (i) => i.kind === 'dead_character_in_future_outline' && i.entityId === 'zhou'
      )?.severity
    ).toBe('critical');
    expect(
      audit.issues.some(
        (i) => i.kind === 'dead_character_in_future_outline' && i.entityId === 'lin1'
      )
    ).toBe(true);
    const voiceIssue = audit.issues.find((i) => i.kind === 'missing_voice_sample');
    expect(voiceIssue?.entityId).toBe('zhou');
    expect(voiceIssue?.description).not.toContain('`');

    // Parser handles book title brackets, volume prefixes, and 5 MB limit
    const bracketParsed = parseManuscriptImportSource({
      rawText: '第一章《雾起》\n雾气漫过石阶。\n\n#### 第1卷 第2章（上）\n钟声响起。',
      mode: 'chapters'
    });
    expect(bracketParsed.chapters.map((c) => c.title)).toEqual(['雾起', '（上）']);
    expect(() =>
      parseManuscriptImportSource({
        rawText: 'a'.repeat(5 * 1024 * 1024 + 10)
      })
    ).toThrow(/5 MB/);

    // Reverse import persists upcoming_chapters featured_character_names into volume.outlineJson,
    // clamps hallucinated chapter indices, and rolls back index/dir if registerContext throws.
    const importLlm = createFakeLlm({
      onJson: async () => ({
        data: {
          world_rules: {
            era_and_geography: '寒雾纪元',
            power_or_tech_system: [],
            factions: [],
            hard_taboos: []
          },
          master_outline: {
            logline: '主线',
            central_conflict: '冲突',
            volumes: [
              {
                volume_index: 1,
                title: '第一卷',
                estimated_chapters: 5,
                arc_goal: '目标',
                protagonist_growth: '成长',
                key_foreshadowing_to_plant: [],
                transition_hook: '钩子'
              }
            ]
          },
          volume_title: '第一卷',
          volume_arc_goal: '目标',
          characters: [
            {
              name: '赵伯',
              aliases: [],
              role_tier: 'supporting',
              description: '已故守夜人',
              is_alive: false
            }
          ],
          lore_candidates: [],
          chapter_summaries: [{ chapter_index: 1, summary_short: '赵伯死于暗门。' }],
          timeline_events: [
            {
              chapter_index: 99,
              event_summary: '幻觉章号应被钳制到1',
              participant_names: ['赵伯']
            }
          ],
          foreshadowing: [
            {
              title: '铁牌',
              description: '遗物',
              importance: 'main_arc',
              planted_chapter_index: 88,
              target_resolve_volume: 1,
              related_character_names: ['赵伯']
            }
          ],
          upcoming_chapters: [
            {
              chapter_index: 2,
              title: '暗门再开',
              outline_brief: '众人探索暗门遗迹。',
              featured_character_names: ['赵伯'],
              chapter_hook: '门后有人低语'
            }
          ]
        },
        rawText: '{}',
        repaired: false,
        model: 'arch-test',
        providerId: 'mock',
        usage: USAGE,
        costUsd: 0
      })
    });
    const impRoot = mkdtempSync(join(tmpdir(), 'nf-p1-imp-'));
    tempDirs.push(impRoot);
    const impGlobalDb = openSqliteDatabase(join(impRoot, 'global.sqlite'));
    openDbs.push(impGlobalDb);
    runSqliteMigrations(impGlobalDb, GLOBAL_MIGRATIONS);
    const impGlobalRepo = new GlobalRepository(impGlobalDb, {
      isEncryptionAvailable: () => false,
      encrypt: (v) => v,
      decrypt: (v) => v
    });
    const impBooksDir = join(impRoot, 'books');
    const impManager = new BookWorkspaceManager({
      booksRootDir: impBooksDir,
      userDataDir: impRoot,
      globalDbPath: join(impRoot, 'global.sqlite'),
      globalRepo: impGlobalRepo,
      modelRouter: importLlm as unknown as ModelRouter
    });
    managers.push(impManager);

    const impRes = await impManager.importBookFromText({
      title: '钳制与出场名单测试',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100_000,
      targetChapterWords: 3000,
      rawText: '# 第一章 暗门\n赵伯倒在暗门前。',
      mode: 'chapters',
      upcomingChapterCount: 2
    });
    expect(impRes.workspace.timelineEvents[0]?.chapterIndex).toBe(1);
    expect(impRes.workspace.foreshadowing[0]?.plantedChapterIndex).toBe(1);
    const volOutline = JSON.parse(impRes.workspace.volumes[0]!.outlineJson) as {
      chapters?: Array<{ featured_character_names?: string[]; chapter_hook?: string }>;
    };
    expect(volOutline.chapters?.[0]?.featured_character_names).toEqual(['赵伯']);
    expect(volOutline.chapters?.[0]?.chapter_hook).toBe('门后有人低语');
    const impAudit = impManager.auditConsistency({ bookId: impRes.workspace.book.id });
    expect(impAudit.summary.deadCharacterInOutlineCount).toBe(1);

    // Rollback index + directory if registerContext fails
    const dirsBeforeFail = readdirSync(impBooksDir).sort();
    const booksBeforeFail = impManager.listBooks().length;
    const spy = vi
      .spyOn(
        impManager as unknown as { registerContext: () => never },
        'registerContext'
      )
      .mockImplementationOnce(() => {
        throw new Error('registerContext boom');
      });
    await expect(
      impManager.importBookFromText({
        title: '注册失败回滚测试',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        rawText: '# 第一章 测试\n回滚测试。',
        mode: 'chapters',
        upcomingChapterCount: 1
      })
    ).rejects.toThrow('registerContext boom');
    spy.mockRestore();
    expect(impManager.listBooks()).toHaveLength(booksBeforeFail);
    expect(readdirSync(impBooksDir).sort()).toEqual(dirsBeforeFail);
  });
});
