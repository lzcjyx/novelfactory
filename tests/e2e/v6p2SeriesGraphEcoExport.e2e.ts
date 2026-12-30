import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V6 P2: Series Universe, Force Graph, Eco/Sync Panel & PDF/OPML Export', () => {
  test('renders Series tab, force-directed graph, Eco/Sync panel, and PDF/OPML export without narrow overflow', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v6p2-e2e-'));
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
        const b1 = (await api.createBook({
          title: '雾都前传',
          genrePreset: 'mystery',
          povMode: 'third_limited',
          targetTotalWords: 90_000,
          targetChapterWords: 3000
        })) as { book: { id: string } };
        const c1 = (await api.upsertCharacter({
          bookId: b1.book.id,
          name: '沈烬',
          roleTier: 'protagonist',
          aliases: [],
          coreCardV2Json: '{}',
          arcPlanJson: '{}',
          isActive: true
        })) as { id: string };
        const c2 = (await api.upsertCharacter({
          bookId: b1.book.id,
          name: '陆寒',
          roleTier: 'antagonist',
          aliases: [],
          coreCardV2Json: '{}',
          arcPlanJson: '{}',
          isActive: true
        })) as { id: string };
        await api.updateCharacterRelationship({
          bookId: b1.book.id,
          fromCharacterId: c1.id,
          toCharacterId: c2.id,
          asOfChapterIndex: 1,
          label: '死敌',
          attitudeScore: -60
        });
      });

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });

      // Series tab
      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-series').click();
      await expect(window.getByTestId('series-universe-tab')).toBeVisible();
      await window.getByTestId('series-name-input').fill('雾都双部曲');
      await window.getByTestId('series-create-btn').click();
      await expect(window.getByText('雾都双部曲')).toBeVisible();

      // Force-directed graph tab + click edge editor
      await window.getByTestId('codex-tab-graph').click();
      await expect(window.getByTestId('graph-layout-toggle-btn')).toContainText('力导向');
      await expect(window.getByTestId('relationship-graph-svg')).toBeVisible();
      await window.getByText('死敌').click();
      await expect(window.getByTestId('graph-edge-editor')).toBeVisible();
      const overflowGraph = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowGraph).toBe(false);
      await window.screenshot({ path: resolve(SCREENSHOT_DIR, 'v6p2-force-graph-1080.png') });

      // Factory Eco/Sync & Off-Peak & Batch JSONL panel
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('eco-sync-cost-panel')).toBeVisible();
      const overflowFactory = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowFactory).toBe(false);
      await window.getByTestId('eco-sync-cost-panel').scrollIntoViewIfNeeded();
      await expect(window.getByTestId('windows-updater-card')).toContainText('v0.9.0');
      await window.screenshot({ path: resolve(SCREENSHOT_DIR, 'v6p2-eco-sync-1080.png') });

      // Export Modal PDF & OPML options + AI cover fallback
      await window.getByTestId('sidebar-export-btn').click();
      await expect(window.getByTestId('export-format-pdf')).toBeVisible();
      await expect(window.getByTestId('export-format-opml')).toBeVisible();
      await window.getByTestId('export-format-epub').click();
      await window.getByTestId('export-generate-ai-cover-btn').click();
      await expect(window.getByAltText('AI 封面版式预览')).toBeVisible();
      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
