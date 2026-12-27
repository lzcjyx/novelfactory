import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BookGateService } from '@main/app/bookGateService';
import { RollingReplanner } from '@main/domain/pipeline/rollingReplanner';
import type { LlmClientPort, LlmStructuredJsonResponse } from '@main/domain/ports';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { computeVolumeWaveGuidance } from '@shared/utils/volumeSizing';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
  }
});

describe('v0.4 P2: volume wave pacing guidance & structural rolling replan ops', () => {
  it('computes all four wave bands (0-25 / 25-60 / 60-85 / 85-100) and pacing styles accurately', () => {
    const open = computeVolumeWaveGuidance({
      existingVolumeChaptersCount: 0,
      batchCount: 5,
      estimatedVolumeChapters: 26,
      pacingStyle: 'breathe'
    });
    expect(open.stageLabel).toContain('开局立钩期');
    expect(open.pacingLabel).toBe('放缓铺垫');

    const mid = computeVolumeWaveGuidance({
      existingVolumeChaptersCount: 8,
      batchCount: 5,
      estimatedVolumeChapters: 26,
      pacingStyle: 'accelerate'
    });
    expect(mid.stageLabel).toContain('试探交锋期');
    expect(mid.pacingLabel).toBe('加快冲突');

    const twist = computeVolumeWaveGuidance({
      existingVolumeChaptersCount: 16,
      batchCount: 4,
      estimatedVolumeChapters: 26
    });
    expect(twist.stageLabel).toContain('中盘反转期');

    const climax = computeVolumeWaveGuidance({
      existingVolumeChaptersCount: 22,
      batchCount: 4,
      estimatedVolumeChapters: 26
    });
    expect(climax.stageLabel).toContain('卷末高潮期');
  });

  it('injects wave position and batchFocus into P2 prompt', async () => {
    const dir = makeTempDir('nf-v4p2-wave-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'b-wave',
      title: '北境长夜',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_000_000,
      targetChapterWords: 5_500,
      worldRulesJson: '{}',
      masterOutlineJson: JSON.stringify({ logline: '破局', central_conflict: '生存', volumes: [] }),
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v-wave',
      bookId: book.id,
      volumeIndex: 1,
      title: '雪城困局',
      arcGoal: '突出围城',
      outlineJson: JSON.stringify({ estimated_chapters: 20 }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    for (let i = 1; i <= 15; i += 1) {
      repo.createChapter({
        id: `c-${i}`,
        volumeId: vol.id,
        chapterIndex: i,
        title: `第${i}章`,
        outlineBrief: `细纲${i}`,
        beatsJson: '[]',
        activeVersionId: null,
        status: 'finalized',
        summaryShort: `摘要${i}`,
        wordCount: 5500
      });
    }

    let capturedUser = '';
    const mockLlm: LlmClientPort = {
      generateTextForRole: async () => {
        throw new Error('unused');
      },
      generateStreamForRole: async function* () {
        throw new Error('unused');
      },
      generateStructuredJsonForRole: async (_role, req) => {
        capturedUser = req.userPrompt ?? '';
        return {
          data: {
            chapters: [
              {
                chapter_index: 16,
                title: '风雪反攻',
                outline_brief: '沈砚引爆暗线反击。',
                featured_character_names: ['沈砚'],
                chapter_hook: '城门轰然开启',
                foreshadowing_actions: []
              }
            ]
          },
          rawText: '{}',
          model: 'mock',
          providerId: 'mock',
          usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
          costUsd: 0.001,
          latencyMs: 5
        } as unknown as LlmStructuredJsonResponse<never>;
      }
    };

    const gate = new BookGateService(mockLlm);
    await gate.generateVolumeChapters(repo, book.id, vol.id, {
      chapterCount: 5,
      pacingStyle: 'accelerate',
      batchFocus: '连续逼近总坛执事底牌并回收铜秤暗线'
    });

    expect(capturedUser).toContain('本卷第 16–20 / 预计 20 章');
    expect(capturedUser).toContain('卷末高潮期');
    expect(capturedUser).toContain('加快冲突');
    expect(capturedUser).toContain('连续逼近总坛执事底牌并回收铜秤暗线');
    db.close();
  });

  it('supports atomic insert_after and split in RollingReplanner, syncs volume outlineJson, and blocks shifting finalized chapters', async () => {
    const dir = makeTempDir('nf-v4p2-replan-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'b-rep',
      title: '孤秤行',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 500_000,
      targetChapterWords: 5_000,
      worldRulesJson: '{}',
      masterOutlineJson: JSON.stringify({ logline: '查案', central_conflict: '垄断', volumes: [] }),
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v-rep',
      bookId: book.id,
      volumeIndex: 1,
      title: '矿夜',
      arcGoal: '查清矿案',
      outlineJson: JSON.stringify({
        estimated_chapters: 10,
        chapters: [
          { chapter_index: 1, title: '一', outline_brief: 'b1' },
          { chapter_index: 2, title: '二', outline_brief: 'b2' },
          { chapter_index: 3, title: '三', outline_brief: 'b3' },
          { chapter_index: 4, title: '四', outline_brief: 'b4' }
        ]
      }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    const c1 = repo.createChapter({ id: 'c1', volumeId: vol.id, chapterIndex: 1, title: '一', outlineBrief: 'b1', beatsJson: '[]', activeVersionId: null, status: 'finalized', summaryShort: 's1', wordCount: 5000 });
    const c2 = repo.createChapter({ id: 'c2', volumeId: vol.id, chapterIndex: 2, title: '二', outlineBrief: 'b2', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const c3 = repo.createChapter({ id: 'c3', volumeId: vol.id, chapterIndex: 3, title: '三', outlineBrief: 'b3', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const c4 = repo.createChapter({ id: 'c4', volumeId: vol.id, chapterIndex: 4, title: '四', outlineBrief: 'b4', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    expect(c1.status).toBe('finalized');

    const mockLlm: LlmClientPort = {
      generateTextForRole: async () => {
        throw new Error('unused');
      },
      generateStreamForRole: async function* () {
        throw new Error('unused');
      },
      generateStructuredJsonForRole: async () =>
        ({
          data: {
            rationale: '第2章后需过渡章且第3章事件过密建议拆分',
            revisions: [
              {
                chapter_index: 2,
                operation: 'insert_after',
                title: '寒夜整装',
                outline_brief: '给受伤配角留缓冲并埋伏笔',
                change_reason: '避免节奏过赶',
                featured_character_names: ['沈砚'],
                chapter_hook: '马蹄声逼近',
                foreshadowing_actions: []
              },
              {
                chapter_index: 3,
                operation: 'split',
                title: '矿棚暗弈（上）',
                outline_brief: '试探守卫与暗道布局',
                change_reason: '原第3章承载两场大冲突',
                featured_character_names: ['沈砚'],
                chapter_hook: '暗门打开',
                foreshadowing_actions: [],
                secondary_title: '矿棚暗弈（下）',
                secondary_outline_brief: '正面交锋夺取账簿',
                secondary_chapter_hook: '账簿少了一页',
                secondary_featured_character_names: ['沈砚', '周执事'],
                secondary_foreshadowing_actions: []
              }
            ]
          },
          rawText: '{}',
          model: 'mock',
          providerId: 'mock',
          usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
          costUsd: 0.001,
          latencyMs: 5
        }) as unknown as LlmStructuredJsonResponse<never>
    };

    const replanner = new RollingReplanner(mockLlm);
    const out = await replanner.generateProposal(repo, {
      bookId: book.id,
      volumeId: vol.id,
      triggerChapterIndex: 1,
      maxChapters: 4
    });
    expect(out.proposal).not.toBeNull();

    // Apply both structural ops together in a single resolveProposal call!
    const res = replanner.resolveProposal(repo, book.id, out.proposal!.id, [
      { chapterId: c2.id, action: 'apply' },
      { chapterId: c3.id, action: 'apply' }
    ]);
    expect(res.proposal.status).toBe('applied');

    // Resulting chapter sequence must be 1..6 with zero collisions:
    // 1: 一, 2: 二, 3: 寒夜整装 (inserted), 4: 矿棚暗弈（上） (was c3), 5: 矿棚暗弈（下） (split), 6: 四 (was c4)
    const afterChapters = repo.listChaptersByVolume(vol.id);
    expect(afterChapters.map((c) => [c.chapterIndex, c.title])).toEqual([
      [1, '一'],
      [2, '二'],
      [3, '寒夜整装'],
      [4, '矿棚暗弈（上）'],
      [5, '矿棚暗弈（下）'],
      [6, '四']
    ]);
    expect(repo.getChapter(c3.id)!.chapterIndex).toBe(4);
    expect(repo.getChapter(c4.id)!.chapterIndex).toBe(6);

    // volume.outlineJson stays synced 1..6
    const volAfter = repo.getVolume(vol.id)!;
    const volChapters = (JSON.parse(volAfter.outlineJson) as { chapters: Array<{ chapter_index: number; title: string }> }).chapters;
    expect(volChapters.map((e) => [e.chapter_index, e.title])).toEqual([
      [1, '一'],
      [2, '二'],
      [3, '寒夜整装'],
      [4, '矿棚暗弈（上）'],
      [5, '矿棚暗弈（下）'],
      [6, '四']
    ]);

    // Safety guard: refuse to shift when a subsequent chapter is already finalized
    repo.updateChapter(c4.id, { status: 'finalized' });
    const badProp = repo.upsertReplanProposal({
      id: 'prop-blocked',
      volumeId: vol.id,
      triggerChapterIndex: 1,
      startChapterIndex: 2,
      endChapterIndex: 2,
      rationale: 'blocked test',
      itemsJson: JSON.stringify([
        {
          chapterId: c2.id,
          chapterIndex: 2,
          operation: 'insert_after',
          originalTitle: '二',
          proposedTitle: '非法插入',
          originalOutlineBrief: 'b2',
          proposedOutlineBrief: 'x',
          changeReason: 'test',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });
    expect(() =>
      replanner.resolveProposal(repo, book.id, badProp.id, [
        { chapterId: c2.id, action: 'apply' }
      ])
    ).toThrow(/禁止顺延章号/);

    db.close();
  });
});
