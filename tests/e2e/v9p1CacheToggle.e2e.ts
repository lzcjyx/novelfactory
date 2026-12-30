import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';

test.describe('V9 P1: Explicit Gemini Cache Opt-In Toggle', () => {
  test('renders and persists explicit Gemini cache checkbox in Factory without narrow overflow', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v9p1-e2e-'));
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
      await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });

      await window.getByTestId('nav-factory').click();
      const checkbox = window.getByTestId('explicit-gemini-cache-checkbox');
      await expect(checkbox).toBeVisible({ timeout: 10_000 });
      await expect(checkbox).not.toBeChecked();

      await checkbox.check();
      await expect(checkbox).toBeChecked();

      await window.reload();
      await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('explicit-gemini-cache-checkbox')).toBeChecked({
        timeout: 10_000
      });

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
