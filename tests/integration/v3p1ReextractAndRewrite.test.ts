import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import { hasEchoedBoundaryContext } from '@main/domain/pipeline/targetedRepair';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { PartialRewriteInputSchema } from '@shared/contracts/pipeline';

describe('V3 P1: boundary echo n-gram detection, 5-mode rewrite schema & chapter state re-extraction', () => {
  it('catches exact, punctuation-tweaked, paraphrased, and edge-sentence echoed boundary context without false positives', () => {
    const before =
      '矿棚外北风卷着铁屑敲打铁皮门。沈烬压低油灯火苗，用沾满灰垢的左手按住腰间青铜秤的冰凉秤盘。';
    const after =
      '栈道尽头忽然响起两声低沉的铜梆，执秤司外围暗探已经封死了下山石阶。';

    // Exact paragraph/sentence echo at leading edge
    expect(
      hasEchoedBoundaryContext({
        patchedText: '沈烬压低油灯火苗，用沾满灰垢的左手按住腰间青铜秤的冰凉秤盘。随后他吹熄灯火。',
        targetText: '随后他吹熄灯火。',
        beforeContext: before,
        afterContext: after
      })
    ).toBe(true);

    // Punctuation tweaked + 2-char paraphrase at leading edge (previously missed!)
    expect(
      hasEchoedBoundaryContext({
        patchedText: '沈烬压低了油灯火苗！用沾满灰垢的左手按住了腰间青铜秤的冰凉秤盘；随后他翻窗离开。',
        targetText: '随后他翻窗离开。',
        beforeContext: before,
        afterContext: after
      })
    ).toBe(true);

    // Trailing edge near-verbatim paraphrase
    expect(
      hasEchoedBoundaryContext({
        patchedText: '他收敛呼吸，退入阴影。栈道尽头忽然响起了两声低沉的铜梆，执秤司外围暗探已经封死下山石阶！',
        targetText: '他收敛呼吸，退入阴影。',
        beforeContext: before,
        afterContext: after
      })
    ).toBe(true);

    // Clean rewrite: legitimate continuation with no echo
    expect(
      hasEchoedBoundaryContext({
        patchedText: '他吹熄灯芯，把旧账册塞进夹层，顺着三号通风口悄然滑进矿道深处。',
        targetText: '他吹灭油灯，收起账册准备离开。',
        beforeContext: before,
        afterContext: after
      })
    ).toBe(false);

    // Short callback (< 14 chars) should NOT false-positive
    expect(
      hasEchoedBoundaryContext({
        patchedText: '他推开石门走进夜色。',
        targetText: '他走进了黑暗之中。',
        beforeContext: '他推开石门。',
        afterContext: '远处灯火熄灭。'
      })
    ).toBe(false);

    // Already present in targetText -> legitimate edit keeping its own text
    expect(
      hasEchoedBoundaryContext({
        patchedText: '沈烬压低油灯火苗，用沾满灰垢的左手按住腰间青铜秤的冰凉秤盘。',
        targetText: '沈烬压低油灯火苗，用沾满灰垢的左手按住腰间青铜秤的冰凉秤盘。',
        beforeContext: before,
        afterContext: after
      })
    ).toBe(false);
  });

  it('accepts all five PartialRewrite modes including tighten and vivid', () => {
    for (const mode of ['polish', 'expand', 'tighten', 'vivid', 'rewrite'] as const) {
      const parsed = PartialRewriteInputSchema.parse({
        bookId: 'b1',
        chapterId: 'c1',
        fullContentMd: '一段测试正文。',
        selectedText: '测试正文',
        selectionStart: 2,
        selectionEnd: 6,
        mode
      });
      expect(parsed.mode).toBe(mode);
    }
  });

  it('re-extracts chapter state preserving formal lore, user reviewNote, and curated volume summary', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'nf-v3p1-reextract-'));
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
      id: 'mock-prov',
      name: 'Mock',
      providerType: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'mock-key-1234',
      timeoutMs: 5000,
      extraHeaders: {},
      isEnabled: true
    });
    globalRepo.upsertAgentRoute({
      role: 'extractor',
      primary: { providerId: 'mock-prov', model: 'deepseek-flash' }
    });

    let capturedPrompt = '';
    const router = ModelRouter.fromGlobalRepository(globalRepo, {
      clock,
      adapters: [
        {
          supports: (t) => t === 'deepseek',
          async generateText() {
            throw new Error('volume summary MUST NOT run on manual re-extract');
          },
          async *generateStream() {
            throw new Error('unused');
          },
          async generateStructuredJson(_p, _b, req) {
            capturedPrompt = req.userPrompt ?? '';
            return {
              data: req.schema.parse({
                chapter_summary_short: '人工修订后：沈烬持灰灯穿过旧栈道，确认暗桩埋伏。',
                timeline_event: {
                  story_time_label: '第1年冬 子时',
                  location: '雾栈道',
                  event_summary: '沈烬人工改稿后在雾栈道识破暗桩。',
                  participant_character_ids: []
                },
                new_characters: [],
                character_deltas: [],
                foreshadowing_updates: [],
                new_lore_candidates: [
                  {
                    category: 'item',
                    title: '灰烬地契',
                    keys: ['灰烬地契', '旧契'],
                    content: '修订后补充：背面印着北境渡口暗印。'
                  }
                ],
                update_lore_candidates: [
                  {
                    target_lore_id: 'formal-lore-1',
                    title_hint: '青铜秤',
                    new_keys: ['古秤'],
                    additional_content: '人工改稿新披露：遇寒雾时秤盘会结白霜。',
                    reason: '正文新增细节'
                  }
                ]
              }),
              rawText: '{}',
              repaired: false,
              model: 'deepseek-flash',
              providerId: 'mock-prov',
              usage: {
                promptTokens: 200,
                completionTokens: 100,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 300
              },
              costUsd: 0.002
            };
          },
          async embedContent() {
            throw new Error('unused');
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
        title: '改稿重抽测试',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 5000
      });
      const bookId = created.book.id;
      const vol = wm.createVolume({ bookId, title: '第一卷', arcGoal: '测试' });
      const ch = wm.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 1,
        title: '雾栈改稿',
        outlineBrief: '测试'
      });

      // Rejects chapter without saved content
      await expect(wm.reextractChapterState({ bookId, chapterId: ch.id })).rejects.toThrow(
        /尚无已保存正文/
      );

      const ctx = wm.ensureOpened(bookId);
      // Seed curated volume summary + formal lore + existing pending new/update candidates with user reviewNote
      ctx.repo.updateVolume(vol.id, { summaryText: '手工精修的卷摘要' });
      ctx.repo.upsertLoreEntry({
        id: 'formal-lore-1',
        category: 'item',
        title: '青铜秤',
        keysJson: JSON.stringify(['青铜秤']),
        secondaryKeysJson: '[]',
        content: '人工审核通过的正式设定。',
        constant: false,
        selective: false,
        insertionOrder: 100,
        tokenEstimate: 10,
        unlockedChapterIndex: 0,
        enabled: true,
        ownerCharacterId: null,
        v2MetaJson: '{}'
      });
      ctx.repo.upsertLoreCandidate({
        id: 'cand-new-existing',
        kind: 'new',
        targetLoreId: null,
        appendKeysJson: '[]',
        similarityScore: null,
        similarLoreId: null,
        similarLoreTitle: null,
        similarityModel: null,
        category: 'item',
        title: '灰烬地契',
        keysJson: JSON.stringify(['灰烬地契']),
        secondaryKeysJson: '[]',
        content: '旧版候选内容',
        sourceChapterId: ch.id,
        sourceChapterIndex: 1,
        status: 'pending',
        resolvedLoreId: null,
        reviewNote: '作者备注：待与第二卷伏笔核对'
      });
      ctx.repo.upsertLoreCandidate({
        id: 'cand-upd-existing',
        kind: 'update',
        targetLoreId: 'formal-lore-1',
        appendKeysJson: '[]',
        similarityScore: null,
        similarLoreId: null,
        similarLoreTitle: null,
        similarityModel: null,
        category: 'item',
        title: '青铜秤',
        keysJson: JSON.stringify(['青铜秤']),
        secondaryKeysJson: '[]',
        content: '旧版增补内容',
        sourceChapterId: ch.id,
        sourceChapterIndex: 1,
        status: 'pending',
        resolvedLoreId: null,
        reviewNote: '作者增补备注：确认无冲突'
      });

      const ver = ctx.repo.createChapterVersion({
        id: 'v1',
        chapterId: ch.id,
        source: 'human_edit',
        contentMd: '沈烬人工大改后的正文：灰烬地契印着暗印，青铜秤遇寒雾结白霜。',
        contextManifestJson: '{}',
        criticReportJson: null,
        modelUsed: 'human',
        tokenUsageJson: '{}'
      });
      ctx.repo.setActiveChapterVersion(ch.id, ver.id);

      const res = await wm.reextractChapterState({ bookId, chapterId: ch.id });
      expect(capturedPrompt).toContain('人工大改后的正文');
      expect(res.chapter.status).toBe('finalized');
      expect(res.chapter.summaryShort).toContain('人工修订后');
      expect(res.indexedChunkCount).toBeGreaterThanOrEqual(2);

      // Formal lore untouched
      const formal = ctx.repo.listLoreEntries().find((l) => l.id === 'formal-lore-1')!;
      expect(formal.content).toBe('人工审核通过的正式设定。');

      // Pending new & update candidates merged in-place, preserving id AND user reviewNote!
      const cands = ctx.repo.listLoreCandidates('pending');
      const mergedNew = cands.find((c) => c.id === 'cand-new-existing')!;
      expect(mergedNew.content).toContain('北境渡口暗印');
      expect(mergedNew.reviewNote).toBe('作者备注：待与第二卷伏笔核对');

      const mergedUpd = cands.find((c) => c.id === 'cand-upd-existing')!;
      expect(mergedUpd.content).toContain('结白霜');
      expect(mergedUpd.reviewNote).toBe('作者增补备注：确认无冲突');

      // Curated volume summary preserved (enableVolumeSummary: false)
      expect(ctx.repo.getVolume(vol.id)?.summaryText).toBe('手工精修的卷摘要');
    } finally {
      wm.closeAll();
      globalDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
