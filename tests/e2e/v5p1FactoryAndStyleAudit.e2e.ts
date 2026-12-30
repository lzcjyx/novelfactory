import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V5 P1: Prompt Library, Off-Peak, Reranker, Beta Reader & StyleAuditV2', () => {
  test('renders Factory P1 panels, applies preset, audits StyleV2 and bans motif without narrow overflow', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v5p1-e2e-'));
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
        const created = (await api.createBook({
          title: '文风基准卷',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 200_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        const bookId = created.book.id;
        const vol = (await api.createVolume({
          bookId,
          title: '第一卷',
          arcGoal: '破局'
        })) as { id: string };
        const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
        return {
          bookId,
          volId: vol.id,
          dbPath: books.find((b) => b.id === bookId)!.dbPath
        };
      });

      const db = new Database(seeded.dbPath);
      const now = Date.now();
      for (let i = 1; i <= 3; i += 1) {
        const cid = `c${i}`;
        const vid = `ver${i}`;
        db.prepare(
          `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
           VALUES (?, ?, ?, ?, '细纲', '[]', ?, 'finalized', '摘要', 80, ?, ?)`
        ).run(cid, seeded.volId, i, `第${i}章测试`, vid, now, now);
        db.prepare(
          `INSERT INTO chapter_versions (id, chapter_id, version_no, source, content_md, context_manifest_json, critic_report_json, model_used, token_usage_json, created_at)
           VALUES (?, ?, 1, 'ai_initial', ?, '{}', NULL, 'mock', '{}', ?)`
        ).run(
          vid,
          cid,
          `风雪压境。他握住铁牌，指节微微泛白。门外靴声渐近，冷风灌入长廊。\n\n“别回头。”\n\n他停下脚步。`,
          now
        );
      }
      db.close();

      await window.reload();
      await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });

      // Factory P1 checks
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('bottom-status-capsule').getByText('v0.9.0')).toBeVisible();
      await expect(window.getByTestId('deepseek-offpeak-badge')).toBeVisible();
      await expect(window.getByTestId('reranker-binding-section')).toBeVisible();
      await expect(window.getByTestId('beta-reader-settings-row')).toBeVisible();
      await expect(window.getByTestId('prompt-library-panel')).toBeVisible();

      await window.getByTestId('apply-prompt-preset-fanqie_fast').click();
      await expect(window.getByTestId('prompt-system-textarea')).toContainText(
        '番茄快节奏预设加成'
      );

      const factoryOverflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(factoryOverflow).toBe(false);

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.getByTestId('prompt-library-panel').scrollIntoViewIfNeeded();
      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v5p1-factory-prompt-library.png')
      });

      // Codex -> StyleAuditV2 check
      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-styles').click();
      await expect(window.getByTestId('style-audit-v2-panel')).toBeVisible();
      await window.getByTestId('run-style-audit-v2-btn').click();
      const banBtn = window.locator('[data-testid^="ban-motif-"]').first();
      await expect(banBtn).toBeVisible();
      await banBtn.click();
      await expect(window.getByText('已禁用').first()).toBeVisible();

      const codexOverflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(codexOverflow).toBe(false);

      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v5p1-codex-style-audit.png')
      });
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
