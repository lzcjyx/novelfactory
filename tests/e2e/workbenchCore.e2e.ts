import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';
import {
  SCREENSHOT_DIR,
  buildTestV2Png,
  listZipEntriesWithData,
  startMockOpenAiServer
} from './helpers/workbenchHarness';

test('Phase 4 Electron Workbench E2E: full contextBridge round-trip from setup to export', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-userdata-'));
  const cardPngPath = join(tempUserData, 'shenjin-v2.png');
  writeFileSync(cardPngPath, buildTestV2Png());

  const mockServer = await startMockOpenAiServer();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const app = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NOVEL_FACTORY_USER_DATA_DIR: tempUserData
    }
  });

  try {
    const window = await app.firstWindow();
    window.on('pageerror', (err) => pageErrors.push(err.message));
    window.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });

    await window.waitForLoadState('domcontentloaded');

    // Verify Electron security baseline & contextBridge injection
    const securityCheck = await window.evaluate(() => {
      const g = globalThis as unknown as {
        novelFactory?: unknown;
        require?: unknown;
        process?: unknown;
      };
      return {
        hasBridge: typeof g.novelFactory === 'object' && g.novelFactory !== null,
        hasRequire: typeof g.require !== 'undefined',
        hasProcess: typeof g.process !== 'undefined'
      };
    });
    expect(securityCheck.hasBridge).toBe(true);
    expect(securityCheck.hasRequire).toBe(false);
    expect(securityCheck.hasProcess).toBe(false);

    // Wait for IPC health ping and verify real package.json app version (not Electron runtime version)
    await expect(window.getByTestId('bottom-status-capsule')).toContainText('已连接');
    await expect(window.getByText('v0.6.0')).toBeVisible();

    // 1. Create a new book via UI modal (verify 5500-word default + custom save directory preview)
    const customBooksDir = join(tempUserData, 'custom-books');
    await window.getByTestId('empty-create-book-btn').click();
    await window.getByTestId('new-book-title').fill('烬火问天录');
    await window.getByTestId('new-book-save-dir-input').fill(customBooksDir);
    await expect(window.getByTestId('new-book-path-preview')).toContainText('custom-books');
    await expect(window.getByTestId('new-book-path-preview')).toContainText('novel.sqlite');
    await expect(window.getByTestId('new-book-target-chapter-words')).toHaveValue('5500');
    await window.getByTestId('new-book-target-chapter-words').fill('500');
    await window.waitForTimeout(300);
    // Regression guard: ensure BookManagerModal grid columns never clip on long Windows paths
    const modalLayout = await window.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"] > div');
      const browseBtn = document.querySelector('[data-testid="browse-new-book-dir-btn"]');
      const leftPane = dialog?.firstElementChild;
      if (!dialog || !browseBtn || !leftPane) return null;
      const d = dialog.getBoundingClientRect();
      const b = browseBtn.getBoundingClientRect();
      const l = leftPane.getBoundingClientRect();
      return {
        dialogRight: d.right,
        browseRight: b.right,
        leftWidth: l.width
      };
    });
    expect(modalLayout).not.toBeNull();
    expect(modalLayout!.leftWidth).toBeGreaterThanOrEqual(260);
    expect(modalLayout!.browseRight).toBeLessThanOrEqual(modalLayout!.dialogRight);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'book-manager-modal.png') });
    await window.getByTestId('create-book-submit').click();
    await expect(window.getByTestId('open-book-manager-btn')).toContainText('烬火问天录');
    await expect(window.getByTestId('sidebar-reveal-book-btn')).toBeVisible();

    // 2. Verify storage section paths, then configure Mock OpenAI-compatible provider & embedding_binding Mode A/B toggle IPC
    await window.getByTestId('nav-factory').click();
    await expect(window.getByTestId('factory-storage-section')).toBeVisible();
    await expect(window.getByTestId('storage-default-dir')).toContainText('books');
    await expect(window.getByTestId('storage-active-book-path')).toContainText('custom-books');
    await expect(window.getByTestId('storage-active-book-path')).toContainText('novel.sqlite');
    await expect(window.getByTestId('storage-global-db-path')).toContainText('global.sqlite');
    await expect(window.getByTestId('change-default-dir-btn')).toBeVisible();
    await expect(window.getByTestId('reveal-default-dir-btn')).toBeVisible();
    await expect(window.getByTestId('reveal-active-book-btn')).toBeVisible();
    await expect(window.getByTestId('reveal-global-db-btn')).toBeVisible();
    await window.getByTestId('provider-id-input').fill('mock-ds');
    await window.getByTestId('provider-name-input').fill('Mock DeepSeek');
    await window.getByTestId('provider-type-select').selectOption('openai_compatible');
    await window.getByTestId('provider-baseurl-input').fill(mockServer.url);
    await window.getByTestId('provider-apikey-input').fill('sk-mock-e2e-secret-123456');
    await window.getByTestId('save-provider-btn').click();
    await expect(window.getByTestId('provider-card-mock-ds')).toContainText('Mock DeepSeek');

    // Verify Mode A -> disable provider (auto Mode B fallback!) -> re-enable -> clear Mode B
    await window.getByTestId('embedding-provider-select').selectOption('mock-ds');
    await window.getByTestId('embedding-model-input').fill('text-embedding-3-small');
    await window.getByTestId('save-embedding-btn').click();
    await expect(window.getByTestId('embedding-mode-badge')).toContainText('Mode A');

    await window.getByTestId('edit-provider-mock-ds').click();
    await window.getByTestId('provider-timeout-input').fill('45000');
    await window.getByTestId('provider-enabled-checkbox').uncheck();
    await window.getByTestId('save-provider-btn').click();
    await expect(window.getByTestId('provider-card-mock-ds')).toContainText('已禁用');
    await expect(window.getByTestId('provider-card-mock-ds')).toContainText('45s');
    await expect(window.getByTestId('embedding-mode-badge')).toContainText('Mode B');

    await window.getByTestId('edit-provider-mock-ds').click();
    await window.getByTestId('provider-enabled-checkbox').check();
    await window.getByTestId('save-provider-btn').click();
    await expect(window.getByTestId('embedding-mode-badge')).toContainText('Mode A');

    await window.getByTestId('clear-embedding-btn').click();
    await expect(window.getByTestId('embedding-mode-badge')).toContainText('Mode B');

    // Fetch models from mock /v1/models, verify dropdown selection, manual toggles, fetch-all, fallback, failed refetch, and cache invalidation
    await window.getByTestId('fetch-models-mock-ds').click();
    await expect(window.getByTestId('provider-models-count-mock-ds')).toContainText('已获取 4 个模型');
    await expect(window.getByTestId('route-primary-model-select-writer')).toBeVisible();
    await window.getByTestId('route-primary-model-select-writer').selectOption('gpt-6.1-sol');
    await expect(window.getByTestId('route-primary-model-select-writer')).toHaveValue('gpt-6.1-sol');
    await window.getByTestId('toggle-primary-manual-writer').click();
    await expect(window.getByTestId('route-primary-model-input-writer')).toHaveValue('gpt-6.1-sol');

    await expect(window.getByTestId('embedding-model-select')).toBeVisible();
    const recommendedLabels = await window
      .getByTestId('embedding-model-select')
      .locator('optgroup[label="推荐 Embedding 模型"] option')
      .allTextContents();
    expect(recommendedLabels).toEqual(['text-embedding-3-small']);
    await window.getByTestId('toggle-embedding-model-manual').click();
    await expect(window.getByTestId('embedding-model-input')).toBeVisible();

    // Fetch all resets manual mode for succeeded providers (both writer and embedding)
    await window.getByTestId('fetch-all-models-btn').click();
    await expect(window.getByTestId('route-primary-model-select-writer')).toHaveValue('gpt-6.1-sol');
    await expect(window.getByTestId('embedding-model-select')).toBeVisible();

    // Fallback model fetch/select/manual toggle and clearing fallback resets model
    await window.getByTestId('route-fallback-provider-writer').selectOption('mock-ds');
    await window.getByTestId('fetch-fallback-models-writer').click();
    await expect(window.getByTestId('route-fallback-model-select-writer')).toBeVisible();
    await window.getByTestId('route-fallback-model-select-writer').selectOption('deepseek-flash');
    await expect(window.getByTestId('route-fallback-model-select-writer')).toHaveValue('deepseek-flash');
    await window.getByTestId('toggle-fallback-manual-writer').click();
    await expect(window.getByTestId('route-fallback-model-input-writer')).toHaveValue('deepseek-flash');
    await window.getByTestId('route-fallback-provider-writer').selectOption('');
    await expect(window.getByTestId('route-fallback-model-input-writer')).toHaveValue('');

    // Failed refetch marks cached count clearly instead of claiming fresh success
    mockServer.setModelsStatus(500);
    await window.getByTestId('fetch-embedding-models-btn').click();
    await expect(window.getByTestId('provider-models-count-mock-ds')).toContainText('已缓存 4 个模型（刷新失败）');
    mockServer.setModelsStatus(200);

    // Editing and saving a provider invalidates cached models
    await window.getByTestId('edit-provider-mock-ds').click();
    await window.getByTestId('save-provider-btn').click();
    await expect(window.getByTestId('provider-models-count-mock-ds')).toHaveCount(0);
    await expect(window.getByTestId('route-primary-model-input-writer')).toHaveValue('gpt-6.1-sol');

    // Stale in-flight response ignored when provider is edited/saved mid-request
    mockServer.setModelsDelayMs(450);
    mockServer.setModelsPayload([{ id: 'stale-ghost-model', object: 'model', owned_by: 'old' }]);
    await window.getByTestId('fetch-models-mock-ds').click();
    await window.getByTestId('edit-provider-mock-ds').click();
    await window.getByTestId('save-provider-btn').click();
    await window.waitForTimeout(600);
    await expect(window.getByTestId('provider-models-count-mock-ds')).toHaveCount(0);
    await expect(window.getByTestId('route-primary-model-select-writer')).toHaveCount(0);
    mockServer.setModelsDelayMs(0);
    mockServer.setModelsPayload([
      { id: 'gpt-6.1-sol', object: 'model', owned_by: 'openai' },
      { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' },
      { id: 'text-embedding-3-small', object: 'model', owned_by: 'openai' },
      { id: 'BAAI/bge-reranker-v2-m3', object: 'model', owned_by: 'baai' }
    ]);

    // Re-fetch so dropdown is ready and capture compact layout screenshot at 1080x800
    await window.getByTestId('fetch-models-mock-ds').click();
    await expect(window.getByTestId('provider-models-count-mock-ds')).toContainText('已获取 4 个模型');
    await window.setViewportSize({ width: 1080, height: 800 });
    await window.getByTestId('route-primary-model-select-writer').scrollIntoViewIfNeeded();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'factory-routing-1080.png') });
    await window.getByTestId('factory-storage-section').scrollIntoViewIfNeeded();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'factory-storage-1080.png') });
    await window.setViewportSize({ width: 1360, height: 860 });

    // Wire all 5 agent routes via real FactoryView UI buttons and test writer connectivity
    for (const role of ['architect', 'planner', 'writer', 'critic', 'extractor'] as const) {
      await window.getByTestId(`save-route-${role}`).click();
    }
    const bodiesBeforeTest = mockServer.receivedBodies.length;
    await window.getByTestId('test-route-writer').click();
    await expect(window.getByTestId('test-route-result-writer')).toContainText('OK');
    const testBody = mockServer.receivedBodies[bodiesBeforeTest];
    expect(testBody?.reasoning_effort).toBe('none');
    expect(testBody && 'thinking' in testBody).toBe(false);

    // Exercise runtime cooldown controls (empty edit, decimal rejection, unsaved preservation, persistence, 1080px screenshot)
    const cooldownInput = window.getByTestId('runtime-session-limit-cooldown-input');
    const stageDelayInput = window.getByTestId('runtime-inter-stage-delay-input');
    await expect(cooldownInput).toHaveValue('5000');
    await expect(stageDelayInput).toHaveValue('0');
    await cooldownInput.fill('');
    await expect(cooldownInput).toHaveValue('');
    await cooldownInput.fill('1234.5');
    await window.getByTestId('save-runtime-settings-btn').click();
    await expect(window.locator('body')).toContainText('0–120000 ms 的整数');
    await cooldownInput.fill('6000');
    await stageDelayInput.fill('200');
    // Unrelated route save triggering refreshAiConfig() must not clobber unsaved cooldown draft
    await window.getByTestId('save-route-writer').click();
    await expect(cooldownInput).toHaveValue('6000');
    await expect(stageDelayInput).toHaveValue('200');
    await window.getByTestId('save-runtime-settings-btn').click();
    await expect(window.locator('body')).toContainText('已保存冷却策略：429 会话冷却 6000ms · 阶段间隔 200ms');
    const persistedRuntime = await window.evaluate(() =>
      (
        window as unknown as {
          novelFactory: {
            getRuntimeSettings: () => Promise<{
              sessionLimitCooldownMs: number;
              interStageDelayMs: number;
              betaReader?: {
                enabled: boolean;
                platformTaste: string;
                blockingThreshold: number | null;
                role: string;
              };
            }>;
          };
        }
      ).novelFactory.getRuntimeSettings()
    );
    expect(persistedRuntime).toEqual({
      sessionLimitCooldownMs: 6000,
      interStageDelayMs: 200,
      betaReader: {
        enabled: false,
        platformTaste: 'standard',
        blockingThreshold: null,
        role: 'extractor'
      }
    });
    await window.setViewportSize({ width: 1080, height: 800 });
    await window.getByTestId('save-runtime-settings-btn').scrollIntoViewIfNeeded();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'factory-cooldown-1080.png') });
    await window.setViewportSize({ width: 1360, height: 860 });
    await stageDelayInput.fill('0');
    await window.getByTestId('save-runtime-settings-btn').click();
    await expect(window.locator('body')).toContainText('阶段间隔 0ms');

    // Exercise P0 route presets & per-role maxOutputTokens validation + persistence
    await window.getByTestId('route-preset-long_balanced').click();
    await expect(window.getByTestId('route-thinking-writer')).toHaveValue('medium');
    await expect(window.getByTestId('route-primary-max-tokens-writer')).toHaveValue('16384');
    await expect(window.getByTestId('route-thinking-critic')).toHaveValue('high');
    await expect(window.getByTestId('route-primary-max-tokens-critic')).toHaveValue('16384');

    // Reject decimal maxOutputTokens before persisting
    await window.getByTestId('route-primary-max-tokens-writer').fill('123.5');
    await window.getByTestId('save-route-writer').click();
    await expect(window.locator('body')).toContainText('1–1000000 的整数');

    // Saving writer alone must NOT clobber unsaved preset draft on critic
    await window.getByTestId('route-primary-max-tokens-writer').fill('16384');
    await window.getByTestId('save-route-writer').click();
    await expect(window.locator('body')).toContainText('已保存 writer 模型路由');
    await expect(window.getByTestId('route-thinking-critic')).toHaveValue('high');
    await expect(window.getByTestId('route-primary-max-tokens-critic')).toHaveValue('16384');

    // Save all 5 routes & verify persistence, preset highlight across navigation, HTML5 validity, and fallback maxOutputTokens at 1360px
    await window.getByTestId('save-all-routes-btn').click();
    await expect(window.locator('body')).toContainText('已保存全部 5 个角色模型路由');
    const isStepValid = await window
      .getByTestId('route-primary-max-tokens-writer')
      .evaluate((el) => (el as HTMLInputElement).checkValidity());
    expect(isStepValid).toBe(true);

    // Derived active preset highlight survives switching views and coming back
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('nav-factory').click();
    await expect(window.getByTestId('route-preset-long_balanced')).toHaveClass(/nf-btn-primary/);

    // Configure fallback provider + fallback maxOutputTokens on writer and verify persistence + 1360px layout
    const mockProviderValue = await window
      .getByTestId('route-primary-provider-writer')
      .inputValue();
    await window.getByTestId('route-fallback-provider-writer').selectOption(mockProviderValue);
    await window.getByTestId('route-fallback-model-select-writer').selectOption('deepseek-flash');
    await window.getByTestId('route-fallback-max-tokens-writer').fill('8192');
    await window.getByTestId('save-route-writer').click();
    await expect(window.locator('body')).toContainText('已保存 writer 模型路由');

    const persistedRoutes = await window.evaluate(() =>
      (
        window as unknown as {
          novelFactory: {
            listRoutes: () => Promise<
              Array<{
                role: string;
                primary: { maxOutputTokens?: number; thinking?: { level?: string } };
                fallback?: { maxOutputTokens?: number };
              }>
            >;
          };
        }
      ).novelFactory.listRoutes()
    );
    const writerRoute = persistedRoutes.find((r) => r.role === 'writer');
    const criticRoute = persistedRoutes.find((r) => r.role === 'critic');
    expect(writerRoute?.primary.maxOutputTokens).toBe(16384);
    expect(writerRoute?.primary.thinking?.level).toBe('medium');
    expect(writerRoute?.fallback?.maxOutputTokens).toBe(8192);
    expect(criticRoute?.primary.maxOutputTokens).toBe(16384);
    expect(criticRoute?.primary.thinking?.level).toBe('high');

    await window.setViewportSize({ width: 1360, height: 860 });
    await window.getByTestId('route-fallback-max-tokens-writer').scrollIntoViewIfNeeded();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'factory-routing-p0-fallback-1360.png') });

    // Restore writer fallback back to none so subsequent steps use primary routing cleanly
    await window.getByTestId('route-fallback-provider-writer').selectOption('');
    await window.getByTestId('save-route-writer').click();
    await expect(window.locator('body')).toContainText('已保存 writer 模型路由');

    // Clearing maxOutputTokens persists as undefined (model default)
    await window.getByTestId('route-primary-max-tokens-extractor').fill('');
    await window.getByTestId('save-route-extractor').click();
    await expect(window.locator('body')).toContainText('已保存 extractor 模型路由');
    const routesAfterClear = await window.evaluate(() =>
      (
        window as unknown as {
          novelFactory: {
            listRoutes: () => Promise<Array<{ role: string; primary: { maxOutputTokens?: number } }>>;
          };
        }
      ).novelFactory.listRoutes()
    );
    expect(routesAfterClear.find((r) => r.role === 'extractor')?.primary.maxOutputTokens).toBeUndefined();

    await window.setViewportSize({ width: 1080, height: 800 });
    await window.getByTestId('route-preset-long_balanced').scrollIntoViewIfNeeded();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'factory-routing-p0-1080.png') });
    await window.setViewportSize({ width: 1360, height: 860 });

    // 3. Import SillyTavern V2 PNG character card in Codex + add second character for relationship graph
    await window.getByTestId('nav-codex').click();
    await window.getByTestId('chara-card-file-input').setInputFiles(cardPngPath);
    await expect(window.getByTestId('codex-char-沈烬')).toBeVisible();

    await window.getByRole('button', { name: '新建空白角色卡' }).click();
    await window.getByPlaceholder('例如：沈烬').fill('陆衡');
    await window.getByRole('button', { name: '保存静态角色卡' }).click();
    await expect(window.getByTestId('codex-char-陆衡')).toBeVisible();

    // Test Lorebook 2-layer simulator box
    await window.getByTestId('codex-tab-lore').click();
    await window.getByTestId('lore-sim-input').fill('沈烬抬起青铜秤');
    await window.getByTestId('lore-sim-btn').click();
    await expect(window.getByTestId('lore-sim-result')).toContainText('沈烬');
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'codex-lore.png') });

    // 4. Fill World Rules & Master Outline, create Volume 1 + 2 chapters, then approve both gates in Architect
    await window.getByTestId('nav-architect').click();
    await window.getByTestId('new-volume-title').fill('烬火初燃');
    await window.getByTestId('new-volume-goal').fill('离开黑铁矿区');
    await window.getByTestId('create-volume-btn').click();
    await expect(window.getByRole('heading', { name: '第1卷《烬火初燃》' })).toBeVisible();

    await window.getByRole('button', { name: '编辑原始 JSON' }).click();
    await window.getByTestId('world-rules-json-input').fill(
      JSON.stringify(
        {
          era_and_geography: '灰烬纪元，北境黑铁矿区与执秤司分舵并存。',
          power_or_tech_system: [
            {
              tier_order: 1,
              name: '启秤境',
              capability_boundary: '可借青铜秤感知因果重量，每次折寿三日',
              scarce_resource: '烬晶'
            }
          ],
          factions: [
            { name: '执秤司', alignment: '守序冷酷', core_interest: '掌控寿数契约', keys: ['执秤司'] }
          ],
          hard_taboos: ['不可无代价逆转生死']
        },
        null,
        2
      )
    );
    await window.getByTestId('master-outline-json-input').fill(
      JSON.stringify(
        {
          logline: '黑铁矿区验秤少年沈烬以残破青铜秤交易因果，撕开执秤司千年骗局。',
          central_conflict: '凡人寿数被宗门垄断与因果秤觉醒的反噬代价。',
          volumes: [
            {
              volume_index: 1,
              title: '烬火初燃',
              estimated_chapters: 2,
              arc_goal: '离开黑铁矿区',
              protagonist_growth: '从求生矿奴到觉察因果规律',
              key_foreshadowing_to_plant: ['青铜秤背铭文'],
              transition_hook: '雾夜栈道现执秤司暗号'
            }
          ]
        },
        null,
        2
      )
    );
    await window.getByTestId('approve-master-outline-btn').click();
    await expect(window.getByText('总纲已批准锁定').first()).toBeVisible();

    await window.getByTestId('new-chapter-title').fill('残秤醒来');
    await window.getByTestId('new-chapter-brief').fill('沈烬在矿坑深处拾得青铜秤并察觉异象。');
    await window.getByTestId('create-chapter-btn').click();

    await window.getByTestId('new-chapter-title').fill('雾中栈道');
    await window.getByTestId('new-chapter-brief').fill('沈烬持青铜秤雾夜甩开执秤司外探。');
    await window.getByTestId('create-chapter-btn').click();

    // Regression check: creating a chapter must NOT clobber unsaved edits in raw JSON editor
    const unsavedMarker = '{"unsaved_draft":true}';
    await window.getByTestId('world-rules-json-input').fill(unsavedMarker);
    await window.getByTestId('new-chapter-title').fill('临时占位');
    await window.getByTestId('new-chapter-brief').fill('暂留过渡章细纲，用于验证未保存草稿不会丢失。');
    await window.getByTestId('create-chapter-btn').click();
    await expect(window.getByTestId('world-rules-json-input')).toHaveValue(unsavedMarker);
    // Restore valid world rules JSON before approving
    await window.getByTestId('world-rules-json-input').fill(
      JSON.stringify(
        {
          era_and_geography: '灰烬纪元，北境黑铁矿区与执秤司分舵并存。',
          power_or_tech_system: [
            {
              tier_order: 1,
              name: '启秤境',
              capability_boundary: '可借青铜秤感知因果重量，每次折寿三日',
              scarce_resource: '烬晶'
            }
          ],
          factions: [
            { name: '执秤司', alignment: '守序冷酷', core_interest: '掌控寿数契约', keys: ['执秤司'] }
          ],
          hard_taboos: ['不可无代价逆转生死']
        },
        null,
        2
      )
    );
    await window.getByTestId('approve-master-outline-btn').click();
    await expect(window.getByText('总纲已批准锁定').first()).toBeVisible();

    await window.getByTestId('approve-volume-btn').click();
    await expect(window.getByTestId('approve-volume-btn')).toContainText('已锁定批准');
    await window.getByRole('button', { name: '切换可视化卡片' }).click();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'architect.png') });

    // 5. Run 2-chapter streaming batch pipeline (ch1-ch2) in Factory
    await window.getByTestId('nav-factory').click();
    await window.locator('label:has-text("结束章") + input').fill('2');
    await window.getByTestId('start-batch-pipeline-btn').click();
    await expect(window.getByTestId('bottom-status-capsule')).toContainText('本轮批跑完成', {
      timeout: 30_000
    });
    await expect(window.getByText('可折叠思考链日志')).toBeVisible();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'factory.png') });

    // 6. Inspect generated prose + Context X-Ray manifest + Critic report in Studio
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('studio-chapter-item-1').click();
    await window.getByTestId('toggle-editor-mode-btn').click();
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue(/青铜秤刚入手/);

    await expect(window.getByTestId('context-manifest-panel')).toContainText('Mode B FTS5 降级');
    await expect(window.getByTestId('context-manifest-panel')).toContainText('沈烬');
    await window.waitForTimeout(300);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'studio-dark.png') });

    // Exercise partialRewrite popover (with code-fence stripping!) & Context X-Ray preservation
    await window.getByTestId('studio-prose-textarea').evaluate((el) => {
      const textarea = el as HTMLTextAreaElement;
      const needle = '他右腕的旧疤骤然灼热，仿佛有什么无形的账目正在悄悄翻页。';
      const idx = textarea.value.indexOf(needle);
      if (idx < 0) throw new Error('Expected prose snippet not found');
      textarea.focus();
      textarea.setSelectionRange(idx, idx + needle.length);
      textarea.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await expect(window.getByTestId('selection-floating-toolbar')).toBeVisible();
    await window.getByTestId('selection-action-rewrite').click();
    await expect(window.getByTestId('partial-rewrite-popover')).toBeVisible();
    await window.getByTestId('partial-rewrite-generate-btn').click();
    await expect(window.getByTestId('partial-rewrite-popover')).toContainText('烙铁般滚烫');
    await expect(window.getByTestId('partial-rewrite-popover')).not.toContainText('```');
    await window.getByTestId('partial-rewrite-apply-btn').click();
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue(/烙铁般滚烫/);
    await expect(window.getByTestId('context-manifest-panel')).toContainText('Mode B FTS5 降级');
    await expect(window.getByText(/模型：mock-ds\//)).toBeVisible();

    // Exercise DiffViewer between v1 and v2
    await window.getByTestId('toggle-diff-btn').click();
    await expect(window.getByText('+1')).toBeVisible();
    await window.getByTestId('toggle-diff-btn').click();

    // Toggle light theme (宣纸护眼) and wait for CSS transitions to settle before screenshot
    await window.getByTestId('theme-toggle-btn').click();
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'light');
    await window.waitForTimeout(300);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'studio-light.png') });

    // Switch back to v1 to verify critic report panel & version switcher
    const v1Value = await window
      .getByTestId('version-switcher-select')
      .locator('option')
      .evaluateAll((opts) => {
        const match = (opts as HTMLOptionElement[]).find((o) => o.text.startsWith('v1 ·'));
        return match?.value ?? '';
      });
    expect(v1Value).not.toBe('');
    await window.getByTestId('version-switcher-select').selectOption(v1Value);
    await window.getByTestId('inspector-tab-critic').click();
    await expect(window.getByTestId('critic-report-panel')).toContainText('91');

    // 7. Codex interactive sub-panels: Character Timeline Slider, Export PNG at slider=0 & slider=1, Ledger & Relationship Graph
    const downloadDir = join(tempUserData, 'downloads');
    mkdirSync(downloadDir, { recursive: true });
    await app.evaluate(
      ({ session }, args: { targetDir: string; separator: string }) => {
        const saved: string[] = [];
        (globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads = saved;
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

    await window.getByTestId('nav-codex').click();
    await window.getByTestId('codex-tab-cards').click();
    await window.getByTestId('codex-char-沈烬').click();
    await window.getByTestId('char-timeline-tab').click();
    await expect(window.getByTestId('char-snapshot-slider')).toBeVisible();
    await window.getByTestId('char-snapshot-slider').fill('1');
    await expect(window.getByText('启秤境初期')).toBeVisible();
    await expect(window.getByText('猜忌')).toBeVisible();

    // Verify exporting PNG at slider=0 does NOT fail Zod validation, and slider=1 includes chapter 1 snapshot
    await window.getByTestId('char-snapshot-slider').fill('0');
    await window.getByTestId('export-char-png-btn').click();
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.png')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    await window.getByTestId('char-snapshot-slider').fill('1');
    await window.getByTestId('export-char-json-btn').click();
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.json')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const jsonFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter((f) =>
        f.endsWith('.json')
      )
    );
    const exportedCardText = readFileSync(jsonFiles[0]!, 'utf8');
    expect(exportedCardText).toContain('启秤境初期');

    // Foreshadowing ledger status toggle + overdue board check
    await window.getByTestId('codex-tab-ledger').click();
    await expect(window.getByText('青铜秤背铭文')).toBeVisible();

    // Relationship graph SVG check
    await window.getByTestId('codex-tab-graph').click();
    await expect(window.getByTestId('relationship-graph-svg')).toBeVisible();
    await expect(window.getByTestId('relationship-graph-svg')).toContainText('猜忌');
    await window.waitForTimeout(260);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'codex-graph.png') });

    // 7b. Verify auto-extracted draft character card + pending lore review queue + rolling replanning
    await expect(window.getByTestId('nav-badge-codex')).toHaveText('3');
    await window.getByTestId('codex-tab-cards').click();
    await window.getByTestId('codex-char-守灯老周').click();
    await expect(window.getByTestId('draft-char-banner')).toBeVisible();
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'codex-draft-char.png') });
    await window.getByTestId('promote-draft-char-btn').click();
    await expect(window.getByTestId('draft-char-banner')).toHaveCount(0);
    await expect(window.getByTestId('nav-badge-codex')).toHaveText('2');

    await window.getByTestId('codex-tab-lore').click();
    await expect(window.getByTestId('lore-review-queue')).toContainText('灰烬地契');
    await expect(window.getByTestId('lore-review-queue')).toContainText('临时碎石');
    await window.waitForTimeout(260);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'codex-lore-review.png') });
    await window.getByTestId('approve-lore-candidate-灰烬地契').click();
    await expect(window.getByText('已批准词条「灰烬地契」并入库正式世界书')).toBeVisible();
    await window.getByTestId('reject-lore-candidate-临时碎石').click();
    await expect(window.getByText('已驳回候选词条「临时碎石」')).toBeVisible();
    await expect(window.getByTestId('nav-badge-codex')).toHaveCount(0);
    await expect(window.getByRole('button', { name: /灰烬地契/ })).toBeVisible();

    await window.getByTestId('nav-architect').click();
    await window.getByTestId('replan-instruction-input').fill('衔接守灯老周与灰烬地契');
    await window.getByTestId('generate-replan-btn').click();
    await expect(window.getByTestId('apply-replan-ch-3')).toBeVisible({ timeout: 15_000 });
    await expect(window.getByTestId('nav-badge-architect')).toHaveText('1');
    await expect(window.getByTestId('rolling-replan-panel')).toContainText('修订第 3 章');
    await expect(window.getByTestId('rolling-replan-panel')).not.toContainText('3–3');
    await expect(window.getByTestId('rolling-replan-panel')).toContainText('灰灯暗度');
    await window.getByTestId('rolling-replan-panel').scrollIntoViewIfNeeded();
    // Verify multi-line diff scrolls inside its bounded container instead of clipping
    const diffScrollable = await window
      .getByTestId('rolling-replan-panel')
      .locator('.pane-scroll')
      .first()
      .evaluate((el) => el.scrollHeight > el.clientHeight);
    expect(diffScrollable).toBe(true);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'architect-replan.png') });
    // Also check dark theme + 1080x700 viewport layout
    await window.getByTestId('theme-toggle-btn').click();
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'dark');
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.waitForTimeout(200);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'architect-replan-dark-1080.png') });
    await window.setViewportSize({ width: 1360, height: 860 });
    await window.getByTestId('theme-toggle-btn').click();
    await expect(window.locator('html')).toHaveAttribute('data-theme', 'light');
    await window.waitForTimeout(150);
    await window.getByTestId('apply-replan-ch-3').click();
    await expect(window.getByText('已采纳并更新 1 章后续细纲')).toBeVisible();
    await expect(window.getByTestId('nav-badge-architect')).toHaveCount(0);
    await expect(window.getByText('灰灯暗度').first()).toBeVisible();

    // 8. Export Markdown, TXT, EPUB 3 (cover + volume-nested TOC), and Split-Volume EPUB ZIP
    await window.getByTestId('sidebar-export-btn').click();
    await window.getByTestId('export-author-input').fill('墨炉作者');
    await window.getByTestId('export-format-md').click();
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toContainText('2 章');

    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.md')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const mdFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter((f) =>
        f.endsWith('.md')
      )
    );
    const mdContent = readFileSync(mdFiles[0]!, 'utf8');
    expect(mdContent).toContain('# 烬火问天录');
    expect(mdContent).toContain('- 作者：墨炉作者');
    expect(mdContent).toContain('青铜秤刚入手');
    expect(mdContent).toContain('执秤司外探');

    // TXT export
    await window.getByTestId('export-format-txt').click();
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toContainText('.txt');
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.txt')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const txtFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter((f) =>
        f.endsWith('.txt')
      )
    );
    expect(readFileSync(txtFiles[0]!, 'utf8')).toContain('《烬火问天录》');

    // EPUB 3 export (verify cover.png + toc.ncx + nested nav.xhtml + custom author)
    await window.getByTestId('export-format-epub').click();
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toContainText('.epub');

    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.epub')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const epubFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter((f) =>
        f.endsWith('.epub')
      )
    );
    const epubBytes = readFileSync(epubFiles[0]!);
    expect(epubBytes.readUInt32LE(0)).toBe(0x04034b50);
    const epubEntries = listZipEntriesWithData(epubBytes);
    expect(epubEntries[0]?.name).toBe('mimetype');
    expect(epubEntries.some((e) => e.name === 'OEBPS/cover.png')).toBe(true);
    expect(epubEntries.some((e) => e.name === 'OEBPS/toc.ncx')).toBe(true);
    const epubOpf = epubEntries.find((e) => e.name === 'OEBPS/content.opf')!.data.toString('utf8');
    expect(epubOpf).toContain('<dc:creator>墨炉作者</dc:creator>');
    const epubNav = epubEntries.find((e) => e.name === 'OEBPS/nav.xhtml')!.data.toString('utf8');
    expect(epubNav).toContain('vol_0001.xhtml');
    expect(epubNav).toContain('第1卷 烬火初燃');

    // Split-volume ZIP export
    await window.getByTestId('export-split-volume-checkbox').check();
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByTestId('export-result-summary')).toContainText('.zip');
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.zip')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(1);
    const zipFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter((f) =>
        f.endsWith('.zip')
      )
    );
    const splitEntries = listZipEntriesWithData(readFileSync(zipFiles[0]!));
    expect(splitEntries.some((e) => e.name === '00-导出清单.txt')).toBe(true);
    expect(splitEntries.some((e) => e.name.endsWith('.epub'))).toBe(true);

    // Custom cover upload validation: reject .gif, reject corrupt .png on export, accept real PNG & clear
    await window.getByTestId('export-split-volume-checkbox').uncheck();
    const badGifPath = join(tempUserData, 'bad-cover.gif');
    writeFileSync(badGifPath, Buffer.from('GIF89a'));
    await window.getByTestId('export-cover-file-input').setInputFiles(badGifPath);
    await expect(window.getByText('封面仅支持 PNG 或 JPEG 图片')).toBeVisible();

    const corruptPngPath = join(tempUserData, 'corrupt-cover.png');
    writeFileSync(
      corruptPngPath,
      Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('bad')])
    );
    await window.getByTestId('export-cover-file-input').setInputFiles(corruptPngPath);
    await window.getByTestId('confirm-export-btn').click();
    await expect(window.getByText(/损坏|不合法/)).toBeVisible();

    await window.getByTestId('export-cover-file-input').setInputFiles(cardPngPath);
    await expect(window.getByText('已选自定义封面：shenjin-v2.png')).toBeVisible();
    await window.getByTestId('confirm-export-btn').click();
    await expect
      .poll(
        () =>
          app.evaluate(() =>
            ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter(
              (f) => f.endsWith('.epub')
            )
          ),
        { timeout: 10_000 }
      )
      .toHaveLength(2);
    const allEpubFiles = await app.evaluate(() =>
      ((globalThis as unknown as { __nfDownloads?: string[] }).__nfDownloads ?? []).filter((f) =>
        f.endsWith('.epub')
      )
    );
    const customEpubPath = allEpubFiles[allEpubFiles.length - 1]!;
    const customEpubEntries = listZipEntriesWithData(readFileSync(customEpubPath));
    const uploadedCoverBytes = readFileSync(cardPngPath);
    expect(customEpubEntries.find((e) => e.name === 'OEBPS/cover.png')!.data.equals(uploadedCoverBytes)).toBe(true);
    expect(customEpubEntries.find((e) => e.name === 'OEBPS/cover.xhtml')!.data.toString('utf8')).not.toContain('cover-overlay');
    await window.getByLabel('清除自定义封面').click();
    await expect(window.getByText(/默认自动生成体裁配色典雅封面/)).toBeVisible();

    // Close export modal before rollback & secondary UI checks
    await window.getByLabel('关闭导出弹窗').click();

    // 8b. Secondary UI interactions: Architect settings save + chapter inline edit, Codex Lore create/filter + Ledger add/toggle + Graph click, Factory pricing save + temp provider delete, Book switching isolation
    await window.getByTestId('nav-architect').click();
    await window.getByPlaceholder(/冷峻克制、白描见骨/).fill('冷峻白描，拒绝口号');
    await window.getByTestId('save-book-settings-btn').click();
    await expect(window.getByText('书籍基础配置与文风守卫已保存')).toBeVisible();

    await window.getByRole('button', { name: '编辑', exact: true }).first().click();
    await window.getByRole('button', { name: '保存细纲', exact: true }).click();
    await expect(window.getByText('单章细纲已更新')).toBeVisible();

    await window.getByTestId('nav-codex').click();
    await window.getByTestId('codex-tab-lore').click();
    await window.getByRole('button', { name: '新建世界书词条', exact: true }).click();
    await window.locator('label:has-text("标题") + input').fill('黑铁矿洞');
    await window.locator('label:has-text("分类") + select').selectOption('location');
    await window.getByPlaceholder('青铜秤, 执秤司').fill('黑铁矿洞, 矿坑');
    await window.locator('label:has-text("设定内容") + textarea').fill('北境深处的废弃矿脉，常年积雾。');
    await window.getByRole('button', { name: '保存词条', exact: true }).click();
    await expect(window.getByText('已保存世界书词条「黑铁矿洞」')).toBeVisible();
    await window.getByRole('button', { name: '地点', exact: true }).click();
    await expect(window.getByRole('button', { name: /黑铁矿洞/ })).toBeVisible();

    await window.getByTestId('codex-tab-ledger').click();
    await window.getByPlaceholder('伏笔标题').fill('寒铁钥匙');
    await window.getByPlaceholder('具体埋点说明...').fill('矿坑石壁缝隙中的锈迹钥匙。');
    await window.getByRole('button', { name: '登记伏笔' }).click();
    await expect(window.getByText('寒铁钥匙')).toBeVisible();
    const keySelect = window.locator('div.rounded-lg.border', { hasText: '寒铁钥匙' }).locator('select').first();
    await keySelect.selectOption('hinted');
    await expect(window.getByText(/状态已更新为 hinted/)).toBeVisible();

    await window.getByTestId('codex-tab-graph').click();
    await window.getByTestId('relationship-graph-svg').locator('g', { hasText: '沈烬' }).first().click();

    await window.getByTestId('nav-factory').click();
    await window.getByPlaceholder('模型匹配名（如 my-model*）').fill('my-custom*');
    await window.getByRole('button', { name: '保存 / 覆盖单价' }).click();
    await expect(window.getByRole('cell', { name: 'my-custom*' })).toBeVisible();

    await window.getByTestId('provider-id-input').fill('temp-del');
    await window.getByTestId('provider-name-input').fill('Temp Delete');
    await window.getByTestId('provider-type-select').selectOption('deepseek');
    await window.getByTestId('provider-baseurl-input').fill('http://127.0.0.1:9999/v1');
    await window.getByTestId('save-provider-btn').click();
    await expect(window.getByTestId('provider-card-temp-del')).toBeVisible();
    // DeepSeek provider must not appear in Embedding provider dropdown
    await expect(window.getByTestId('embedding-provider-select')).not.toContainText('Temp Delete');
    await window.getByRole('button', { name: '删除供应商 Temp Delete' }).click();
    await expect(window.getByTestId('provider-card-temp-del')).toHaveCount(0);

    // Verify Factory target volume select shows clean localized label without raw "(approved)"
    await window.getByTestId('nav-factory').click();
    await expect(window.locator('label:has-text("目标卷") + div select')).not.toContainText('(approved)');

    // Book isolation check: create second book, run Architect AI blueprint + volume chapters, then switch back
    await window.getByTestId('open-book-manager-btn').click();
    await window.getByTestId('new-book-title').fill('孤舟记');
    await window.getByTestId('create-book-submit').click();
    await expect(window.getByTestId('open-book-manager-btn')).toContainText('孤舟记');
    await expect(window.getByText('共 0 卷 · 0 章')).toBeVisible();

    await window.getByTestId('nav-architect').click();
    await window.getByPlaceholder(/凡人炼气士在寿命折损/).fill('少年持半枚铜罗盘漂泊东海寻回父亲海图。');
    await window.getByRole('button', { name: '生成顶层蓝图' }).click();
    await expect(window.getByRole('heading', { name: '第1卷《青石启航》' })).toBeVisible();
    await window.getByTestId('approve-master-outline-btn').click();
    await expect(window.getByText('总纲已批准锁定').first()).toBeVisible();
    await window.getByRole('button', { name: 'AI 生成批章细纲' }).click();
    await expect(window.getByText('潮起青石')).toBeVisible();

    await window.getByTestId('open-book-manager-btn').click();
    await window.locator('[data-testid^="open-book-item-"]', { hasText: '烬火问天录' }).click();
    await expect(window.getByTestId('open-book-manager-btn')).toContainText('烬火问天录');

    // 8c. Manual prose save & beat expansion toggle in Studio
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('studio-chapter-item-1').click();
    await window.getByTestId('studio-chapter-item-1').getByRole('button', { name: '1拍' }).click();
    await expect(window.getByText('拍1 · 黑铁矿坑底')).toBeVisible();
    await window.getByTestId('toggle-editor-mode-btn').click();
    const curVal = await window.getByTestId('studio-prose-textarea').inputValue();
    await window.getByTestId('studio-prose-textarea').fill(`${curVal}\n\n（人工补充句）`);
    await window.getByTestId('save-chapter-btn').click();
    await expect(window.getByText('正文已保存为人工修订版本')).toBeVisible();

    // 8d. Studio single-chapter run -> paused_critic -> verify Factory paused_critic actions (no invalid continue) -> Inspector force-approve & targeted retry
    await window.getByTestId('studio-chapter-item-3').click();
    await window.getByTestId('run-single-chapter-btn').click();
    await expect(window.getByTestId('studio-chapter-item-3')).toContainText('质检暂停', { timeout: 15_000 });
    await window.getByTestId('nav-factory').click();
    await expect(window.getByTestId('resume-continue-btn')).toHaveCount(0);
    await expect(window.getByTestId('resume-retry-critic-btn')).toBeVisible();
    await expect(window.getByTestId('resume-retry-write-btn')).toBeVisible();
    await expect(window.getByTestId('resume-force-approve-btn')).toBeVisible();
    await expect(window.getByTestId('route-thinking-critic')).toBeVisible();
    await expect(window.getByTestId('route-thinking-critic').locator('option[value="on"]')).toHaveCount(1);
    // Exercise interactive paused_critic retry_write with human feedback directly in FactoryView
    await window.getByTestId('critic-resume-feedback-input').fill('补足矿灯熄灭前的感官细节');
    await window.getByTestId('resume-retry-write-btn').click();
    await expect(window.getByText(/恢复后已暂停（paused_critic）/)).toBeVisible({ timeout: 15_000 });
    expect(mockServer.receivedPrompts.some((p) => p.includes('补足矿灯熄灭前的感官细节'))).toBe(true);
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('studio-chapter-item-3').click();
    await window.getByTestId('inspector-tab-critic').click();
    await expect(window.getByTestId('critic-report-panel')).toContainText('未通过拦截');
    await window.getByRole('button', { name: '忽略并放行' }).click();
    await expect(window.getByText('已忽略告警并放行第3章')).toBeVisible();
    await window.getByRole('button', { name: '定向返修' }).click();
    await expect(window.getByText(/已按质检意见完成定向返修并定稿/)).toBeVisible({ timeout: 15_000 });

    // 8e. Verify writer_beat_reset + live streaming progress strip in Studio via real main->renderer IPC events
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('studio-chapter-item-1').click();
    await window.getByTestId('toggle-editor-mode-btn').click();
    const ch1Meta = await window.evaluate(async () => {
      const api = (
        window as unknown as {
          novelFactory: {
            listBooks: () => Promise<Array<{ id: string }>>;
            getBookState: (p: { bookId: string }) => Promise<{
              chapters: Array<{ id: string; volumeId: string; chapterIndex: number }>;
            }>;
          };
        }
      ).novelFactory;
      const books = await api.listBooks();
      const targetBook = books[0]!;
      const st = await api.getBookState({ bookId: targetBook.id });
      const ch1 = st.chapters.find((c) => c.chapterIndex === 1)!;
      return { bookId: targetBook.id, volumeId: ch1.volumeId, chapterId: ch1.id };
    });
    const sendEvt = async (evt: Record<string, unknown>) => {
      await app.evaluate(async ({ BrowserWindow }, payload) => {
        const win = BrowserWindow.getAllWindows()[0];
        win?.webContents.send('pipeline:event', payload);
      }, evt);
    };
    const now = Date.now();
    await sendEvt({
      type: 'run_status',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      volumeId: ch1Meta.volumeId,
      status: 'running',
      currentChapterIndex: 1,
      currentStage: 'write',
      spentUsd: 0.01,
      pauseReason: null,
      timestamp: now
    });
    await sendEvt({
      type: 'stage_change',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      stage: 'write',
      attempt: 1,
      timestamp: now + 1
    });
    await sendEvt({
      type: 'writer_text',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      beatIndex: 1,
      totalBeats: 2,
      delta: '第一拍正文已落定。',
      timestamp: now + 2
    });
    await sendEvt({
      type: 'writer_text',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      beatIndex: 2,
      totalBeats: 2,
      delta: '\n\n残缺半段',
      timestamp: now + 3
    });
    await expect(window.getByTestId('studio-streaming-progress')).toContainText('第 2/2 拍');
    await expect(window.getByTestId('studio-streaming-progress')).toContainText('已生成 13 字');
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue('第一拍正文已落定。\n\n残缺半段');

    await sendEvt({
      type: 'writer_beat_reset',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      beatIndex: 2,
      totalBeats: 2,
      attempt: 1,
      maxAttempts: 2,
      reason: 'NETWORK_ERROR（unexpected EOF）',
      timestamp: now + 4
    });
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue('第一拍正文已落定。');
    await expect(window.getByTestId('studio-streaming-retry')).toContainText('重试 1/2');
    await expect(window.getByTestId('studio-streaming-retry')).toContainText('unexpected EOF');
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'studio-streaming-retry.png') });

    await sendEvt({
      type: 'writer_text',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      beatIndex: 2,
      totalBeats: 2,
      delta: '\n\n第二拍重写完成。',
      timestamp: now + 5
    });
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue('第一拍正文已落定。\n\n第二拍重写完成。');
    await expect(window.getByTestId('studio-streaming-progress')).toContainText('已生成 17 字');

    await sendEvt({
      type: 'chapter_committed',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      versionId: 'e2e-demo-v',
      wordCount: 17,
      timestamp: now + 6
    });
    await sendEvt({
      type: 'run_status',
      runId: 'e2e-stream-demo',
      bookId: ch1Meta.bookId,
      volumeId: ch1Meta.volumeId,
      status: 'completed',
      currentChapterIndex: 1,
      currentStage: 'extract',
      spentUsd: 0.01,
      pauseReason: null,
      timestamp: now + 7
    });
    await expect(window.getByTestId('studio-streaming-progress')).toHaveCount(0);

    // Non-committed failed run must also clear stale streaming state so a later run won't flash it
    await sendEvt({
      type: 'run_status',
      runId: 'e2e-stream-abort',
      bookId: ch1Meta.bookId,
      volumeId: ch1Meta.volumeId,
      status: 'running',
      currentChapterIndex: 1,
      currentStage: 'write',
      spentUsd: 0.01,
      pauseReason: null,
      timestamp: now + 8
    });
    await sendEvt({
      type: 'stage_change',
      runId: 'e2e-stream-abort',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      stage: 'write',
      attempt: 1,
      timestamp: now + 9
    });
    await sendEvt({
      type: 'writer_text',
      runId: 'e2e-stream-abort',
      bookId: ch1Meta.bookId,
      chapterId: ch1Meta.chapterId,
      chapterIndex: 1,
      beatIndex: 1,
      totalBeats: 2,
      delta: '旧中断半截草稿。',
      timestamp: now + 10
    });
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue('旧中断半截草稿。');
    await sendEvt({
      type: 'run_status',
      runId: 'e2e-stream-abort',
      bookId: ch1Meta.bookId,
      volumeId: ch1Meta.volumeId,
      status: 'failed',
      currentChapterIndex: 1,
      currentStage: 'write',
      spentUsd: 0.01,
      pauseReason: '模拟中断',
      timestamp: now + 11
    });
    await expect(window.getByTestId('studio-streaming-progress')).toHaveCount(0);
    await expect(window.getByTestId('studio-prose-textarea')).not.toHaveValue('旧中断半截草稿。');
    // Starting a new run before stage_change('write') must not resurrect the failed draft
    await sendEvt({
      type: 'run_status',
      runId: 'e2e-stream-next',
      bookId: ch1Meta.bookId,
      volumeId: ch1Meta.volumeId,
      status: 'running',
      currentChapterIndex: 1,
      currentStage: 'beat',
      spentUsd: 0.01,
      pauseReason: null,
      timestamp: now + 12
    });
    await expect(window.getByTestId('studio-streaming-progress')).toHaveCount(0);
    await expect(window.getByTestId('studio-prose-textarea')).not.toHaveValue('旧中断半截草稿。');
    await sendEvt({
      type: 'run_status',
      runId: 'e2e-stream-next',
      bookId: ch1Meta.bookId,
      volumeId: ch1Meta.volumeId,
      status: 'completed',
      currentChapterIndex: 1,
      currentStage: 'extract',
      spentUsd: 0.01,
      pauseReason: null,
      timestamp: now + 13
    });

    // 9. Right-click rollback confirmation dialog on Chapter 2
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('studio-chapter-item-2').click({ button: 'right' });
    await window.getByTestId('context-menu-rollback-btn').click();
    await window.getByTestId('confirm-rollback-btn').click();
    await expect(window.getByTestId('studio-chapter-item-2')).toContainText('细纲');

    // 10. Minimum viewport (1080 x 700) overflow verification across all 4 views
    await window.setViewportSize({ width: 1080, height: 700 });
    for (const viewId of ['architect', 'studio', 'codex', 'factory'] as const) {
      await window.getByTestId(`nav-${viewId}`).click();
      await window.waitForTimeout(150);
      const overflow = await window.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: globalThis.innerWidth
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
      if (viewId === 'factory') {
        const usageTable = window.getByTestId('usage-logs-table');
        await expect(usageTable).toContainText('状态');
        await expect(usageTable).toContainText('耗时');
        await expect(usageTable).toContainText('思考');
        await expect(usageTable).toContainText('USD');
        const tableOverflow = await usageTable.evaluate((el) => {
          const wrapper = el.parentElement;
          return wrapper
            ? { scrollWidth: wrapper.scrollWidth, clientWidth: wrapper.clientWidth }
            : { scrollWidth: 0, clientWidth: 0 };
        });
        expect(tableOverflow.scrollWidth).toBeLessThanOrEqual(tableOverflow.clientWidth + 2);
      }
      if (viewId === 'studio' || viewId === 'factory') {
        await window.screenshot({ path: join(SCREENSHOT_DIR, `${viewId}-1080x700.png`) });
      }
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await app.close();
    await mockServer.close();
    rmSync(tempUserData, { recursive: true, force: true });
  }
});

