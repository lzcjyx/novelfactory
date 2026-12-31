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
  applyTargetedPatches,
  ChapterPipeline,
  hasEchoedBoundaryContext,
  planTargetedRepair,
  SceneWriter,
  splitProseIntoParagraphSpans,
  stripOuterCodeFence,
  type SceneWriterBeatResetInfo
} from '@main/domain/pipeline';
import { countProseWords } from '@main/domain/style/styleGuard';
import {
  ModelBindingSchema,
  RECOMMENDED_ROUTE_PRESETS
} from '@shared/contracts/ai';
import type { CriticIssue, PipelineStreamEvent, SceneBeat } from '@shared/contracts/pipeline';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { ElectronSecretVault } from '@main/infra/security/secretVault';
import {
  applyWriterBeatResetEvent,
  applyWriterTextEvent,
  clearChapterStreamingState,
  createEmptyStreamingMaps,
  initChapterWriteStreamingState,
  resolveRefreshedLiveRun
} from '../../src/renderer/src/stores/streamingState';

const USAGE = {
  promptTokens: 120,
  completionTokens: 80,
  reasoningTokens: 20,
  cachedTokens: 0,
  totalTokens: 200
};

function makeFakeLlm(
  onStream: (role: string, req: LlmBaseRequest) => AsyncIterable<LlmStreamEvent>
): LlmClientPort {
  return {
    async generateTextForRole(): Promise<LlmTextResponse> {
      throw new Error('unused');
    },
    async generateStructuredJsonForRole<T>(
      _role: string,
      _req: LlmStructuredJsonRequest<T>
    ): Promise<LlmStructuredJsonResponse<T>> {
      throw new Error('unused');
    },
    generateStreamForRole: onStream
  };
}

function makeBook(targetChapterWords = 5500) {
  return {
    id: 'b-p0',
    title: '长风破浪',
    genrePreset: 'cn_xuanhuan' as const,
    povMode: 'third_limited' as const,
    targetTotalWords: 1_000_000,
    targetChapterWords,
    worldRulesJson: '{}',
    masterOutlineJson: '{}',
    masterOutlineStatus: 'approved' as const,
    styleProfileJson: '{}',
    createdAt: 0,
    updatedAt: 0
  };
}

function makeChapter() {
  return {
    id: 'ch-p0',
    volumeId: 'v-1',
    chapterIndex: 2,
    title: '夜探旧署',
    outlineBrief: '排查档案并发现破绽。',
    beatsJson: '[]',
    activeVersionId: null,
    status: 'generating' as const,
    summaryShort: '',
    wordCount: 0,
    createdAt: 0,
    updatedAt: 0
  };
}

const basePromptVars = {
  pov_mode: 'third_limited' as const,
  banned_phrases_list: '仿佛',
  style_few_shot_samples: '',
  p0_world_rules: '硬规则：断指在左手无名指。',
  p1_character_cards_and_snapshots: '沈烬：左手无名指缺失。',
  p1_open_foreshadowing: '',
  p2_triggered_lore: '',
  p2_rolling_summaries: '',
  p3_rag_memories: '',
  prev_chapter_tail_prose: '前章末段：夜雾刚漫过石桥。',
  chapter_mission: '任务'
};

function makeLongDraft(paragraphCount = 80): { prose: string; paragraphs: string[] } {
  const paragraphs = Array.from({ length: paragraphCount }, (_, i) => {
    const n = i + 1;
    if (n === 10) {
      return '第10段：沈烬举起右手敲了敲桌面，说自己无名指的旧伤只在阴雨天发疼，袖口铜扣轻响一声。';
    }
    if (n === 45) {
      return '第45段：屋檐积水落进青石凹槽，他心中仿佛有一根紧绷的弦松开半寸，眼神重新沉静下来。';
    }
    return `第${n}段：石廊尽头的油灯在穿堂风里微微摇曳，沈烬贴着潮湿砖墙缓缓前行，耳畔只有远处更鼓与雨滴敲打檐瓦的细碎声响。`;
  });
  return { prose: paragraphs.join('\n\n'), paragraphs };
}

describe('P0: Targeted Critic Repair, Max Output Tokens & Beat Reset Streaming', () => {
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

  it('plans targeted patches for exact, normalized, ellipsis, and cross-paragraph quotes and preserves untouched bytes on splice', () => {
    const { prose } = makeLongDraft(80);
    const totalWords = countProseWords(prose);
    expect(totalWords).toBeGreaterThan(4000);

    const issues: CriticIssue[] = [
      {
        severity: 'critical',
        category: 'lore_conflict',
        quote: '沈烬举起右手敲了敲桌面',
        explanation: '断指应为左手无名指',
        fix_instruction: '改为左手'
      },
      {
        severity: 'major',
        category: 'ai_slop',
        quote: '屋檐积水……弦松开半寸',
        explanation: '命中禁词“仿佛”',
        fix_instruction: '删除“仿佛”，改为具体动作'
      }
    ];

    const plan = planTargetedRepair({
      originalDraft: prose,
      issues,
      overallRepairPrompt: '修正左右手设定并清除禁词',
      minChapterWords: 4000,
      maxChapterWords: 7000
    });

    expect(plan.mode).toBe('targeted_patch');
    if (plan.mode !== 'targeted_patch') return;
    expect(plan.hunks).toHaveLength(2);
    expect(plan.hunks[0]?.startParaIdx).toBe(9);
    expect(plan.hunks[0]?.beforeContext).toContain('第8段');
    expect(plan.hunks[0]?.afterContext).toContain('第11段');
    expect(plan.hunks[1]?.startParaIdx).toBe(44);
    expect(plan.totalTargetWords).toBeLessThan(200);

    const spliced = applyTargetedPatches(prose, [
      {
        start: plan.hunks[0]!.start,
        end: plan.hunks[0]!.end,
        replacement: '第10段：沈烬举起左手敲了敲桌面，说自己无名指的旧伤只在阴雨天发疼，袖口铜扣轻响一声。'
      },
      {
        start: plan.hunks[1]!.start,
        end: plan.hunks[1]!.end,
        replacement: '第45段：屋檐积水落进青石凹槽，他肩背缓缓沉下，眼神重新沉静下来。'
      }
    ]);
    expect(spliced).toContain('沈烬举起左手敲了敲桌面');
    expect(spliced).not.toContain('仿佛');
    expect(spliced).toContain('第1段：');
    expect(spliced).toContain('第80段：');
    expect(spliced.split('\n\n')).toHaveLength(80);
    // Exact byte-for-byte preservation for untouched separator/content
    const rawWithCrlf = '第一段内容。\r\n\r\n第二段目标句。\r\n\r\n第三段尾声。\r\n\r\n第四段保留。';
    const spans = splitProseIntoParagraphSpans(rawWithCrlf);
    expect(spans).toHaveLength(4);
    expect(
      applyTargetedPatches(rawWithCrlf, [
        { start: spans[1]!.start, end: spans[1]!.end, replacement: '第二段已修。' }
      ])
    ).toBe('第一段内容。\r\n\r\n第二段已修。\r\n\r\n第三段尾声。\r\n\r\n第四段保留。');

    // Cross-paragraph quote & smart-quote normalization merge into a single contiguous hunk
    const crossPlan = planTargetedRepair({
      originalDraft: [
        '第1段：铺垫场景。',
        '第2段：他推开石门，说“灯还亮着”。',
        '第3段：门后传来低咳。',
        '第4段：走廊空无一人。',
        '第5段：远处更响。'
      ].join('\n\n'),
      issues: [
        {
          severity: 'major',
          category: 'transition_jump',
          quote: '说"灯还亮着"。第3段：门后',
          explanation: '衔接生硬',
          fix_instruction: '补顺过渡'
        }
      ],
      overallRepairPrompt: null,
      minChapterWords: 10,
      maxChapterWords: 500
    });
    expect(crossPlan.mode).toBe('targeted_patch');
    if (crossPlan.mode === 'targeted_patch') {
      expect(crossPlan.hunks).toHaveLength(1);
      expect(crossPlan.hunks[0]?.startParaIdx).toBe(1);
      expect(crossPlan.hunks[0]?.endParaIdx).toBe(2);
    }

    expect(stripOuterCodeFence('```markdown\n正文一句。\n```', '原句')).toBe('正文一句。');
  });

  it('falls back safely for global, under-length, over-length, unlocated critical, ambiguous, and >55% coverage cases, while tolerating unlocated minor issues', () => {
    const { prose } = makeLongDraft(80);
    const totalWords = countProseWords(prose);

    // Under-length draft
    expect(
      planTargetedRepair({
        originalDraft: prose,
        issues: [{ severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手', explanation: '错', fix_instruction: '改' }],
        overallRepairPrompt: null,
        minChapterWords: totalWords + 500,
        maxChapterWords: totalWords + 2000
      }).mode
    ).toBe('full_rewrite');

    // Over-length draft
    expect(
      planTargetedRepair({
        originalDraft: prose,
        issues: [{ severity: 'major', category: 'ooc', quote: '沈烬举起右手', explanation: '错', fix_instruction: '改' }],
        overallRepairPrompt: null,
        minChapterWords: 1000,
        maxChapterWords: totalWords - 100
      }).mode
    ).toBe('full_rewrite');

    // Synthetic full-chapter word-count quote
    expect(
      planTargetedRepair({
        originalDraft: prose,
        issues: [{ severity: 'critical', category: 'transition_jump', quote: '（全章实际字数 3200 字）', explanation: '不足', fix_instruction: '扩写' }],
        overallRepairPrompt: null,
        minChapterWords: 1000,
        maxChapterWords: 9000
      }).mode
    ).toBe('full_rewrite');

    // Unlocated critical issue -> full rewrite
    expect(
      planTargetedRepair({
        originalDraft: prose,
        issues: [{ severity: 'critical', category: 'lore_conflict', quote: '不存在的引文句子', explanation: '硬伤', fix_instruction: '修复' }],
        overallRepairPrompt: null,
        minChapterWords: 1000,
        maxChapterWords: 9000
      }).mode
    ).toBe('full_rewrite');

    // Ambiguous repeated phrase across > 4 paragraphs -> full rewrite
    expect(
      planTargetedRepair({
        originalDraft: prose,
        issues: [{ severity: 'major', category: 'ai_slop', quote: '穿堂风里微微摇曳', explanation: '重复', fix_instruction: '换词' }],
        overallRepairPrompt: null,
        minChapterWords: 1000,
        maxChapterWords: 9000
      }).mode
    ).toBe('full_rewrite');

    // Short (<4 char) ambiguous quote on critical -> full rewrite
    const twoDup = '一二三四五六七八九十。\n\n他抬手轻轻一敲。\n\n另一段他抬手轻轻一敲。\n\n收尾段落很长很长。';
    expect(
      planTargetedRepair({
        originalDraft: twoDup,
        issues: [{ severity: 'critical', category: 'ooc', quote: '抬手', explanation: '重复', fix_instruction: '改' }],
        overallRepairPrompt: null,
        minChapterWords: 5,
        maxChapterWords: 500
      }).mode
    ).toBe('full_rewrite');

    // Unlocated minor alongside located critical -> still patches critical and surfaces unmatchedMinorIssues
    const mixedPlan = planTargetedRepair({
      originalDraft: prose,
      issues: [
        { severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手敲了敲桌面', explanation: '左右手写反', fix_instruction: '改左手' },
        { severity: 'minor', category: 'ai_slop', quote: '一段概括性建议无法匹配原文', explanation: '文风小建议', fix_instruction: '略微收紧' }
      ],
      overallRepairPrompt: null,
      minChapterWords: 1000,
      maxChapterWords: 9000
    });
    expect(mixedPlan.mode).toBe('targeted_patch');
    if (mixedPlan.mode === 'targeted_patch') {
      expect(mixedPlan.hunks).toHaveLength(1);
      expect(mixedPlan.unmatchedMinorIssues).toHaveLength(1);
    }

    // Coverage > 55% -> full rewrite
    const tiny = '第一段需要修改。\n\n第二段也需要修改。\n\n第三段保留。';
    expect(
      planTargetedRepair({
        originalDraft: tiny,
        issues: [
          { severity: 'major', category: 'ooc', quote: '第一段需要修改', explanation: 'x', fix_instruction: 'y' },
          { severity: 'major', category: 'ooc', quote: '第二段也需要修改', explanation: 'x', fix_instruction: 'y' }
        ],
        overallRepairPrompt: null,
        minChapterWords: 5,
        maxChapterWords: 500
      }).mode
    ).toBe('full_rewrite');
  });

  it('SceneWriter.repairDraft patches hunks without re-emitting the whole chapter, guards anomalous patches with fallback + usage sum, and propagates AbortError', async () => {
    const book = makeBook(4500);
    const chapter = makeChapter();
    const { prose } = makeLongDraft(80);
    const origWords = countProseWords(prose);

    // 1. Happy path: 1 localized hunk -> compact prompt, untouched paragraphs byte-preserved, no onTextDelta pollution
    const seenPrompts: string[] = [];
    const constraints = {
      ...basePromptVars,
      anti_info_leak_directive: '沈烬还不知道账本所在',
      anti_motif_directive: '暂避：檐角薄霜'
    };
    const textDeltas: string[] = [];
    const warnings: string[] = [];
    const patchWriter = new SceneWriter(
      makeFakeLlm(async function* (_role, req) {
        seenPrompts.push(req.userPrompt ?? '');
        const fixed = '第10段：沈烬举起左手敲了敲桌面，说自己无名指的旧伤只在阴雨天发疼，袖口铜扣轻响一声。';
        yield { type: 'text', delta: fixed };
        yield {
          type: 'done',
          result: { text: fixed, model: 'm-patch', providerId: 'p1', usage: USAGE, costUsd: 0.005 }
        };
      })
    );

    const patched = await patchWriter.repairDraft({
      book,
      chapter,
      promptVariables: constraints,
      beats: [],
      originalDraft: prose,
      criticIssues: [
        {
          severity: 'critical',
          category: 'lore_conflict',
          quote: '沈烬举起右手敲了敲桌面',
          explanation: '断指应为左手无名指',
          fix_instruction: '改为左手'
        }
      ],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      minChapterWords: 4000,
      callbacks: {
        onTextDelta: (d) => textDeltas.push(d),
        onStyleWarning: (w) => warnings.push(w)
      }
    });

    expect(patched.repairMode).toBe('targeted_patch');
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain('局部定点修补');
    expect(seenPrompts[0]).toContain(constraints.anti_info_leak_directive);
    expect(seenPrompts[0]).toContain(constraints.anti_motif_directive);
    expect(seenPrompts[0]).not.toContain('第80段');
    expect(patched.contentMd).toContain('沈烬举起左手敲了敲桌面');
    expect(patched.contentMd).not.toContain('沈烬举起右手敲了敲桌面');
    expect(Math.abs(patched.wordCount - origWords)).toBeLessThan(5);
    expect(textDeltas).toEqual([]);
    expect(warnings.some((w) => w.includes('已启用局部定向修补'))).toBe(true);
    expect(warnings.some((w) => w.includes('免除整章重吐'))).toBe(true);

    // 2. Anomalous bloated patch triggers safe full-rewrite fallback while accumulating hunk cost/usage
    let callNo = 0;
    const bloatWriter = new SceneWriter(
      makeFakeLlm(async function* (_role, req) {
        expect(req.userPrompt).toContain(constraints.anti_info_leak_directive);
        expect(req.userPrompt).toContain(constraints.anti_motif_directive);
        expect(req.systemPrompt).not.toContain(constraints.anti_info_leak_directive);
        callNo += 1;
        if (callNo === 1) {
          const bloated = '膨胀句。'.repeat(200);
          yield {
            type: 'done',
            result: { text: bloated, model: 'm-patch', providerId: 'p1', usage: USAGE, costUsd: 0.02 }
          };
          return;
        }
        yield {
          type: 'done',
          result: {
            text: prose.replace('右手', '左手'),
            model: 'm-full',
            providerId: 'p1',
            usage: USAGE,
            costUsd: 0.05
          }
        };
      })
    );
    const fellBack = await bloatWriter.repairDraft({
      book,
      chapter,
      promptVariables: constraints,
      beats: [],
      originalDraft: prose,
      criticIssues: [
        { severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手敲了敲桌面', explanation: '手错', fix_instruction: '改左手' }
      ],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      minChapterWords: 4000
    });
    expect(callNo).toBe(2);
    expect(fellBack.repairMode).toBe('full_rewrite');
    expect(fellBack.costUsd).toBeCloseTo(0.07, 6);
    expect(fellBack.usage.totalTokens).toBe(400);
    expect(fellBack.styleWarnings.some((w) => w.includes('已安全回退为整章返修'))).toBe(true);

    // 3. AbortError inside hunk call propagates immediately without triggering fallback full rewrite
    const controller = new AbortController();
    let abortCalls = 0;
    const abortWriter = new SceneWriter(
      makeFakeLlm(async function* () {
        abortCalls += 1;
        controller.abort();
        const err = new Error('Pipeline run aborted.');
        err.name = 'AbortError';
        throw err;
      })
    );
    await expect(
      abortWriter.repairDraft({
        book,
        chapter,
        promptVariables: basePromptVars,
        beats: [],
        originalDraft: prose,
        criticIssues: [
          { severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手敲了敲桌面', explanation: '手错', fix_instruction: '改左手' }
        ],
        overallRepairPrompt: null,
        localRuleWarnings: [],
        minChapterWords: 4000,
        abortSignal: controller.signal
      })
    ).rejects.toThrow(/aborted/i);
    expect(abortCalls).toBe(1);
  });

  it('SceneWriter emits onBeatReset on mid-stream retry and empty beat retry, clears partial draft, and preserves separators in store', async () => {
    const book = makeBook(5500);
    const chapter = makeChapter();
    const beats: SceneBeat[] = [1, 2].map((idx) => ({
      beat_index: idx,
      scene_location: `场景${idx}`,
      pov_character: '沈烬',
      characters_present: ['沈烬'],
      goal_and_conflict: `目标${idx}`,
      information_delta: '',
      forbidden_spoilers: [],
      target_words: 2700
    }));

    const resets: SceneWriterBeatResetInfo[] = [];
    const emitted: Array<{ delta: string; beatIndex?: number; totalBeats?: number }> = [];
    let beat2Calls = 0;

    const writer = new SceneWriter(
      makeFakeLlm(async function* (_role, req) {
        if ((req.userPrompt ?? '').includes('[当前正在撰写] 节拍1')) {
          const text = '第一拍正文。';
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
        if (beat2Calls === 2) {
          yield {
            type: 'done',
            result: { text: '', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01, finishReason: 'length' }
          };
          return;
        }
        const text = '第二拍完整正文。';
        yield { type: 'text', delta: text };
        yield { type: 'done', result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.02 } };
      }),
      { sleep: async () => undefined }
    );

    const out = await writer.writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats,
      autoExpandUnderLength: false,
      callbacks: {
        onTextDelta: (delta, beatIndex, totalBeats) => {
          emitted.push({ delta, beatIndex, totalBeats });
        },
        onBeatReset: (info) => {
          resets.push(info);
        }
      }
    });

    expect(beat2Calls).toBe(3);
    expect(out.contentMd).toBe('第一拍正文。\n\n第二拍完整正文。');
    expect(resets).toHaveLength(2);
    expect(resets[0]).toMatchObject({
      beatIndex: 2,
      totalBeats: 2,
      attempt: 1,
      maxAttempts: 2
    });
    expect(resets[0]?.reason).toContain('NETWORK_ERROR');
    expect(resets[1]).toMatchObject({
      beatIndex: 2,
      totalBeats: 2,
      attempt: 2,
      maxAttempts: 2
    });

    // Replay the exact emitted events through pure streaming state reducers
    let streamState = createEmptyStreamingMaps();
    streamState = initChapterWriteStreamingState(streamState, 'ch-p0', 1);
    streamState = applyWriterTextEvent(streamState, {
      type: 'writer_text',
      runId: 'r1',
      bookId: 'b-p0',
      chapterId: 'ch-p0',
      chapterIndex: 2,
      delta: '第一拍正文。',
      beatIndex: 1,
      totalBeats: 2,
      timestamp: 2
    });
    streamState = applyWriterTextEvent(streamState, {
      type: 'writer_text',
      runId: 'r1',
      bookId: 'b-p0',
      chapterId: 'ch-p0',
      chapterIndex: 2,
      delta: '\n\n残缺半段',
      beatIndex: 2,
      totalBeats: 2,
      timestamp: 3
    });
    expect(streamState.streamingTextByChapter['ch-p0']).toBe('第一拍正文。\n\n残缺半段');
    expect(streamState.streamingProgressByChapter['ch-p0']).toMatchObject({
      beatIndex: 2,
      totalBeats: 2,
      wordCount: 10,
      retryAttempt: 0
    });

    streamState = applyWriterBeatResetEvent(streamState, {
      type: 'writer_beat_reset',
      runId: 'r1',
      bookId: 'b-p0',
      chapterId: 'ch-p0',
      chapterIndex: 2,
      beatIndex: 2,
      totalBeats: 2,
      attempt: 1,
      maxAttempts: 2,
      reason: 'NETWORK_ERROR（unexpected EOF）',
      timestamp: 4
    });
    expect(streamState.streamingTextByChapter['ch-p0']).toBe('第一拍正文。');
    expect(streamState.streamingProgressByChapter['ch-p0']).toMatchObject({
      beatIndex: 2,
      totalBeats: 2,
      wordCount: 6,
      retryAttempt: 1,
      maxRetryAttempts: 2,
      retryReason: 'NETWORK_ERROR（unexpected EOF）'
    });

    // Retry streams cleanly with leading separator and keeps retry badge while on beat 2
    streamState = applyWriterTextEvent(streamState, {
      type: 'writer_text',
      runId: 'r1',
      bookId: 'b-p0',
      chapterId: 'ch-p0',
      chapterIndex: 2,
      delta: '\n\n第二拍完整正文。',
      beatIndex: 2,
      totalBeats: 2,
      timestamp: 5
    });
    expect(streamState.streamingTextByChapter['ch-p0']).toBe(
      '第一拍正文。\n\n第二拍完整正文。'
    );
    expect(streamState.streamingProgressByChapter['ch-p0']).toMatchObject({
      beatIndex: 2,
      wordCount: 14,
      retryAttempt: 1
    });

    // Moving to beat 3 clears retry state
    streamState = applyWriterTextEvent(streamState, {
      type: 'writer_text',
      runId: 'r1',
      bookId: 'b-p0',
      chapterId: 'ch-p0',
      chapterIndex: 2,
      delta: '\n\n第三拍。',
      beatIndex: 3,
      totalBeats: 3,
      timestamp: 6
    });
    expect(streamState.streamingProgressByChapter['ch-p0']).toMatchObject({
      beatIndex: 3,
      totalBeats: 3,
      retryAttempt: 0,
      retryReason: null
    });

    // Commit cleans up all streaming maps
    streamState = clearChapterStreamingState(streamState, 'ch-p0');
    expect(streamState.streamingTextByChapter['ch-p0']).toBeUndefined();
    expect(streamState.streamingSegmentsByChapter['ch-p0']).toBeUndefined();
    expect(streamState.streamingProgressByChapter['ch-p0']).toBeUndefined();
    expect(emitted.some((e) => e.totalBeats === 2)).toBe(true);
  });

  it('validates and persists per-role maxOutputTokens (including clearing to null/undefined) and exposes recommended presets', () => {
    const balanced = RECOMMENDED_ROUTE_PRESETS.find((p) => p.id === 'long_balanced');
    expect(balanced?.roles.writer.thinkingLevel).toBe('medium');
    expect(balanced?.roles.critic.thinkingLevel).toBe('high');
    expect(balanced?.roles.writer.maxOutputTokens).toBeGreaterThanOrEqual(8192);
    expect(balanced?.roles.critic.maxOutputTokens).toBeGreaterThanOrEqual(8192);

    expect(() =>
      ModelBindingSchema.parse({ providerId: 'p1', model: 'm1', maxOutputTokens: 0 })
    ).toThrow();
    expect(() =>
      ModelBindingSchema.parse({ providerId: 'p1', model: 'm1', maxOutputTokens: 1_000_001 })
    ).toThrow();
    expect(() =>
      ModelBindingSchema.parse({ providerId: 'p1', model: 'm1', maxOutputTokens: 1024.5 })
    ).toThrow();
    expect(
      ModelBindingSchema.parse({ providerId: 'p1', model: 'm1', maxOutputTokens: 16384 })
        .maxOutputTokens
    ).toBe(16384);

    const dir = mkdtempSync(join(tmpdir(), 'nf-route-max-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'global.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, GLOBAL_MIGRATIONS);
    const repo = new GlobalRepository(
      db,
      new ElectronSecretVault({
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(text, 'utf8'),
        decryptString: (buf) => buf.toString('utf8')
      })
    );

    repo.saveProvider({
      id: 'p1',
      name: 'Test',
      providerType: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-test-123456'
    });
    repo.upsertAgentRoute({
      role: 'writer',
      primary: {
        providerId: 'p1',
        model: 'm1',
        maxOutputTokens: 16384,
        thinking: { enabled: true, level: 'medium' }
      },
      fallback: {
        providerId: 'p1',
        model: 'm2',
        maxOutputTokens: 8192
      }
    });
    expect(repo.getAgentRoute('writer')).toMatchObject({
      primary: { maxOutputTokens: 16384, thinking: { enabled: true, level: 'medium' } },
      fallback: { maxOutputTokens: 8192 }
    });

    // Clearing maxOutputTokens persists NULL -> undefined on reload
    repo.upsertAgentRoute({
      role: 'writer',
      primary: {
        providerId: 'p1',
        model: 'm1',
        thinking: { enabled: true, level: 'medium' }
      }
    });
    expect(repo.getAgentRoute('writer')?.primary.maxOutputTokens).toBeUndefined();
    expect(repo.getAgentRoute('writer')?.fallback).toBeUndefined();
  });

  it('handles mixed blank/single newlines, outer-quoted narration quotes, large gap non-merge, and expanded global instructions', () => {
    // Epigraph + single blank line + 40 single-newline paragraphs
    const bodyLines = Array.from({ length: 40 }, (_, i) =>
      i === 12
        ? '第13行：沈烬抬起右手按住青铜门环，掌心旧伤微微发烫。'
        : `第${i + 1}行：冷风穿过长廊石缝，远处的更鼓声低沉地滚过屋脊。`
    );
    const mixedProse = `题记：一夜寒雨。\n\n${bodyLines.join('\n')}`;
    const spans = splitProseIntoParagraphSpans(mixedProse);
    expect(spans.length).toBeGreaterThanOrEqual(40);

    const mixedPlan = planTargetedRepair({
      originalDraft: mixedProse,
      issues: [
        {
          severity: 'critical',
          category: 'lore_conflict',
          // Outer quotes added by Critic around narration sentence
          quote: '「沈烬抬起右手按住青铜门环」',
          explanation: '应为左手',
          fix_instruction: '改为左手'
        }
      ],
      overallRepairPrompt: null,
      minChapterWords: 500,
      maxChapterWords: 4000
    });
    expect(mixedPlan.mode).toBe('targeted_patch');
    if (mixedPlan.mode === 'targeted_patch') {
      expect(mixedPlan.hunks).toHaveLength(1);
      expect(mixedPlan.hunks[0]?.targetText).toContain('第13行：沈烬抬起右手');
    }

    // Huge healthy middle paragraph (>250 words) must NOT be swallowed when i and i+2 have issues
    const longMiddle = '长段稳态描写，石壁上的苔藓顺着水痕往下延伸。'.repeat(18);
    const gapDraft = [
      '第1段：开场铺垫。',
      '第2段：此处有右手写反的问题句。',
      `第3段：${longMiddle}`,
      '第4段：此处有仿佛一词的禁词句。',
      '第5段：收尾过渡段落一。',
      '第6段：收尾过渡段落二。',
      '第7段：收尾过渡段落三。',
      '第8段：收尾过渡段落四。',
      '第9段：收尾过渡段落五。',
      '第10段：收尾过渡段落六。'
    ].join('\n\n');
    const gapPlan = planTargetedRepair({
      originalDraft: gapDraft,
      issues: [
        { severity: 'critical', category: 'lore_conflict', quote: '此处有右手写反的问题句', explanation: '手错', fix_instruction: '改左手' },
        { severity: 'major', category: 'ai_slop', quote: '此处有仿佛一词的禁词句', explanation: '禁词', fix_instruction: '删仿佛' }
      ],
      overallRepairPrompt: null,
      minChapterWords: 100,
      maxChapterWords: 2000
    });
    expect(gapPlan.mode).toBe('targeted_patch');
    if (gapPlan.mode === 'targeted_patch') {
      expect(gapPlan.hunks).toHaveLength(2);
      expect(gapPlan.hunks[0]?.targetText).not.toContain('长段稳态描写');
      expect(gapPlan.hunks[1]?.targetText).not.toContain('长段稳态描写');
    }

    // Expanded global instruction patterns trigger full_rewrite
    expect(
      planTargetedRepair({
        originalDraft: gapDraft,
        issues: [{ severity: 'major', category: 'transition_jump', quote: '此处有仿佛一词的禁词句', explanation: '节奏问题', fix_instruction: '重写本章以调整节奏' }],
        overallRepairPrompt: null,
        minChapterWords: 100,
        maxChapterWords: 2000
      }).mode
    ).toBe('full_rewrite');
  });

  it('guards echoed context, per-hunk & cumulative bloat, retries transient hunk EOF, preserves CRLF, and enforces tiny-hunk minWords', async () => {
    const book = makeBook(4500);
    const chapter = makeChapter();
    const { prose } = makeLongDraft(80);
    const origWords = countProseWords(prose);

    // 1. hasEchoedBoundaryContext detects verbatim read-only before/after echo
    expect(
      hasEchoedBoundaryContext({
        patchedText: '前一段超过十五个汉字的只读上下文句子在这里。\n\n修补后的正文。',
        targetText: '原正文。',
        beforeContext: '前一段超过十五个汉字的只读上下文句子在这里。',
        afterContext: ''
      })
    ).toBe(true);
    expect(
      hasEchoedBoundaryContext({
        patchedText: '修补后的正文。',
        targetText: '原正文。',
        beforeContext: '前一段超过十五个汉字的只读上下文句子在这里。',
        afterContext: ''
      })
    ).toBe(false);

    // 2. Echoed beforeContext triggers safe fallback to full_rewrite
    let echoCalls = 0;
    const echoWriter = new SceneWriter(
      makeFakeLlm(async function* (_role, req) {
        echoCalls += 1;
        if (echoCalls === 1) {
          const beforeLine = (req.userPrompt ?? '').match(/第9段：[^\n]+/)?.[0] ?? '';
          const echoed = `${beforeLine}\n\n第10段：沈烬举起左手敲了敲桌面。`;
          yield {
            type: 'done',
            result: { text: echoed, model: 'm-patch', providerId: 'p1', usage: USAGE, costUsd: 0.01 }
          };
          return;
        }
        yield {
          type: 'done',
          result: { text: prose.replace('右手', '左手'), model: 'm-full', providerId: 'p1', usage: USAGE, costUsd: 0.04 }
        };
      })
    );
    const echoOut = await echoWriter.repairDraft({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: [],
      originalDraft: prose,
      criticIssues: [
        { severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手敲了敲桌面', explanation: '手错', fix_instruction: '改左手' }
      ],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      minChapterWords: 4000
    });
    expect(echoCalls).toBe(2);
    expect(echoOut.repairMode).toBe('full_rewrite');
    expect(echoOut.styleWarnings.some((w) => w.includes('重复输出只读前后文'))).toBe(true);

    // 3. Cumulative bloat across multiple small hunks exceeding baseRange.maxWords falls back to full_rewrite
    const multiParas = Array.from({ length: 60 }, (_, i) => {
      if (i === 5) return '第6段：沈烬举起右手敲了敲木桌。';
      if (i === 20) return '第21段：窗外雨声仿佛敲在心上。';
      if (i === 35) return '第36段：他又举起右手轻弹铜扣。';
      if (i === 50) return '第51段：檐角水光仿佛碎银落地。';
      return `第${i + 1}段：石廊里的灯火摇曳不定，砖墙渗出微凉的水汽，远处更鼓一声接着一声传进院落深处。`;
    }).join('\n\n');
    const multiWords = countProseWords(multiParas);
    let bloatCalls = 0;
    const cumWriter = new SceneWriter(
      makeFakeLlm(async function* () {
        bloatCalls += 1;
        if (bloatCalls <= 4) {
          // Each 16-word hunk grows by ~140 words (under per-hunk hardMax 166, total +560 > base maxWords!)
          const padded = '修补后补充了动作与神态描写句。'.repeat(10);
          yield {
            type: 'done',
            result: { text: padded, model: 'm-patch', providerId: 'p1', usage: USAGE, costUsd: 0.01 }
          };
          return;
        }
        yield {
          type: 'done',
          result: { text: multiParas.replaceAll('右手', '左手').replaceAll('仿佛', '宛若'), model: 'm-full', providerId: 'p1', usage: USAGE, costUsd: 0.05 }
        };
      })
    );
    const cumOut = await cumWriter.repairDraft({
      book: makeBook(multiWords - 50),
      chapter,
      promptVariables: basePromptVars,
      beats: [],
      originalDraft: multiParas,
      criticIssues: [
        { severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手敲了敲木桌', explanation: '手错', fix_instruction: '改左手' },
        { severity: 'major', category: 'ai_slop', quote: '窗外雨声仿佛敲在心上', explanation: '禁词', fix_instruction: '删仿佛' },
        { severity: 'critical', category: 'lore_conflict', quote: '他又举起右手轻弹铜扣', explanation: '手错', fix_instruction: '改左手' },
        { severity: 'major', category: 'ai_slop', quote: '檐角水光仿佛碎银落地', explanation: '禁词', fix_instruction: '删仿佛' }
      ],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      wordToleranceRatio: 0.1,
      minChapterWords: 1000
    });
    expect(bloatCalls).toBe(5);
    expect(cumOut.repairMode).toBe('full_rewrite');
    expect(cumOut.styleWarnings.some((w) => w.includes('累计膨胀导致全章字数超上限'))).toBe(true);

    // 4. Mid-stream retryable error inside a targeted patch hunk retries cleanly without losing targeted_patch mode
    let hunkAttempt = 0;
    const retryWarnings: string[] = [];
    const hunkRetryWriter = new SceneWriter(
      makeFakeLlm(async function* () {
        hunkAttempt += 1;
        if (hunkAttempt === 1) {
          yield { type: 'text', delta: '半截' };
          throw Object.assign(new Error('unexpected EOF'), {
            code: 'NETWORK_ERROR',
            retryable: true
          });
        }
        const fixed = '第10段：沈烬举起左手敲了敲桌面，说自己无名指的旧伤只在阴雨天发疼，袖口铜扣轻响一声。';
        yield {
          type: 'done',
          result: { text: fixed, model: 'm-patch', providerId: 'p1', usage: USAGE, costUsd: 0.015 }
        };
      }),
      { sleep: async () => undefined }
    );
    const retriedOut = await hunkRetryWriter.repairDraft({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats: [],
      originalDraft: prose,
      criticIssues: [
        { severity: 'critical', category: 'lore_conflict', quote: '沈烬举起右手敲了敲桌面', explanation: '手错', fix_instruction: '改左手' }
      ],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      minChapterWords: 4000,
      callbacks: { onStyleWarning: (w) => retryWarnings.push(w) }
    });
    expect(hunkAttempt).toBe(2);
    expect(retriedOut.repairMode).toBe('targeted_patch');
    expect(retriedOut.wordCount).toBe(origWords);
    expect(retryWarnings.some((w) => w.includes('第 1/1 处局部修补流式中断'))).toBe(true);

    // 5. Tiny (<10 word) hunk does not ask LLM for >=10 words, and CRLF multi-paragraph hunk preserves CRLF
    const crlfDraft = [
      '第一段较长铺垫。'.repeat(6),
      '他右手敲门。\r\n\r\n他低头看表。',
      '第三段收尾内容。'.repeat(6),
      '第四段保留内容。'.repeat(6),
      '第五段保留内容。'.repeat(6),
      '第六段保留内容。'.repeat(6)
    ].join('\r\n\r\n');
    let crlfPrompt = '';
    const crlfWriter = new SceneWriter(
      makeFakeLlm(async function* (_role, req) {
        crlfPrompt = req.userPrompt ?? '';
        yield {
          type: 'done',
          result: {
            text: '他左手敲门。\n\n他低头看表。',
            model: 'm-patch',
            providerId: 'p1',
            usage: USAGE,
            costUsd: 0.005
          }
        };
      })
    );
    const crlfOut = await crlfWriter.repairDraft({
      book: makeBook(countProseWords(crlfDraft)),
      chapter,
      promptVariables: basePromptVars,
      beats: [],
      originalDraft: crlfDraft,
      criticIssues: [
        { severity: 'critical', category: 'lore_conflict', quote: '他右手敲门。他低头看表。', explanation: '手错', fix_instruction: '改左手' }
      ],
      overallRepairPrompt: null,
      localRuleWarnings: [],
      minChapterWords: 100
    });
    expect(crlfOut.repairMode).toBe('targeted_patch');
    expect(crlfOut.contentMd).toContain('他左手敲门。\r\n\r\n他低头看表。');
    expect(crlfOut.contentMd.replace(/\r\n/g, '')).not.toContain('\n');
    expect(crlfPrompt).toContain('建议控制在 8 –');
  });

  it('redacts raw secrets in writer_beat_reset reason, ignores empty SSE text prelude, emits writer_beat_reset via ChapterPipeline, and resolves liveRun safely', async () => {
    // 1. Secret redaction + empty delta prelude guard (without onBeatReset)
    const book = makeBook(5500);
    const chapter = makeChapter();
    const beats: SceneBeat[] = [1, 2].map((idx) => ({
      beat_index: idx,
      scene_location: `场景${idx}`,
      pov_character: '沈烬',
      characters_present: ['沈烬'],
      goal_and_conflict: `目标${idx}`,
      information_delta: '',
      forbidden_spoilers: [],
      target_words: 2700
    }));

    const resets: SceneWriterBeatResetInfo[] = [];
    const noResetDeltas: Array<{ delta: string; beatIndex?: number }> = [];
    let attemptNo = 0;

    const secretLlm = makeFakeLlm(async function* (_role, req) {
      if ((req.userPrompt ?? '').includes('[当前正在撰写] 节拍1')) {
        yield { type: 'text', delta: '一' };
        yield { type: 'done', result: { text: '一', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01 } };
        return;
      }
      attemptNo += 1;
      if (attemptNo === 1) {
        yield { type: 'text', delta: '' };
        yield { type: 'text', delta: '半' };
        throw Object.assign(
          new Error('unexpected EOF with Bearer supersecrettoken12345 and sk-abcd1234567890'),
          { code: 'NETWORK_ERROR', retryable: true }
        );
      }
      yield { type: 'text', delta: '二' };
      yield { type: 'done', result: { text: '二', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01 } };
    });

    await new SceneWriter(secretLlm, { sleep: async () => undefined }).writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats,
      autoExpandUnderLength: false,
      callbacks: {
        onBeatReset: (info) => resets.push(info),
        onTextDelta: () => undefined
      }
    });
    expect(resets).toHaveLength(1);
    expect(resets[0]?.reason).not.toContain('supersecrettoken12345');
    expect(resets[0]?.reason).not.toContain('sk-abcd1234567890');
    expect(resets[0]?.reason).toContain('***REDACTED***');

    let emptyPreludeCalls = 0;
    const emptyPreludeLlm = makeFakeLlm(async function* (_role, req) {
      if ((req.userPrompt ?? '').includes('[当前正在撰写] 节拍1')) {
        yield { type: 'text', delta: '甲' };
        yield { type: 'done', result: { text: '甲', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01 } };
        return;
      }
      emptyPreludeCalls += 1;
      if (emptyPreludeCalls === 1) {
        yield { type: 'text', delta: '' };
        yield { type: 'done', result: { text: '', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.0 } };
        return;
      }
      yield { type: 'text', delta: '乙' };
      yield { type: 'done', result: { text: '乙', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.01 } };
    });
    await new SceneWriter(emptyPreludeLlm, { sleep: async () => undefined }).writeChapter({
      book,
      chapter,
      promptVariables: basePromptVars,
      beats,
      autoExpandUnderLength: false,
      callbacks: {
        onTextDelta: (delta, beatIndex) => noResetDeltas.push({ delta, beatIndex })
      }
    });
    // Beat 2 should only emit '\n\n' ONCE when real text '乙' arrives, never during empty prelude attempt
    expect(noResetDeltas.filter((d) => d.beatIndex === 2).map((d) => d.delta)).toEqual([
      '\n\n',
      '乙'
    ]);

    // 2. End-to-end ChapterPipeline emits writer_beat_reset on mid-stream drop
    const dir = mkdtempSync(join(tmpdir(), 'nf-pipe-reset-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'book.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const savedBook = repo.createBook({
      id: 'b-p0',
      title: '长风破浪',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_000_000,
      targetChapterWords: 5500,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v-reset',
      bookId: savedBook.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '验证重置',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const savedCh = repo.createChapter({
      id: 'ch-reset',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '测试章节',
      outlineBrief: '测试中流重置事件',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'planned',
      summaryShort: '',
      wordCount: 0
    });
    let pipeBeat2Calls = 0;
    const pipeLlm: LlmClientPort = {
      async generateTextForRole(): Promise<LlmTextResponse> {
        return { text: '摘要', model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0 };
      },
      async generateStructuredJsonForRole<T>(role: string, req: LlmStructuredJsonRequest<T>): Promise<LlmStructuredJsonResponse<T>> {
        const data =
          role === 'planner'
            ? { continuity_warning: null, beats }
            : role === 'critic'
              ? {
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
                }
              : {
                  chapter_summary_short: '完成测试。',
                  timeline_event: {
                    story_time_label: '第1日',
                    location: '场景1',
                    event_summary: '测试',
                    participant_character_ids: []
                  },
                  character_deltas: [],
                  foreshadowing_updates: [],
                  new_lore_candidates: []
                };
        return { data: req.schema.parse(data), rawText: JSON.stringify(data), repaired: false, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0 };
      },
      async *generateStreamForRole(_role, req): AsyncIterable<LlmStreamEvent> {
        if ((req.userPrompt ?? '').includes('[当前正在撰写] 节拍1')) {
          const text = '第一拍。';
          yield { type: 'text', delta: text };
          yield { type: 'done', result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.001 } };
          return;
        }
        pipeBeat2Calls += 1;
        if (pipeBeat2Calls === 1) {
          yield { type: 'text', delta: '半截内容' };
          throw Object.assign(new Error('unexpected EOF'), {
            code: 'NETWORK_ERROR',
            retryable: true
          });
        }
        const text = '第二拍完整。';
        yield { type: 'text', delta: text };
        yield { type: 'done', result: { text, model: 'm1', providerId: 'p1', usage: USAGE, costUsd: 0.001 } };
      }
    };

    const events: PipelineStreamEvent[] = [];
    const pipeline = new ChapterPipeline(pipeLlm, {
      sleep: async () => undefined
    });
    const res = await pipeline.runChapter({
      runId: 'run-reset',
      book: savedBook,
      volume: vol,
      chapter: savedCh,
      repo,
      options: { autoExpandUnderLength: false, enforceMinWords: false, segmentedThresholdWords: 1000 },
      onEvent: (evt) => events.push(evt)
    });
    expect(res.outcome).toBe('finalized');
    const resetEvt = events.find((e) => e.type === 'writer_beat_reset');
    expect(resetEvt).toMatchObject({
      type: 'writer_beat_reset',
      chapterId: savedCh.id,
      beatIndex: 2,
      totalBeats: 2,
      attempt: 1,
      maxAttempts: 2
    });
    expect(events.some((e) => e.type === 'writer_text' && e.totalBeats === 2)).toBe(true);
    expect(res.version?.contentMd).toBe('第一拍。\n\n第二拍完整。');

    // 3. resolveRefreshedLiveRun keeps newer running liveRun over older DB run, and updates once DB matches or finishes
    expect(
      resolveRefreshedLiveRun({
        latestDbRun: { id: 'r-old', status: 'completed', updatedAt: 1000, currentStage: 'extract' },
        currentLiveRun: { id: 'r-new', status: 'running', updatedAt: 1000, currentStage: 'write' },
        currentLiveStage: 'write'
      })
    ).toEqual({
      liveRun: { id: 'r-new', status: 'running', updatedAt: 1000, currentStage: 'write' },
      liveStage: 'write'
    });
    expect(
      resolveRefreshedLiveRun({
        latestDbRun: { id: 'r-new', status: 'paused_critic', updatedAt: 1200, currentStage: 'critic' },
        currentLiveRun: { id: 'r-new', status: 'running', updatedAt: 1000, currentStage: 'write' },
        currentLiveStage: 'write'
      })
    ).toEqual({
      liveRun: { id: 'r-new', status: 'paused_critic', updatedAt: 1200, currentStage: 'critic' },
      liveStage: 'critic'
    });
  });
});
