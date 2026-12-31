import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';
import type { NovelFactoryApi } from '@shared/types/domain';
import { SCREENSHOT_DIR, startMockOpenAiServer } from './helpers/workbenchHarness';

type Bridge = { novelFactory: NovelFactoryApi };

test('V9 P2e: preview without requests, compare drafts, adopt only the writer and cancel a pending pair', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'nf-prompt-trial-'));
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  let mode: 'both' | 'partial' | 'hold' = 'both';
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const server = await startMockOpenAiServer(async (prompt) => {
    if (mode === 'hold') await held;
    const fast = prompt.includes('番茄快节奏预设加成');
    if (mode === 'partial' && fast) return '';
    return fast
      ? '林渊猛地推开城门。\n\n“站住！”守军举起灯，照出他袖中的血迹。'
      : '林渊缓缓推开城门。\n\n门栓冰冷如铁，灯影落在雪地上。林渊早就知道守将已死。';
  });
  const app = await electron.launch({
    args: [resolve('out/main/index.js')], env: { ...process.env, NOVEL_FACTORY_USER_DATA_DIR: profile }
  });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1080, height: 700 });
    await expect(page.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });
    const ids = await page.evaluate(async (baseUrl) => {
      const api = (globalThis as unknown as Bridge).novelFactory;
      await api.saveProvider({ id: 'loopback', name: '本地测试服务', providerType: 'openai_compatible', baseUrl, apiKey: 'local-mock-only' });
      await api.saveRoute({ role: 'writer', primary: {
        providerId: 'loopback', model: 'test-writer', temperature: 0.65, maxOutputTokens: 4096,
        thinking: { enabled: true, level: 'xhigh' }, samplingOptions: { minP: 0.12 }
      } });
      await api.savePricing({ providerType: 'openai_compatible', modelPattern: 'test-writer',
        pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 4 } });
      const { book } = await api.createBook({ title: '北关长夜', targetChapterWords: 900, styleProfile: { bannedPhrases: ['冰冷如铁'] } });
      const bookId = book.id;
      const lin = await api.upsertCharacter({ bookId, name: '林渊', roleTier: 'protagonist', coreCardV2Json: '{}' });
      await api.updateCharacterSnapshotMeta({ bookId, characterId: lin.id, effectiveChapterIndex: 1,
        permanentTraits: [], asymmetricBeliefs: [{ topic: '守将已死', beliefState: 'unaware', note: '尚未进城' }] });
      const volume = await api.createVolume({ bookId, title: '第一卷' });
      await api.createChapter({ bookId, volumeId: volume.id, title: '过桥', outlineBrief: '林渊过桥。' });
      const ch = await api.createChapter({ bookId, volumeId: volume.id, title: '夜半城门', outlineBrief: '城门已锁，林渊必须闯关。' });
      await api.updateChapterOutline({ bookId, chapterId: ch.id,
        foreshadowingActionsJson: JSON.stringify([{ action: 'plant', title: '袖中血迹', note: '[必现:血迹]' }]) });
      await api.saveHumanEdit({ bookId, chapterId: ch.id, contentMd: '正式稿，不得替换。' });
      return { bookId, chapterId: ch.id };
    }, server.url);
    const inspect = () => page.evaluate(async (ref) => {
      const api = (globalThis as unknown as Bridge).novelFactory;
      const detail = await api.getChapterDetail(ref);
      const scoped = await api.listPromptTemplates({ bookId: ref.bookId });
      const global = await api.listPromptTemplates();
      return {
        bookOverrides: scoped.filter((r) => r.hasBookOverride).map((r) => [r.promptKey, r.active.presetId]),
        globalCount: global.filter((r) => r.hasGlobalOverride).length,
        versionCount: detail.versions.length, prose: detail.activeVersion?.contentMd
      };
    }, ids);
    await page.reload();
    await page.getByTestId('nav-factory').click();
    const draft = page.getByTestId('prompt-system-textarea');
    await expect(draft).not.toHaveValue('');
    await draft.fill(`${await draft.inputValue()}\n仅试跑，不保存。`);
    const panel = page.getByTestId('prompt-trial-panel');
    const start = panel.getByRole('button', { name: '确认并试跑两次' });
    const quote = async () => {
      await panel.getByLabel('试跑章节').selectOption(ids.chapterId);
      await panel.getByLabel('模板 A').selectOption('draft');
      await panel.getByLabel('模板 B').selectOption('fanqie_fast');
      await panel.getByRole('button', { name: '预览与估价' }).click();
      await expect(start).toBeVisible();
    };
    const before = await inspect();
    await page.getByTestId('open-prompt-trial').click();
    await quote();
    await expect(panel).toContainText('当前正文 v1');
    await expect(panel).toContainText('思考 xhigh');
    await expect(panel).toContainText('两次合计参考 $');
    expect(server.receivedBodies).toHaveLength(0);
    await start.click();
    await expect(page.getByTestId('trial-result-a')).toContainText('冰冷如铁 × 1');
    await expect(page.getByTestId('trial-result-b')).toContainText('猛地推开');
    await expect(page.getByTestId('trial-result-a')).toContainText('缺少原词：血迹');
    await expect(page.getByTestId('trial-result-b')).toContainText('原词齐全：血迹');
    const leads = page.getByTestId('trial-result-a').getByTestId('continuity-leads');
    await leads.locator('summary').click();
    await expect(leads).toContainText('林渊此前不知「守将已死」');
    await expect(leads).toContainText('林渊早就知道守将已死。');
    await expect(page.getByTestId('trial-result-b').getByTestId('continuity-leads')).toHaveCount(0);
    expect(server.receivedBodies).toHaveLength(2);
    for (const body of server.receivedBodies) {
      expect(body).toMatchObject({ model: 'test-writer', temperature: 0.65, reasoning_effort: 'xhigh', min_p: 0.12, max_tokens: 4096 });
    }
    for (const prompt of server.receivedPrompts) expect(prompt).toContain('林渊必须闯关');
    expect(server.receivedPrompts.some((p) => p.includes('仅试跑，不保存'))).toBe(true);
    expect(await inspect()).toEqual(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await panel.screenshot({ path: join(SCREENSHOT_DIR, 'v9p2-prompt-trial.png') });
    await panel.getByRole('button', { name: '正文差异' }).click();
    await expect(panel.getByTestId('diff-inline-add').first()).toBeVisible();
    await panel.getByRole('button', { name: '并排阅读' }).click();
    await panel.getByRole('button', { name: '采纳 B 为本书模板' }).click();
    await expect(draft).toHaveValue(/番茄快节奏预设加成/);
    const saved = { ...before, bookOverrides: [['prose_scene_writer', 'fanqie_fast']] };
    expect(await inspect()).toEqual(saved);

    mode = 'partial';
    await page.getByTestId('open-prompt-trial').click();
    await panel.getByLabel('模板 A').selectOption('qidian_heavy');
    await panel.getByLabel('模板 B').selectOption('active');
    await panel.getByRole('button', { name: '预览与估价' }).click();
    await start.click();
    await expect(page.getByTestId('trial-result-a')).toContainText('缓缓推开');
    await expect(page.getByTestId('trial-result-b')).toContainText('未返回正文');
    await expect(panel.getByRole('button', { name: '正文差异' })).toHaveCount(0);
    await panel.getByRole('button', { name: '重新选择' }).click();
    mode = 'hold';
    await panel.getByRole('button', { name: '预览与估价' }).click();
    await start.click();
    await expect.poll(() => server.receivedBodies.length).toBe(6);
    await panel.getByRole('button', { name: '取消试跑' }).click();
    await expect(panel.getByRole('alert')).toContainText('取消');
    release();
    expect(await inspect()).toEqual(saved);
  } finally {
    release();
    await app.close();
    await server.close();
    if (dirname(resolve(profile)) === resolve(tmpdir())) rmSync(profile, { recursive: true, force: true });
  }
});
