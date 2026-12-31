import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test, _electron as electron, type Page } from '@playwright/test';
import type { NovelFactoryApi } from '@shared/types/domain';
import { SCREENSHOT_DIR } from './helpers/workbenchHarness';

type Bridge = { novelFactory: NovelFactoryApi };

async function showPanel(page: Page) {
  await page.setViewportSize({ width: 1080, height: 700 });
  await page.getByTestId('nav-factory').click();
  const panel = page.getByTestId('local-mirror-panel');
  await expect(panel).toBeVisible();
  await panel.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  return panel;
}

test('V9 P2d: bind through the native picker, sync saves, preserve external edits and unbind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nf-mirror-ui-'));
  const parent = join(root, '镜像工作区');
  mkdirSync(parent);
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const launch = () => electron.launch({
    args: [resolve('out/main/index.js')],
    env: { ...process.env, NOVEL_FACTORY_USER_DATA_DIR: join(root, 'profile') }
  });
  let app = await launch();
  let closed = false;
  try {
    let page = await app.firstWindow();
    await expect(page.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });
    const ids = await page.evaluate(async () => {
      const api = (globalThis as unknown as Bridge).novelFactory;
      const { book } = await api.createBook({ title: '北关长夜' });
      const bookId = book.id;
      const volume = await api.createVolume({ bookId, title: '第一卷' });
      const chapter = await api.createChapter({ bookId, volumeId: volume.id, title: '雪夜', outlineBrief: '守关' });
      await api.saveHumanEdit({ bookId, chapterId: chapter.id, contentMd: '屋外风雪渐紧。' });
      return { bookId, chapterId: chapter.id };
    });
    const save = (contentMd: string) => page.evaluate(async (input) => {
      await (globalThis as unknown as Bridge).novelFactory.saveHumanEdit(input);
    }, { ...ids, contentMd });
    await page.reload();
    let panel = await showPanel(page);
    await expect(panel).toContainText('未绑定');
    // Stub only the OS picker. The bridge, handlers, app SQLite DB and filesystem are real.
    await app.evaluate(({ dialog }, selected) => {
      let canceled = true;
      dialog.showOpenDialog = async () => {
        const result = { canceled, filePaths: canceled ? [] : [selected] };
        canceled = false;
        return result;
      };
    }, parent);
    const bind = panel.getByRole('button', { name: '选择镜像目录…' });
    await bind.click();
    await expect(bind).toBeEnabled();
    expect(readdirSync(parent)).toEqual([]);
    await bind.click();
    await expect(panel).toContainText('已同步');
    const dir = (await panel.getByTestId('local-mirror-directory').innerText()).trim();
    expect(dirname(dir)).toBe(realpathSync.native(parent));
    const file = join(dir, 'chapters', '0001-雪夜.md');
    expect(readFileSync(file, 'utf8')).toContain('屋外风雪渐紧。');
    await save('城门缓缓打开。');
    await expect.poll(() => readFileSync(file, 'utf8')).toContain('城门缓缓打开。');
    await panel.getByRole('button', { name: '立即同步' }).click();
    await expect(panel).toContainText('更新 0 个文件');
    await panel.screenshot({ path: join(SCREENSHOT_DIR, 'v9p2-mirror-synced.png') });

    // Close within the debounce window, then verify both disk contents and persisted binding.
    await save('最后的城门关上了。');
    await app.close();
    closed = true;
    const beforeExternalEdit = readFileSync(file, 'utf8');
    expect(beforeExternalEdit).toContain('最后的城门关上了。');
    app = await launch();
    closed = false;
    page = await app.firstWindow();
    panel = await showPanel(page);
    await expect(panel).toContainText('已同步');
    await expect(panel.getByTestId('local-mirror-directory')).toHaveText(dir);
    writeFileSync(file, '这是外部笔记，不允许覆盖。');
    await save('书库内独立修订。');
    await expect(panel.getByRole('alert')).toContainText('chapters/0001-雪夜.md');
    expect(readFileSync(file, 'utf8')).toBe('这是外部笔记，不允许覆盖。');
    const body = await page.evaluate(async (input) =>
      (await (globalThis as unknown as Bridge).novelFactory.getChapterDetail(input)).activeVersion?.contentMd, ids);
    expect(body).toBe('书库内独立修订。');
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await panel.screenshot({ path: join(SCREENSHOT_DIR, 'v9p2-mirror-conflict.png') });
    writeFileSync(file, beforeExternalEdit);
    await panel.getByRole('button', { name: '立即同步' }).click();
    await expect(panel).toContainText('已同步');
    expect(readFileSync(file, 'utf8')).toContain('书库内独立修订。');
    await panel.getByRole('button', { name: '解绑', exact: true }).click();
    await panel.getByRole('button', { name: '确认解绑' }).click();
    await expect(panel).toContainText('未绑定');
    await save('不再同步。');
    await app.close();
    closed = true;
    expect(readFileSync(file, 'utf8')).toContain('书库内独立修订。');
  } finally {
    if (!closed) await app.close();
    if (dirname(resolve(root)) === resolve(tmpdir())) rmSync(root, { recursive: true, force: true });
  }
});
