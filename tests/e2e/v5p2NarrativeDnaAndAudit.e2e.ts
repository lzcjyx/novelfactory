import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V5 P2: Narrative DNA Skill Packs & 11-Rule Consistency Audit', () => {
  test('extracts DNA skill pack offline, mounts onto book, and checks 11-rule audit panel without overflow', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v5p2-e2e-'));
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
        await api.createBook({
          title: '拆书验证卷',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 200_000,
          targetChapterWords: 1200
        });
      });

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });

      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-styles').click();
      await expect(window.getByTestId('narrative-dna-panel')).toBeVisible();

      await window.getByTestId('dna-name-input').fill('冷硬雪夜节奏');
      await window.getByTestId('dna-source-title-input').fill('样书测试');
      await window.getByTestId('dna-source-text-input').fill(
        `第1章 雪夜断秤\n\n` +
          `暴雨砸在青石阶上，陆沉握紧断刀冷笑：“你以为债能躲得掉？”他指节微微泛白，退入廊下阴影里死死盯着门口，耳畔只剩风声与骤然急促的马蹄声。这一夜注定无人能眠，黑影贴墙掠过的一瞬间，刀锋已然出鞘半寸，寒光映亮了廊柱上的旧血痕。\n\n` +
          `第2章 暗巷血契\n\n` +
          `敲门声突然炸响，他指节微微泛白，压低呼吸退入破庙深处。“谁在外面？”暗巷尽头传来一声冷笑，铜秤轻轻一晃，旧账竟早已被人翻动过。到底是谁泄了密？`
      );
      await window.getByTestId('dna-extract-btn').click();
      await expect(window.getByText('冷硬雪夜节奏')).toBeVisible({ timeout: 10_000 });

      const mountBtn = window.locator('[data-testid^="dna-mount-btn-"]').first();
      await mountBtn.click();
      await expect(window.locator('body')).toContainText('已挂载 DNA 技能包');

      const styleOverflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(styleOverflow).toBe(false);

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.getByTestId('narrative-dna-panel').scrollIntoViewIfNeeded();
      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v5p2-narrative-dna-1080.png')
      });

      // Consistency Audit 11-rule description & zero-token run
      await window.getByTestId('codex-tab-audit').click();
      await expect(window.getByTestId('consistency-audit-panel')).toContainText('11 条零 Token 规则');
      await window.getByTestId('run-consistency-audit-btn').click();
      await expect(window.locator('body')).toContainText('跨卷一致性体检完成');
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
