import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test('V4 P3: mid-volume expansion nudge, studio banner, and volume completion closure checklist', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v4p3-e2e-'));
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
        title: '北城雪灯',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 5_500
      })) as { book: { id: string } };
      const bookId = created.book.id;
      const v1 = (await api.createVolume({
        bookId,
        title: '卷一·雪起',
        arcGoal: '查清暗账'
      })) as { id: string };
      const v2 = (await api.createVolume({
        bookId,
        title: '卷二·雾墙',
        arcGoal: '潜入雾墙'
      })) as { id: string };
      await api.updateVolume({
        bookId,
        volumeId: v1.id,
        outlineJson: JSON.stringify({ estimated_chapters: 12 })
      });
      await api.updateVolume({
        bookId,
        volumeId: v2.id,
        outlineJson: JSON.stringify({ estimated_chapters: 26 })
      });
      const c1 = (await api.createChapter({ bookId, volumeId: v1.id, title: '雪夜', outlineBrief: '起' })) as { id: string };
      await api.createChapter({ bookId, volumeId: v1.id, title: '追查', outlineBrief: '承' });
      const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
      return {
        bookId,
        v1Id: v1.id,
        v2Id: v2.id,
        c1Id: c1.id,
        dbPath: books.find((b) => b.id === bookId)!.dbPath
      };
    });

    const db = new Database(seeded.dbPath);
    db.prepare("UPDATE books SET master_outline_status = 'approved', master_outline_json = ? WHERE id = ?").run(
      JSON.stringify({ logline: '破局', central_conflict: '生存', volumes: [{ volume_index: 1, title: '卷一·雪起', estimated_chapters: 12, arc_goal: '查清暗账', protagonist_growth: '成长', key_foreshadowing_to_plant: [], transition_hook: '北上' }] }),
      seeded.bookId
    );
    db.prepare("UPDATE volumes SET outline_status = 'approved' WHERE id = ?").run(seeded.v1Id);
    db.prepare("UPDATE chapters SET status = 'finalized' WHERE id = ?").run(seeded.c1Id);
    db.close();

    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-architect').click();

    await expect(window.getByTestId('volume-lifecycle-mid-card')).toBeVisible();
    await expect(window.getByTestId('gen-volume-chapters-btn')).toContainText('生成增量预览');
    await window.getByTestId('lifecycle-expand-volume-btn').click();
    await expect(window.getByTestId('gen-chapter-count-input')).toHaveValue('6');

    await window.getByTestId('volume-lifecycle-mid-card').scrollIntoViewIfNeeded();
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v4p3-lifecycle-mid-dark.png'),
      fullPage: false
    });

    // Studio also shows the compact mid-volume nudge banner
    await window.getByTestId('nav-studio').click();
    await expect(window.getByTestId('studio-low-buffer-banner')).toBeVisible();

    // Now mark volume 1 fully finalized with summary text -> completion checklist renders!
    const db2 = new Database(seeded.dbPath);
    db2.prepare("UPDATE chapters SET status = 'finalized' WHERE volume_id = ?").run(seeded.v1Id);
    db2.prepare("UPDATE volumes SET summary_text = '卷一完结摘要。' WHERE id = ?").run(seeded.v1Id);
    db2.close();

    await window.reload();
    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-architect').click();
    await expect(window.getByTestId('volume-lifecycle-completed-card')).toBeVisible();
    await expect(window.getByTestId('lifecycle-next-volume-btn')).toContainText('切至第2卷拆细纲');
    await window.screenshot({
      path: join(SCREENSHOT_DIR, 'v4p3-lifecycle-done-dark.png'),
      fullPage: false
    });
  } finally {
    await electronApp.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
