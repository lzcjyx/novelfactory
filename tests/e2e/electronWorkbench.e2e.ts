import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { deflateSync, inflateRawSync } from 'node:zlib';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

// Minimal pure-TS PNG builder with tEXt('chara') chunk for real V2 PNG import testing
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  let crc = 0xffffffff;
  for (const b of typeBuf) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  for (const b of data) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildTestV2Png(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rawPixels = Buffer.alloc(2 * (1 + 2 * 3), 0x44);
  const idat = deflateSync(rawPixels);

  const cardPayload = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '沈烬',
      description: '黑铁矿区的孤儿验秤人，右腕常年缠着灰布，行事冷峻克制。',
      personality: '重承诺但极度多疑，绝不轻信任何宗门许诺。',
      scenario: '灰烬纪元，矿坑夜火初起。',
      first_mes: '“这杆秤量的是寿数，不是银子。”',
      mes_example: '<START>\n{{user}}：你信他？\n{{char}}：秤盘没动之前，谁的话都不作数。',
      character_book: {
        name: '沈烬私有词条',
        recursive_scanning: true,
        entries: [
          {
            keys: ['青铜秤', '残秤'],
            content: '青铜秤每一次称量因果都会折损持秤人三日阳寿。',
            enabled: true,
            insertion_order: 20,
            selective: false
          }
        ]
      },
      extensions: {
        novelFactory: {
          aliases: ['烬哥', '验秤人'],
          roleTier: 'protagonist'
        }
      }
    }
  };
  const b64 = Buffer.from(JSON.stringify(cardPayload), 'utf8').toString('base64');
  const textData = Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(b64, 'ascii')]);

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('tEXt', textData),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function listZipEntriesWithData(zipBuf: Buffer): Array<{ name: string; data: Buffer }> {
  const out: Array<{ name: string; data: Buffer }> = [];
  let offset = 0;
  while (offset + 4 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    out.push({ name, data });
    offset = dataStart + compSize;
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function extractCharId(promptText: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = promptText.match(new RegExp(`([^\\s:：,，;；"']+)[\\s:：=]+${escaped}`));
  if (match && match[1] && !match[1].includes('【')) {
    return match[1];
  }
  const reverse = promptText.match(new RegExp(`${escaped}[\\s:：=]+([a-zA-Z0-9_-]{6,})`));
  return reverse ? reverse[1]! : null;
}

function pickStructuredJson(
  promptText: string,
  state: { ch3CriticCalls: number }
): string {
  if (promptText.includes('【任务模式】') && promptText.includes('【需要改写的选中原文】')) {
    return '```markdown\n他右腕的旧疤如烙铁般滚烫，无形的账册正缓缓翻页。\n```';
  }
  if (promptText.includes('world_rules') && promptText.includes('core_characters') && promptText.includes('master_outline')) {
    return JSON.stringify({
      world_rules: {
        era_and_geography: '寒潮纪元，东海群岛孤舟漂泊。',
        power_or_tech_system: [
          { tier_order: 1, name: '听潮境', capability_boundary: '感应三里暗流', scarce_resource: '潮珠' }
        ],
        factions: [{ name: '渡海盟', alignment: '中立', core_interest: '护航商道', keys: ['渡海盟'] }],
        hard_taboos: ['不可逆潮强渡']
      },
      core_characters: [
        {
          name: '顾舟',
          aliases: ['孤客'],
          role_tier: 'protagonist',
          personality: '沉静坚韧',
          speech_style: '话少而准',
          initial_location: '青石港',
          initial_power_realm: '听潮初期',
          core_motivation: '寻回沉船海图',
          secret: '怀藏半枚铜罗盘',
          arc_goal: '重开东海航路'
        }
      ],
      master_outline: {
        logline: '孤舟少年顾舟追索父亲遗落的海图。',
        central_conflict: '迷雾封海与旧盟分裂。',
        volumes: [
          {
            volume_index: 1,
            title: '青石启航',
            estimated_chapters: 2,
            arc_goal: '夺回铜罗盘并出海',
            protagonist_growth: '初入听潮境',
            key_foreshadowing_to_plant: ['半枚铜罗盘'],
            transition_hook: '雾中现黑帆船影'
          }
        ]
      }
    });
  }
  if (promptText.includes('待评估的后续未写章节现有细纲')) {
    return JSON.stringify({
      rationale: '第1-2章已拾得青铜秤并遭遇执秤司外探，且守灯老周登场，第3章细纲需顺势承接。',
      revisions: [
        {
          chapter_index: 3,
          title: '灰灯暗度',
          outline_brief: [
            '沈烬借守灯老周留下的矿道暗记甩开追踪，在旧账房发现灰烬地契残页。',
            '第一幕：夜雾锁住三号废矿口，执秤司外探沿灰烬脚印逼近值守棚。',
            '第二幕：守灯老周咳血指认暗门机关，顺势揭出十年前矿难账册去向。',
            '第三幕：沈烬潜入旧账房翻出灰烬地契，残页背面映出寿数抵押密印。',
            '第四幕：青铜秤指针骤然偏转，账房地砖下传来微弱叩击声。',
            '第五幕：沈烬决定暂缓出城，借地契反查执秤司在北境的分舵布局。',
            '第六幕：廊外灯火熄灭，陌生足音停在门槛之外。',
            '第七幕：章末收束——灰烬地契落款处缓缓浮现沈烬亡父的私印。'
          ].join('\n'),
          change_reason: '承接第1-2章青铜秤初鸣、守灯老周现身及执秤司暗号线索',
          featured_character_names: ['沈烬', '守灯老周'],
          chapter_hook: '地契落款处盖着执秤司旧印',
          foreshadowing_actions: []
        }
      ]
    });
  }
  if (promptText.includes('featured_character_names') && promptText.includes('foreshadowing_actions')) {
    return JSON.stringify({
      chapters: [
        {
          chapter_index: 1,
          title: '潮起青石',
          outline_brief: '顾舟在港市识破暗算，护住铜罗盘。',
          featured_character_names: ['顾舟'],
          chapter_hook: '夜半港灯熄灭',
          foreshadowing_actions: []
        },
        {
          chapter_index: 2,
          title: '夜帆入雾',
          outline_brief: '顾舟趁潮出港，首次感知暗流。',
          featured_character_names: ['顾舟'],
          chapter_hook: '黑帆掠过船舷',
          foreshadowing_actions: []
        }
      ]
    });
  }
  if (promptText.includes('continuity_warning') && promptText.includes('forbidden_spoilers')) {
    return JSON.stringify({
      continuity_warning: null,
      beats: [
        {
          beat_index: 1,
          scene_location: '黑铁矿坑底 · 深夜',
          pov_character: '沈烬',
          characters_present: ['沈烬'],
          goal_and_conflict: '沈烬在矿坑塌方缝隙中拾得青铜秤并察觉寿数异象。',
          information_delta: '青铜秤能感应因果重量。',
          forbidden_spoilers: ['宗门总舵真相'],
          target_words: 400
        }
      ]
    });
  }
  if (promptText.includes('dimension_scores') && promptText.includes('overall_repair_prompt')) {
    if (promptText.includes('第 3 章')) {
      state.ch3CriticCalls += 1;
      // 1-2: initial Studio run pauses; 3-4: Factory retry_write pauses again; 5: Studio targeted retry passes
      if (state.ch3CriticCalls <= 4) {
        return JSON.stringify({
          total_score: 60,
          passed: false,
          dimension_scores: {
            world_consistency: 15,
            character_ooc_and_info_gap: 15,
            pacing_and_transition: 15,
            prose_style_and_pov: 15
          },
          issues: [
            {
              severity: 'critical',
              category: 'lore_conflict',
              quote: '青铜秤',
              explanation: '模拟第3章人工裁决拦截',
              fix_instruction: '请补充过渡细节或人工放行'
            }
          ],
          overall_repair_prompt: '补充场景过渡并核对设定'
        });
      }
    }
    return JSON.stringify({
      total_score: 91,
      passed: true,
      dimension_scores: {
        world_consistency: 28,
        character_ooc_and_info_gap: 23,
        pacing_and_transition: 22,
        prose_style_and_pov: 18
      },
      issues: [
        {
          severity: 'minor',
          category: 'ai_slop',
          quote: '夜色像沉墨',
          explanation: '比喻略熟，但整体节奏克制自然。',
          fix_instruction: '后续章节可进一步以感官白描替代比喻。'
        }
      ],
      overall_repair_prompt: null
    });
  }
  if (promptText.includes('chapter_summary_short') && promptText.includes('character_deltas')) {
    const isCh2 = promptText.includes('第 2 章');
    const shenId = extractCharId(promptText, '沈烬');
    const luId = extractCharId(promptText, '陆衡');
    const deltas =
      !isCh2 && shenId
        ? [
            {
              character_id: shenId,
              location: '黑铁矿坑底',
              power_realm: '启秤境初期',
              physical_mental_status: '右腕轻微灼伤',
              is_alive: true,
              inventory_add: ['青铜秤'],
              inventory_remove: [],
              relationship_changes: luId
                ? [
                    {
                      target_character_id: luId,
                      attitude_delta: -35,
                      new_label: '猜忌',
                      reason: '怀疑陆衡与执秤司暗通'
                    }
                  ]
                : [],
              newly_learned_secrets: ['青铜秤可称量因果']
            }
          ]
        : [];
    return JSON.stringify({
      chapter_summary_short: isCh2
        ? '沈烬持青铜秤离开黑铁矿区，遭遇执秤司外围暗探盘查，借矿雾脱身并发现旧令线索。'
        : '沈烬在黑铁矿坑深处拾得残破青铜秤，初次触碰便觉右腕灼痛、寿数微微一晃，决心查清来历。',
      timeline_event: {
        story_time_label: isCh2 ? '第1年秋 凌晨' : '第1年秋 深夜',
        location: isCh2 ? '黑铁矿区栈道' : '黑铁矿坑底',
        event_summary: isCh2 ? '沈烬雾中甩开暗探，踏上出山之路。' : '沈烬拾获青铜秤，触发初鸣。',
        participant_character_ids: shenId ? [shenId] : []
      },
      character_deltas: deltas,
      new_characters: isCh2
        ? []
        : [
            {
              temp_id: 'new_zhou',
              name: '守灯老周',
              aliases: ['老周'],
              role_tier: 'supporting',
              description: '常年在黑铁矿区值守棚看灯的瘸腿老卒，熟悉废弃矿道。',
              personality: '寡言谨慎，记性极好',
              speech_style: '说话带咳嗽，只说半句',
              initial_location: '黑铁矿区值守棚',
              initial_power_realm: '凡人',
              physical_mental_status: '左腿微跛',
              inventory: ['防风油灯'],
              known_secrets: ['知晓三号废弃矿道暗门'],
              is_alive: true,
              relationships: []
            }
          ],
      foreshadowing_updates: isCh2
        ? []
        : [
            {
              action: 'plant',
              title: '青铜秤背铭文',
              description: '秤杆内侧刻着半枚模糊徽记，似与执秤司有关。',
              importance: 'main_arc',
              target_resolve_volume: 1,
              related_character_ids: shenId ? [shenId] : []
            }
          ],
      new_lore_candidates: isCh2
        ? []
        : [
            {
              category: 'item',
              title: '灰烬地契',
              keys: ['地契', '灰烬地契'],
              content: '黑铁矿区底层流传的旧契约残页，载明寿数抵押条款。'
            },
            {
              category: 'item',
              title: '临时碎石',
              keys: ['碎石'],
              content: '一次性场景描写，测试驳回后不进入正式世界书。'
            }
          ]
    });
  }
  return 'OK';
}

async function startMockOpenAiServer(): Promise<{
  url: string;
  receivedPrompts: string[];
  receivedBodies: Array<Record<string, unknown>>;
  setModelsStatus: (status: number) => void;
  setModelsDelayMs: (delayMs: number) => void;
  setModelsPayload: (models: Array<{ id: string; object: string; owned_by: string }>) => void;
  close: () => Promise<void>;
}> {
  const defaultModels = [
    { id: 'gpt-6.1-sol', object: 'model', owned_by: 'openai' },
    { id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' },
    { id: 'text-embedding-3-small', object: 'model', owned_by: 'openai' },
    { id: 'BAAI/bge-reranker-v2-m3', object: 'model', owned_by: 'baai' }
  ];
  const mockState = { ch3CriticCalls: 0, modelsStatus: 200, modelsDelayMs: 0, modelsPayload: defaultModels };
  const receivedPrompts: string[] = [];
  const receivedBodies: Array<Record<string, unknown>> = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      const delayMs = mockState.modelsDelayMs;
      if (delayMs > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
      }
      if (mockState.modelsStatus !== 200) {
        res.writeHead(mockState.modelsStatus, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: 'Temporary failure' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: mockState.modelsPayload
        })
      );
      return;
    }
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const raw = await readBody(req);
    const body = JSON.parse(raw) as {
      model?: string;
      stream?: boolean;
      messages?: Array<{ role: string; content: string }>;
    };
    const combinedPrompt = (body.messages ?? []).map((m) => m.content).join('\n');
    receivedPrompts.push(combinedPrompt);
    receivedBodies.push(body as unknown as Record<string, unknown>);
    const model = body.model ?? 'mock-deepseek';

    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });

      const isCh2 = combinedPrompt.includes('第 2 章');
      const reasoning = isCh2
        ? '检查与第一章衔接：沈烬仍带着右腕灼痛离开矿坑，需要自然过渡。'
        : '确认视角锁定第三人称限制视角，避开禁词表，引入青铜秤触发私有世界书细节。';
      const chunks = isCh2
        ? [
            '天色将明未明，栈道上的露水把铁链打得发凉。',
            '\n\n沈烬把右腕布条又勒紧了一寸，指腹抵住怀里的青铜秤。',
            '远处雾气里忽然传来两声低沉的梆响，那是执秤司外探的暗号。'
          ]
        : [
            '矿灯油尽前最后一瞬，碎石缝里透出一线冷青的光。',
            '\n\n沈烬拨开煤灰，摸到一截微凉的秤杆。青铜秤刚入手，秤盘便无风轻颤，',
            '他右腕的旧疤骤然灼热，仿佛有什么无形的账目正在悄悄翻页。'
          ];

      const sendChunk = (payload: Record<string, unknown>) => {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      sendChunk({
        id: 'chatcmpl-mock-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reasoning }, finish_reason: null }]
      });

      for (const delta of chunks) {
        sendChunk({
          id: 'chatcmpl-mock-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: { content: delta }, finish_reason: null }]
        });
      }

      sendChunk({
        id: 'chatcmpl-mock-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 180, completion_tokens: 120, total_tokens: 300 }
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const content = pickStructuredJson(combinedPrompt, mockState);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-mock-json',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 140, completion_tokens: 90, total_tokens: 230 }
      })
    );
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    receivedPrompts,
    receivedBodies,
    setModelsStatus: (status: number) => {
      mockState.modelsStatus = status;
    },
    setModelsDelayMs: (delayMs: number) => {
      mockState.modelsDelayMs = delayMs;
    },
    setModelsPayload: (models) => {
      mockState.modelsPayload = models;
    },
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  };
}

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
    await expect(window.getByText('v0.1.0')).toBeVisible();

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
            }>;
          };
        }
      ).novelFactory.getRuntimeSettings()
    );
    expect(persistedRuntime).toEqual({ sessionLimitCooldownMs: 6000, interStageDelayMs: 200 });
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
