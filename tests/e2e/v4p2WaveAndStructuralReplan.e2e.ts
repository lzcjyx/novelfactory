import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test('V4 P2: wave pacing guidance controls and structural rolling replan (insert_after + split)', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v4p2-e2e-'));
  const electronApp = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NOVEL_FACTORY_USER_DATA_DIR: userDataDir
    }
  });

  try {
    const window = await electronApp.firstWindow();
    await window.setViewportSize({ width: 1280, height: 860 });
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });

    const seeded = await window.evaluate(async () => {
      const api = (globalThis as unknown as { novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>> }).novelFactory;
      const created = (await api.createBook({
        title: '长夜执秤',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 5_500
      })) as { book: { id: string } };
      const bookId = created.book.id;
      const vol = (await api.createVolume({
        bookId,
        title: '孤灯雪城',
        arcGoal: '查清暗账真相'
      })) as { id: string };
      await api.updateVolume({
        bookId,
        volumeId: vol.id,
        outlineJson: JSON.stringify({ estimated_chapters: 26 })
      });
      const c1 = (await api.createChapter({ bookId, volumeId: vol.id, title: '雪夜来客', outlineBrief: '起' })) as { id: string };
      const c2 = (await api.createChapter({ bookId, volumeId: vol.id, title: '旧账疑云', outlineBrief: '承' })) as { id: string };
      const c3 = (await api.createChapter({ bookId, volumeId: vol.id, title: '矿棚死战', outlineBrief: '信息过密的一章' })) as { id: string };
      const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
      return {
        bookId,
        volId: vol.id,
        c1Id: c1.id,
        c2Id: c2.id,
        c3Id: c3.id,
        dbPath: books.find((b) => b.id === bookId)!.dbPath
      };
    });

    const db = new Database(seeded.dbPath);
    const now = Date.now();
    db.prepare("UPDATE chapters SET status = 'finalized', summary_short = '首章完结' WHERE id = ?").run(seeded.c1Id);
    db.prepare(
      `INSERT INTO outline_replan_proposals (
        id, volume_id, trigger_chapter_index, start_chapter_index, end_chapter_index,
        rationale, items_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'prop-v4p2',
      seeded.volId,
      1,
      2,
      3,
      '第2章后建议插入缓冲章，第3章过密建议拆分为上下两章。',
      JSON.stringify([
        {
          chapterId: seeded.c2Id,
          chapterIndex: 2,
          operation: 'insert_after',
          originalTitle: '旧账疑云',
          proposedTitle: '灯棚夜谈',
          originalOutlineBrief: '承',
          proposedOutlineBrief: '补足主角与配角的动机缓冲与情报交换。',
          changeReason: '节奏过紧，补过渡章',
          featuredCharacterNames: ['沈砚'],
          chapterHook: '窗外响起三短一长敲击',
          foreshadowingActions: [],
          decision: 'pending'
        },
        {
          chapterId: seeded.c3Id,
          chapterIndex: 3,
          operation: 'split',
          originalTitle: '矿棚死战',
          proposedTitle: '矿棚暗弈（上）',
          originalOutlineBrief: '信息过密的一章',
          proposedOutlineBrief: '布设暗道并逼出执事破绽。',
          changeReason: '单章两场高潮，拆分更张弛有度',
          featuredCharacterNames: ['沈砚'],
          chapterHook: '暗门轰然开启',
          foreshadowingActions: [],
          secondaryTitle: '矿棚死战（下）',
          secondaryOutlineBrief: '正面交锋夺取暗账残册。',
          secondaryChapterHook: '残册少了一页',
          secondaryFeaturedCharacterNames: ['沈砚', '周执事'],
          secondaryForeshadowingActions: [],
          decision: 'pending'
        }
      ]),
      'pending',
      now,
      now
    );
    db.close();

    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-architect').click();

    await expect(window.getByTestId('gen-pacing-style-select')).toBeVisible();
    await expect(window.getByTestId('gen-batch-focus-input')).toBeVisible();
    await expect(window.getByTestId('gen-wave-guidance-hint')).toContainText('开局立钩期');

    await expect(window.getByTestId('replan-item-insert_after-2')).toBeVisible();
    await expect(window.getByTestId('replan-item-split-3')).toBeVisible();

    await window.getByTestId('replan-item-insert_after-2').scrollIntoViewIfNeeded();
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v4p2-structural-replan-dark.png'),
      fullPage: false
    });

    // Apply all structural ops cleanly and verify chapter list expands 3 -> 5
    await window.getByTestId('apply-all-replan-btn').click();
    await expect(window.getByTestId('volume-tab-chapters')).toContainText('章节细纲 (5)');
    await expect(window.getByText('灯棚夜谈')).toBeVisible();
    await expect(window.getByText('矿棚死战（下）')).toBeVisible();
  } finally {
    await electronApp.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('V5 P0: structural rolling replan merge (combine adjacent thin chapters and shift subsequent indices)', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v5p0-merge-e2e-'));
  const electronApp = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NOVEL_FACTORY_USER_DATA_DIR: userDataDir
    }
  });

  try {
    const window = await electronApp.firstWindow();
    await window.setViewportSize({ width: 1080, height: 700 });
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });

    const seeded = await window.evaluate(async () => {
      const api = (globalThis as unknown as { novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>> }).novelFactory;
      const created = (await api.createBook({
        title: '合章长卷',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 5_500
      })) as { book: { id: string } };
      const bookId = created.book.id;
      const vol = (await api.createVolume({
        bookId,
        title: '雪驿孤灯',
        arcGoal: '查清失踪押运队'
      })) as { id: string };
      const c1 = (await api.createChapter({ bookId, volumeId: vol.id, title: '风雪入驿', outlineBrief: '开篇' })) as { id: string };
      const c2 = (await api.createChapter({ bookId, volumeId: vol.id, title: '茶棚闲谈', outlineBrief: '单薄上' })) as { id: string };
      const c3 = (await api.createChapter({ bookId, volumeId: vol.id, title: '后院查马', outlineBrief: '单薄下' })) as { id: string };
      await api.createChapter({ bookId, volumeId: vol.id, title: '夜半来袭', outlineBrief: '后续章' });
      const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
      return {
        bookId,
        volId: vol.id,
        c1Id: c1.id,
        c2Id: c2.id,
        c3Id: c3.id,
        dbPath: books.find((b) => b.id === bookId)!.dbPath
      };
    });

    const db = new Database(seeded.dbPath);
    const now = Date.now();
    db.prepare("UPDATE chapters SET status = 'finalized', summary_short = '首章完结' WHERE id = ?").run(seeded.c1Id);
    db.prepare(
      `INSERT INTO outline_replan_proposals (
        id, volume_id, trigger_chapter_index, start_chapter_index, end_chapter_index,
        rationale, items_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'prop-v5p0-merge',
      seeded.volId,
      1,
      2,
      3,
      '第2、3章事件均偏单薄，建议合并为一章以保证长章节奏密度。',
      JSON.stringify([
        {
          chapterId: seeded.c2Id,
          chapterIndex: 2,
          operation: 'merge',
          originalTitle: '茶棚闲谈',
          proposedTitle: '驿夜暗探',
          originalOutlineBrief: '单薄上',
          proposedOutlineBrief: '借茶棚问话自然转入后院查马，发现马蹄夹带赤铁泥屑。',
          changeReason: '两章合并后冲突密度更匹配5500字容量',
          featuredCharacterNames: ['沈砚'],
          chapterHook: '马棚梁上落下带血纸符',
          foreshadowingActions: [],
          mergedChapterId: seeded.c3Id,
          secondaryOriginalTitle: '后院查马',
          secondaryOriginalOutlineBrief: '单薄下',
          decision: 'pending'
        }
      ]),
      'pending',
      now,
      now
    );
    db.close();

    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-architect').click();

    await expect(window.getByTestId('replan-proposal-prop-v5p0-merge')).toContainText('修订第 2–3 章');
    await expect(window.getByTestId('replan-item-merge-2')).toBeVisible();
    await expect(window.getByTestId('replan-item-merge-2')).toContainText('合并为 1 章');
    await expect(window.getByTestId('replan-item-merge-2')).toContainText('将前移后续 1 章');
    await expect(window.getByTestId('replan-item-merge-2')).toContainText('原第 3 章《后院查马》');

    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    await window.getByTestId('replan-item-merge-2').scrollIntoViewIfNeeded();
    const darkOverflow = await window.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(darkOverflow.scrollWidth).toBeLessThanOrEqual(darkOverflow.clientWidth);
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v5p0-merge-dark-narrow.png'),
      fullPage: false
    });

    await window.getByTestId('theme-toggle-btn').click();
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'light');
    await window.getByTestId('replan-item-merge-2').scrollIntoViewIfNeeded();
    const lightOverflow = await window.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(lightOverflow.scrollWidth).toBeLessThanOrEqual(lightOverflow.clientWidth);
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v5p0-merge-light-narrow.png'),
      fullPage: false
    });
    await window.getByTestId('theme-toggle-btn').click();
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');

    await window.getByTestId('apply-all-replan-btn').click();
    await expect(window.getByTestId('volume-tab-chapters')).toContainText('章节细纲 (3)');
    await expect(window.getByText('驿夜暗探', { exact: true })).toBeVisible();
    await expect(window.getByText('后院查马', { exact: true })).toHaveCount(0);

    const dbAfter = new Database(seeded.dbPath, { readonly: true });
    const rows = dbAfter
      .prepare('SELECT chapter_index, title FROM chapters ORDER BY chapter_index ASC')
      .all() as Array<{ chapter_index: number; title: string }>;
    dbAfter.close();
    expect(rows.map((r) => [r.chapter_index, r.title])).toEqual([
      [1, '风雪入驿'],
      [2, '驿夜暗探'],
      [3, '夜半来袭']
    ]);
  } finally {
    await electronApp.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
