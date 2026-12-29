import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V6 P0: Unique Items Ledger UI & CCv3 Character Card Export', () => {
  test('registers unique item, verifies CCv3 export button, and renders without narrow overflow', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v6p0-e2e-'));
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
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });

      await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const created = (await api.createBook({
          title: 'V6闭环验证卷',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 120_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        await api.upsertCharacter({
          bookId: created.book.id,
          name: '陆沉',
          roleTier: 'protagonist',
          aliases: [],
          coreCardV2Json: '{}',
          arcPlanJson: '{}',
          isActive: true
        });
      });

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-codex').click();

      // Character Cards -> CCv3 export button visible
      await expect(window.getByTestId('export-char-v3-btn')).toBeVisible();

      // Ledger -> Unique Items CRUD
      await window.getByTestId('codex-tab-ledger').click();
      await expect(window.getByTestId('unique-items-panel')).toBeVisible();
      await window.getByTestId('unique-item-name-input').fill('赤霄断剑');
      await window.getByTestId('add-unique-item-btn').click();
      await expect(window.getByTestId('unique-items-panel')).toContainText('赤霄断剑');

      const overflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow).toBe(false);

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.getByTestId('unique-items-panel').scrollIntoViewIfNeeded();
      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v6p0-unique-items-1080.png')
      });
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
