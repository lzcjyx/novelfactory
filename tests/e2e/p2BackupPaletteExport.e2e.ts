import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';
import {
  SCREENSHOT_DIR,
  listZipEntriesWithData
} from './helpers/workbenchHarness';

test('P2: SQLite rolling backup & restore, Ctrl+K command palette + cross-chapter replace, and webnovel export enhancements', async () => {
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-p2-'));
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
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
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    window.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    window.on('pageerror', (err) => pageErrors.push(String(err)));

    await expect(window.getByTestId('nav-architect')).toBeVisible({ timeout: 15_000 });

    // Seed a rich book via preload bridge (no external network needed)
    const seeded = await window.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            createBook: (input: Record<string, unknown>) => Promise<{ book: { id: string } }>;
            createVolume: (input: Record<string, unknown>) => Promise<{ id: string }>;
            createChapter: (input: Record<string, unknown>) => Promise<{ id: string }>;
            saveHumanEdit: (input: Record<string, unknown>) => Promise<unknown>;
            upsertCharacter: (input: Record<string, unknown>) => Promise<{ id: string }>;
            upsertLoreEntry: (input: Record<string, unknown>) => Promise<{ id: string }>;
            upsertForeshadowing: (input: Record<string, unknown>) => Promise<unknown>;
            updateMasterOutline: (input: Record<string, unknown>) => Promise<unknown>;
            listBooks: () => Promise<Array<{ id: string; dbPath: string }>>;
          };
        }
      ).novelFactory;

      const created = await api.createBook({
        title: '山海问剑录',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 300000,
        targetChapterWords: 4000
      });
      const bookId = created.book.id;
      await api.updateMasterOutline({
        bookId,
        worldRulesJson: JSON.stringify({
          era_and_geography: '东海群山，灵气复苏。',
          power_or_tech_system: [{ tier_order: 1, name: '引气境', capability_boundary: '御风三丈', scarce_resource: '灵石' }],
          factions: [{ name: '青云宗', alignment: '正道', core_interest: '护佑东海', keys: ['青云宗'] }],
          hard_taboos: ['不可毁坏镇海碑']
        }),
        masterOutlineJson: JSON.stringify({
          logline: '林渊持残剑重整宗门。',
          central_conflict: '旧盟分裂。',
          volumes: [{ volume_index: 1, title: '山门风云', estimated_chapters: 20, arc_goal: '立稳根基' }]
        })
      });
      const vol = await api.createVolume({ bookId, title: '山门风云', arcGoal: '走出青云宗外门' });
      const ch1 = await api.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 1,
        title: '青云宗晨钟',
        outlineBrief: '林渊在青云宗听晨钟。'
      });
      const ch2 = await api.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 2,
        title: '孤舟试剑',
        outlineBrief: '离开青云宗前往东海。'
      });
      await api.saveHumanEdit({
        bookId,
        chapterId: ch1.id,
        contentMd: '第一段：林渊推开青云宗石门。\n\n\u3000\u3000第二段：青云宗山风猎猎。'
      });
      await api.saveHumanEdit({
        bookId,
        chapterId: ch2.id,
        contentMd: '林渊回头望了一眼青云宗山峰，收剑登舟。'
      });
      await api.upsertCharacter({
        bookId,
        name: '林渊',
        aliasesJson: JSON.stringify(['渊哥']),
        roleTier: 'protagonist',
        coreCardV2Json: JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: { description: '沉静剑修', personality: '坚忍', mes_example: '林渊：剑在人在。' }
        })
      });
      await api.upsertLoreEntry({
        bookId,
        category: 'faction',
        title: '镇海碑',
        keysJson: JSON.stringify(['镇海碑', '石碑']),
        content: '压制海潮的古老石碑。'
      });
      await api.upsertForeshadowing({
        bookId,
        title: '残剑铭文',
        description: '剑身刻着未知宗门纹章。',
        importance: 'main_arc',
        plantedChapterIndex: 1,
        targetResolveVolume: 2,
        resolvedChapterIndex: null,
        status: 'open',
        relatedCharacterIdsJson: '[]',
        lastReferencedChapter: 1
      });
      const books = await api.listBooks();
      const dbPath = books.find((b) => b.id === bookId)!.dbPath;
      return { bookId, ch1Id: ch1.id, dbPath };
    });

    // Reload app so bootstrap() loads and opens the seeded book cleanly from SQLite
    await window.reload();
    await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });
    await expect(window.getByTestId('open-book-manager-btn')).toContainText('山海问剑录');

    // 1. SQLite Backups & Safe Restore in FactoryView
    await window.getByTestId('nav-factory').click();
    await expect(window.getByTestId('book-backups-panel')).toBeVisible();
    await window.getByTestId('create-backup-btn').click();
    await expect(window.getByTestId('backups-list')).toBeVisible({ timeout: 10_000 });
    await window.getByTestId('book-backups-panel').scrollIntoViewIfNeeded();
    await window.waitForTimeout(200);
    const firstBackupItem = window.locator('[data-testid^="backup-item-"]').first();
    const firstBackupFileName = (await firstBackupItem.getAttribute('data-testid'))!.replace(
      'backup-item-',
      ''
    );
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p2-factory-backups.png') });

    // Mutate book title then restore backup #1 via UI inline confirm
    await window.evaluate(async (bookId) => {
      const api = (
        globalThis as unknown as {
          novelFactory: { updateBook: (input: { bookId: string; title: string }) => Promise<unknown> };
        }
      ).novelFactory;
      await api.updateBook({ bookId, title: '被误改的书名' });
    }, seeded.bookId);
    await window.getByTestId(`restore-backup-btn-${firstBackupFileName}`).click();
    await window.getByTestId('confirm-restore-backup-btn').click();
    await expect(window.locator('[data-testid="backups-list"] > div')).toHaveCount(2, {
      timeout: 10_000
    });
    await expect(window.getByTestId('storage-active-book-path')).toBeVisible();
    const restoredTitle = await window.evaluate(async (bookId) => {
      const api = (
        globalThis as unknown as {
          novelFactory: { getBookState: (input: { bookId: string }) => Promise<{ book: { title: string } }> };
        }
      ).novelFactory;
      return (await api.getBookState({ bookId })).book.title;
    }, seeded.bookId);
    expect(restoredTitle).toBe('山海问剑录');

    // 2. Global Ctrl+K Command Palette & Cross-Chapter Search/Replace
    await window.keyboard.press('Control+k');
    await expect(window.getByTestId('command-palette-modal')).toBeVisible();
    await expect(window.getByTestId('palette-jump-input')).toBeFocused();
    // All 11 commands including FactoryView jump must be visible without typing a query
    await expect(window.getByTestId('palette-item-cmd-view-factory')).toBeVisible();
    await window.waitForTimeout(300);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p2-command-palette-jump.png') });

    // Trigger manual backup from Ctrl+K while on FactoryView and confirm BookBackupsPanel refreshes immediately
    await window.getByTestId('palette-item-cmd-backup').click();
    await expect(window.getByTestId('command-palette-modal')).toBeHidden();
    await expect(window.locator('[data-testid="backups-list"] > div')).toHaveCount(3, {
      timeout: 10_000
    });

    // Jump to lore entry "镇海碑"
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-jump-input').fill('镇海碑');
    await window.keyboard.press('Enter');
    await expect(window.getByTestId('command-palette-modal')).toBeHidden();
    await expect(window.getByTestId('codex-tab-lore')).toBeVisible();

    // Open Ctrl+K -> trigger rolling replan (assert highlight ring actually activates!)
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-jump-input').fill('滚动重规划');
    await window.keyboard.press('Enter');
    const replanAnchor = window.getByTestId('architect-replan-anchor');
    await expect(replanAnchor).toBeVisible();
    await expect
      .poll(() => replanAnchor.evaluate((el) => getComputedStyle(el).boxShadow), {
        timeout: 2_000
      })
      .toContain('2px');

    // Open replace mode via Ctrl+Shift+H
    await window.keyboard.press('Control+Shift+h');
    await expect(window.getByTestId('palette-tab-replace')).toBeVisible();
    await window.getByTestId('replace-find-input').fill('青云宗');
    await window.getByTestId('replace-with-input').fill('太玄宗');
    await window.getByTestId('replace-include-titles-checkbox').check();
    await window.getByTestId('replace-include-outlines-checkbox').check();
    await window.getByTestId('replace-preview-btn').click();
    await expect(window.getByTestId('replace-hit-1')).toBeVisible({ timeout: 10_000 });
    await expect(window.getByTestId('replace-hit-2')).toBeVisible();
    await window.getByTestId('replace-arm-btn').click();
    await expect(window.getByTestId('replace-confirm-banner')).toBeVisible();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p2-command-palette-replace.png') });

    await window.getByTestId('replace-confirm-btn').click();
    await expect(window.getByTestId('replace-result-summary')).toContainText('已替换 2 章');

    // Check light theme + narrow 1080x700 viewport rendering on CommandPaletteModal (replace + jump) & BookBackupsPanel & ExportModal
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await expect(window.getByTestId('command-palette-modal')).toBeHidden();
    await window.keyboard.press('Control+Shift+h');
    await window.getByTestId('replace-find-input').fill('太玄宗');
    await window.getByTestId('replace-with-input').fill('星陨阁');
    await expect(window.getByTestId('replace-find-input')).toHaveValue('太玄宗');
    await expect(window.getByTestId('replace-with-input')).toHaveValue('星陨阁');
    await window.getByTestId('replace-include-titles-checkbox').check();
    await window.getByTestId('replace-preview-btn').click();
    await expect(window.getByTestId('replace-hit-1')).toBeVisible({ timeout: 10_000 });
    await window.waitForTimeout(150);
    const replaceOverflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(replaceOverflow).toBe(false);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p2-command-palette-replace-light-narrow.png') });
    await window.keyboard.press('Escape');
    await window.getByTestId('nav-factory').click();
    await window.getByTestId('book-backups-panel').scrollIntoViewIfNeeded();
    await window.waitForTimeout(150);
    const backupsOverflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(backupsOverflow).toBe(false);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p2-factory-backups-light-narrow.png') });
    // Toggle back to dark theme
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.setViewportSize({ width: 1280, height: 800 });
    await window.keyboard.press('Control+k');
    await expect(window.getByTestId('command-palette-modal')).toBeVisible();

    // Verify new version created and old version preserved for Diff
    const ch1Versions = await window.evaluate(async (args) => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            getChapterDetail: (input: { bookId: string; chapterId: string }) => Promise<{
              chapter: { title: string; outlineBrief: string };
              activeVersion: { contentMd: string } | null;
              versions: Array<{ contentMd: string; modelUsed: string }>;
            }>;
          };
        }
      ).novelFactory;
      return api.getChapterDetail(args);
    }, { bookId: seeded.bookId, chapterId: seeded.ch1Id });
    expect(ch1Versions.chapter.title).toBe('太玄宗晨钟');
    expect(ch1Versions.chapter.outlineBrief).toContain('太玄宗');
    expect(ch1Versions.activeVersion?.contentMd).toContain('太玄宗石门');
    expect(ch1Versions.versions.some((v) => v.contentMd.includes('青云宗石门'))).toBe(true);

    // 3. ExportModal enhancements: split-by-chapter TXT ZIP + indent + bible_md
    const downloadDir = join(tempUserData, 'downloads');
    mkdirSync(downloadDir, { recursive: true });
    await app.evaluate(
      ({ session }, args: { targetDir: string; separator: string }) => {
        const saved: string[] = [];
        (globalThis as unknown as { __nfP2Downloads?: string[] }).__nfP2Downloads = saved;
        session.defaultSession.on('will-download', (_event, item) => {
          const dest = `${args.targetDir}${args.separator}${item.getFilename()}`;
          item.setSavePath(dest);
          item.once('done', (_e, state) => {
            if (state === 'completed') {
              saved.push(dest);
            }
          });
        });
      },
      { targetDir: downloadDir, separator: sep }
    );

    await window.keyboard.press('Escape');
    await expect(window.getByTestId('command-palette-modal')).toBeHidden();
    await window.getByTestId('sidebar-export-btn').click();
    await window.getByTestId('export-format-txt').click();
    await window.getByTestId('export-split-chapter-checkbox').check();
    await expect(window.getByTestId('export-indent-paragraphs-checkbox')).toBeChecked();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'p2-export-modal.png') });

    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toContainText('2 个文件');
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfP2Downloads?: string[] }).__nfP2Downloads ?? []).filter(
              (f) => f.endsWith('-chapters-txt.zip')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const zipFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfP2Downloads?: string[] }).__nfP2Downloads ?? []).filter(
        (f) => f.endsWith('-chapters-txt.zip')
      )
    );
    const zipEntries = listZipEntriesWithData(readFileSync(zipFiles[0]!));
    expect(zipEntries.map((e) => e.name)).toEqual([
      '00-导出清单.txt',
      '0001-第1章_太玄宗晨钟.txt',
      '0002-第2章_孤舟试剑.txt'
    ]);
    const ch1Txt = zipEntries[1]!.data.toString('utf8');
    expect(ch1Txt).toContain('\u3000\u3000第一段：林渊推开太玄宗石门。');
    expect(ch1Txt).not.toContain('\u3000\u3000\u3000\u3000第二段');

    await window.getByTestId('export-format-bible_md').click();
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toContainText('1 角色');
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfP2Downloads?: string[] }).__nfP2Downloads ?? []).filter(
              (f) => f.endsWith('-bible.md')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const bibleFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfP2Downloads?: string[] }).__nfP2Downloads ?? []).filter(
        (f) => f.endsWith('-bible.md')
      )
    );
    const bibleText = readFileSync(bibleFiles[0]!, 'utf8');
    expect(bibleText).toContain('山海问剑录');
    expect(bibleText).toContain('镇海碑');
    expect(bibleText).toContain('残剑铭文');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    await app.close();
    closed = true;

    // 4. Verify quit auto-backup was written into <bookDir>/backups/
    const backupsDir = join(resolve(seeded.dbPath, '..'), 'backups');
    const backupFiles = readdirSync(backupsDir);
    expect(backupFiles.some((f) => f.includes('-quit-'))).toBe(true);
  } finally {
    if (!closed) {
      await app.close();
    }
    rmSync(tempUserData, { recursive: true, force: true });
  }
});

