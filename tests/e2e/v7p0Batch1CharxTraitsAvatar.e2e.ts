import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V7 P0 Batch 1: CharX UI, Portrait SVG->PNG Avatar & Traits/Beliefs CRUD', () => {
  test('generates PNG placeholder avatar, exports CharX button visible, and saves permanent traits & asymmetric beliefs', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v7p0-b1-'));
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
        const b = (await api.createBook({
          title: '雾都卷',
          genrePreset: 'mystery',
          povMode: 'third_limited',
          targetTotalWords: 100_000,
          targetChapterWords: 3000
        })) as { book: { id: string } };
        await api.upsertCharacter({
          bookId: b.book.id,
          name: '沈烬',
          roleTier: 'protagonist',
          aliases: [],
          coreCardV2Json: JSON.stringify({ data: { description: '冷静账房' } }),
          arcPlanJson: '{}',
          isActive: true
        });
      });

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-codex').click();
      await window.getByText('沈烬').first().click();

      // CharX export button & auto SVG->PNG avatar generation
      await expect(window.getByTestId('export-char-charx-btn')).toBeVisible();
      await window.getByTestId('generate-char-portrait-btn').click();
      await expect(window.getByTestId('char-avatar-preview-img')).toBeVisible({ timeout: 10_000 });

      // Traits & asymmetric beliefs CRUD persistence
      await window.getByTestId('char-timeline-tab').click();
      await window.getByTestId('new-trait-input').fill('左臂断肢');
      await window.getByTestId('add-trait-btn').click();
      await window.getByTestId('new-belief-topic-input').fill('旧账失窃');
      await window.getByTestId('add-belief-btn').click();
      await window.getByTestId('save-traits-beliefs-btn').click();
      await expect(window.getByText('已保存第 1 章持久伤残与非对称认知')).toBeVisible();

      const overflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow).toBe(false);

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.screenshot({ path: resolve(SCREENSHOT_DIR, 'v7p0-b1-traits-1080.png') });

      // Reload & confirm persisted in SQLite
      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-codex').click();
      await window.getByText('沈烬').first().click();
      await expect(window.getByTestId('char-avatar-preview-img')).toBeVisible();
      await window.getByTestId('char-timeline-tab').click();
      await expect(window.getByTestId('char-traits-beliefs-editor')).toContainText('左臂断肢');
      await expect(window.getByTestId('char-traits-beliefs-editor')).toContainText('旧账失窃');
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
