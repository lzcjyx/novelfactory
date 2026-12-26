import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test('V4 P0: 1M-word volume count recommendation (~6-7 vols) and volume planning progress bar', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v4p0-e2e-'));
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
        title: '灰烬秤录',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 5_500
      })) as { book: { id: string } };
      const bookId = created.book.id;
      const vol = (await api.createVolume({
        bookId,
        title: '矿口孤灯',
        arcGoal: '揭开矿口假账并逼退执事'
      })) as { id: string };
      await api.updateVolume({
        bookId,
        volumeId: vol.id,
        outlineJson: JSON.stringify({
          estimated_chapters: 26,
          transition_hook: '总坛督查使亲至'
        })
      });
      for (let i = 1; i <= 5; i += 1) {
        const ch = (await api.createChapter({
          bookId,
          volumeId: vol.id,
          title: `矿夜第${i}章`,
          outlineBrief: `第${i}章细纲内容，推进矿口悬案。`
        })) as { id: string };
        if (i <= 2) {
          await api.saveHumanEdit({
            bookId,
            chapterId: ch.id,
            contentMd: `第${i}章正文内容。`.repeat(40)
          });
        }
      }
      const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
      return { bookId, dbPath: books.find((b) => b.id === bookId)!.dbPath };
    });

    const db = new Database(seeded.dbPath);
    db.prepare("UPDATE chapters SET status = 'finalized' WHERE chapter_index <= 2").run();
    db.close();

    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });

    // Open book from sidebar / switcher if needed and go to Architect view
    const bookItem = window.getByText('灰烬秤录').first();
    await expect(bookItem).toBeVisible();
    await window.getByTestId('nav-architect').click();

    await expect(window.getByTestId('recommended-volumes-hint')).toHaveText('推荐 7 卷');
    await expect(window.getByTestId('estimated-volumes-input')).toHaveValue('7');

    // Verify manual override sticks
    await window.getByTestId('estimated-volumes-input').fill('6');
    await expect(window.getByTestId('estimated-volumes-input')).toHaveValue('6');

    // Verify volume planning progress bar
    const progress = window.getByTestId('volume-planning-progress');
    await progress.scrollIntoViewIfNeeded();
    await expect(progress).toBeVisible();
    await expect(progress).toContainText('已定稿 2 · 已规划 5 / 预计 26 章');

    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v4p0-architect-dark.png'),
      fullPage: false
    });

    // Narrow light mode check
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.getByTestId('theme-toggle-btn').click();
    await window.waitForTimeout(250);
    await progress.scrollIntoViewIfNeeded();
    const overflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v4p0-architect-light-narrow.png'),
      fullPage: false
    });
  } finally {
    await electronApp.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
