import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { deflateSync, inflateRawSync } from 'node:zlib';

export const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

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

export function buildTestV2Png(): Buffer {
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

export function listZipEntriesWithData(zipBuf: Buffer): Array<{ name: string; data: Buffer }> {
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

export function readBody(req: IncomingMessage): Promise<string> {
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

export async function startMockOpenAiServer(
  respond?: (prompt: string, streaming: boolean) => string | undefined | Promise<string | undefined>
): Promise<{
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
    const customResponse = await respond?.(combinedPrompt, Boolean(body.stream));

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

      for (const delta of customResponse === undefined ? chunks : [customResponse]) {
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

    const content = customResponse ?? pickStructuredJson(combinedPrompt, mockState);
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

