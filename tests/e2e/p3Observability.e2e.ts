import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test('P3: per-role usage breakdown with cache hit rates, RollingReplanPanel volume/book reset, and corner-quote dedupe', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-p3-'));
  const booksRoot = join(tempUserData, 'books-测试目录');
  mkdirSync(booksRoot, { recursive: true });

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
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });

    // Seed two books with volumes/chapters via IPC (pure app API)
    const seeded = await window.evaluate(async (parentDir) => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            getStorageInfo: () => Promise<{ globalDbPath: string }>;
            createBook: (input: {
              title: string;
              genrePreset: 'cn_xuanhuan';
              povMode: 'third_limited';
              targetTotalWords: number;
              targetChapterWords: number;
              parentDir: string;
            }) => Promise<{ book: { id: string } }>;
            createVolume: (input: {
              bookId: string;
              title: string;
              arcGoal: string;
              plannedChapters: number;
            }) => Promise<{ id: string }>;
            createChapter: (input: {
              bookId: string;
              volumeId: string;
              chapterIndex: number;
              title: string;
              outlineBrief: string;
            }) => Promise<{ id: string }>;
            saveHumanEdit: (input: {
              bookId: string;
              chapterId: string;
              contentMd: string;
            }) => Promise<unknown>;
            listBooks: () => Promise<Array<{ id: string; dbPath: string }>>;
          };
        }
      ).novelFactory;

      const storage = await api.getStorageInfo();
      const b1 = await api.createBook({
        title: '长夜问灯录',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 500000,
        targetChapterWords: 5500,
        parentDir
      });
      const b1Id = b1.book.id;
      const v1 = await api.createVolume({
        bookId: b1Id,
        title: '矿坑启程',
        arcGoal: '拿到残灯离矿',
        plannedChapters: 3
      });
      const v2 = await api.createVolume({
        bookId: b1Id,
        title: '归墟夜行',
        arcGoal: '潜入北境灯塔',
        plannedChapters: 2
      });
      const v1c1 = await api.createChapter({
        bookId: b1Id,
        volumeId: v1.id,
        chapterIndex: 1,
        title: '残灯初亮',
        outlineBrief: '主角在旧矿洞拾得残灯。'
      });
      await api.saveHumanEdit({
        bookId: b1Id,
        chapterId: v1c1.id,
        contentMd: '矿洞风寒，沈烬点亮了掌心残灯。'
      });

      const v1c2 = await api.createChapter({
        bookId: b1Id,
        volumeId: v1.id,
        chapterIndex: 2,
        title: '灰巷盘查（已手改）',
        outlineBrief: '手动修改后的第2章细纲，用于触发漂移覆盖确认。'
      });
      const v1c3 = await api.createChapter({
        bookId: b1Id,
        volumeId: v1.id,
        chapterIndex: 3,
        title: '雾渡暗桩',
        outlineBrief: '主角从灰巷甩开暗桩。'
      });
      const v2c4 = await api.createChapter({
        bookId: b1Id,
        volumeId: v2.id,
        chapterIndex: 4,
        title: '北境雪门',
        outlineBrief: '第二卷开篇，抵达雪门关。'
      });

      const b2 = await api.createBook({
        title: '别卷残书',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100000,
        targetChapterWords: 5500,
        parentDir
      });

      const books = await api.listBooks();
      return {
        globalDbPath: storage.globalDbPath,
        b1Id,
        b1DbPath: books.find((b) => b.id === b1Id)!.dbPath,
        b2Id: b2.book.id,
        v1Id: v1.id,
        v2Id: v2.id,
        v1c1Id: v1c1.id,
        v1c2Id: v1c2.id,
        v1c3Id: v1c3.id,
        v2c4Id: v2c4.id
      };
    }, booksRoot);

    // Seed global usage_logs across all 7 roles + yesterday + second book + over-reported cache edge case
    const globalDb = new Database(seeded.globalDbPath, { timeout: 5000 });
    try {
      const insertUsage = globalDb.prepare(`
        INSERT INTO usage_logs (
          id, book_id, chapter_id, pipeline_run_id, agent_role, provider_id, model,
          prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, total_tokens,
          cost_usd, duration_ms, success, error_code, created_at
        ) VALUES (?, ?, NULL, NULL, ?, 'easycliproxyapi', 'gemini-4-hydrogen', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const now = Date.now();
      const yesterday = now - 36 * 60 * 60 * 1000;

      // Book 1 - yesterday (excluded from "今日" scope)
      insertUsage.run('p3-u1', seeded.b1Id, 'architect', 2000, 1000, 400, 1000, 3400, 0.1, 1800, 1, null, yesterday);
      // Book 1 - today
      insertUsage.run('p3-u2', seeded.b1Id, 'planner', 1000, 400, 0, 200, 1400, 0.02, 900, 1, null, now);
      insertUsage.run('p3-u3', seeded.b1Id, 'writer', 4000, 2000, 500, 3000, 6500, 0.25, 4200, 1, null, now);
      // Critic: over-reported cached > prompt on call 1, 0 on call 2 -> clamped per-row = 50.0%
      insertUsage.run('p3-u4', seeded.b1Id, 'critic', 1000, 500, 200, 1500, 1700, 0.05, 1600, 1, null, now);
      insertUsage.run('p3-u5', seeded.b1Id, 'critic', 1000, 500, 0, 0, 1500, 0.05, 1200, 0, 'TIMEOUT', now);
      insertUsage.run('p3-u6', seeded.b1Id, 'extractor', 1500, 300, 0, 500, 1800, 0.03, 1100, 1, null, now);
      insertUsage.run('p3-u7', seeded.b1Id, 'connection_test', 0, 10, 0, 0, 10, 0, 250, 1, null, now);
      // Book 2 - today (excluded from "当前书" scope for Book 1)
      insertUsage.run('p3-u8', seeded.b2Id, 'embedding', 500, 0, 0, 0, 500, 0, 180, 1, null, now);
      insertUsage.run('p3-u9', seeded.b2Id, 'writer', 2000, 1000, 0, 1000, 3000, 0.1, 2100, 1, null, now);
    } finally {
      globalDb.close();
    }

    // Seed finalized status on ch1 + pending & history replan proposals for both Volume 1 and Volume 2
    const bookDb = new Database(seeded.b1DbPath, { timeout: 5000 });
    try {
      bookDb.prepare("UPDATE chapters SET status = 'finalized' WHERE id = ?").run(seeded.v1c1Id);
      const insertProposal = bookDb.prepare(`
        INSERT INTO outline_replan_proposals (
          id, volume_id, trigger_chapter_index, start_chapter_index, end_chapter_index,
          rationale, items_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const ts = Date.now();
      insertProposal.run(
        'prop-v1-pending',
        seeded.v1Id,
        1,
        2,
        3,
        '第1章拾灯后，需顺延第2章与第3章追查线。',
        JSON.stringify([
          {
            chapterId: seeded.v1c2Id,
            chapterIndex: 2,
            originalTitle: '灰巷盘查',
            originalOutlineBrief: '旧版第2章细纲',
            proposedTitle: '灰巷夜查',
            proposedOutlineBrief: '修订后第2章细纲：承接残灯初亮。',
            changeReason: '第1章提前点亮残灯',
            decision: 'pending'
          },
          {
            chapterId: seeded.v1c3Id,
            chapterIndex: 3,
            originalTitle: '雾渡暗桩',
            originalOutlineBrief: '主角从灰巷甩开暗桩。',
            proposedTitle: '雾渡断索',
            proposedOutlineBrief: '修订后第3章细纲：暗桩封渡。',
            changeReason: '强化追逐紧迫感',
            decision: 'pending'
          }
        ]),
        'pending',
        ts,
        ts
      );
      insertProposal.run(
        'prop-v1-history',
        seeded.v1Id,
        1,
        3,
        3,
        '卷一历史已忽略提案。',
        JSON.stringify([
          {
            chapterId: seeded.v1c3Id,
            chapterIndex: 3,
            originalTitle: '雾渡暗桩',
            originalOutlineBrief: '主角从灰巷甩开暗桩。',
            proposedTitle: '旧案重提',
            proposedOutlineBrief: '历史细纲建议。',
            changeReason: '历史记录',
            decision: 'rejected'
          }
        ]),
        'rejected',
        ts - 1000,
        ts - 500
      );
      insertProposal.run(
        'prop-v2-pending',
        seeded.v2Id,
        1,
        4,
        4,
        '第二卷待审批提案。',
        JSON.stringify([
          {
            chapterId: seeded.v2c4Id,
            chapterIndex: 4,
            originalTitle: '北境雪门',
            originalOutlineBrief: '第二卷开篇，抵达雪门关。',
            proposedTitle: '北境残关',
            proposedOutlineBrief: '修订后的第二卷第4章细纲。',
            changeReason: '承接卷一尾声',
            decision: 'pending'
          }
        ]),
        'pending',
        ts,
        ts
      );
      insertProposal.run(
        'prop-v2-history',
        seeded.v2Id,
        1,
        4,
        4,
        '第二卷历史提案。',
        JSON.stringify([]),
        'applied',
        ts - 2000,
        ts - 1000
      );
    } finally {
      bookDb.close();
    }

    // Reload app so stores read fresh seeded data
    await window.reload();
    await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });
    // Ensure Book 1 is opened
    await window.evaluate(async (b1Id) => {
      const api = (
        globalThis as unknown as {
          novelFactory: { listBooks: () => Promise<Array<{ id: string }>> };
        }
      ).novelFactory;
      await api.listBooks();
      return b1Id;
    }, seeded.b1Id);
    await window.getByTestId('open-book-manager-btn').click();
    await window.getByTestId(`open-book-item-${seeded.b1Id}`).click();
    await expect(window.getByTestId('open-book-manager-btn')).toContainText('长夜问灯录');

    // 1. FactoryView per-role usage & Prompt Caching hit rate breakdown
    await window.getByTestId('nav-factory').click();
    const breakdownPanel = window.getByTestId('usage-role-breakdown-panel');
    await expect(breakdownPanel).toBeVisible();
    await breakdownPanel.scrollIntoViewIfNeeded();
    await window.waitForTimeout(200);

    // Default scope: 累计 (all 9 rows: $0.6000)
    await expect(window.getByTestId('usage-kpi-total')).toContainText('$0.6000');
    await expect(window.getByTestId('usage-kpi-today')).toContainText('$0.5000');
    await expect(window.getByTestId('usage-role-total-cost')).toContainText('$0.6000');
    await expect(window.getByTestId('usage-role-cache-critic')).toHaveText('50.0%');
    await expect(window.getByTestId('usage-role-row-critic')).toContainText('(1败)');
    await expect(window.getByTestId('usage-role-cache-connection_test')).toHaveText('—');
    await expect(window.getByTestId('usage-role-cache-writer')).toHaveText('66.7%');
    await expect(window.getByTestId('usage-role-cost-writer')).toContainText('$0.3500');
    await expect(window.getByTestId('usage-role-row-embedding')).toBeVisible();

    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p3-factory-usage-dark.png') });

    // Switch scope -> 今日 (architect yesterday row excluded: $0.5000)
    await window.getByTestId('usage-scope-today').click();
    await expect(window.getByTestId('usage-role-total-cost')).toContainText('$0.5000');
    await expect(window.getByTestId('usage-role-cost-architect')).toContainText('$0.0000');
    await expect(window.getByTestId('usage-role-cache-architect')).toHaveText('—');

    // Switch scope -> 当前书 (Book 1 only: $0.5000, writer $0.2500, no embedding row)
    await window.getByTestId('usage-scope-book').click();
    await expect(window.getByTestId('usage-role-total-cost')).toContainText('$0.5000');
    await expect(window.getByTestId('usage-role-cost-writer')).toContainText('$0.2500');
    await expect(window.getByTestId('usage-role-row-embedding')).toHaveCount(0);

    // Light theme + narrow 1080x700 viewport overflow check & screenshot
    await window.getByTestId('usage-scope-total').click();
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await breakdownPanel.scrollIntoViewIfNeeded();
    await window.waitForTimeout(180);
    const hasOverflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p3-factory-usage-light-narrow.png') });
    // Restore dark theme & default size
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.setViewportSize({ width: 1280, height: 800 });

    // 2. RollingReplanPanel [bookId, volumeId] state reset verification
    await window.getByTestId('nav-architect').click();
    const replanPanel = window.getByTestId('rolling-replan-panel');
    await replanPanel.scrollIntoViewIfNeeded();
    await expect(window.getByTestId('replan-proposal-prop-v1-pending')).toBeVisible();

    // Open confirm-overwrite on drifted ch2 AND open edit form on ch3
    await window.getByTestId('overwrite-replan-ch-2').click();
    await expect(window.getByTestId('confirm-overwrite-replan-ch-2')).toBeVisible();
    await window
      .getByTestId('replan-proposal-prop-v1-pending')
      .getByRole('button', { name: '调整' })
      .nth(1)
      .click();
    await expect(replanPanel.locator('textarea')).toHaveCount(1);
    await replanPanel.locator('textarea').fill('未保存的临时草稿');

    // Also switch to history tab right before switching volume
    await replanPanel.getByRole('button', { name: /历史记录/ }).click();
    await expect(window.getByTestId('replan-proposal-prop-v1-history')).toBeVisible();

    // Switch to Volume 2 -> tab resets to 待审批, edit form closes, confirm-overwrite clears
    await window.getByRole('button', { name: /第2卷 归墟夜行/ }).click();
    await expect(window.getByTestId('replan-proposal-prop-v2-pending')).toBeVisible();
    await expect(window.getByTestId('replan-proposal-prop-v2-history')).toHaveCount(0);
    await expect(replanPanel.locator('textarea')).toHaveCount(0);
    await expect(window.getByTestId('confirm-overwrite-replan-ch-2')).toHaveCount(0);

    // Switch back to Volume 1 -> confirm stale edit/overwrite state did not leak back
    await window.getByRole('button', { name: /第1卷 矿坑启程/ }).click();
    await expect(window.getByTestId('replan-proposal-prop-v1-pending')).toBeVisible();
    await expect(replanPanel.locator('textarea')).toHaveCount(0);
    await expect(window.getByTestId('confirm-overwrite-replan-ch-2')).toHaveCount(0);
    await expect(window.getByTestId('overwrite-replan-ch-2')).toBeVisible();

    // 3. Corner-quote deduplication check on CharacterCardsTab save toast
    await window.getByTestId('nav-codex').click();
    await window.getByPlaceholder('例如：沈烬').fill('「试名甲」');
    await window.getByRole('button', { name: '保存静态角色卡' }).click();
    await expect(window.getByText('已保存角色卡「试名甲」')).toBeVisible({ timeout: 5000 });
    await expect(window.getByText('「「试名甲」」')).toHaveCount(0);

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
