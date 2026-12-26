import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test('V4 P1: structured chapter arc metadata editor, persistence, and foreshadow check badge', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v4p1-e2e-'));
  const electronApp = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NOVEL_FACTORY_USER_DATA_DIR: userDataDir
    }
  });

  try {
    const window = await electronApp.firstWindow();
    await window.setViewportSize({ width: 1280, height: 800 });
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });

    const seeded = await window.evaluate(async () => {
      const api = (globalThis as unknown as { novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>> }).novelFactory;
      const created = (await api.createBook({
        title: '霜夜执秤',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 5_500
      })) as { book: { id: string } };
      const bookId = created.book.id;
      const vol = (await api.createVolume({
        bookId,
        title: '第一卷 矿夜',
        arcGoal: '追查旧账真相'
      })) as { id: string };
      const ch1 = (await api.createChapter({
        bookId,
        volumeId: vol.id,
        title: '残页疑云',
        outlineBrief: '沈砚发现赤蜡印记残页。'
      })) as { id: string };
      await api.saveHumanEdit({
        bookId,
        chapterId: ch1.id,
        contentMd: '雪夜寒风透窗。'.repeat(20)
      });
      const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
      return { bookId, dbPath: books.find((b) => b.id === bookId)!.dbPath };
    });

    const db = new Database(seeded.dbPath);
    db.prepare("UPDATE chapters SET status = 'finalized' WHERE chapter_index = 1").run();
    db.close();

    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-architect').click();

    await window.getByTestId('edit-chapter-btn-1').click();
    await window.getByTestId('edit-chapter-hook-input').fill('院外传来三声急梆');
    await window.getByTestId('edit-chapter-characters-input').fill('沈砚, 周执事');
    await window.getByTestId('edit-chapter-foreshadowing-input').fill('resolve:赤蜡残页:揭示伪造印章');
    await window.getByTestId('save-chapter-edit-btn').click();

    const metaRow = window.getByTestId('chapter-arc-meta-1');
    await expect(metaRow).toBeVisible();
    await expect(metaRow).toContainText('沈砚、周执事');
    await expect(metaRow).toContainText('收《赤蜡残页》');
    await expect(metaRow).toContainText('院外传来三声急梆');
    await expect(window.getByTestId('chapter-foreshadow-warning-1')).toContainText('伏笔待核对：1');

    // Reload to verify persistence in SQLite v6 columns
    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-architect').click();
    await expect(window.getByTestId('chapter-arc-meta-1')).toContainText('院外传来三声急梆');
    await expect(window.getByTestId('chapter-foreshadow-warning-1')).toContainText('伏笔待核对：1');

    await window.getByTestId('chapter-arc-meta-1').scrollIntoViewIfNeeded();
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v4p1-architect-arc-meta-dark.png'),
      fullPage: false
    });
  } finally {
    await electronApp.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
