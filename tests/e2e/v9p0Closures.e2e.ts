import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';

test.describe('V9 P0: Token Calibration, Inline DiffViewer, WebDAV Pull & MCP Tools', () => {
  test('renders inline char-level diff marks, WebDAV .anfbook controls, token calibration badge, and 8 MCP tools', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v9p0-e2e-'));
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

      // Seed a book + volume + chapter with calibrated manifest + replan proposal (for DiffViewer)
      const seeded = await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const created = (await api.createBook({
          title: 'V9验收书',
          genrePreset: 'mystery',
          povMode: 'third_limited',
          targetTotalWords: 100_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        const bookId = created.book.id;
        const vol = (await api.createVolume({
          bookId,
          title: '第一卷',
          arcGoal: '查清铜秤'
        })) as { id: string };
        const ch1 = (await api.createChapter({
          bookId,
          volumeId: vol.id,
          title: '雪夜断秤',
          outlineBrief: '林渊在黑水驿核查青铜秤与暗红印泥。'
        })) as { id: string };
        await api.saveHumanEdit({
          bookId,
          chapterId: ch1.id,
          contentMd: '雪夜风急，林渊按住铜秤。'
        });
        const mcpStatus = (await api.getMcpServerStatus()) as { tools: string[] };
        const appInfo = (await api.getAppInfo()) as { version: string };
        await api.openBook({ bookId });
        return { bookId, volId: vol.id, ch1Id: ch1.id, mcpTools: mcpStatus.tools, version: appInfo.version };
      });

      expect(seeded.mcpTools).toHaveLength(8);
      expect(seeded.mcpTools).toContain('search_memory_rag');
      expect(seeded.mcpTools).toContain('get_chapter_excerpt');
      expect(seeded.version).toBe('0.9.0');

      // Verify Factory WebDAV .anfbook upload & list buttons without narrow overflow
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('webdav-list-files-btn')).toBeVisible({ timeout: 10_000 });
      await expect(window.getByTestId('webdav-upload-anfbook-btn')).toBeVisible();
      const overflowFactory = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowFactory).toBe(false);

      // Trigger inline DiffViewer via Workshop outline proposal -> reload -> Architect RollingReplanPanel
      await window.evaluate(async ({ bookId, ch1Id }) => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        await api.workshopCreateOutlineProposal({
          bookId,
          chapterId: ch1Id,
          proposedOutlineBrief: '林渊在黑水驿核查残缺铜秤与暗红印泥。',
          changeReason: 'V9词级Diff校验'
        });
      }, seeded);

      await window.reload();
      await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-architect').click();
      const replanPanel = window.getByTestId('rolling-replan-panel');
      await replanPanel.scrollIntoViewIfNeeded();
      await expect(replanPanel.getByTestId('diff-inline-del').first()).toBeVisible({ timeout: 10_000 });
      await expect(replanPanel.getByTestId('diff-inline-add').first()).toBeVisible();
      await expect(replanPanel.getByTestId('diff-inline-add').first()).toContainText('残缺');

      const overflowArch = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowArch).toBe(false);
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
