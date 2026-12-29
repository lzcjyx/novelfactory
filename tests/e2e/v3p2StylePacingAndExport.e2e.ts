import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test('V3 P2: style samples library + editor capture, volume pacing SVG dashboard, and platform export presets with preflight', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-v3p2-'));

  const app = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NOVEL_FACTORY_USER_DATA_DIR: tempUserData
    }
  });

  let closed = false;
  try {
    const window = await app.firstWindow();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    window.on('pageerror', (err) => pageErrors.push(err.message));
    window.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });

    const seeded = await window.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            createBook: (input: Record<string, unknown>) => Promise<{ book: { id: string } }>;
            createVolume: (input: Record<string, unknown>) => Promise<{ id: string }>;
            createChapter: (input: Record<string, unknown>) => Promise<{ id: string }>;
            saveHumanEdit: (input: Record<string, unknown>) => Promise<unknown>;
            upsertForeshadowing: (input: Record<string, unknown>) => Promise<unknown>;
            listBooks: () => Promise<Array<{ id: string; dbPath: string }>>;
          };
        }
      ).novelFactory;

      const created = await api.createBook({
        title: '风雪执秤记',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 300000,
        targetChapterWords: 5000
      });
      const bookId = created.book.id;
      const vol = await api.createVolume({
        bookId,
        title: '孤灯北行',
        arcGoal: '完成节奏看板与导出预设验证'
      });

      const chIds: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const ch = await api.createChapter({
          bookId,
          volumeId: vol.id,
          chapterIndex: i,
          title: `北行第${i}幕`,
          outlineBrief: `测试章节 ${i}`
        });
        chIds.push(ch.id);
        await api.saveHumanEdit({
          bookId,
          chapterId: ch.id,
          contentMd:
            i === 1
              ? '风雪压住檐角，沈烬把铜秤按在掌心，没有抬头看对面的人。\n\n“账差三钱，你说怎么补？”TODO'
              : '北风穿廊，灯影摇晃。'.repeat(i === 3 ? 80 : 180)
        });
      }

      await api.upsertForeshadowing({
        bookId,
        title: '旧秤残纹',
        description: '主线暗印',
        importance: 'main_arc',
        plantedChapterIndex: 1,
        targetResolveVolume: 1,
        resolvedChapterIndex: 4,
        status: 'resolved',
        relatedCharacterIdsJson: '[]',
        lastReferencedChapter: 4
      });
      await api.upsertForeshadowing({
        bookId,
        title: '渡口暗契',
        description: '待收回',
        importance: 'sub_plot',
        plantedChapterIndex: 2,
        targetResolveVolume: 2,
        resolvedChapterIndex: null,
        status: 'open',
        relatedCharacterIdsJson: '[]',
        lastReferencedChapter: 2
      });

      const books = await api.listBooks();
      return { bookId, chIds, dbPath: books.find((b) => b.id === bookId)!.dbPath };
    });

    // Inject realistic Critic scores & word counts directly in SQLite so pacing dashboard displays trends + anomaly
    const bookDb = new Database(seeded.dbPath, { timeout: 5000 });
    try {
      const scores = [82, 86, 68, 89, 84];
      const words = [5100, 5400, 2900, 5600, 5200];
      const chapters = bookDb
        .prepare('SELECT id, active_version_id, chapter_index FROM chapters ORDER BY chapter_index ASC')
        .all() as Array<{ id: string; active_version_id: string; chapter_index: number }>;
      for (const ch of chapters) {
        const idx = ch.chapter_index - 1;
        bookDb.prepare('UPDATE chapters SET word_count = ?, status = ? WHERE id = ?').run(words[idx]!, 'finalized', ch.id);
        bookDb
          .prepare('UPDATE chapter_versions SET content_md = ?, critic_report_json = ? WHERE id = ?')
          .run(
            ch.chapter_index === 1
              ? '风雪压住檐角，沈烬把铜秤按在掌心，没有抬头看对面的人。\n\n“账差三钱，你说怎么补？”TODO\n\n' + '字'.repeat(5060)
              : '字'.repeat(words[idx]!),
            JSON.stringify({
              total_score: scores[idx]!,
              passed: scores[idx]! >= 75,
              dimension_scores: {
                world_consistency: idx === 2 ? 19 : 26,
                character_ooc_and_info_gap: idx === 2 ? 17 : 22,
                pacing_and_transition: idx === 2 ? 16 : 21,
                prose_style_and_pov: idx === 2 ? 16 : 18
              }
            }),
            ch.active_version_id
          );
      }
    } finally {
      bookDb.close();
    }

    await window.reload();
    await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });

    // 1. Capture style sample directly from Studio floating toolbar
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('toggle-editor-mode-btn').click();
    await window.getByTestId('studio-prose-textarea').evaluate((el) => {
      const ta = el as HTMLTextAreaElement;
      const needle = '风雪压住檐角，沈烬把铜秤按在掌心，没有抬头看对面的人。';
      const idx = ta.value.indexOf(needle);
      if (idx < 0) throw new Error('Snippet missing');
      ta.focus();
      ta.setSelectionRange(idx, idx + needle.length);
      ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(window.getByTestId('selection-action-save-sample')).toBeVisible();
    await window.getByTestId('selection-action-save-sample').click();
    await expect(window.getByText('已存入专属文风样本库')).toBeVisible({ timeout: 5000 });

    // Manage sample in Codex -> 文风样本
    await window.getByTestId('nav-codex').click();
    await window.getByTestId('codex-tab-styles').click();
    await expect(window.getByTestId('style-samples-tab')).toBeVisible();
    await expect(window.getByTestId('style-samples-tab')).toContainText('第1章摘录');
    await window.getByTestId('style-sample-title-input').fill('窄巷刀锋搏杀');
    await window.getByTestId('style-sample-tag-select').selectOption('action');
    await window.getByTestId('style-sample-content-input').fill('长刀劈开雨幕，刀背贴着石墙擦出一串刺目火花，他反手扣住来人手腕。');
    await window.getByTestId('save-style-sample-btn').click();
    await expect(window.getByTestId('style-samples-tab')).toContainText('窄巷刀锋搏杀');
    await window.waitForTimeout(160);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p2-style-samples-dark.png') });

    // 2. Volume Pacing & Critic Trend Dashboard
    await window.getByTestId('nav-architect').click();
    await window.getByTestId('volume-tab-pacing').click();
    const pacingPanel = window.getByTestId('volume-pacing-panel');
    await expect(pacingPanel).toBeVisible();
    await expect(window.getByTestId('pacing-word-chart')).toBeVisible();
    await expect(window.getByTestId('pacing-critic-chart')).toBeVisible();
    await expect(pacingPanel).toContainText('需关注章节');
    await pacingPanel.scrollIntoViewIfNeeded();
    await window.waitForTimeout(180);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p2-pacing-dashboard-dark.png') });

    await window.getByTestId('pacing-metric-world').click();
    await expect(pacingPanel).toContainText('满分 30 分');

    // Light narrow 1080x700 overflow check
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.waitForTimeout(160);
    const hasOverflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p2-pacing-dashboard-light-narrow.png') });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.setViewportSize({ width: 1280, height: 800 });

    // 3. ExportModal platform presets + non-blocking preflight warnings
    const downloadDir = join(tempUserData, 'downloads');
    mkdirSync(downloadDir, { recursive: true });
    await app.evaluate(
      ({ session }, targetDir) => {
        session.defaultSession.on('will-download', (_e, item) => {
          item.setSavePath(`${targetDir}\\${item.getFilename()}`);
        });
      },
      downloadDir
    );

    await window.getByTestId('sidebar-export-btn').click();
    await window.getByTestId('export-format-txt').click();
    await window.getByTestId('export-preset-fanqie').click();
    await expect(window.getByTestId('export-indent-paragraphs-checkbox')).not.toBeChecked();
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toBeVisible({ timeout: 10_000 });
    await expect(window.getByTestId('export-preflight-warnings')).toContainText('占位标记');
    await window.waitForTimeout(150);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p2-export-presets-dark.png') });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    if (!closed) {
      await app.close();
      closed = true;
    }
    rmSync(tempUserData, { recursive: true, force: true });
  }
});
