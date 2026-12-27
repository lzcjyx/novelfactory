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

  it('supports atomic merge in RollingReplanner, deletes adjacent chapter, shifts volumes & pending proposals, and guards conflicts/drift', async () => {
    const dir = makeTempDir('nf-v5p0-merge-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'b-merge',
      title: '合章测试',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 500_000,
      targetChapterWords: 5_000,
      worldRulesJson: '{}',
      masterOutlineJson: JSON.stringify({ logline: '合章', central_conflict: '节奏', volumes: [] }),
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol1 = repo.createVolume({
      id: 'v-merge-1',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '起步',
      outlineJson: JSON.stringify({
        estimated_chapters: 5,
        chapters: [
          { chapter_index: 1, title: '一', outline_brief: 'b1' },
          { chapter_index: 2, title: '二', outline_brief: '单薄上' },
          { chapter_index: 3, title: '三', outline_brief: '单薄下' },
          { chapter_index: 4, title: '四', outline_brief: 'b4' },
          { chapter_index: 5, title: '五', outline_brief: 'b5' }
        ]
      }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const vol2 = repo.createVolume({
      id: 'v-merge-2',
      bookId: book.id,
      volumeIndex: 2,
      title: '第二卷',
      arcGoal: '展开',
      outlineJson: JSON.stringify({
        estimated_chapters: 5,
        chapters: [{ chapter_index: 6, title: '六', outline_brief: 'b6' }]
      }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    repo.createChapter({ id: 'm1', volumeId: vol1.id, chapterIndex: 1, title: '一', outlineBrief: 'b1', beatsJson: '[]', activeVersionId: null, status: 'finalized', summaryShort: 's1', wordCount: 5000 });
    const m2 = repo.createChapter({ id: 'm2', volumeId: vol1.id, chapterIndex: 2, title: '二', outlineBrief: '单薄上', beatsJson: '[{"beat_index":1}]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const m3 = repo.createChapter({ id: 'm3', volumeId: vol1.id, chapterIndex: 3, title: '三', outlineBrief: '单薄下', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const m4 = repo.createChapter({ id: 'm4', volumeId: vol1.id, chapterIndex: 4, title: '四', outlineBrief: 'b4', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const m5 = repo.createChapter({ id: 'm5', volumeId: vol1.id, chapterIndex: 5, title: '五', outlineBrief: 'b5', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const m6 = repo.createChapter({ id: 'm6', volumeId: vol2.id, chapterIndex: 6, title: '六', outlineBrief: 'b6', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });

    // Pending proposal referencing chapters after the merge target (m4 in vol1, m6 in vol2)
    repo.upsertReplanProposal({
      id: 'prop-other',
      volumeId: vol2.id,
      triggerChapterIndex: 1,
      startChapterIndex: 4,
      endChapterIndex: 6,
      rationale: 'other pending',
      itemsJson: JSON.stringify([
        {
          chapterId: m4.id,
          chapterIndex: 4,
          operation: 'update',
          originalTitle: '四',
          proposedTitle: '四·修订',
          originalOutlineBrief: 'b4',
          proposedOutlineBrief: 'b4-new',
          changeReason: 'r4',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          decision: 'pending'
        },
        {
          chapterId: m6.id,
          chapterIndex: 6,
          operation: 'update',
          originalTitle: '六',
          proposedTitle: '六·修订',
          originalOutlineBrief: 'b6',
          proposedOutlineBrief: 'b6-new',
          changeReason: 'r6',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });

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
            rationale: '第2-3章事件过单薄建议合并',
            revisions: [
              {
                chapter_index: 2,
                operation: 'merge',
                title: '二三合章·风雪夜谈',
                outline_brief: '合并原第2、3章，紧凑推进线索并留下强钩子。',
                change_reason: '两章事件均不足以支撑长章容量',
                featured_character_names: ['沈砚'],
                chapter_hook: '门缝塞入密信',
                foreshadowing_actions: []
              },
              {
                // Overlapping revision on consumed chapter 3 must be skipped
                chapter_index: 3,
                operation: 'update',
                title: '冲突修订',
                outline_brief: '不应进入提案',
                change_reason: 'overlap',
                featured_character_names: [],
                chapter_hook: '',
                foreshadowing_actions: []
              },
              {
                // Last unwritten chapter in volume has no adjacent next chapter in volume
                chapter_index: 5,
                operation: 'merge',
                title: '无效尾章合并',
                outline_brief: '不应进入提案',
                change_reason: 'no next chapter',
                featured_character_names: [],
                chapter_hook: '',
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
        }) as unknown as LlmStructuredJsonResponse<never>
    };

    const replanner = new RollingReplanner(mockLlm);
    const out = await replanner.generateProposal(repo, {
      bookId: book.id,
      volumeId: vol1.id,
      triggerChapterIndex: 1,
      maxChapters: 5
    });
    expect(out.proposal).not.toBeNull();
    expect(out.proposal!.startChapterIndex).toBe(2);
    expect(out.proposal!.endChapterIndex).toBe(3);
    expect(out.skippedChapterIndices).toEqual([3, 5]);
    const genItems = JSON.parse(out.proposal!.itemsJson) as Array<{
      chapterId: string;
      mergedChapterId?: string;
      secondaryOriginalTitle?: string;
      secondaryOriginalOutlineBrief?: string;
    }>;
    expect(genItems).toHaveLength(1);
    expect(genItems[0]!.mergedChapterId).toBe(m3.id);
    expect(genItems[0]!.secondaryOriginalTitle).toBe('三');
    expect(genItems[0]!.secondaryOriginalOutlineBrief).toBe('单薄下');

    // Drift guard on consumed chapter m3 blocks apply without forceOverwrite
    repo.updateChapter(m3.id, { outlineBrief: '作者手改了第3章' });
    expect(() =>
      replanner.resolveProposal(repo, book.id, out.proposal!.id, [
        { chapterId: m2.id, action: 'apply' }
      ])
    ).toThrow(/已被手动修改/);

    // Atomic conflict guard: overlapping apply on m2 + m3 must roll back cleanly
    const conflictProp = repo.upsertReplanProposal({
      id: 'prop-overlap',
      volumeId: vol1.id,
      triggerChapterIndex: 1,
      startChapterIndex: 2,
      endChapterIndex: 3,
      rationale: 'overlap test',
      itemsJson: JSON.stringify([
        {
          chapterId: m2.id,
          chapterIndex: 2,
          operation: 'merge',
          originalTitle: '二',
          proposedTitle: '不应生效',
          originalOutlineBrief: '单薄上',
          proposedOutlineBrief: '不应生效',
          changeReason: 'test',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          mergedChapterId: m3.id,
          decision: 'pending'
        },
        {
          chapterId: m3.id,
          chapterIndex: 3,
          operation: 'update',
          originalTitle: '三',
          proposedTitle: '冲突更新',
          originalOutlineBrief: '作者手改了第3章',
          proposedOutlineBrief: '冲突细纲',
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
      replanner.resolveProposal(repo, book.id, conflictProp.id, [
        { chapterId: m2.id, action: 'apply', forceOverwrite: true },
        { chapterId: m3.id, action: 'apply', forceOverwrite: true }
      ])
    ).toThrow(/存在重叠的修订采纳/);
    expect(repo.getChapter(m2.id)!.title).toBe('二');
    expect(repo.getChapter(m3.id)).not.toBeNull();

    // Apply merge with forceOverwrite and verify atomic DB + outlineJson + other proposals sync
    const res = replanner.resolveProposal(repo, book.id, out.proposal!.id, [
      { chapterId: m2.id, action: 'apply', forceOverwrite: true }
    ]);
    expect(res.proposal.status).toBe('applied');
    expect(repo.getChapter(m3.id)).toBeNull();
    expect(repo.getChapter(m2.id)!.beatsJson).toBe('[]');
    expect(repo.listChaptersByVolume(vol1.id).map((c) => [c.chapterIndex, c.title])).toEqual([
      [1, '一'],
      [2, '二三合章·风雪夜谈'],
      [3, '四'],
      [4, '五']
    ]);
    expect(repo.listChaptersByVolume(vol2.id).map((c) => [c.chapterIndex, c.title])).toEqual([
      [5, '六']
    ]);
    expect(repo.getChapter(m5.id)!.chapterIndex).toBe(4);
    expect(repo.getChapter(m6.id)!.chapterIndex).toBe(5);

    const vol1Outline = (JSON.parse(repo.getVolume(vol1.id)!.outlineJson) as {
      chapters: Array<{ chapter_index: number; title: string }>;
    }).chapters;
    expect(vol1Outline.map((e) => [e.chapter_index, e.title])).toEqual([
      [1, '一'],
      [2, '二三合章·风雪夜谈'],
      [3, '四'],
      [4, '五']
    ]);
    const vol2Outline = (JSON.parse(repo.getVolume(vol2.id)!.outlineJson) as {
      chapters: Array<{ chapter_index: number; title: string }>;
    }).chapters;
    expect(vol2Outline.map((e) => [e.chapter_index, e.title])).toEqual([[5, '六']]);

    const otherPropAfter = repo.getReplanProposal('prop-other')!;
    expect(otherPropAfter.startChapterIndex).toBe(3);
    expect(otherPropAfter.endChapterIndex).toBe(5);
    const otherItemsAfter = JSON.parse(otherPropAfter.itemsJson) as Array<{
      chapterId: string;
      chapterIndex: number;
    }>;
    expect(otherItemsAfter.map((i) => [i.chapterId, i.chapterIndex])).toEqual([
      [m4.id, 3],
      [m6.id, 5]
    ]);

    // Safety guard: refuse merge when chapter after N+1 is already finalized
    repo.updateChapter(m4.id, { status: 'finalized' });
    const blockedMerge = repo.upsertReplanProposal({
      id: 'prop-merge-blocked',
      volumeId: vol1.id,
      triggerChapterIndex: 1,
      startChapterIndex: 2,
      endChapterIndex: 3,
      rationale: 'blocked merge',
      itemsJson: JSON.stringify([
        {
          chapterId: m2.id,
          chapterIndex: 2,
          operation: 'merge',
          originalTitle: '二三合章·风雪夜谈',
          proposedTitle: '不应合并',
          originalOutlineBrief: '合并原第2、3章，紧凑推进线索并留下强钩子。',
          proposedOutlineBrief: 'x',
          changeReason: 'test',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          mergedChapterId: m4.id,
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });
    expect(() =>
      replanner.resolveProposal(repo, book.id, blockedMerge.id, [
        { chapterId: m2.id, action: 'apply' }
      ])
    ).toThrow(/禁止合章/);

    // Restore m4 to planned and verify a pending merge proposal shifts BOTH startChapterIndex and endChapterIndex cleanly
    repo.updateChapter(m4.id, { status: 'planned' });
    repo.upsertReplanProposal({
      id: 'prop-pending-merge-shift',
      volumeId: vol1.id,
      triggerChapterIndex: 1,
      startChapterIndex: 3,
      endChapterIndex: 4,
      rationale: 'shift merge range test',
      itemsJson: JSON.stringify([
        {
          chapterId: m4.id,
          chapterIndex: 3,
          operation: 'merge',
          originalTitle: '四',
          proposedTitle: '四五合并',
          originalOutlineBrief: 'b4',
          proposedOutlineBrief: 'b45',
          changeReason: 'r',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          mergedChapterId: m5.id,
          secondaryOriginalTitle: '五',
          secondaryOriginalOutlineBrief: 'b5',
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });
    const insertBeforeMergeProp = repo.upsertReplanProposal({
      id: 'prop-insert-before-merge',
      volumeId: vol1.id,
      triggerChapterIndex: 1,
      startChapterIndex: 2,
      endChapterIndex: 2,
      rationale: 'insert before pending merge',
      itemsJson: JSON.stringify([
        {
          chapterId: m2.id,
          chapterIndex: 2,
          operation: 'insert_after',
          originalTitle: '二三合章·风雪夜谈',
          proposedTitle: '插章',
          originalOutlineBrief: '合并原第2、3章，紧凑推进线索并留下强钩子。',
          proposedOutlineBrief: '插章细纲',
          changeReason: 'r',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });
    replanner.resolveProposal(repo, book.id, insertBeforeMergeProp.id, [
      { chapterId: m2.id, action: 'apply' }
    ]);
    const shiftedMergeProp = repo.getReplanProposal('prop-pending-merge-shift')!;
    expect(shiftedMergeProp.startChapterIndex).toBe(4);
    expect(shiftedMergeProp.endChapterIndex).toBe(5);

    db.close();
  });

  it('handles multi-operation batches (insert_after + merge, merge + merge) and partial-decision persistence cleanly', () => {
    const dir = makeTempDir('nf-v5p0-multiop-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'b-multi',
      title: '多操作合章',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 500_000,
      targetChapterWords: 5_000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v-multi',
      bookId: book.id,
      volumeIndex: 1,
      title: '卷一',
      arcGoal: '推进',
      outlineJson: JSON.stringify({
        estimated_chapters: 6,
        chapters: [1, 2, 3, 4, 5, 6].map((i) => ({
          chapter_index: i,
          title: `章${i}`,
          outline_brief: `b${i}`
        }))
      }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    repo.createChapter({ id: 'c1', volumeId: vol.id, chapterIndex: 1, title: '章1', outlineBrief: 'b1', beatsJson: '[]', activeVersionId: null, status: 'finalized', summaryShort: 's1', wordCount: 5000 });
    const c2 = repo.createChapter({ id: 'c2', volumeId: vol.id, chapterIndex: 2, title: '章2', outlineBrief: 'b2', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const c3 = repo.createChapter({ id: 'c3', volumeId: vol.id, chapterIndex: 3, title: '章3', outlineBrief: 'b3', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const c4 = repo.createChapter({ id: 'c4', volumeId: vol.id, chapterIndex: 4, title: '章4', outlineBrief: 'b4', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const c5 = repo.createChapter({ id: 'c5', volumeId: vol.id, chapterIndex: 5, title: '章5', outlineBrief: 'b5', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });
    const c6 = repo.createChapter({ id: 'c6', volumeId: vol.id, chapterIndex: 6, title: '章6', outlineBrief: 'b6', beatsJson: '[]', activeVersionId: null, status: 'planned', summaryShort: '', wordCount: 0 });

    const replanner = new RollingReplanner({
      generateTextForRole: async () => {
        throw new Error('unused');
      },
      generateStreamForRole: async function* () {
        throw new Error('unused');
      },
      generateStructuredJsonForRole: async () => {
        throw new Error('unused');
      }
    });

    // Batch 1: insert_after(c2) + merge(c3 + c4)
    const batch1 = repo.upsertReplanProposal({
      id: 'prop-ins-merge',
      volumeId: vol.id,
      triggerChapterIndex: 1,
      startChapterIndex: 2,
      endChapterIndex: 4,
      rationale: 'insert then merge',
      itemsJson: JSON.stringify([
        {
          chapterId: c2.id,
          chapterIndex: 2,
          operation: 'insert_after',
          originalTitle: '章2',
          proposedTitle: '过渡章',
          originalOutlineBrief: 'b2',
          proposedOutlineBrief: 'buf',
          changeReason: 'r1',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          decision: 'pending'
        },
        {
          chapterId: c3.id,
          chapterIndex: 3,
          operation: 'merge',
          originalTitle: '章3',
          proposedTitle: '章34合',
          originalOutlineBrief: 'b3',
          proposedOutlineBrief: 'b34',
          changeReason: 'r2',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          mergedChapterId: c4.id,
          secondaryOriginalTitle: '章4',
          secondaryOriginalOutlineBrief: 'b4',
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });
    const out1 = replanner.resolveProposal(repo, book.id, batch1.id, [
      { chapterId: c2.id, action: 'apply' },
      { chapterId: c3.id, action: 'apply' }
    ]);
    expect(out1.proposal.status).toBe('applied');
    expect(repo.listChaptersByVolume(vol.id).map((c) => [c.chapterIndex, c.title])).toEqual([
      [1, '章1'],
      [2, '章2'],
      [3, '过渡章'],
      [4, '章34合'],
      [5, '章5'],
      [6, '章6']
    ]);

    // Batch 2: partial apply of merge(c2 + inserted) while leaving merge(c5 + c6) pending, verifying range & persistence
    const inserted = repo.getChapterByIndex(3)!;
    const batch2 = repo.upsertReplanProposal({
      id: 'prop-double-merge',
      volumeId: vol.id,
      triggerChapterIndex: 1,
      startChapterIndex: 2,
      endChapterIndex: 6,
      rationale: 'two merges',
      itemsJson: JSON.stringify([
        {
          chapterId: c2.id,
          chapterIndex: 2,
          operation: 'merge',
          originalTitle: '章2',
          proposedTitle: '章2过渡合',
          originalOutlineBrief: 'b2',
          proposedOutlineBrief: 'b2buf',
          changeReason: 'r3',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          mergedChapterId: inserted.id,
          secondaryOriginalTitle: '过渡章',
          secondaryOriginalOutlineBrief: 'buf',
          decision: 'pending'
        },
        {
          chapterId: c5.id,
          chapterIndex: 5,
          operation: 'merge',
          originalTitle: '章5',
          proposedTitle: '章56合',
          originalOutlineBrief: 'b5',
          proposedOutlineBrief: 'b56',
          changeReason: 'r4',
          featuredCharacterNames: [],
          chapterHook: '',
          foreshadowingActions: [],
          mergedChapterId: c6.id,
          secondaryOriginalTitle: '章6',
          secondaryOriginalOutlineBrief: 'b6',
          decision: 'pending'
        }
      ]),
      status: 'pending'
    });
    const out2Part = replanner.resolveProposal(repo, book.id, batch2.id, [
      { chapterId: c2.id, action: 'apply' }
    ]);
    expect(out2Part.proposal.status).toBe('pending');
    const reloaded = repo.getReplanProposal(batch2.id)!;
    expect(reloaded.startChapterIndex).toBe(2);
    expect(reloaded.endChapterIndex).toBe(5);

    const out2Rest = replanner.resolveProposal(repo, book.id, batch2.id, [
      { chapterId: c5.id, action: 'apply' }
    ]);
    expect(out2Rest.proposal.status).toBe('applied');
    expect(repo.listChaptersByVolume(vol.id).map((c) => [c.chapterIndex, c.title])).toEqual([
      [1, '章1'],
      [2, '章2过渡合'],
      [3, '章34合'],
      [4, '章56合']
    ]);
    const volOutline = (JSON.parse(repo.getVolume(vol.id)!.outlineJson) as {
      chapters: Array<{ chapter_index: number; title: string }>;
    }).chapters;
    expect(volOutline.map((e) => [e.chapter_index, e.title])).toEqual([
      [1, '章1'],
      [2, '章2过渡合'],
      [3, '章34合'],
      [4, '章56合']
    ]);

    db.close();
  });
});
