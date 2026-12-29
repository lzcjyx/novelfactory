import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V7 P0 Batch 2: Series Shared Timeline UI & CM6 Tooltip Quick Fix', () => {
  test('persists Series cross-book timeline events and triggers CM6 hover tooltip quick fix popover', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v7p0-b2-'));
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

      const seeded = await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const b = (await api.createBook({
          title: '雾都长卷',
          genrePreset: 'mystery',
          povMode: 'third_limited',
          targetTotalWords: 100_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        const vol = (await api.createVolume({
          bookId: b.book.id,
          title: '第一卷',
          arcGoal: '查明旧账'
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
         VALUES ('ch1', ?, 1, '雪夜旧账', '细纲1', '[]', 'ver1', 'critic_paused', '摘要1', 30, ?, ?)`
      ).run(seeded.volId, now, now);
      db.prepare(
        `INSERT INTO chapter_versions (id, chapter_id, version_no, source, content_md, context_manifest_json, critic_report_json, model_used, token_usage_json, created_at)
         VALUES ('ver1', 'ch1', 1, 'ai_initial', '沈烬盯着旧账，不由得冷笑了一声，窗外雨势更急。', '{}', ?, 'mock', '{}', ?)`
      ).run(
        JSON.stringify({
          total_score: 68,
          passed: false,
          issues: [
            {
              severity: 'major',
              category: 'prose_style',
              quote: '不由得冷笑了一声',
              explanation: '高频套话表达',
              fix_instruction: '改为具体指尖微动作'
            }
          ]
        }),
        now
      );
      db.close();

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });

      // #4 Series shared timeline CRUD + reload persistence
      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-series').click();
      await window.getByTestId('series-name-input').fill('雾都纪元');
      await window.getByTestId('series-create-btn').click();
      await expect(window.getByText('雾都纪元')).toBeVisible();
      await window.getByTestId('series-timeline-era-input').fill('天启三年');
      await window.getByTestId('series-timeline-title-input').fill('北街大火');
      await window.getByTestId('series-timeline-add-btn').click();
      await expect(window.getByText('北街大火')).toBeVisible();
      await expect(window.getByText('天启三年')).toBeVisible();

      const overflowSeries = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowSeries).toBe(false);
      await window.screenshot({ path: resolve(SCREENSHOT_DIR, 'v7p0-b2-series-timeline-1080.png') });

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-series').click();
      await expect(window.getByText('北街大火')).toBeVisible();

      // #5 CM6 hover tooltip -> click one-click quick fix -> pre-filled rewrite popover
      await window.getByTestId('nav-studio').click();
      await window.getByText('雪夜旧账').first().click();
      const criticSpan = window.locator('.cm-nf-critic-underline').first();
      await expect(criticSpan).toBeVisible();
      await criticSpan.hover();
      const fixBtn = window.getByTestId('cm6-tooltip-quickfix-btn');
      await expect(fixBtn).toBeVisible({ timeout: 5_000 });
      await fixBtn.dispatchEvent('mousedown');
      await expect(window.getByTestId('partial-rewrite-popover')).toBeVisible();
      await expect(window.getByTestId('partial-rewrite-instruction-input')).toHaveValue(
        /具体指尖微动作/
      );

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.screenshot({ path: resolve(SCREENSHOT_DIR, 'v7p0-b2-cm6-quickfix-1080.png') });
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
