import { describe, expect, it } from 'vitest';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { ChapterPipeline } from '@main/domain/pipeline/chapterPipeline';
import { SceneWriter } from '@main/domain/pipeline/sceneWriter';
import type { LlmClientPort, LlmStreamEvent, LlmStructuredJsonResponse } from '@main/domain/ports';
import {
  buildBeatExpansionPrompt,
  buildProseWriterPrompt,
  buildTargetedPatchRepairPrompt
} from '@main/domain/prompts';
import { selectDynamicStyleSamples } from '@main/domain/style/fewShotBuilder';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import type { SceneBeat } from '@shared/contracts/pipeline';
import type { StyleSampleRecord, TokenUsage } from '@shared/types/domain';

const EMPTY_USAGE: TokenUsage = {
  promptTokens: 100,
  completionTokens: 200,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 300
};

function makeStyleSample(
  overrides: Partial<StyleSampleRecord> & Pick<StyleSampleRecord, 'id' | 'title' | 'sceneTag' | 'content'>
): StyleSampleRecord {
  return {
    sourceChapterIndex: 1,
    pinned: false,
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  };
}

function createStreamingMockLlm(
  respond: (systemPrompt: string, userPrompt: string, callIndex: number) => string
): {
  llm: LlmClientPort;
  calls: Array<{ systemPrompt: string; userPrompt: string }>;
} {
  const calls: Array<{ systemPrompt: string; userPrompt: string }> = [];
  const llm: LlmClientPort = {
    generateTextForRole: async () => {
      throw new Error('unused');
    },
    generateStructuredJsonForRole: async () => {
      throw new Error('unused');
    },
    generateStreamForRole: async function* (_role, req): AsyncIterable<LlmStreamEvent> {
      const idx = calls.length;
      const sys = req.systemPrompt ?? '';
      const usr = req.userPrompt ?? '';
      calls.push({ systemPrompt: sys, userPrompt: usr });
      const text = respond(sys, usr, idx);
      yield { type: 'text', delta: text };
      yield {
        type: 'done',
        result: {
          text,
          reasoningText: '',
          model: 'mock-writer',
          providerId: 'mock',
          usage: EMPTY_USAGE,
          costUsd: 0.001,
          finishReason: 'stop'
        }
      };
    }
  };
  return { llm, calls };
}

function setupBook(targetChapterWords = 5000) {
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  const repo = new BookRepository(db);
  const book = repo.createBook({
    id: 'b-v5p0',
    title: '寒铁录',
    genrePreset: 'cn_xuanhuan',
    povMode: 'third_limited',
    targetTotalWords: 500_000,
    targetChapterWords,
    worldRulesJson: JSON.stringify({
      era_and_geography: '霜州边城，玄铁矿脉横贯南北。',
      hard_taboos: ['凡人不可徒手触碰未冷却的赤铁']
    }),
    masterOutlineJson: '{}',
    masterOutlineStatus: 'approved',
    styleProfileJson: JSON.stringify({
      bannedPhrases: ['仿佛世界都静止了']
    })
  });
  const vol = repo.createVolume({
    id: 'v-1',
    bookId: book.id,
    volumeIndex: 1,
    title: '矿城风雪',
    arcGoal: '立足边城',
    outlineJson: '{}',
    outlineStatus: 'approved',
    summaryText: '',
    budgetLimitUsd: null
  });
  const chapter = repo.createChapter({
    id: 'ch-1',
    volumeId: vol.id,
    chapterIndex: 1,
    title: '风雪暗巷',
    outlineBrief: '先搏杀后对峙再休整。',
    beatsJson: '[]',
    activeVersionId: null,
    status: 'planned',
    summaryShort: '',
    wordCount: 0
  });
  return { db, repo, book, vol, chapter };
}

describe('V5 P0: stable cache prefixes, dynamic style budget guard, and beat-level matching', () => {
  it('keeps systemPrompt byte-identical across draft, beat expansion, and targeted patch repair', async () => {
    const shared = {
      povMode: 'third_limited' as const,
      bannedPhrasesList: '眼神微眯、仿佛世界都静止了',
      styleFewShotSamples: '常驻标杆样章：雪粒敲打青瓦，铁灯忽明忽暗。',
      p0WorldRules: '世界铁律：凡人不可徒手触碰未冷却的赤铁。'
    };

    const draftPrompt = buildProseWriterPrompt({
      ...shared,
      minWords: 1200,
      maxWords: 1600,
      p2TriggeredLore: '【词条：黑铁司】负责边城巡检。',
      p1CharacterCardsAndSnapshots: '沈砚：守城人。',
      p2RollingSummaries: '暂无前情。',
      p3RagMemories: '无',
      p1OpenForeshadowing: '缺角铜秤',
      prevChapterTailProse: '上章尾段。',
      chapterIndex: 2,
      chapterTitle: '暗巷问刀',
      chapterBeatsFormatted: '节拍1'
    });

    const expandPrompt = buildBeatExpansionPrompt({
      ...shared,
      chapterIndex: 2,
      chapterTitle: '暗巷问刀',
      beatFormatted: '节拍1',
      currentDraft: '短稿。',
      currentWords: 3,
      minWords: 1100,
      maxWords: 1500,
      worldRulesAndLore: '【词条：黑铁司】负责边城巡检。',
      characterSnapshots: '沈砚：守城人。'
    });

    const patchPrompt = buildTargetedPatchRepairPrompt({
      ...shared,
      chapterIndex: 2,
      chapterTitle: '暗巷问刀',
      hunkIndex: 1,
      totalHunks: 1,
      targetText: '沈砚眼神微眯，冷冷盯着对方。',
      targetWords: 13,
      minWords: 10,
      maxWords: 40,
      issues: [
        {
          severity: 'major',
          category: 'ai_slop',
          quote: '眼神微眯',
          explanation: '命中禁词',
          fix_instruction: '改为具体肢体动作'
        }
      ],
      worldRulesAndLore: '【词条：黑铁司】负责边城巡检。',
      characterSnapshots: '沈砚：守城人。'
    });

    expect(expandPrompt.systemPrompt).toBe(draftPrompt.systemPrompt);
    expect(patchPrompt.systemPrompt).toBe(draftPrompt.systemPrompt);
    expect(expandPrompt.systemPrompt).toContain(shared.styleFewShotSamples);
    expect(expandPrompt.systemPrompt).toContain(shared.p0WorldRules);
    expect(expandPrompt.systemPrompt).not.toContain('1100');
    expect(patchPrompt.systemPrompt).not.toContain('40');

    // End-to-end through SceneWriter: initial draft, in-place beat expansion, and targeted patch repair
    const { db, book, chapter } = setupBook(4800);
    try {
      const promptVariables = {
        pov_mode: book.povMode,
        banned_phrases_list: shared.bannedPhrasesList,
        style_few_shot_samples: shared.styleFewShotSamples,
        p0_world_rules: shared.p0WorldRules,
        p1_character_cards_and_snapshots: '沈砚：守城人。',
        p1_open_foreshadowing: '缺角铜秤',
        p2_triggered_lore: '【动态词条：黑铁司】巡检矿区。',
        p2_rolling_summaries: '暂无前情',
        p3_rag_memories: '无',
        prev_chapter_tail_prose: '上章尾段。',
        chapter_mission: '任务'
      };
      const beats: SceneBeat[] = [
        {
          beat_index: 1,
          scene_location: '风雪窄巷',
          pov_character: '沈砚',
          characters_present: ['沈砚'],
          goal_and_conflict: '试探来者意图',
          information_delta: '确认来者来自黑铁司',
          forbidden_spoilers: [],
          target_words: 2400
        },
        {
          beat_index: 2,
          scene_location: '矿棚后门',
          pov_character: '沈砚',
          characters_present: ['沈砚'],
          goal_and_conflict: '脱身离开',
          information_delta: '得知矿洞封闭',
          forbidden_spoilers: [],
          target_words: 2400
        }
      ];

      const { llm, calls } = createStreamingMockLlm((_sys, user, idx) => {
        if (user.includes('【局部定点修补】')) {
          return '沈砚指腹扣紧刀柄，目光沉静地扫过对方肩侧。';
        }
        if (user.includes('【原地深耕扩写】')) {
          return '雪粒顺着檐口灌进窄巷。' + '扩'.repeat(2300);
        }
        return idx === 0 ? '初稿偏短。' : '雪夜推进。' + '写'.repeat(2300);
      });

      const writer = new SceneWriter(llm, { sleep: async () => undefined });
      await writer.writeChapter({
        book,
        chapter,
        promptVariables,
        beats,
        segmented: true,
        autoExpandUnderLength: true,
        minChapterWords: 4500,
        interCallDelayMs: 0
      });

      const paraA = '第一段平静铺垫夜色中的边城石阶与灯笼微光。'.repeat(12);
      const paraB = '第二段里沈砚眼神微眯，盯着来客袖口沾着的赤铁碎屑。';
      const paraC = '第三段他侧身让过门框，听见远处矿钟闷响了三声。'.repeat(12);
      const originalDraft = [paraA, paraB, paraC].join('\n\n');

      const repairOut = await writer.repairDraft({
        book,
        chapter,
        promptVariables,
        beats,
        originalDraft,
        criticIssues: [
          {
            severity: 'major',
            category: 'ai_slop',
            quote: '沈砚眼神微眯',
            explanation: '命中禁词',
            fix_instruction: '改成具体动作'
          }
        ],
        overallRepairPrompt: null,
        localRuleWarnings: ['命中禁词：眼神微眯'],
        minChapterWords: 200,
        autoExpandUnderLength: false,
        interCallDelayMs: 0
      });

      expect(repairOut.repairMode).toBe('targeted_patch');
      const expandCall = calls.find((c) => c.userPrompt.includes('【原地深耕扩写】'));
      const patchCall = calls.find((c) => c.userPrompt.includes('【局部定点修补】'));
      expect(expandCall).toBeDefined();
      expect(patchCall).toBeDefined();
      // Initial draft, beat expansion, and targeted patch ALL share exact byte-identical systemPrompt
      expect(expandCall!.systemPrompt).toBe(calls[0]!.systemPrompt);
      expect(patchCall!.systemPrompt).toBe(calls[0]!.systemPrompt);
      // p0_world_rules lives in systemPrompt and is not duplicated inside userPrompt
      expect(expandCall!.userPrompt).not.toContain(shared.p0WorldRules);
      expect(patchCall!.userPrompt).not.toContain(shared.p0WorldRules);
      expect(expandCall!.userPrompt).toContain('【动态词条：黑铁司】');
      expect(patchCall!.userPrompt).toContain('【动态词条：黑铁司】');
    } finally {
      db.close();
    }
  });

  it('drops dynamic_style_samples instead of silently injecting when ContextAssembler budget is tight', async () => {
    const { db, repo, book } = setupBook(5000);
    try {
      repo.upsertStyleSample(
        makeStyleSample({
          id: 'dyn-action',
          title: '雪巷搏杀样章',
          sceneTag: 'action',
          content: '长刀劈裂寒雾，震得虎口发麻，他顺势翻滚贴地避开伏击剑光。'.repeat(12),
          pinned: false,
          enabled: true
        })
      );
      repo.createChapter({
        id: 'ch-2',
        volumeId: 'v-1',
        chapterIndex: 2,
        title: '雪巷伏击',
        outlineBrief: '黑衣人拔刀伏击追击，展开激烈搏杀。',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      const assembler = new ContextAssembler(repo);
      // Mid-tight window (120 <= remaining < 200): clamps & truncates to fit rather than inflating to 200 and dropping
      repo.deleteStyleSample('dyn-action');
      const withoutSample = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        totalInputBudgetTokens: 16_000
      });
      repo.upsertStyleSample(
        makeStyleSample({
          id: 'dyn-action',
          title: '雪巷搏杀样章',
          sceneTag: 'action',
          content: '长刀劈裂寒雾，震得虎口发麻，他顺势翻滚贴地避开伏击剑光。'.repeat(12),
          pinned: false,
          enabled: true
        })
      );
      const midTightBudget = Math.max(500, withoutSample.manifest.totalUsedTokens + 160);
      const expectedRemaining = midTightBudget - withoutSample.manifest.totalUsedTokens;
      expect(expectedRemaining).toBeGreaterThanOrEqual(120);
      expect(expectedRemaining).toBeLessThan(200);
      const midTight = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        totalInputBudgetTokens: midTightBudget
      });
      const midAdmitted = midTight.manifest.items.find((i) => i.id === 'p2:dynamic_style_samples');
      expect(midAdmitted).toBeDefined();
      expect(midTight.promptVariables.dynamic_style_samples).toContain('雪巷搏杀样章');
      expect(midTight.manifest.totalUsedTokens).toBeLessThanOrEqual(midTightBudget);
      expect(midAdmitted!.tokenCount).toBeLessThanOrEqual(expectedRemaining);

      // Truly over-budget (remaining < 120): add constant P0 lore so P0 consumes nearly all of 500 tokens
      repo.upsertLoreEntry({
        id: 'p0-heavy-rule',
        category: 'rule',
        title: '玄铁重规',
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: '凡霜州守夜人皆须遵守矿脉禁令与玄铁冷却规程，违规者当即革职。'.repeat(10),
        constant: true,
        selective: false,
        insertionOrder: 1,
        tokenEstimate: 0,
        unlockedChapterIndex: 0,
        enabled: true
      });
      const tight = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        totalInputBudgetTokens: 500
      });

      expect(tight.promptVariables.dynamic_style_samples).toBeUndefined();
      expect(tight.manifest.items.some((i) => i.id === 'p2:dynamic_style_samples')).toBe(false);
      const dropped = tight.manifest.droppedItems.find(
        (i) => i.id === 'p2:dynamic_style_samples'
      );
      expect(dropped).toBeDefined();
      expect(dropped!.dropReason).toBe('budget_exceeded');

      // When budget is roomy, admission flag enables BOTH manifest.items and promptVariables.dynamic_style_samples
      const roomy = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        totalInputBudgetTokens: 16_000
      });
      const admitted = roomy.manifest.items.find((i) => i.id === 'p2:dynamic_style_samples');
      expect(admitted).toBeDefined();
      expect(roomy.manifest.droppedItems.some((i) => i.id === 'p2:dynamic_style_samples')).toBe(
        false
      );
      expect(roomy.promptVariables.dynamic_style_samples).toContain('雪巷搏杀样章');
      expect(roomy.manifest.tierUsage.p2).toBeGreaterThanOrEqual(admitted!.tokenCount);
    } finally {
      db.close();
    }
  });

  it('matches dynamic style samples per beat in writeSegmented while respecting budget cap', async () => {
    const { db, book, chapter } = setupBook(5000);
    try {
      const styleSamples: StyleSampleRecord[] = [
        makeStyleSample({
          id: 's-pinned',
          title: '常驻腔调',
          sceneTag: 'general',
          content: '常驻锚点：冷铁敲在青石上，声音短促发闷。',
          pinned: true,
          enabled: true
        }),
        makeStyleSample({
          id: 's-action',
          title: '搏杀节拍样本',
          sceneTag: 'action',
          content: '刀光切开风雪，他借力翻身滚入石缝，肩头已渗出暗红。',
          pinned: false,
          enabled: true
        }),
        makeStyleSample({
          id: 's-dialogue',
          title: '对峙对话样本',
          sceneTag: 'dialogue',
          content: '“账目少了一页。”他敲了敲桌面，“你猜谁先沉不住气？”',
          pinned: false,
          enabled: true
        }),
        makeStyleSample({
          id: 's-disabled',
          title: '禁用搏杀样本',
          sceneTag: 'action',
          content: '这条禁用样本不应出现在任何节拍。',
          pinned: false,
          enabled: false
        })
      ];

      const beats: SceneBeat[] = [
        {
          beat_index: 1,
          scene_location: '风雪窄巷',
          pov_character: '沈砚',
          characters_present: ['沈砚'],
          goal_and_conflict: '黑衣人拔刀伏击追击，展开贴身搏杀与格挡反杀。',
          information_delta: '敌方持有边城通行令',
          forbidden_spoilers: [],
          target_words: 1700
        },
        {
          beat_index: 2,
          scene_location: '茶楼雅间',
          pov_character: '沈砚',
          characters_present: ['沈砚', '周执事'],
          goal_and_conflict: '围绕账目展开质问、冷笑与潜台词对话试探交锋。',
          information_delta: '周执事隐瞒了矿册缺页',
          forbidden_spoilers: [],
          target_words: 1700
        },
        {
          beat_index: 3,
          scene_location: '客栈客房',
          pov_character: '沈砚',
          characters_present: ['沈砚'],
          goal_and_conflict: '熄灯休息，整理明日启程包裹。',
          information_delta: '无',
          forbidden_spoilers: [],
          target_words: 1600
        }
      ];

      const promptVariables = {
        pov_mode: book.povMode,
        banned_phrases_list: '眼神微眯',
        style_few_shot_samples: '常驻锚点：冷铁敲在青石上，声音短促发闷。',
        dynamic_style_samples: '章级兜底不应覆盖节拍级匹配',
        p0_world_rules: '凡人不可徒手触碰赤铁。',
        p1_character_cards_and_snapshots: '沈砚：守城人。',
        p1_open_foreshadowing: '缺角铜秤',
        p2_triggered_lore: '黑铁司',
        p2_rolling_summaries: '暂无前情',
        p3_rag_memories: '无',
        prev_chapter_tail_prose: '上章尾段。',
        chapter_mission: '任务'
      };

      const { llm, calls } = createStreamingMockLlm(() => '正文'.repeat(900));
      const writer = new SceneWriter(llm, { sleep: async () => undefined });
      await writer.writeChapter({
        book,
        chapter,
        promptVariables,
        beats,
        styleSamples,
        dynamicStyleMaxTokens: 400,
        segmented: true,
        autoExpandUnderLength: false,
        interCallDelayMs: 0
      });

      expect(calls).toHaveLength(3);
      // Byte-identical systemPrompt across all 3 beats
      expect(calls[1]!.systemPrompt).toBe(calls[0]!.systemPrompt);
      expect(calls[2]!.systemPrompt).toBe(calls[0]!.systemPrompt);
      expect(calls[0]!.systemPrompt).toContain('常驻锚点：冷铁敲在青石上');
      // Beat 1 gets action sample only
      expect(calls[0]!.userPrompt).toContain('搏杀节拍样本');
      expect(calls[0]!.userPrompt).not.toContain('对峙对话样本');
      expect(calls[0]!.userPrompt).not.toContain('禁用搏杀样本');
      // Beat 2 gets dialogue sample only
      expect(calls[1]!.userPrompt).toContain('对峙对话样本');
      expect(calls[1]!.userPrompt).not.toContain('搏杀节拍样本');
      // Beat 3 matches neither action nor dialogue
      expect(calls[2]!.userPrompt).not.toContain('搏杀节拍样本');
      expect(calls[2]!.userPrompt).not.toContain('对峙对话样本');
      expect(calls[2]!.userPrompt).not.toContain('章级兜底不应覆盖节拍级匹配');

      // When budget cap is exhausted (0 or < 120), NO beat injects dynamic samples
      const zeroBudget = createStreamingMockLlm(() => '正文'.repeat(900));
      await new SceneWriter(zeroBudget.llm, { sleep: async () => undefined }).writeChapter({
        book,
        chapter,
        promptVariables,
        beats,
        styleSamples,
        dynamicStyleMaxTokens: 0,
        segmented: true,
        autoExpandUnderLength: false,
        interCallDelayMs: 0
      });
      for (const call of zeroBudget.calls) {
        expect(call.userPrompt).not.toContain('搏杀节拍样本');
        expect(call.userPrompt).not.toContain('对峙对话样本');
        expect(call.userPrompt).not.toContain('章级兜底不应覆盖节拍级匹配');
      }

      // General non-pinned fallback on a neutral beat still honors budget cap
      const generalOnly = [
        makeStyleSample({
          id: 's-gen',
          title: '通用白描样本',
          sceneTag: 'general',
          content: '木门轻合，炉灰里最后一点余红暗了下去，院中风停了。'.repeat(8),
          pinned: false,
          enabled: true
        })
      ];
      const genSel = selectDynamicStyleSamples({
        samples: generalOnly,
        seedText: '熄灯休息，整理明日启程包裹。\n客栈客房',
        maxCount: 2,
        maxTokens: 150
      });
      expect(genSel.selected).toHaveLength(1);
      expect(genSel.matchedTags).toEqual(['general']);
      expect(genSel.tokenCount).toBeGreaterThan(0);
      expect(genSel.tokenCount).toBeLessThanOrEqual(150);
    } finally {
      db.close();
    }
  });

  it('forwards dynamicStyleMaxTokens through ChapterPipeline (dropped tight budget vs resume at write with roomy budget)', async () => {
    const { db, repo, book, vol, chapter } = setupBook(5000);
    try {
      const beats: SceneBeat[] = [
        {
          beat_index: 1,
          scene_location: '风雪窄巷',
          pov_character: '沈砚',
          characters_present: ['沈砚'],
          goal_and_conflict: '黑衣人拔刀伏击追击，展开激烈搏杀。',
          information_delta: '确认敌方身份',
          forbidden_spoilers: [],
          target_words: 2500
        },
        {
          beat_index: 2,
          scene_location: '茶楼雅间',
          pov_character: '沈砚',
          characters_present: ['沈砚'],
          goal_and_conflict: '围绕账目展开质问与对峙对话交锋。',
          information_delta: '得知矿册缺页',
          forbidden_spoilers: [],
          target_words: 2500
        }
      ];
      const seededChapter = repo.updateChapter(chapter.id, {
        beatsJson: JSON.stringify(beats)
      });

      repo.upsertStyleSample(
        makeStyleSample({
          id: 'p-anchor',
          title: '常驻腔调锚点',
          sceneTag: 'general',
          content: '常驻标杆：铁器叩石，冷冽短促。',
          pinned: true,
          enabled: true
        })
      );
      repo.upsertStyleSample(
        makeStyleSample({
          id: 'd-act',
          title: '管道搏杀样本',
          sceneTag: 'action',
          content: '长刀切开寒雾，他翻身避开剑锋反杀突围。'.repeat(10),
          pinned: false,
          enabled: true
        })
      );
      repo.upsertStyleSample(
        makeStyleSample({
          id: 'd-dlg',
          title: '管道对峙样本',
          sceneTag: 'dialogue',
          content: '“账目是谁改的？”他冷笑反问，“你还要装到几时？”'.repeat(10),
          pinned: false,
          enabled: true
        })
      );

      const makePipelineLlm = () => {
        const writerCalls: Array<{ systemPrompt: string; userPrompt: string }> = [];
        const llm: LlmClientPort = {
          generateTextForRole: async () => {
            throw new Error('unused');
          },
          generateStructuredJsonForRole: async (role, req) => {
            if (role === 'critic') {
              const data = {
                total_score: 90,
                passed: true,
                dimension_scores: {
                  world_consistency: 27,
                  character_ooc_and_info_gap: 23,
                  pacing_and_transition: 22,
                  prose_style_and_pov: 18
                },
                issues: [],
                overall_repair_prompt: null
              };
              return {
                data: req.schema.parse(data),
                rawText: JSON.stringify(data),
                model: 'mock-critic',
                providerId: 'mock',
                usage: EMPTY_USAGE,
                costUsd: 0.001,
                latencyMs: 1
              } as unknown as LlmStructuredJsonResponse<never>;
            }
            const data = {
              chapter_summary_short: '本章推进结束。',
              timeline_event: {
                story_time_label: '第1日夜',
                location: '风雪窄巷',
                event_summary: '完成试探与对峙',
                participant_character_ids: []
              },
              character_deltas: [],
              foreshadowing_updates: [],
              new_characters: [],
              new_lore_candidates: []
            };
            return {
              data: req.schema.parse(data),
              rawText: JSON.stringify(data),
              model: 'mock-extract',
              providerId: 'mock',
              usage: EMPTY_USAGE,
              costUsd: 0.001,
              latencyMs: 1
            } as unknown as LlmStructuredJsonResponse<never>;
          },
          generateStreamForRole: async function* (_role, req) {
            writerCalls.push({
              systemPrompt: req.systemPrompt ?? '',
              userPrompt: req.userPrompt ?? ''
            });
            const text = '沈砚踏雪前行，神色沉静。'.repeat(230);
            yield { type: 'text', delta: text };
            yield {
              type: 'done',
              result: {
                text,
                reasoningText: '',
                model: 'mock-writer',
                providerId: 'mock',
                usage: EMPTY_USAGE,
                costUsd: 0.001,
                finishReason: 'stop'
              }
            };
          }
        };
        return { llm, writerCalls };
      };

      // Case A: tight budget (remaining < 120 via heavy constant P0 lore) forces p2:dynamic_style_samples into droppedItems -> 0-budget reaches SceneWriter
      repo.upsertLoreEntry({
        id: 'p0-pipe-heavy',
        category: 'rule',
        title: '边城铁规',
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: '霜州守夜人每逢换班必查玄铁炉火与通行牌，违律者即刻除名。'.repeat(10),
        constant: true,
        selective: false,
        insertionOrder: 1,
        tokenEstimate: 0,
        unlockedChapterIndex: 0,
        enabled: true
      });
      const tightRun = makePipelineLlm();
      const tightRes = await new ChapterPipeline(tightRun.llm, {
        sleep: async () => undefined
      }).runChapter({
        repo,
        book,
        volume: vol,
        chapter: seededChapter,
        runId: 'run-tight',
        startStage: 'write',
        options: {
          inputBudgetTokens: 500,
          autoExpandUnderLength: false,
          enableVolumeSummary: false,
          interStageDelayMs: 0
        }
      });
      expect(tightRes.outcome).toBe('finalized');
      if (tightRes.outcome !== 'finalized') {
        throw new Error('Expected finalized outcome');
      }
      const tightManifest = JSON.parse(tightRes.version.contextManifestJson) as {
        droppedItems: Array<{ id: string; dropReason: string }>;
      };
      expect(
        tightManifest.droppedItems.some(
          (item) => item.id === 'p2:dynamic_style_samples' && item.dropReason === 'budget_exceeded'
        )
      ).toBe(true);
      expect(tightRun.writerCalls).toHaveLength(2);
      for (const call of tightRun.writerCalls) {
        expect(call.systemPrompt).toContain('常驻标杆：铁器叩石');
        expect(call.userPrompt).not.toContain('管道搏杀样本');
        expect(call.userPrompt).not.toContain('管道对峙样本');
      }

      // Case B: roomy budget + resume at stage === 'write' dispatches beat-specific dynamic style samples
      const ch2 = repo.createChapter({
        id: 'ch-resume',
        volumeId: vol.id,
        chapterIndex: 2,
        title: '暗巷再会',
        outlineBrief: '先搏杀后对话。',
        beatsJson: JSON.stringify(beats),
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
      const roomyRun = makePipelineLlm();
      const roomyRes = await new ChapterPipeline(roomyRun.llm, {
        sleep: async () => undefined
      }).runChapter({
        repo,
        book,
        volume: vol,
        chapter: ch2,
        runId: 'run-roomy',
        startStage: 'write',
        options: {
          inputBudgetTokens: 16_000,
          autoExpandUnderLength: false,
          enableVolumeSummary: false,
          interStageDelayMs: 0
        }
      });
      expect(roomyRes.outcome).toBe('finalized');
      expect(roomyRun.writerCalls).toHaveLength(2);
      expect(roomyRun.writerCalls[1]!.systemPrompt).toBe(roomyRun.writerCalls[0]!.systemPrompt);
      expect(roomyRun.writerCalls[0]!.userPrompt).toContain('管道搏杀样本');
      expect(roomyRun.writerCalls[0]!.userPrompt).not.toContain('管道对峙样本');
      expect(roomyRun.writerCalls[1]!.userPrompt).toContain('管道对峙样本');
      expect(roomyRun.writerCalls[1]!.userPrompt).not.toContain('管道搏杀样本');
    } finally {
      db.close();
    }
  });
});
