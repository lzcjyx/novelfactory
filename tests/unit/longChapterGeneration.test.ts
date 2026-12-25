import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  LlmBaseRequest,
  LlmClientPort,
  LlmStreamEvent,
  LlmStructuredJsonRequest,
  LlmStructuredJsonResponse,
  LlmTextResponse
} from '@main/domain/ports';
import {
  BeatPlanner,
  CriticGate,
  SceneWriter,
  rebalanceBeatTargetWords
} from '@main/domain/pipeline';
import {
  buildBeatExpansionPrompt,
  buildBeatPlannerPrompt,
  buildCriticRepairPrompt,
  buildVolumeChapterArcsPrompt
} from '@main/domain/prompts';
import { analyzeStyle, countProseWords } from '@main/domain/style/styleGuard';
import {
  CreateBookInputSchema,
  type SceneBeat
} from '@shared/contracts/pipeline';
import {
  DEFAULT_TARGET_CHAPTER_WORDS,
  GENRE_PRESETS,
  LONG_CHAPTER_WORD_THRESHOLD
} from '@shared/presets/genres';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';

const USAGE = {
  promptTokens: 200,
  completionTokens: 400,
  reasoningTokens: 100,
  cachedTokens: 0,
  totalTokens: 600
};

function makeFakeLlm(handlers: {
  onText?: (role: string, req: LlmBaseRequest) => Promise<LlmTextResponse>;
  onJson?: (
    role: string,
    req: LlmStructuredJsonRequest<unknown>
  ) => Promise<LlmStructuredJsonResponse<unknown>>;
  onStream?: (role: string, req: LlmBaseRequest) => AsyncIterable<LlmStreamEvent>;
}): LlmClientPort {
  return {
    async generateTextForRole(role, req) {
      if (!handlers.onText) throw new Error(`Unexpected text call: ${role}`);
      return handlers.onText(role, req);
    },
    async generateStructuredJsonForRole(role, req) {
      if (!handlers.onJson) throw new Error(`Unexpected json call: ${role}`);
      const res = await handlers.onJson(role, req as LlmStructuredJsonRequest<unknown>);
      return { ...res, data: req.schema.parse(res.data) };
    },
    generateStreamForRole(role, req) {
      if (!handlers.onStream) throw new Error(`Unexpected stream call: ${role}`);
      return handlers.onStream(role, req);
    }
  };
}

function makeParagraphs(count: number, unit: string): string {
  return Array.from({ length: count }, (_, idx) => `${unit}${idx + 1}。`).join('\n\n');
}

describe('Long Web-Novel Chapter Generation (>= 5000 words)', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) db.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupBook(targetChapterWords = 5500) {
    const dir = mkdtempSync(join(tmpdir(), 'nf-long-ch-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const book = repo.createBook({
      id: 'book-long',
      title: '长夜问鼎',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_000_000,
      targetChapterWords,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'vol-1',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '立身破局',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const chapter = repo.createChapter({
      id: 'ch-1',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '风雨入城',
      outlineBrief: '多线冲突铺开。',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'planned',
      summaryShort: '',
      wordCount: 0
    });
    return { repo, book, vol, chapter };
  }

  const basePromptVars = {
    pov_mode: 'third_limited' as const,
    banned_phrases_list: '',
    style_few_shot_samples: '',
    p0_world_rules: '硬规则',
    p1_character_cards_and_snapshots: '主角：林远',
    p1_open_foreshadowing: '旧玉佩',
    p2_triggered_lore: '',
    p2_rolling_summaries: '',
    p3_rag_memories: '',
    prev_chapter_tail_prose: '上一章尾声。',
    chapter_mission: '任务'
  };

  it('defaults new books and all genre presets to 5000+ words per chapter', () => {
    expect(DEFAULT_TARGET_CHAPTER_WORDS).toBeGreaterThanOrEqual(5000);
    expect(LONG_CHAPTER_WORD_THRESHOLD).toBe(5000);
    expect(CreateBookInputSchema.parse({ title: '测试长篇' }).targetChapterWords).toBe(
      DEFAULT_TARGET_CHAPTER_WORDS
    );
    for (const preset of Object.values(GENRE_PRESETS)) {
      expect(preset.defaultChapterWords).toBeGreaterThanOrEqual(5000);
    }
  });

  it('rebalances beat target_words and renders dynamic 5000+ prompts without hardcoded 700-word anchor', async () => {
    const underBeats: SceneBeat[] = [1, 2, 3, 4, 5].map((idx) => ({
      beat_index: idx,
      scene_location: `场景${idx}`,
      pov_character: '林远',
      characters_present: ['林远'],
      goal_and_conflict: '交锋',
      information_delta: '线索',
      forbidden_spoilers: [],
      target_words: 700
    }));

    const scaled = rebalanceBeatTargetWords(underBeats, 5500);
    const scaledSum = scaled.reduce((acc, b) => acc + b.target_words, 0);
    expect(scaledSum).toBeGreaterThanOrEqual(5500);
    expect(scaled.map((b) => b.beat_index)).toEqual([1, 2, 3, 4, 5]);

    const overBeats = underBeats.map((b) => ({ ...b, target_words: 2500 }));
    const clamped = rebalanceBeatTargetWords(overBeats, 5500);
    expect(clamped.reduce((acc, b) => acc + b.target_words, 0)).toBeLessThan(8000);

    expect(rebalanceBeatTargetWords([], 5500)).toEqual([]);

    const p2 = buildVolumeChapterArcsPrompt({
      genrePreset: 'cn_xuanhuan',
      worldRulesCompact: '',
      previousVolumesSummary: '',
      volumeIndex: 1,
      volumeTitle: '卷一',
      startChapterIndex: 1,
      chapterCount: 3,
      targetChapterWords: 5500,
      volumeArcGoal: '破局',
      transitionHook: '',
      activeCharacterSnapshots: '',
      openForeshadowingList: ''
    });
    expect(p2.userPrompt).toContain('5000字以上长章容量');

    const p3 = buildBeatPlannerPrompt({
      genrePreset: 'cn_xuanhuan',
      prevChapterIndex: 0,
      prevChapterTailProse: '',
      chapterIndex: 1,
      chapterTitle: '夜雨',
      chapterOutlineBrief: '细纲',
      targetChapterWords: 5500,
      featuredCharacterSnapshots: '',
      triggeredLoreCompact: ''
    });
    expect(p3.userPrompt).not.toContain('"target_words": 700');
    expect(p3.userPrompt).toContain('target_words');

    const { book, chapter } = setupBook(5500);
    const planner = new BeatPlanner(
      makeFakeLlm({
        async onJson() {
          return {
            data: { continuity_warning: null, beats: underBeats },
            rawText: '{}',
            repaired: false,
            model: 'mock',
            providerId: 'mock',
            usage: USAGE,
            costUsd: 0
          };
        }
      })
    );
    const planned = await planner.plan({
      book,
      chapter,
      prevChapterTailProse: '',
      featuredCharacterSnapshots: '',
      triggeredLoreCompact: ''
    });
    expect(planned.result.beats.reduce((a, b) => a + b.target_words, 0)).toBeGreaterThanOrEqual(5500);
  });

  it('StyleGuard and CriticGate enforce hard minWordCount floor even when LLM lies passed=true', async () => {
    const shortProse = '林远推开石门，冷雨扑面而来。';
    const sg = analyzeStyle({
      prose: shortProse,
      povMode: 'third_limited',
      targetChapterWords: 5500,
      minWordCount: 5000
    });
    expect(sg.passed).toBe(false);
    expect(sg.wordCountDeviation?.withinTolerance).toBe(false);
    expect(sg.warnings.some((w) => w.includes('字数未达硬性下限'))).toBe(true);

    const sgOnlyMin = analyzeStyle({
      prose: shortProse,
      povMode: 'third_limited',
      minWordCount: 5000
    });
    expect(sgOnlyMin.passed).toBe(false);
    expect(sgOnlyMin.wordCountDeviation?.targetWords).toBe(5000);

    const { book, chapter } = setupBook(5500);
    const gate = new CriticGate(
      makeFakeLlm({
        async onJson() {
          return {
            data: {
              total_score: 94,
              passed: true,
              dimension_scores: {
                world_consistency: 28,
                character_ooc_and_info_gap: 24,
                pacing_and_transition: 24,
                prose_style_and_pov: 18
              },
              issues: [],
              overall_repair_prompt: null
            },
            rawText: '{}',
            repaired: false,
            model: 'mock-critic',
            providerId: 'mock',
            usage: USAGE,
            costUsd: 0
          };
        }
      })
    );

    const out = await gate.evaluate({
      book,
      chapter,
      draftProse: shortProse,
      beats: [],
      worldAndLoreFacts: '',
      characterSnapshotsFacts: '',
      prevChapterTailSummary: '',
      passThreshold: 75
    });
    expect(out.report.passed).toBe(false);
    expect(out.report.criticalCount).toBe(1);
    expect(out.report.issues[0]?.explanation).toContain('5000');
    expect(out.report.overall_repair_prompt).toContain('5000');
  });

  it('SceneWriter expands under-length beats, passes roadmap/opening anchor, guards against shrinking, and triggers post-assembly floor pass', async () => {
    const { book, chapter } = setupBook(5500);
    const beats: SceneBeat[] = [1, 2, 3].map((idx) => ({
      beat_index: idx,
      scene_location: `地点${idx}`,
      pov_character: '林远',
      characters_present: ['林远'],
      goal_and_conflict: `目标${idx}`,
      information_delta: `线索${idx}`,
      forbidden_spoilers: [],
      target_words: 1900
    }));

    const seenPrompts: string[] = [];
    const textDeltas: string[] = [];
    const unit20 = '风穿过回廊，青灯微晃映出林远衣襟尘土。'; // 20 chars

    const llm = makeFakeLlm({
      async *onStream(_role, req) {
        const prompt = req.userPrompt ?? '';
        seenPrompts.push(prompt);
        const isExpand = prompt.includes('原地深耕扩写');
        let text: string;
        if (prompt.includes('[当前正在撰写] 节拍1') && !isExpand) {
          // Beat 1 initial draft: ~1350 chars (< 1710 minWords) -> triggers expand
          text = makeParagraphs(50, `第一拍${unit20}`);
        } else if (isExpand && prompt.includes('第一拍') && !prompt.includes('第二拍')) {
          // Beat 1 expand #1: accidentally shorter! Must NOT overwrite beat 1 draft.
          text = makeParagraphs(20, '短稿');
        } else if (prompt.includes('[当前正在撰写] 节拍2') && !isExpand) {
          // Beat 2 initial draft: ~1560 chars -> triggers expand
          text = makeParagraphs(60, `第二拍${unit20}`);
        } else if (prompt.includes('[当前正在撰写] 节拍3') && !isExpand) {
          // Beat 3 initial draft: ~1040 chars -> triggers expand
          text = makeParagraphs(40, `第三拍${unit20}`);
        } else {
          // Beat 2 / Beat 3 / post-assembly expansion: push cleanly to target
          text = makeParagraphs(90, `足量${unit20}`);
        }
        yield { type: 'text', delta: text };
        yield {
          type: 'done',
          result: { text, model: 'mock-w', providerId: 'mock', usage: USAGE, costUsd: 0.01 }
        };
      }
    });

    const writer = new SceneWriter(llm);
    const out = await writer.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats,
      callbacks: {
        onTextDelta: (d) => textDeltas.push(d)
      }
    });

    expect(out.segmented).toBe(true);
    expect(out.wordCount).toBeGreaterThanOrEqual(5000);
    // Beat 1 shorter expand did not replace the longer initial draft
    expect(out.contentMd).toContain('第一拍');
    expect(out.contentMd).not.toContain('短稿');
    // Beat 2 saw roadmap marking beat 1 completed
    const beat2Prompt = seenPrompts.find(
      (p) => p.includes('[当前正在撰写] 节拍2') && !p.includes('原地深耕扩写')
    );
    expect(beat2Prompt).toContain('[已完成] 节拍1');
    // Beat 3 (segments.length >= 2) saw opening anchor from beat 1
    const beat3Prompt = seenPrompts.find(
      (p) => p.includes('[当前正在撰写] 节拍3') && !p.includes('原地深耕扩写')
    );
    expect(beat3Prompt).toContain('本章开篇锚点');
    // Duplicate in-place rewrite drafts were NOT appended to live onTextDelta
    expect(textDeltas.join('')).not.toContain('短稿');
  });

  it('SceneWriter.repairDraft refuses compression shrinkage by running chunk expansion when repaired draft falls below 5000 words', async () => {
    const { book, chapter } = setupBook(5500);
    const longOriginal = makeParagraphs(190, '林远沿着石阶稳步上行，耳畔风声如锯，掌心玉佩温热不散。');
    expect(countProseWords(longOriginal)).toBeGreaterThanOrEqual(5000);
    expect(countProseWords(longOriginal)).toBeLessThanOrEqual(6875);

    let callCount = 0;
    const llm = makeFakeLlm({
      async *onStream(_role, req) {
        callCount += 1;
        const prompt = req.userPrompt ?? '';
        let text: string;
        if (callCount === 1) {
          expect(prompt).toContain('严禁把已有场景缩写');
          // Simulate an LLM compressing the whole draft down to ~1800 words during repair
          text = makeParagraphs(75, '林远听见门内传来低沉咳嗽声，手指悄然搭上腰间刀柄。');
        } else {
          expect(prompt).toContain('原地深耕扩写');
          text = makeParagraphs(95, '林远停步侧耳倾听，廊下积水滴答作响，木门缝里透出昏黄灯火与药苦味。');
        }
        yield { type: 'text', delta: text };
        yield {
          type: 'done',
          result: { text, model: 'mock-w', providerId: 'mock', usage: USAGE, costUsd: 0.01 }
        };
      }
    });

    const writer = new SceneWriter(llm);
    const out = await writer.repairDraft({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: [],
      originalDraft: longOriginal,
      criticIssues: [
        {
          severity: 'major',
          category: 'ooc',
          quote: '稳步上行',
          explanation: '节奏偏平',
          fix_instruction: '增加悬念'
        }
      ],
      overallRepairPrompt: '修顺节奏',
      localRuleWarnings: []
    });

    expect(callCount).toBeGreaterThan(1);
    expect(out.wordCount).toBeGreaterThanOrEqual(5000);

    const expandPrompt = buildBeatExpansionPrompt({
      povMode: 'third_limited',
      bannedPhrasesList: '眼神微眯',
      chapterIndex: 1,
      chapterTitle: '风雨入城',
      beatFormatted: '节拍1',
      currentDraft: '短稿',
      currentWords: 2,
      minWords: 1200,
      maxWords: 1500,
      prevContextTail: '前文尾',
      nextContextHead: '后文头'
    });
    expect(expandPrompt.userPrompt).toContain('前文尾');
    expect(expandPrompt.userPrompt).toContain('后文头');

    const repairPrompt = buildCriticRepairPrompt({
      povMode: 'third_limited',
      bannedPhrasesList: '',
      minWords: 5000,
      maxWords: 6500,
      chapterIndex: 1,
      chapterTitle: '风雨入城',
      originalDraft: '原稿',
      criticIssues: [],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      worldRulesAndLore: '',
      characterSnapshots: '',
      beatsFormatted: ''
    });
    expect(repairPrompt.userPrompt).toContain('严禁把已有场景缩写');
  });

  it('tightens over-length chapters during repairDraft, trims surplus beat budgets, spreads post-assembly shortfall, preserves model/providerId, and flags long-chapter cliché modifiers', async () => {
    const { book, chapter } = setupBook(5500);

    // 1. Over-budget beat plan (+30% -> 7,150 vs 5,500) is clamped back toward ~5,830
    const bloatedBeats: SceneBeat[] = [1, 2, 3, 4, 5].map((idx) => ({
      beat_index: idx,
      scene_location: `场景${idx}`,
      pov_character: '林远',
      characters_present: ['林远'],
      goal_and_conflict: '交锋',
      information_delta: '线索',
      forbidden_spoilers: [],
      target_words: 1430
    }));
    const clampedTotal = rebalanceBeatTargetWords(bloatedBeats, 5500).reduce(
      (a, b) => a + b.target_words,
      0
    );
    expect(clampedTotal).toBeGreaterThanOrEqual(5500);
    expect(clampedTotal).toBeLessThanOrEqual(6100);

    // 2. repairDraft on a 9,300-word over-length draft anchors to [5225, 6875], NOT [6875, 8594]
    const overDraft = makeParagraphs(380, '林远推开厚重木门，檐角冰棱坠落青石板，碎响震散院中寒雾。');
    expect(countProseWords(overDraft)).toBeGreaterThan(8500);
    let capturedRepairPrompt = '';
    let repairCalls = 0;
    const overRepairWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream(_role, req) {
          repairCalls += 1;
          capturedRepairPrompt = req.userPrompt ?? '';
          const tightened = makeParagraphs(200, '林远压住腰刀，沿檐影避开巡卒火把，贴墙滑入东厢暗角。');
          yield { type: 'text', delta: tightened };
          yield {
            type: 'done',
            result: { text: tightened, model: 'mock-w', providerId: 'mock', usage: USAGE, costUsd: 0.01 }
          };
        }
      })
    );
    const tightenedOut = await overRepairWriter.repairDraft({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: [],
      originalDraft: overDraft,
      criticIssues: [],
      overallRepairPrompt: '删去重复过场',
      localRuleWarnings: []
    });
    expect(repairCalls).toBe(1);
    expect(capturedRepairPrompt).toContain('篇幅收束纪律');
    expect(capturedRepairPrompt).toContain('5225 – 6875');
    expect(capturedRepairPrompt).not.toContain('严禁删减');
    expect(tightenedOut.wordCount).toBeGreaterThanOrEqual(5000);
    expect(tightenedOut.wordCount).toBeLessThanOrEqual(6875);

    // 3. writeChapter preserves real model/providerId when expansion yields no longer chunk ('unknown')
    const shortWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream(_role, req) {
          const isExpand = (req.userPrompt ?? '').includes('原地深耕扩写');
          const text = isExpand
            ? '更短。'
            : makeParagraphs(40, '林远侧耳听雨，廊灯摇曳不定。');
          yield { type: 'text', delta: text };
          yield {
            type: 'done',
            result: isExpand
              ? { text, model: 'unknown', providerId: 'unknown', usage: USAGE, costUsd: 0 }
              : { text, model: 'gemini-4-hydrogen', providerId: 'easycliproxyapi', usage: USAGE, costUsd: 0.01 }
          };
        }
      })
    );
    const preserved = await shortWriter.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: []
    });
    expect(preserved.model).toBe('gemini-4-hydrogen');
    expect(preserved.providerId).toBe('easycliproxyapi');

    // 4. writeSegmented emits anti-repeat + pace-tighten reminders when beat 1 overshoots,
    //    and spreads post-assembly shortfall across beats instead of dumping it onto beat 1
    const threeBeats: SceneBeat[] = [1, 2, 3].map((idx) => ({
      beat_index: idx,
      scene_location: `场${idx}`,
      pov_character: '林远',
      characters_present: ['林远'],
      goal_and_conflict: `冲${idx}`,
      information_delta: `线${idx}`,
      forbidden_spoilers: [],
      target_words: 1850
    }));
    const segPrompts: string[] = [];
    const paceWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream(_role, req) {
          const prompt = req.userPrompt ?? '';
          segPrompts.push(prompt);
          let text: string;
          if (prompt.includes('[当前正在撰写] 节拍1') && !prompt.includes('原地深耕扩写')) {
            text = makeParagraphs(120, '林远踏雪越墙，残钟在雾夜里嗡嗡震耳，靴底碾碎薄冰。'); // ~2760 words (huge surplus)
          } else {
            text = makeParagraphs(75, '林远扣紧袖中铜符，借廊柱遮掩望向院门两侧暗哨。'); // ~1725 words
          }
          yield { type: 'text', delta: text };
          yield {
            type: 'done',
            result: { text, model: 'mock-w', providerId: 'mock', usage: USAGE, costUsd: 0.01 }
          };
        }
      })
    );
    await paceWriter.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: threeBeats
    });
    expect(segPrompts[1]).toContain('无缝接力防复读');
    expect(segPrompts[1]).toContain('字数节奏收束提醒');

    const postPrompts: string[] = [];
    let expandCallNo = 0;
    const spreadWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream(_role, req) {
          const prompt = req.userPrompt ?? '';
          postPrompts.push(prompt);
          const isExpand = prompt.includes('原地深耕扩写');
          let text: string;
          if (!isExpand) {
            text = makeParagraphs(55, '林远蹲在墙根阴影里听着风雪声。'); // ~970 words (< 1665)
          } else if (!prompt.includes('本片段之后')) {
            // In-place beat expand returns only slightly longer (1100 words < 1665),
            // so total after 3 beats stays around ~3300 and MUST hit post-assembly pass.
            expandCallNo += 1;
            text = makeParagraphs(62, `扩${expandCallNo}林远屏息听风雪。`);
          } else {
            text = makeParagraphs(90, '林远指尖摩挲青砖裂纹，屏息等待远处巡卒脚步转过墙角。');
          }
          yield { type: 'text', delta: text };
          yield {
            type: 'done',
            result: { text, model: 'mock-w', providerId: 'mock', usage: USAGE, costUsd: 0.01 }
          };
        }
      })
    );
    await spreadWriter.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: threeBeats
    });
    const postExpandTargets = postPrompts
      .filter((p) => p.includes('原地深耕扩写') && p.includes('本片段之后'))
      .map((p) => Number(p.match(/必须 >= (\d+) 字/)?.[1] ?? '0'));
    expect(postExpandTargets.length).toBeGreaterThanOrEqual(1);
    for (const t of postExpandTargets) {
      // Spread across beats rather than demanding a single beat absorb the whole deficit
      expect(t).toBeLessThan(2600);
    }

    // 5. StyleGuard flags high-frequency 死死 / 骤然 / 猛地 in 8,000+ word chapters
    const longClichéProse = [
      ...Array.from({ length: 10 }, () => '他死死攥住剑柄，骤然转身，猛地挥刀劈落，院外风雪呼啸。'),
      ...Array.from({ length: 3 }, () => '烛火缓缓摇晃了一瞬，阴影斜落在窗纸上。'),
      ...Array.from({ length: 300 }, () => '雪片落在青石檐角，远处更梆敲过三声，灯油稳稳往下沉了一寸。')
    ].join('\n');
    const sg = analyzeStyle({
      prose: longClichéProse,
      povMode: 'third_limited',
      targetChapterWords: 8000
    });
    const repTokens = sg.repetitionIssues.map((r) => r.token);
    expect(repTokens).toContain('死死');
    expect(repTokens).toContain('骤然');
    expect(repTokens).toContain('猛地');
    expect(repTokens).not.toContain('缓缓');
  });

  it('retries mid-stream retryable drops and empty/truncated beats per beat without losing prior beats or retrying pre-chunk/non-retryable errors', async () => {
    const { book, chapter } = setupBook(5500);
    const twoBeats: SceneBeat[] = [1, 2].map((idx) => ({
      beat_index: idx,
      scene_location: `地点${idx}`,
      pov_character: '林远',
      characters_present: ['林远'],
      goal_and_conflict: `目标${idx}`,
      information_delta: `线${idx}`,
      forbidden_spoilers: [],
      target_words: 2700
    }));

    // 1. Mid-stream NETWORK_ERROR on beat 2 after emitting text recovers without losing beat 1 or duplicating live text deltas
    const warnings: string[] = [];
    const liveDeltas: string[] = [];
    let beat1Calls = 0;
    let beat2Calls = 0;
    const midStreamWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream(_role, req) {
          const prompt = req.userPrompt ?? '';
          if (prompt.includes('[当前正在撰写] 节拍1')) {
            beat1Calls += 1;
            const text = makeParagraphs(120, '第一拍林远按剑听雨，檐水连成珠帘。');
            yield { type: 'text', delta: text };
            yield { type: 'done', result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01 } };
            return;
          }
          beat2Calls += 1;
          if (beat2Calls === 1) {
            yield { type: 'text', delta: '残缺半段' };
            throw Object.assign(new Error('unexpected EOF'), {
              code: 'NETWORK_ERROR',
              retryable: true
            });
          }
          const text = makeParagraphs(120, '第二拍林远推门出廊，灯影在积水里摇晃。');
          yield { type: 'text', delta: text };
          yield {
            type: 'done',
            result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.02, finishReason: 'length' }
          };
        }
      }),
      { sleep: async () => undefined }
    );
    const recovered = await midStreamWriter.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: twoBeats,
      autoExpandUnderLength: false,
      callbacks: {
        onTextDelta: (d) => liveDeltas.push(d),
        onStyleWarning: (w) => warnings.push(w)
      }
    });
    expect(beat1Calls).toBe(1);
    expect(beat2Calls).toBe(2);
    expect(recovered.contentMd).toContain('第一拍');
    expect(recovered.contentMd).toContain('第二拍');
    expect(recovered.contentMd).not.toContain('残缺半段');
    // Live preview must not append the retried beat 2 text onto the failed partial chunk
    expect(liveDeltas.join('')).toContain('残缺半段');
    expect(liveDeltas.join('')).not.toContain('第二拍');
    expect(warnings.some((w) => w.includes('节拍 2 流式生成中断（NETWORK_ERROR）'))).toBe(true);
    expect(warnings.some((w) => w.includes('finish_reason=length'))).toBe(true);

    // 2. Pre-chunk retryable error is NOT retried by SceneWriter (ModelRouter owns pre-chunk retries)
    let preChunkAttempts = 0;
    const preChunkWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream() {
          preChunkAttempts += 1;
          throw Object.assign(new Error('503 before stream'), {
            code: 'SERVER_ERROR',
            retryable: true
          });
        }
      }),
      { sleep: async () => undefined }
    );
    await expect(
      preChunkWriter.writeChapter({
        book,
        chapter,
        promptVariables: basePromptVars,
        beats: twoBeats,
        autoExpandUnderLength: false
      })
    ).rejects.toThrow('503 before stream');
    expect(preChunkAttempts).toBe(1);

    // 3. Non-retryable mid-stream error fails immediately
    let nonRetryAttempts = 0;
    const authWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream() {
          nonRetryAttempts += 1;
          yield { type: 'reasoning', delta: '思考' };
          throw Object.assign(new Error('auth revoked'), {
            code: 'AUTH_ERROR',
            retryable: false
          });
        }
      }),
      { sleep: async () => undefined }
    );
    await expect(
      authWriter.writeChapter({
        book,
        chapter,
        promptVariables: basePromptVars,
        beats: twoBeats,
        autoExpandUnderLength: false
      })
    ).rejects.toThrow('auth revoked');
    expect(nonRetryAttempts).toBe(1);

    // 4. Empty beat retries and accounts for usage/cost of empty truncated response
    let emptyAttempts = 0;
    const emptyWarnings: string[] = [];
    const emptyRecoverWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream(_role, req) {
          if ((req.userPrompt ?? '').includes('[当前正在撰写] 节拍1')) {
            const text = makeParagraphs(120, '第一拍林远按剑听雨，檐水连成珠帘。');
            yield { type: 'text', delta: text };
            yield { type: 'done', result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01 } };
            return;
          }
          emptyAttempts += 1;
          if (emptyAttempts === 1) {
            yield {
              type: 'done',
              result: { text: '', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.03, finishReason: 'length' }
            };
            return;
          }
          const text = makeParagraphs(120, '第二拍林远收刀入鞘，踏过积水石阶。');
          yield { type: 'text', delta: text };
          yield { type: 'done', result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.02 } };
        }
      }),
      { sleep: async () => undefined }
    );
    const emptyRecovered = await emptyRecoverWriter.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: twoBeats,
      autoExpandUnderLength: false,
      callbacks: { onStyleWarning: (w) => emptyWarnings.push(w) }
    });
    expect(emptyAttempts).toBe(2);
    expect(emptyRecovered.costUsd).toBeCloseTo(0.06, 6);
    expect(emptyWarnings.some((w) => w.includes('未产出正文'))).toBe(true);

    // 5. Persistently empty beat throws explicitly instead of silently writing a truncated short chapter
    const alwaysEmptyWriter = new SceneWriter(
      makeFakeLlm({
        async *onStream() {
          yield {
            type: 'done',
            result: { text: '', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01, finishReason: 'length' }
          };
        }
      }),
      { sleep: async () => undefined }
    );
    await expect(
      alwaysEmptyWriter.writeChapter({
        book,
        chapter,
        promptVariables: basePromptVars,
        beats: twoBeats,
        autoExpandUnderLength: false
      })
    ).rejects.toThrow(/beat 1 after 3 attempts/);
  });
});
