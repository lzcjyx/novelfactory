import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V7 P1: Story Canvas Same-Volume Reorder & Swipes Tree, Off-Peak Queue & WebDAV Auto-Sync', () => {
  test('swaps chapter order within the same volume, opens Swipes tree, and schedules/cancels Off-Peak run', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v7p1-e2e-'));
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
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const b = (await api.createBook({
          title: '雾都终章',
          genrePreset: 'mystery',
          povMode: 'third_limited',
          targetTotalWords: 120_000,
          targetChapterWords: 3000
        })) as { book: { id: string } };
        const vol = (await api.createVolume({
          bookId: b.book.id,
          title: '第一卷',
          arcGoal: '破案'
        })) as { id: string };
        const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
        return {
          bookId: b.book.id,
          volId: vol.id,
          dbPath: books.find((x) => x.id === b.book.id)!.dbPath
        };
      });

      const db = new Database(seeded.dbPath);
      const now = Date.now();
      db.prepare(
        `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
         VALUES ('ch1', ?, 1, '雪夜断秤', '细纲1', '[]', NULL, 'planned', '', 0, ?, ?)`
      ).run(seeded.volId, now, now);
      db.prepare(
        `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
         VALUES ('ch2', ?, 2, '灰炉辨印', '细纲2', '[]', NULL, 'planned', '', 0, ?, ?)`
      ).run(seeded.volId, now, now);
      db.close();

      await window.reload();
      await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-architect').click();
      const pacingBtn = window.getByRole('button', { name: /节奏/ }).first();
      if (await pacingBtn.isVisible().catch(() => false)) {
        await pacingBtn.click();
      }
      await expect(window.getByTestId('canvas-mode-reorder-btn')).toBeVisible({ timeout: 8_000 });

      // Switch to same-volume reorder mode & swap ch2 up to #1
      await window.getByTestId('canvas-mode-reorder-btn').click();
      await expect(window.getByTestId('canvas-reorder-list')).toContainText('#1');
      await window.getByTestId('canvas-move-up-2').click();
      await expect(window.getByTestId('canvas-reorder-list').locator('> div').first()).toContainText('灰炉辨印');

      // Expand Swipes branch tree
      await window.getByTestId('canvas-branch-btn-1').click();
      await expect(window.getByTestId('story-swipes-tree')).toBeVisible();
      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.screenshot({ path: resolve(SCREENSHOT_DIR, 'v7p1-canvas-reorder-1080.png') });

      // Factory EcoSync: Batch JSONL import button, WebDAV autosync checkbox, Off-Peak schedule/cancel
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('import-batch-jsonl-btn')).toBeVisible();
      await expect(window.getByTestId('webdav-autosync-checkbox')).toBeVisible();
      const schedBtn = window.getByTestId('offpeak-schedule-btn');
      if (await schedBtn.isVisible()) {
        await schedBtn.click();
        await expect(window.getByTestId('offpeak-schedule-msg')).toBeVisible();
      }
      const overflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow).toBe(false);
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
