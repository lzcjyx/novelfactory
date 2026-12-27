import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BookGateService } from '@main/app/bookGateService';
import type { LlmClientPort, LlmStructuredJsonResponse } from '@main/domain/ports';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { computeVolumeLifecycleGuidance } from '@shared/utils/volumeSizing';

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

describe('v0.4 P3: incremental preview keeping approved gate & lifecycle guidance', () => {
  it('previews new chapters without mutating DB, then commits while keeping volume approved', async () => {
    const dir = makeTempDir('nf-v4p3-prev-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'b-p3',
      title: '风雪秤录',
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
      id: 'v-p3',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '查清暗账',
      outlineJson: JSON.stringify({ estimated_chapters: 12 }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    repo.createChapter({
      id: 'c1',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '旧灯',
      outlineBrief: '起',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '首章完成',
      wordCount: 5500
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
            chapters: [
              {
                chapter_index: 2,
                title: '寒街探讯',
                outline_brief: '沈砚夜探黑市。',
                featured_character_names: ['沈砚'],
                chapter_hook: '掌柜递出一枚旧牌',
                foreshadowing_actions: []
              },
              {
                chapter_index: 3,
                title: '旧牌来历',
                outline_brief: '追查旧牌来源。',
                featured_character_names: ['沈砚'],
                chapter_hook: '暗门打开',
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

    const gate = new BookGateService(mockLlm);
    const previewRes = await gate.generateVolumeChapters(repo, book.id, vol.id, {
      chapterCount: 2,
      previewOnly: true
    });
    expect(previewRes.chapters).toHaveLength(0);
    expect(previewRes.previewChapters).toHaveLength(2);
    expect(repo.listChaptersByVolume(vol.id)).toHaveLength(1);
    expect(repo.getVolume(vol.id)!.outlineStatus).toBe('approved');

    // Commit preview while maintaining approved status
    const committed = gate.commitVolumeChapters(repo, book.id, vol.id, {
      chapters: previewRes.previewChapters!,
      keepApproved: true
    });
    expect(committed.volume.outlineStatus).toBe('approved');
    expect(committed.chapters).toHaveLength(2);
    expect(repo.listChaptersByVolume(vol.id)).toHaveLength(3);
    expect(repo.getChapterByIndex(2)!.chapterHook).toBe('掌柜递出一枚旧牌');

    // Editing arcGoal still safely resets to draft
    const resetVol = gate.updateVolume(repo, book.id, vol.id, { arcGoal: '新卷目标' });
    expect(resetVol.outlineStatus).toBe('draft');
    db.close();
  });

  it('computes mid-volume low-buffer and volume-completed closure checklist accurately', () => {
    const mid = computeVolumeLifecycleGuidance({
      volume: { id: 'v1', volumeIndex: 1, summaryText: '' },
      volumeChapters: [
        { status: 'finalized', activeVersionId: 'a' },
        { status: 'planned', activeVersionId: null },
        { status: 'planned', activeVersionId: null }
      ],
      allVolumes: [{ id: 'v1', volumeIndex: 1, title: '一' }],
      estimatedVolumeChapters: 26
    });
    expect(mid?.kind).toBe('mid_volume_low_buffer');
    if (mid?.kind === 'mid_volume_low_buffer') {
      expect(mid.unwrittenPlannedCount).toBe(2);
      expect(mid.recommendedBatchCount).toBe(6);
    }

    const done = computeVolumeLifecycleGuidance({
      volume: { id: 'v1', volumeIndex: 1, summaryText: '本卷完成总结。' },
      volumeChapters: [
        { status: 'finalized', activeVersionId: 'a' },
        { status: 'finalized', activeVersionId: 'b' }
      ],
      allVolumes: [
        { id: 'v1', volumeIndex: 1, title: '一' },
        { id: 'v2', volumeIndex: 2, title: '二' }
      ],
      estimatedVolumeChapters: 2
    });
    expect(done?.kind).toBe('volume_completed_checklist');
    if (done?.kind === 'volume_completed_checklist') {
      expect(done.nextVolumeId).toBe('v2');
      expect(done.nextVolumeIndex).toBe(2);
    }
  });
});
