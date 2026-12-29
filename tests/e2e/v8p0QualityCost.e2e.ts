import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

test.describe('V8 P0: Hybrid Route Preset & Proxy Zero-Cache Advisory', () => {
  test('applies quality_cost_hybrid preset and shows/hides openai_compatible zero-cache warning automatically', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v8p0-e2e-'));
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

      await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        await api.saveProvider({
          id: 'proxy-e2e',
          name: 'Local Proxy E2E',
          providerType: 'openai_compatible',
          baseUrl: 'http://127.0.0.1:8317/v1',
          apiKey: 'sk-e2e-dummy-key',
          isEnabled: true
        });
      });

      // Seed 3 consecutive cached_tokens = 0 calls directly into global.sqlite.
      const dbPath = join(userDataDir, 'global.sqlite');
      const db = new Database(dbPath);
      try {
        const insertLog = db.prepare(`
          INSERT INTO usage_logs (
            id, book_id, chapter_id, pipeline_run_id, agent_role, provider_id, model,
            prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, total_tokens,
            cost_usd, duration_ms, success, error_code, created_at
          ) VALUES (?, NULL, NULL, NULL, 'writer', 'proxy-e2e', 'gemini-4-hydrogen-high',
            2000, 600, 0, ?, 2600, 0.01, 2000, 1, NULL, ?)
        `);
        const now = Date.now();
        insertLog.run('e2e-z1', 0, now - 3000);
        insertLog.run('e2e-z2', 0, now - 2000);
        insertLog.run('e2e-z3', 0, now - 1000);
      } finally {
        db.close();
      }

      await window.reload();
      await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-factory').click();

      // Hybrid route preset applies & shows role hints + recommendation note
      await expect(window.getByTestId('route-preset-quality_cost_hybrid')).toBeVisible();
      await window.getByTestId('route-preset-quality_cost_hybrid').click();
      await expect(window.getByTestId('route-preset-note')).toContainText(
        'gemini-4-hydrogen-high'
      );
      await expect(window.getByTestId('route-role-hint-writer')).toContainText(
        'gemini-4-hydrogen-high'
      );

      // Zero-cache proxy advisory is shown without narrow horizontal overflow
      const warning = window.getByTestId('proxy-zero-cache-warning');
      await warning.scrollIntoViewIfNeeded();
      await expect(warning).toBeVisible();
      await expect(warning).toContainText('Local Proxy E2E');
      await expect(warning).toContainText('cachedTokens=0');

      const overflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow).toBe(false);

      // Recording a newer call with cached_tokens > 0 automatically hides the warning
      const db2 = new Database(dbPath);
      try {
        db2
          .prepare(`
            INSERT INTO usage_logs (
              id, book_id, chapter_id, pipeline_run_id, agent_role, provider_id, model,
              prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, total_tokens,
              cost_usd, duration_ms, success, error_code, created_at
            ) VALUES ('e2e-hit', NULL, NULL, NULL, 'writer', 'proxy-e2e', 'gemini-4-hydrogen-high',
              2000, 600, 0, 512, 2600, 0.008, 1800, 1, NULL, ?)
          `)
          .run(Date.now() + 1000);
      } finally {
        db2.close();
      }

      await window.reload();
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('eco-sync-cost-panel')).toBeVisible();
      await expect(window.getByTestId('proxy-zero-cache-warning')).toHaveCount(0);
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
