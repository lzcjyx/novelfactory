import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, _electron as electron } from '@playwright/test';
import {
  SCREENSHOT_DIR,
  readBody
} from './helpers/workbenchHarness';

test('P1 Electron Workbench E2E: reverse import wizard, Mode A lore dedup & update proposal, and zero-token consistency audit', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-p1-'));

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-6.1-sol', object: 'model', owned_by: 'openai' },
            { id: 'text-embedding-3-small', object: 'model', owned_by: 'openai' }
          ]
        })
      );
      return;
    }
    if (req.method === 'POST' && req.url?.includes('/embeddings')) {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as { input?: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
      const data = inputs.map((text, index) => {
        let vec = [0, 0, 1, 0];
        if (text.includes('司炉总则') || text.includes('古炉铁律') || text.includes('司炉会')) {
          vec = [0.99, 0.1, 0, 0];
        } else if (text.includes('寒铁暗渠')) {
          vec = [0, 1, 0, 0];
        }
        return { object: 'embedding', index, embedding: vec };
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          object: 'list',
          data,
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 16, total_tokens: 16 }
        })
      );
      return;
    }
    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      const raw = await readBody(req);
      const body = JSON.parse(raw) as {
        model?: string;
        stream?: boolean;
        messages?: Array<{ role: string; content: string }>;
      };
      const promptText = (body.messages ?? []).map((m) => m.content).join('\n');
      const model = body.model ?? 'gpt-6.1-sol';

      let content = 'OK';
      if (promptText.includes('reverse_book_import_blueprint') || promptText.includes('请逆向拆解并严格按如下 JSON 结构输出')) {
        content = JSON.stringify({
          world_rules: {
            era_and_geography: '寒雾纪元，铁港群城。',
            power_or_tech_system: [
              { tier_order: 1, name: '淬火境', capability_boundary: '操控炉火', scarce_resource: '烬晶' }
            ],
            factions: [{ name: '司炉会', alignment: '守序', core_interest: '管控燃料', keys: ['司炉会'] }],
            hard_taboos: ['严禁私开古炉']
          },
          master_outline: {
            logline: '陆沉在铁港揭开古炉封锁真相。',
            central_conflict: '司炉会垄断与港口存活危机。',
            volumes: [
              {
                volume_index: 1,
                title: '寒港余烬',
                estimated_chapters: 10,
                arc_goal: '点燃一号废炉',
                protagonist_growth: '初入淬火境',
                key_foreshadowing_to_plant: ['黑铁钥匙'],
                transition_hook: '北境来信'
              }
            ]
          },
          volume_title: '寒港余烬',
          volume_arc_goal: '点燃一号废炉',
          characters: [
            {
              name: '陆沉',
              aliases: ['小沉'],
              role_tier: 'protagonist',
              description: '码头学徒，擅长辨识矿砂。',
              personality: '克制警觉',
              speech_style: '',
              initial_location: '三号铁港',
              initial_power_realm: '凡人',
              physical_mental_status: '左掌灼伤',
              inventory: ['黑铁钥匙'],
              known_secrets: ['一号炉地底有暗道'],
              is_alive: true,
              arc_goal: '查清父辈失踪'
            }
          ],
          lore_candidates: [
            {
              category: 'rule',
              title: '古炉铁律',
              keys: ['古炉', '封炉禁令'],
              content: '入夜后所有古炉严禁私自点火，违者收缴炉牌。',
              source_chapter_index: 1
            },
            {
              category: 'location',
              title: '寒铁暗渠',
              keys: ['暗渠'],
              content: '铁港地底排渣旧渠，涨潮时仅留半人高空隙。',
              source_chapter_index: 2
            }
          ],
          chapter_summaries: [
            { chapter_index: 1, summary_short: '陆沉在废炉旁拾得黑铁钥匙。' },
            { chapter_index: 2, summary_short: '司炉会封港搜查私矿。' }
          ],
          timeline_events: [
            {
              chapter_index: 1,
              story_time_label: '霜降夜',
              location: '一号废炉',
              event_summary: '拾得黑铁钥匙',
              participant_names: ['陆沉']
            }
          ],
          foreshadowing: [
            {
              title: '黑铁钥匙真身',
              description: '钥匙柄刻着三号暗闸编号。',
              importance: 'main_arc',
              planted_chapter_index: 1,
              target_resolve_volume: 1,
              related_character_names: ['陆沉']
            }
          ],
          upcoming_chapters: [
            {
              chapter_index: 3,
              title: '暗闸试探',
              outline_brief: '陆沉潜入三号暗闸，试探机关与守夜巡队。',
              featured_character_names: ['陆沉'],
              chapter_hook: '闸后传出敲击声'
            },
            {
              chapter_index: 4,
              title: '炉底回响',
              outline_brief: '暗道尽头发现沉睡古炉与旧账册。',
              featured_character_names: ['陆沉'],
              chapter_hook: '账册上有父亲名讳'
            }
          ]
        });
      } else if (promptText.includes('update_lore_candidates')) {
        const idMatch = promptText.match(/\[正式\/rule\] 司炉总则[^\n]*\[id=([^\]]+)\]/);
        const targetId = idMatch?.[1] ?? 'missing-id';
        content = JSON.stringify({
          chapter_summary_short: '暗闸内发现司炉总则补充罚则。',
          timeline_event: {
            story_time_label: '丑时',
            location: '三号暗闸',
            event_summary: '抄录罚则',
            participant_names: []
          },
          new_characters: [],
          character_deltas: [],
          foreshadowing_updates: [],
          new_lore_candidates: [],
          update_lore_candidates: [
            {
              target_lore_id: targetId,
              title_hint: '司炉总则',
              new_keys: ['夜禁罚则'],
              additional_content: '私动古炉且隐匿不报者，连坐同班工头三日配额。',
              reason: '第3章新揭示连坐惩罚细则'
            }
          ]
        });
      } else if (promptText.includes('dimension_scores')) {
        content = JSON.stringify({
          total_score: 90,
          passed: true,
          dimension_scores: {
            world_consistency: 28,
            character_ooc_and_info_gap: 23,
            pacing_and_transition: 22,
            prose_style_and_pov: 17
          },
          issues: [],
          overall_repair_prompt: null
        });
      } else if (promptText.includes('beats')) {
        content = JSON.stringify({
          continuity_warning: null,
          beats: [
            {
              beat_index: 1,
              scene_location: '三号暗闸',
              pov_character: '陆沉',
              characters_present: ['陆沉'],
              goal_and_conflict: '试探暗闸铁锁并躲过巡队',
              information_delta: '看见铭文罚则',
              forbidden_spoilers: [],
              target_words: 400
            }
          ]
        });
      }

      if (body.stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        const prose = '陆沉握紧黑铁钥匙，指尖擦过潮湿石壁上的夜禁罚则铭文。远处巡队的铜灯晃过栅门，他屏住呼吸记下了连坐配额的字样。'.repeat(6);
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl-p1-stream',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { content: prose }, finish_reason: 'stop' }]
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'cmpl-p1',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 }
        })
      );
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const baseUrl =
    addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}/v1` : '';

  const app = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NOVEL_FACTORY_USER_DATA_DIR: tempUserData
    }
  });

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  try {
    const window = await app.firstWindow();
    window.on('pageerror', (err) => pageErrors.push(err.message));
    window.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    await window.waitForLoadState('domcontentloaded');
    await window.setViewportSize({ width: 1360, height: 860 });

    // Configure provider, routes, and Mode A embedding via IPC bridge
    const setupInfo = await window.evaluate(async (url: string) => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            saveProvider: (p: Record<string, unknown>) => Promise<unknown>;
            saveRoute: (r: Record<string, unknown>) => Promise<unknown>;
            saveEmbeddingBinding: (b: Record<string, unknown>) => Promise<{ effectiveMode: string }>;
            createBook: (b: Record<string, unknown>) => Promise<{ book: { id: string } }>;
            upsertLoreEntry: (l: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).novelFactory;
      await api.saveProvider({
        id: 'mock-p1',
        name: 'Mock P1',
        providerType: 'openai',
        baseUrl: url,
        apiKey: 'sk-p1-mock-key-0000',
        isEnabled: true
      });
      for (const role of ['architect', 'planner', 'writer', 'critic', 'extractor'] as const) {
        await api.saveRoute({
          role,
          primary: { providerId: 'mock-p1', model: 'gpt-6.1-sol' }
        });
      }
      const emb = await api.saveEmbeddingBinding({
        binding: { providerId: 'mock-p1', model: 'text-embedding-3-small' }
      });
      const existing = await api.createBook({
        title: '原有旧书',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100000,
        targetChapterWords: 1000
      });
      await api.upsertLoreEntry({
        bookId: existing.book.id,
        category: 'rule',
        title: '旧书独有规则',
        keysJson: '["旧书"]',
        secondaryKeysJson: '[]',
        content: '不应受到逆向导入污染。',
        constant: false,
        selective: true,
        insertionOrder: 100,
        unlockedChapterIndex: 0,
        enabled: true
      });
      return { effectiveMode: emb.effectiveMode, existingBookId: existing.book.id };
    }, baseUrl);
    expect(setupInfo.effectiveMode).toBe('hybrid');

    // 1. Reverse Book Import Wizard via UI
    await window.getByTestId('open-book-manager-btn').click();
    await window.getByTestId('open-reverse-import-btn').click();
    await expect(window.getByTestId('import-book-modal')).toBeVisible();
    await window.getByTestId('import-book-title-input').fill('寒港余烬录');
    await window
      .getByTestId('import-raw-text-input')
      .fill('# 第一章 炉旁拾钥\n霜降夜，陆沉在废炉旁摸到一把黑铁钥匙。\n\n# 第二章 封港搜矿\n司炉会铁甲巡队封锁了码头。');
    await window.getByTestId('import-preview-btn').click();
    await expect(window.getByTestId('import-preview-panel')).toContainText('识别为正文（2 章）');
    await window.getByTestId('import-submit-btn').click();
    await expect(window.getByTestId('import-result-summary')).toBeVisible({ timeout: 15_000 });
    await expect(window.getByTestId('import-result-summary')).toContainText('寒港余烬录');
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'book-import-wizard.png') });
    await window.getByTestId('import-goto-codex-btn').click();

    // Verify human-review closed loop: formal lorebook is 0, pending candidates is 2
    await window.getByTestId('codex-tab-lore').click();
    await expect(window.getByTestId('codex-tab-lore')).toContainText('世界书 (0)');
    await expect(window.getByTestId('lore-review-queue')).toContainText('古炉铁律');
    await expect(window.getByTestId('lore-review-queue')).toContainText('寒铁暗渠');

    // Verify existing book is untouched
    const existingState = await window.evaluate(
      async (id: string) =>
        (
          globalThis as unknown as {
            novelFactory: {
              getBookState: (input: { bookId: string }) => Promise<{
                loreEntries: Array<{ title: string }>;
                characters: unknown[];
              }>;
            };
          }
        ).novelFactory.getBookState({ bookId: id }),
      setupInfo.existingBookId
    );
    expect(existingState.loreEntries).toHaveLength(1);
    expect(existingState.loreEntries[0]?.title).toBe('旧书独有规则');
    expect(existingState.characters).toHaveLength(0);

    // 2. Mode A semantic similarity dedup + incremental update proposal via real chapter extraction
    await window.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            listBooks: () => Promise<Array<{ id: string; title: string }>>;
            getBookState: (input: { bookId: string }) => Promise<{
              volumes: Array<{ id: string }>;
              chapters: Array<{ id: string; chapterIndex: number }>;
            }>;
            upsertLoreEntry: (input: Record<string, unknown>) => Promise<unknown>;
            approveMasterOutline: (input: { bookId: string }) => Promise<unknown>;
            approveVolume: (input: { bookId: string; volumeId: string }) => Promise<unknown>;
            runSingleChapter: (input: Record<string, unknown>) => Promise<unknown>;
            upsertCharacter: (input: Record<string, unknown>) => Promise<{ id: string }>;
            importCharacterV2Json: (input: Record<string, unknown>) => Promise<unknown>;
            updateChapterOutline: (input: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).novelFactory;
      const books = await api.listBooks();
      const imported = books.find((b) => b.title === '寒港余烬录')!;
      const state = await api.getBookState({ bookId: imported.id });
      await api.upsertLoreEntry({
        bookId: imported.id,
        category: 'rule',
        title: '司炉总则',
        keysJson: '["司炉总则"]',
        secondaryKeysJson: '[]',
        content: '入夜后所有古炉严禁私开，违者收缴炉牌。',
        constant: false,
        selective: true,
        insertionOrder: 50,
        unlockedChapterIndex: 0,
        enabled: true
      });
      await api.upsertLoreEntry({
        bookId: imported.id,
        category: 'item',
        title: '断刃残剑',
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: '无触发词测试死词条。',
        constant: false,
        selective: true,
        insertionOrder: 100,
        unlockedChapterIndex: 0,
        enabled: true
      });
      // Approve master outline & volume 1 so chapter 3 can run to produce an update_lore_candidates proposal
      await api.approveMasterOutline({ bookId: imported.id });
      await api.approveVolume({ bookId: imported.id, volumeId: state.volumes[0]!.id });
      const ch3 = state.chapters.find((c) => c.chapterIndex === 3)!;
      await api.runSingleChapter({
        bookId: imported.id,
        chapterId: ch3.id,
        options: { enforceMinWords: false, passThreshold: 60 }
      });
      // Add an overdue foreshadowing (>10 chapters stale is checked via threshold=1 in UI)
      // and mark a deceased character appearing in future chapter 4 outline
      const deadChar = await api.upsertCharacter({
        bookId: imported.id,
        name: '周老',
        aliasesJson: '[]',
        roleTier: 'supporting',
        coreCardV2Json: JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: { name: '周老', description: '旧铁匠', mes_example: '', first_mes: '' }
        })
      });
      await api.importCharacterV2Json({
        bookId: imported.id,
        characterId: deadChar.id,
        jsonText: JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: {
            name: '周老',
            description: '旧铁匠',
            mes_example: '',
            first_mes: '',
            extensions: {
              novelFactory: {
                roleTier: 'supporting',
                snapshot: {
                  effectiveChapterIndex: 2,
                  location: '废炉',
                  powerRealm: '',
                  physicalMentalStatus: '已身故',
                  inventory: [],
                  relationships: [],
                  knownSecrets: [],
                  isAlive: false
                }
              }
            }
          }
        })
      });
      const ch4 = state.chapters.find((c) => c.chapterIndex === 4)!;
      await api.updateChapterOutline({
        bookId: imported.id,
        chapterId: ch4.id,
        outlineBrief: '周老突然带着旧账册冲入暗道与陆沉汇合。'
      });
    });

    // Reload book state cleanly in UI by opening Codex -> Lorebook
    await window.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            listBooks: () => Promise<Array<{ id: string; title: string }>>;
            openBook: (input: { bookId: string }) => Promise<unknown>;
          };
        }
      ).novelFactory;
      const books = await api.listBooks();
      const imported = books.find((b) => b.title === '寒港余烬录')!;
      await api.openBook({ bookId: imported.id });
    });
    await window.getByTestId('nav-factory').click();
    await window.getByTestId('nav-codex').click();
    // Force UI refresh via opening book manager modal and clicking imported book
    await window.getByTestId('open-book-manager-btn').click();
    const importedItem = window.locator('[data-testid^="open-book-item-"]', { hasText: '寒港余烬录' });
    await importedItem.click();
    await window.getByTestId('nav-codex').click();
    await window.getByTestId('codex-tab-lore').click();

    await window.getByTestId('check-lore-similarity-btn').click();
    await expect(window.getByTestId('lore-similarity-badge-古炉铁律')).toBeVisible({ timeout: 10_000 });
    await expect(window.getByTestId('lore-similarity-badge-古炉铁律')).toContainText('司炉总则');
    await expect(window.getByTestId('lore-review-queue')).toContainText('增补提案');
    await expect(window.getByTestId('lore-review-queue')).toContainText('连坐同班工头三日配额');
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'codex-lore-p1-review.png') });

    // Approve the incremental update proposal and confirm formal lore is appended
    await window.getByTestId('approve-lore-candidate-司炉总则').click();
    await expect(window.getByTestId('lore-review-queue')).not.toContainText('连坐同班工头三日配额');
    // Convert similarity-flagged candidate into merge append via UI button
    await window.getByTestId('merge-lore-candidate-古炉铁律').click();
    await expect(window.getByTestId('lore-review-queue')).not.toContainText('严禁私自点火');
    const updatedLore = await window.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            listBooks: () => Promise<Array<{ id: string; title: string }>>;
            listLoreEntries: (input: { bookId: string }) => Promise<
              Array<{ title: string; content: string; keysJson: string }>
            >;
          };
        }
      ).novelFactory;
      const books = await api.listBooks();
      const imported = books.find((b) => b.title === '寒港余烬录')!;
      const entries = await api.listLoreEntries({ bookId: imported.id });
      return entries.find((e) => e.title === '司炉总则');
    });
    expect(updatedLore?.content).toContain('连坐同班工头三日配额');
    expect(updatedLore?.content).toContain('严禁私自点火');
    expect(JSON.parse(updatedLore!.keysJson)).toContain('夜禁罚则');
    expect(JSON.parse(updatedLore!.keysJson)).toContain('封炉禁令');

    // 3. Zero-Token Cross-Volume Consistency Audit Tab
    await window.getByTestId('codex-tab-audit').click();
    await window.getByTestId('audit-overdue-threshold-input').fill('1');
    await window.getByTestId('run-consistency-audit-btn').click();
    await expect(window.getByTestId('consistency-audit-issues')).toBeVisible();
    await expect(window.getByTestId('audit-tile-overdue_main_foreshadowing')).toContainText('1');
    await expect(window.getByTestId('audit-tile-dead_character_in_future_outline')).toContainText('1');
    await expect(window.getByTestId('audit-tile-missing_voice_sample')).toContainText('1');
    await expect(window.getByTestId('audit-tile-dead_lore_entry')).toContainText('1');
    await expect(window.getByTestId('consistency-audit-issues')).not.toContainText('`mes_example`');
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'codex-consistency-audit.png') });

    // Verify jump-to button navigates to the expected view/tab
    await window
      .getByTestId('audit-issue-missing_voice_sample')
      .getByRole('button', { name: '去编辑角色卡' })
      .click();
    await expect(window.getByTestId('draft-char-banner')).toBeVisible();

    // Verify no horizontal overflow at 1080x700 across P1 tabs
    await window.setViewportSize({ width: 1080, height: 700 });
    for (const tabId of ['lore', 'audit'] as const) {
      await window.getByTestId(`codex-tab-${tabId}`).click();
      await window.waitForTimeout(150);
      const overflowTab = await window.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: globalThis.innerWidth
      }));
      expect(overflowTab.scrollWidth).toBeLessThanOrEqual(overflowTab.innerWidth);
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await app.close();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(tempUserData, { recursive: true, force: true });
  }
});

