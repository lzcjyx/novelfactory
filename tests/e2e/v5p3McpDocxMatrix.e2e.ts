import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V5 P3: MCP Server, DOCX/Git Mirror Export, Matrix Grid & Graph Controls', () => {
  test('starts/stops local MCP server, renders docx & git mirror export options, and displays pacing matrix & graph controls', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v5p3-e2e-'));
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

      const seeded = await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const created = (await api.createBook({
          title: '终局生态卷',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 120_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        const bookId = created.book.id;
        const vol = (await api.createVolume({
          bookId,
          title: '第一卷',
          arcGoal: '破局'
        })) as { id: string };
        await api.upsertCharacter({
          bookId,
          name: '陆沉',
          roleTier: 'protagonist',
          aliases: [],
          coreCardV2Json: '{}',
          arcPlanJson: '{}',
          isActive: true
        });
        const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
        return {
          bookId,
          volId: vol.id,
          dbPath: books.find((b) => b.id === bookId)!.dbPath
        };
      });

      const db = new Database(seeded.dbPath);
      const now = Date.now();
      db.prepare(
        `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
         VALUES ('ch1', ?, 1, '开篇', '细纲', '[]', 'ver1', 'finalized', '摘要', 900, ?, ?)`
      ).run(seeded.volId, now, now);
      db.prepare(
        `INSERT INTO chapter_versions (id, chapter_id, version_no, source, content_md, context_manifest_json, critic_report_json, model_used, token_usage_json, created_at)
         VALUES ('ver1', 'ch1', 1, 'ai_initial', '风雪压境，他拔剑而起。', '{}', ?, 'mock', '{}', ?)`
      ).run(JSON.stringify({ total_score: 86, passed: true, betaReaderReport: { total_score: 84 } }), now);
      db.close();

      await window.reload();
      await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });

      // Factory -> MCP Server panel start & stop
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('mcp-server-panel')).toBeVisible();
      await window.getByTestId('mcp-server-toggle-btn').click();
      await expect(window.getByTestId('mcp-server-panel')).toContainText('http://127.0.0.1:');

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.getByTestId('mcp-server-panel').scrollIntoViewIfNeeded();
      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v5p3-mcp-server-1080.png')
      });

      await window.getByTestId('mcp-server-toggle-btn').click();
      await expect(window.getByTestId('mcp-server-panel')).toContainText('未启动');

      // Architect -> Volume Pacing Matrix Grid
      await window.getByTestId('nav-architect').click();
      await window.getByTestId('pacing-matrix-grid').scrollIntoViewIfNeeded().catch(() => undefined);
      // Try switching to pacing tab if architect has one
      const pacingBtn = window.getByRole('button', { name: /节奏/ }).first();
      if (await pacingBtn.isVisible().catch(() => false)) {
        await pacingBtn.click();
      }
      await expect(window.getByTestId('pacing-matrix-grid')).toBeVisible({ timeout: 8000 });

      // Codex -> Relationship graph layout toggle
      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-graph').click();
      await expect(window.getByTestId('graph-layout-toggle-btn')).toBeVisible();
      await window.getByTestId('graph-layout-toggle-btn').click();
      await expect(window.getByTestId('graph-layout-toggle-btn')).toContainText('势力聚簇');
      await window.getByTestId('graph-layout-toggle-btn').click();
      await expect(window.getByTestId('graph-layout-toggle-btn')).toContainText('环形布局');

      // Export Modal -> DOCX & Git mirror options
      await window.getByTestId('sidebar-export-btn').click();
      await expect(window.getByTestId('export-format-docx')).toBeVisible();
      await expect(window.getByTestId('export-git-mirror-btn')).toBeVisible();
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
