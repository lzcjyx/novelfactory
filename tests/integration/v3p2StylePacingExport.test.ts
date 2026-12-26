import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { buildProseWriterPrompt } from '@main/domain/prompts';
import { analyzeVolumePacing } from '@main/domain/state/pacingAnalyzer';
import {
  inferSceneTagsFromText,
  selectDynamicStyleSamples
} from '@main/domain/style/fewShotBuilder';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { exportBookManuscript } from '@main/infra/formats/manuscriptExporter';

function createTempBook() {
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  let tick = 1_700_000_000_000;
  const repo = new BookRepository(db, { nowMs: () => (tick += 1000) });
  const book = repo.createBook({
    id: 'b-v3p2',
    title: '寒灯问刀',
    genrePreset: 'cn_xuanhuan',
    povMode: 'third_limited',
    targetTotalWords: 300_000,
    targetChapterWords: 5000,
    worldRulesJson: JSON.stringify({
      era_and_geography: '北境寒渊，诸宗争渡。',
      hard_taboos: ['不可无代价逆转生死']
    }),
    masterOutlineJson: '{}',
    masterOutlineStatus: 'approved',
    styleProfileJson: JSON.stringify({
      fewShotSamples: ['基础常驻句式样章：风雪压檐，铁灯微颤。']
    })
  });
  const vol = repo.createVolume({
    id: 'v-1',
    bookId: book.id,
    volumeIndex: 1,
    title: '风雪渡口',
    arcGoal: '走出矿区',
    outlineJson: '{}',
    outlineStatus: 'approved',
    summaryText: '',
    budgetLimitUsd: null
  });
  return { db, repo, book, vol };
}

function listZipEntries(zipBuf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    if (zipBuf.readUInt32LE(offset) !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    out[name] = (method === 8 ? inflateRawSync(raw) : raw).toString('utf8');
    offset = dataStart + compSize;
  }
  return out;
}

describe('V3 P2: style_samples dynamic Few-Shot, pacing analyzer & platform export presets', () => {
  it('persists style_samples via migration v5 and keeps P4 systemPrompt byte-identical when scenes switch', async () => {
    const { db, repo, book, vol } = createTempBook();
    try {
      const pinned = repo.upsertStyleSample({
        id: 's-pinned',
        title: '全书常驻冷峻腔',
        sceneTag: 'general',
        content: '常驻锚点：刀锋未出，灯油先结了一层薄冰。',
        sourceChapterIndex: 1,
        pinned: true,
        enabled: true
      });
      repo.upsertStyleSample({
        id: 's-action',
        title: '雪夜搏杀节奏',
        sceneTag: 'action',
        content: '长刀劈裂风雪，反震沿着虎口撞进肩胛，他借势翻滚贴地避开第二道剑光。',
        sourceChapterIndex: 2,
        pinned: false,
        enabled: true
      });
      repo.upsertStyleSample({
        id: 's-dialogue',
        title: '试探潜台词',
        sceneTag: 'dialogue',
        content: '“账差三两。”他没抬头，算珠啪地落位，“你要是用命抵，官衙也不嫌重。”',
        sourceChapterIndex: 3,
        pinned: false,
        enabled: true
      });
      repo.upsertStyleSample({
        id: 's-disabled',
        title: '停用样本',
        sceneTag: 'action',
        content: '这段不应该被任何场景选中。',
        sourceChapterIndex: null,
        pinned: false,
        enabled: false
      });

      expect(repo.listStyleSamples().map((s) => s.id)[0]).toBe(pinned.id);
      expect(inferSceneTagsFromText('暗巷追击与伏击劈砍')).toContain('action');
      expect(inferSceneTagsFromText('茶楼对峙质问与冷笑试探')).toContain('dialogue');

      const dynAction = selectDynamicStyleSamples({
        samples: repo.listStyleSamples(),
        seedText: '窄巷伏击追击，拔刀劈砍交手。',
        maxCount: 2,
        maxTokens: 500
      });
      expect(dynAction.selected.map((s) => s.id)).toEqual(['s-action']);

      repo.createChapter({
        id: 'ch-2',
        volumeId: vol.id,
        chapterIndex: 2,
        title: '雪巷突围',
        outlineBrief: '黑衣人伏击追击，主角拔刀搏杀突围。',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
      repo.createChapter({
        id: 'ch-3',
        volumeId: vol.id,
        chapterIndex: 3,
        title: '账房对峙',
        outlineBrief: '两人围绕失踪银票展开质问、试探与冷笑对话交锋。',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      const assembler = new ContextAssembler(repo);
      const ctx2 = await assembler.assemble({ bookId: book.id, chapterIndex: 2 });
      const ctx3 = await assembler.assemble({ bookId: book.id, chapterIndex: 3 });

      const p2 = buildProseWriterPrompt({
        povMode: book.povMode,
        bannedPhrasesList: ctx2.promptVariables.banned_phrases_list,
        minWords: 5000,
        maxWords: 6000,
        styleFewShotSamples: ctx2.promptVariables.style_few_shot_samples,
        dynamicStyleSamples: ctx2.promptVariables.dynamic_style_samples,
        p0WorldRules: ctx2.promptVariables.p0_world_rules,
        p2TriggeredLore: ctx2.promptVariables.p2_triggered_lore,
        p1CharacterCardsAndSnapshots: ctx2.promptVariables.p1_character_cards_and_snapshots,
        p2RollingSummaries: ctx2.promptVariables.p2_rolling_summaries,
        p3RagMemories: ctx2.promptVariables.p3_rag_memories,
        p1OpenForeshadowing: ctx2.promptVariables.p1_open_foreshadowing,
        prevChapterTailProse: ctx2.promptVariables.prev_chapter_tail_prose,
        chapterIndex: 2,
        chapterTitle: '雪巷突围',
        chapterBeatsFormatted: 'beat'
      });
      const p3 = buildProseWriterPrompt({
        povMode: book.povMode,
        bannedPhrasesList: ctx3.promptVariables.banned_phrases_list,
        minWords: 4800,
        maxWords: 5600,
        styleFewShotSamples: ctx3.promptVariables.style_few_shot_samples,
        dynamicStyleSamples: ctx3.promptVariables.dynamic_style_samples,
        p0WorldRules: ctx3.promptVariables.p0_world_rules,
        p2TriggeredLore: ctx3.promptVariables.p2_triggered_lore,
        p1CharacterCardsAndSnapshots: ctx3.promptVariables.p1_character_cards_and_snapshots,
        p2RollingSummaries: ctx3.promptVariables.p2_rolling_summaries,
        p3RagMemories: ctx3.promptVariables.p3_rag_memories,
        p1OpenForeshadowing: ctx3.promptVariables.p1_open_foreshadowing,
        prevChapterTailProse: ctx3.promptVariables.prev_chapter_tail_prose,
        chapterIndex: 3,
        chapterTitle: '账房对峙',
        chapterBeatsFormatted: 'beat'
      });

      // Pinned sample lives in systemPrompt and stays BYTE-IDENTICAL across scene switches!
      expect(p2.systemPrompt).toContain('常驻锚点：刀锋未出');
      expect(p3.systemPrompt).toBe(p2.systemPrompt);
      expect(p2.userPrompt).toContain('雪夜搏杀节奏');
      expect(p2.userPrompt).not.toContain('试探潜台词');
      expect(p3.userPrompt).toContain('试探潜台词');
      expect(p3.userPrompt).not.toContain('雪夜搏杀节奏');

      // Delete works cleanly
      expect(repo.deleteStyleSample('s-action')).toBe(1);
      expect(repo.listStyleSamples().some((s) => s.id === 's-action')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('analyzes volume pacing across 0, 1, and 30 chapters with dips and foreshadowing gaps', () => {
    const { db, repo, vol } = createTempBook();
    try {
      // 0 chapters
      const emptyReport = analyzeVolumePacing({
        volumeId: vol.id,
        targetChapterWords: 5000,
        chapters: [],
        versionsById: new Map(),
        foreshadowing: []
      });
      expect(emptyReport.points).toHaveLength(0);
      expect(emptyReport.avgCriticScore).toBeNull();

      // 30 chapters with dips on ch10 (short) and ch18 (low critic score)
      const chapters = [];
      const versions = new Map();
      for (let i = 1; i <= 30; i += 1) {
        const ch = repo.createChapter({
          id: `ch-${i}`,
          volumeId: vol.id,
          chapterIndex: i,
          title: `第${i}章`,
          outlineBrief: '',
          beatsJson: '[]',
          activeVersionId: `v-${i}`,
          status: 'finalized',
          summaryShort: '',
          wordCount: i === 10 ? 2200 : 5200
        });
        const prose = '正'.repeat(i === 10 ? 2200 : 5200);
        const ver = repo.createChapterVersion({
          id: `v-${i}`,
          chapterId: ch.id,
          source: 'ai_initial',
          contentMd: prose,
          contextManifestJson: '{}',
          criticReportJson: JSON.stringify({
            total_score: i === 18 ? 64 : 84,
            passed: i !== 18,
            dimension_scores: {
              world_consistency: 25,
              character_ooc_and_info_gap: 21,
              pacing_and_transition: i === 18 ? 10 : 21,
              prose_style_and_pov: 17
            }
          }),
          modelUsed: 'm1',
          tokenUsageJson: '{}'
        });
        chapters.push(ch);
        versions.set(ver.id, ver);
      }

      const report = analyzeVolumePacing({
        volumeId: vol.id,
        targetChapterWords: 5000,
        chapters,
        versionsById: versions,
        foreshadowing: [
          {
            id: 'fs-1',
            title: '残剑纹章',
            description: '主线伏笔',
            importance: 'main_arc',
            plantedChapterIndex: 1,
            targetResolveVolume: 1,
            resolvedChapterIndex: null,
            status: 'open',
            relatedCharacterIdsJson: '[]',
            lastReferencedChapter: 5
          },
          {
            id: 'fs-2',
            title: '旧船票',
            description: '已回收',
            importance: 'sub_plot',
            plantedChapterIndex: 2,
            targetResolveVolume: 1,
            resolvedChapterIndex: 12,
            status: 'resolved',
            relatedCharacterIdsJson: '[]',
            lastReferencedChapter: 12
          }
        ]
      });

      expect(report.totalWrittenChapters).toBe(30);
      expect(report.points.find((p) => p.chapterIndex === 10)?.isWordDip).toBe(true);
      expect(report.points.find((p) => p.chapterIndex === 18)?.isScoreDip).toBe(true);
      expect(report.points.find((p) => p.chapterIndex === 1)?.foreshadowingPlanted).toBe(1);
      expect(report.points.find((p) => p.chapterIndex === 12)?.foreshadowingResolved).toBe(1);
      expect(report.overdueForeshadowingCount).toBe(1);
      expect(report.longestUnresolvedGap).toBe(25);
    } finally {
      db.close();
    }
  });

  it('applies webnovel platform presets and surfaces non-blocking preflight warnings on export', () => {
    const { db, repo, book, vol } = createTempBook();
    try {
      const ch = repo.createChapter({
        id: 'ch-exp-1',
        volumeId: vol.id,
        chapterIndex: 1,
        title: '雪夜登船',
        outlineBrief: '',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'finalized',
        summaryShort: '',
        wordCount: 0
      });
      const ver = repo.createChapterVersion({
        id: 'v-exp-1',
        chapterId: ch.id,
        source: 'human_edit',
        contentMd:
          '以下是正文\n\n**加粗残留** TODO 待补充\n\n\n\n' + '长'.repeat(380) + '\n\n第二段收尾。',
        contextManifestJson: '{}',
        criticReportJson: null,
        modelUsed: 'human',
        tokenUsageJson: '{}'
      });
      repo.setActiveChapterVersion(ch.id, ver.id);

      // Fanqie preset: no full-width indent, mobile long-para warning, placeholder + ai_meta + markdown + blank_lines
      const fanqieRes = exportBookManuscript(repo, {
        bookId: book.id,
        format: 'txt',
        platformPreset: 'fanqie'
      });
      const fanqieTxt = Buffer.from(fanqieRes.contentBase64, 'base64').toString('utf8');
      expect(fanqieTxt).toContain('排版预设：番茄风格（无缩进）');
      expect(fanqieTxt).not.toContain('\u3000\u3000第二段收尾');
      const kinds = new Set((fanqieRes.preflightWarnings ?? []).map((w) => w.kind));
      expect(kinds.has('placeholder')).toBe(true);
      expect(kinds.has('ai_meta')).toBe(true);
      expect(kinds.has('markdown_leftover')).toBe(true);
      expect(kinds.has('blank_lines')).toBe(true);
      expect(kinds.has('long_paragraph')).toBe(true);

      // Jinjiang split-chapter TXT ZIP: spaced chapter heading + full-width indent + divider
      const jjZip = exportBookManuscript(repo, {
        bookId: book.id,
        format: 'txt',
        splitByChapter: true,
        platformPreset: 'jinjiang'
      });
      const entries = listZipEntries(Buffer.from(jjZip.contentBase64, 'base64'));
      const chTxt = entries['0001-第1章_雪夜登船.txt']!;
      expect(chTxt.startsWith('第 1 章 雪夜登船\n\n')).toBe(true);
      expect(chTxt).toContain('\u3000\u3000第二段收尾。');
      expect(chTxt).toContain('————————————');
    } finally {
      db.close();
    }
  });
});
