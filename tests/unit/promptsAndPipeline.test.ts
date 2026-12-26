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
  buildArchitectBlueprintPrompt,
  buildBeatPlannerPrompt,
  buildCriticPrompt,
  buildCriticRepairPrompt,
  buildHierarchicalSummarizerPrompt,
  buildProseWriterPrompt,
  buildStateExtractorPrompt,
  buildVolumeChapterArcsPrompt,
  renderPromptTemplate
} from '@main/domain/prompts';
import {
  CriticGate,
  SceneWriter,
  StateExtractor
} from '@main/domain/pipeline';
import { BookGateService, PipelineGateError } from '@main/app';
import {
  ArchitectBlueprintSchema,
  BeatPlanResultSchema,
  CriticReportSchema,
  StateExtractionSchema,
  VolumeChapterArcsSchema,
  type SceneBeat
} from '@shared/contracts/pipeline';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { HybridRetriever } from '@main/infra/retrieval';
import { parseCharaCardV2Json } from '@main/infra/formats/charaCardV2';

const ZERO_USAGE = {
  promptTokens: 100,
  completionTokens: 50,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 150
};

function createFakeLlm(handlers: {
  onText?: (role: string, req: LlmBaseRequest) => Promise<LlmTextResponse>;
  onJson?: (
    role: string,
    req: LlmStructuredJsonRequest<unknown>
  ) => Promise<LlmStructuredJsonResponse<unknown>>;
  onStream?: (role: string, req: LlmBaseRequest) => AsyncIterable<LlmStreamEvent>;
}): LlmClientPort {
  return {
    async generateTextForRole(role, req) {
      if (!handlers.onText) {
        throw new Error(`Unexpected text call for role ${role}`);
      }
      return handlers.onText(role, req);
    },
    async generateStructuredJsonForRole(role, req) {
      if (!handlers.onJson) {
        throw new Error(`Unexpected json call for role ${role}`);
      }
      const res = await handlers.onJson(role, req as LlmStructuredJsonRequest<unknown>);
      return {
        ...res,
        data: req.schema.parse(res.data)
      };
    },
    generateStreamForRole(role, req) {
      if (!handlers.onStream) {
        throw new Error(`Unexpected stream call for role ${role}`);
      }
      return handlers.onStream(role, req);
    }
  };
}

describe('Phase 3 Prompt Suite, Pipeline Stages & BookGateService', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'nf-p3-unit-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const book = repo.createBook({
      id: 'book-1',
      title: '青崖问剑',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 300_000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'draft',
      styleProfileJson: JSON.stringify({
        bannedPhrases: ['冷冽的寒芒']
      })
    });
    return { repo, book };
  }

  it('renders all 7 prompt templates safely without double-interpolating literal braces', () => {
    expect(() => renderPromptTemplate('Hello {{missing}}', {})).toThrow(/missing/);

    // Literal {{user_premise}} inside value must remain untouched
    const p1 = buildArchitectBlueprintPrompt({
      bookTitle: '测试书',
      genrePreset: 'mystery',
      povMode: 'first_person',
      targetTotalWords: 200_000,
      estimatedVolumes: 4,
      targetChapterWords: 2800,
      userPremise: '主角发现一封写着 {{chapter_title}} 的密信'
    });
    expect(p1.promptId).toBe('architect_world_and_master_outline');
    expect(p1.userPrompt).toContain('{{chapter_title}}');
    expect(p1.userPrompt).toContain('悬疑推理 / 刑侦诡秘');

    const p2 = buildVolumeChapterArcsPrompt({
      genrePreset: 'scifi',
      worldRulesCompact: '光速不可逾越',
      previousVolumesSummary: '',
      volumeIndex: 1,
      volumeTitle: '轨道黎明',
      startChapterIndex: 1,
      chapterCount: 5,
      targetChapterWords: 3200,
      volumeArcGoal: '重启同步轨道阵列',
      transitionHook: '收到来自木卫二的求救信号',
      activeCharacterSnapshots: '',
      openForeshadowingList: ''
    });
    expect(p2.userPrompt).toContain('硬核科幻 / 星际史诗');

    const p3 = buildBeatPlannerPrompt({
      genrePreset: 'cn_xuanhuan',
      prevChapterIndex: 1,
      prevChapterTailProse: '陆青收剑入鞘。',
      chapterIndex: 2,
      chapterTitle: '夜雨山门',
      chapterOutlineBrief: '追查旧案。',
      targetChapterWords: 3000,
      featuredCharacterSnapshots: '',
      triggeredLoreCompact: ''
    });
    expect(p3.promptId).toBe('chapter_beat_planner');

    const p4 = buildProseWriterPrompt({
      povMode: 'third_limited',
      bannedPhrasesList: '嘴角勾起一抹弧度',
      minWords: 2250,
      maxWords: 3750,
      styleFewShotSamples: '雨落在青石上。',
      p0WorldRules: '铁律',
      p2TriggeredLore: '山门',
      p1CharacterCardsAndSnapshots: '陆青',
      p2RollingSummaries: '无',
      p3RagMemories: '无',
      p1OpenForeshadowing: '玉佩',
      prevChapterTailProse: '尾段',
      chapterIndex: 2,
      chapterTitle: '夜雨山门',
      chapterBeatsFormatted: '节拍1',
      humanFeedback: '加强对话潜台词'
    });
    expect(p4.userPrompt).toContain('加强对话潜台词');
    expect(p4.userPrompt).toContain('2250 – 3750');
    expect(p4.systemPrompt).not.toContain('2250');
    expect(p4.systemPrompt).not.toContain('3750');
    expect(p4.systemPrompt).toContain('雨落在青石上。');
    expect(p4.systemPrompt).toContain('铁律');

    const p4NextChapter = buildProseWriterPrompt({
      povMode: 'third_limited',
      bannedPhrasesList: '嘴角勾起一抹弧度',
      minWords: 900,
      maxWords: 1400,
      styleFewShotSamples: '雨落在青石上。',
      p0WorldRules: '铁律',
      p2TriggeredLore: '黑市码头',
      p1CharacterCardsAndSnapshots: '陆青（第3章快照）',
      p2RollingSummaries: '第2章摘要',
      p3RagMemories: '远期伏笔',
      p1OpenForeshadowing: '旧信封',
      prevChapterTailProse: '第2章尾段',
      chapterIndex: 3,
      chapterTitle: '雨夜渡口',
      chapterBeatsFormatted: '节拍2'
    });
    expect(p4NextChapter.systemPrompt).toBe(p4.systemPrompt);
    expect(p4NextChapter.userPrompt).toContain('900 – 1400');

    const p4Repair = buildCriticRepairPrompt({
      povMode: 'third_limited',
      bannedPhrasesList: '眼神微眯',
      minWords: 2250,
      maxWords: 3750,
      chapterIndex: 2,
      chapterTitle: '夜雨山门',
      originalDraft: '原稿',
      criticIssues: [
        {
          severity: 'critical',
          category: 'ooc',
          quote: '他忽然知道了幕后黑手。',
          explanation: '信息差穿帮',
          fix_instruction: '改为只看到陌生徽记'
        }
      ],
      overallRepairPrompt: '修复信息差',
      localRuleWarnings: ['命中禁词'],
      worldRulesAndLore: '铁律',
      characterSnapshots: '陆青',
      beatsFormatted: '节拍1'
    });
    expect(p4Repair.userPrompt).toContain('修复信息差');

    const p5 = buildCriticPrompt({
      passThreshold: 78,
      povMode: 'third_limited',
      worldAndLoreFacts: '铁律',
      characterSnapshotsFacts: '快照',
      chapterBeatsFormatted: '节拍',
      prevChapterTailSummary: '上章',
      localRuleWarnings: '警告',
      chapterIndex: 2,
      draftProse: '草稿'
    });
    expect(p5.userPrompt).toContain('>= 78 分');
    expect(p5.systemPrompt).not.toContain('78');
    expect(p5.userPrompt).toContain('严禁把 `dimension_scores` 的键名');

    const p5NextChapter = buildCriticPrompt({
      passThreshold: 85,
      povMode: 'third_limited',
      worldAndLoreFacts: '新设定',
      characterSnapshotsFacts: '新快照',
      chapterBeatsFormatted: '新节拍',
      prevChapterTailSummary: '第2章',
      localRuleWarnings: '无',
      chapterIndex: 3,
      draftProse: '第3章草稿'
    });
    expect(p5NextChapter.systemPrompt).toBe(p5.systemPrompt);

    const p6 = buildStateExtractorPrompt({
      chapterIndex: 2,
      characterIdNameMap: 'c1: 陆青',
      openForeshadowingIdMap: 'f1: 裂纹玉佩',
      preChapterSnapshotsSummary: '陆青在青崖峰',
      finalChapterProse: '正文'
    });
    expect(p6.systemPrompt).not.toContain('第 2 章');
    expect(p6.userPrompt).toContain('【第 2 章已定稿正文】');
    expect(p6.userPrompt).toContain('location | item | faction | rule | magic_tech | history');

    const p6NextChapter = buildStateExtractorPrompt({
      chapterIndex: 3,
      characterIdNameMap: 'c1: 陆青\nc2: 沈烬',
      openForeshadowingIdMap: 'f2: 黑铁令',
      preChapterSnapshotsSummary: '陆青在渡口',
      finalChapterProse: '第3章正文'
    });
    expect(p6NextChapter.systemPrompt).toBe(p6.systemPrompt);

    const p7Arc = buildHierarchicalSummarizerPrompt({
      mode: 'arc_chunk',
      startChapter: 1,
      endChapter: 10,
      chapterSummariesBlock: '摘要1..10'
    });
    expect(p7Arc.promptId).toBe('hierarchical_summarizer_arc');

    const p7Vol = buildHierarchicalSummarizerPrompt({
      mode: 'volume',
      volumeIndex: 1,
      volumeTitle: '山雨欲来',
      startChapter: 1,
      endChapter: 15,
      chapterSummariesBlock: '全卷摘要'
    });
    expect(p7Vol.promptId).toBe('hierarchical_summarizer_volume');
    expect(p7Vol.userPrompt).toContain('山雨欲来');
  });

  it('validates all structured prompt output schemas and rejects malformed payloads', () => {
    expect(() =>
      ArchitectBlueprintSchema.parse({
        world_rules: { era_and_geography: '东洲' },
        core_characters: [],
        master_outline: { logline: 'l', central_conflict: 'c', volumes: [] }
      })
    ).toThrow();

    expect(() =>
      VolumeChapterArcsSchema.parse({ chapters: [] })
    ).toThrow();

    expect(() =>
      BeatPlanResultSchema.parse({ continuity_warning: null, beats: [] })
    ).toThrow();

    expect(() =>
      CriticReportSchema.parse({
        total_score: 120,
        passed: true,
        dimension_scores: {
          world_consistency: 30,
          character_ooc_and_info_gap: 25,
          pacing_and_transition: 25,
          prose_style_and_pov: 20
        },
        issues: [],
        overall_repair_prompt: null
      })
    ).toThrow();

    expect(() =>
      StateExtractionSchema.parse({
        chapter_summary_short: 'ok',
        timeline_event: { event_summary: 'e' },
        foreshadowing_updates: [{ action: 'hint' }]
      })
    ).toThrow();
  });

  it('SceneWriter streams deltas, deduplicates live StyleGuard warnings, and runs segmented relay for long chapters', async () => {
    const { book } = setupRepo();
    const longBook = { ...book, targetChapterWords: 4500 };
    const beats: SceneBeat[] = [
      {
        beat_index: 1,
        scene_location: '青崖峰',
        pov_character: '陆青',
        characters_present: ['陆青'],
        goal_and_conflict: '查探山门',
        information_delta: '发现血迹',
        forbidden_spoilers: [],
        target_words: 2200
      },
      {
        beat_index: 2,
        scene_location: '藏经阁',
        pov_character: '陆青',
        characters_present: ['陆青'],
        goal_and_conflict: '追逐黑影',
        information_delta: '黑影遗落令牌',
        forbidden_spoilers: [],
        target_words: 2300
      }
    ];

    const capturedPrompts: string[] = [];
    const llm = createFakeLlm({
      async *onStream(_role, req) {
        capturedPrompts.push(req.userPrompt ?? '');
        yield { type: 'reasoning', delta: '规划场景节奏。' };
        const part1 =
          capturedPrompts.length === 1
            ? '陆青推开木门，冷冽的寒芒掠过石阶。'.repeat(12)
            : '黑影从飞檐跃下，我看到令牌上刻着古篆。'.repeat(10);
        yield { type: 'text', delta: part1.slice(0, 80) };
        yield { type: 'text', delta: part1.slice(80) };
        yield {
          type: 'done',
          result: {
            text: part1,
            model: 'mock-writer',
            providerId: 'mock',
            usage: ZERO_USAGE,
            costUsd: 0.015
          }
        };
      }
    });

    const writer = new SceneWriter(llm);
    const warnings: string[] = [];
    const reasonings: string[] = [];
    const beatIndicesSeen: Array<number | undefined> = [];

    const out = await writer.writeChapter({
      book: longBook,
      chapter: {
        id: 'ch-1',
        volumeId: 'v-1',
        chapterIndex: 1,
        title: '山门异变',
        outlineBrief: '发现血迹并追逐黑影',
        beatsJson: JSON.stringify(beats),
        activeVersionId: null,
        status: 'generating',
        summaryShort: '',
        wordCount: 0,
        createdAt: 0,
        updatedAt: 0
      },
      promptVariables: {
        pov_mode: 'third_limited',
        banned_phrases_list: '冷冽的寒芒',
        style_few_shot_samples: '样章',
        p0_world_rules: '铁律',
        p1_character_cards_and_snapshots: '陆青',
        p1_open_foreshadowing: '无',
        p2_triggered_lore: '无',
        p2_rolling_summaries: '无',
        p3_rag_memories: '无',
        prev_chapter_tail_prose: '开篇',
        chapter_mission: '任务'
      },
      beats,
      povCharacterName: '陆青',
      customBannedPhrases: ['冷冽的寒芒'],
      callbacks: {
        onReasoningDelta: (d) => reasonings.push(d),
        onTextDelta: (_d, b) => beatIndicesSeen.push(b),
        onStyleWarning: (w) => warnings.push(w)
      }
    });

    expect(out.segmented).toBe(true);
    expect(capturedPrompts).toHaveLength(2);
    // Second beat prompt receives relay tail from first beat
    expect(capturedPrompts[1]).toContain('冷冽的寒芒掠过石阶');
    expect(out.costUsd).toBeCloseTo(0.03, 6);
    expect(reasonings.length).toBe(2);
    expect(beatIndicesSeen).toContain(1);
    expect(beatIndicesSeen).toContain(2);
    expect(warnings.some((w) => w.includes('冷冽的寒芒'))).toBe(true);
    expect(warnings.some((w) => w.includes('第一人称'))).toBe(true);
  });

  it('CriticGate enforces pass threshold and critical issue blocking even if LLM returns passed=true', async () => {
    const { book } = setupRepo();
    const capturedUserPrompts: string[] = [];
    const llm = createFakeLlm({
      async onJson(_role, req) {
        capturedUserPrompts.push(req.userPrompt ?? '');
        return {
          data: {
            total_score: capturedUserPrompts.length === 1 ? 68 : 88,
            // Intentionally lying `passed: true` on both calls
            passed: true,
            dimension_scores: {
              world_consistency: 20,
              character_ooc_and_info_gap: 18,
              pacing_and_transition: 15,
              prose_style_and_pov: 15
            },
            issues:
              capturedUserPrompts.length === 2
                ? [
                    {
                      severity: 'critical',
                      category: 'info_leak',
                      quote: '他一口道破了禁地真相。',
                      explanation: '该秘密尚未被主角知晓',
                      fix_instruction: '删除台词'
                    }
                  ]
                : [],
            overall_repair_prompt: '修复问题'
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-critic',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.01
        };
      }
    });

    const gate = new CriticGate(llm);
    const chapter = {
      id: 'ch-1',
      volumeId: 'v-1',
      chapterIndex: 1,
      title: '测试',
      outlineBrief: 'brief',
      beatsJson: '[]',
      activeVersionId: 'ver-1',
      status: 'generating' as const,
      summaryShort: '',
      wordCount: 100,
      createdAt: 0,
      updatedAt: 0
    };

    const lowScoreRes = await gate.evaluate({
      book,
      chapter,
      draftProse: '陆青眼神微眯，缓缓退后。',
      beats: [],
      worldAndLoreFacts: '铁律',
      characterSnapshotsFacts: '快照',
      prevChapterTailSummary: '',
      passThreshold: 75
    });
    expect(lowScoreRes.report.passed).toBe(false);
    expect(capturedUserPrompts[0]).toContain('眼神微眯');

    const criticalRes = await gate.evaluate({
      book,
      chapter,
      draftProse: '陆青退后一步。',
      beats: [],
      worldAndLoreFacts: '铁律',
      characterSnapshotsFacts: '快照',
      prevChapterTailSummary: '',
      passThreshold: 75
    });
    expect(criticalRes.report.total_score).toBe(88);
    expect(criticalRes.report.criticalCount).toBe(1);
    expect(criticalRes.report.passed).toBe(false);
  });

  it('StateExtractor skips unknown IDs, deduplicates plants/lore, and rolls back atomically on commit error', async () => {
    const { repo, book } = setupRepo();
    const volume = repo.createVolume({
      id: 'vol-1',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '入门',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const chapter = repo.createChapter({
      id: 'ch-1',
      volumeId: volume.id,
      chapterIndex: 1,
      title: '初入山门',
      outlineBrief: '入门试炼',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'approved',
      summaryShort: '',
      wordCount: 0
    });
    const version = repo.createChapterVersion({
      id: 'ver-1',
      chapterId: chapter.id,
      source: 'ai_initial',
      contentMd: '陆青在青崖峰捡到一枚青铜残片，听说黑市深处藏着旧碑。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(ZERO_USAGE)
    });
    repo.upsertCharacter({
      id: 'char-hero',
      name: '陆青',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-0',
      characterId: 'char-hero',
      effectiveChapterIndex: 0,
      location: '山脚',
      powerRealm: '凡人',
      physicalMentalStatus: '正常',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });

    const extractorLlm = createFakeLlm({
      async onJson() {
        return {
          data: {
            chapter_summary_short: '陆青登上青崖峰，捡到青铜残片。',
            timeline_event: {
              story_time_label: '第1日 黄昏',
              location: '青崖峰',
              event_summary: '捡到青铜残片',
              participant_character_ids: ['char-hero', 'ghost-char']
            },
            character_deltas: [
              {
                character_id: 'char-hero',
                location: '青崖峰',
                inventory_add: ['青铜残片'],
                relationship_changes: [
                  {
                    target_character_id: 'nonexistent-id',
                    attitude_delta: 10,
                    new_label: '友人',
                    reason: '测试过滤'
                  }
                ],
                newly_learned_secrets: ['黑市深处藏着旧碑']
              },
              {
                character_id: 'hallucinated-char',
                location: '虚空'
              }
            ],
            foreshadowing_updates: [
              {
                action: 'plant',
                title: '青铜残片来历',
                description: '铭文与旧碑同源',
                importance: 'main_arc',
                target_resolve_volume: 2,
                related_character_ids: ['char-hero', 'ghost-char']
              },
              {
                action: 'plant',
                title: '青铜残片来历',
                description: '重复埋点应被去重',
                importance: 'flavor',
                related_character_ids: []
              },
              {
                action: 'resolve',
                foreshadowing_id: 'missing-fs',
                note: '不存在的伏笔'
              }
            ],
            new_lore_candidates: [
              {
                category: 'location',
                title: '青崖黑市',
                keys: ['黑市'],
                content: '山脚地下交易场所'
              },
              {
                category: 'location',
                title: '青崖黑市',
                keys: ['黑市'],
                content: '重复词条'
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.005
        };
      }
    });

    const retriever = new HybridRetriever(repo);
    const extractor = new StateExtractor(extractorLlm, { chunkBuilder: retriever });

    // 1. Simulate crash inside transaction hook -> NOTHING should commit
    await expect(
      extractor.extractAndCommit({
        repo,
        book,
        volume,
        chapter,
        versionId: version.id,
        finalProse: version.contentMd,
        enableVolumeSummary: false,
        onCommitInTransaction: () => {
          throw new Error('SIMULATED_TX_FAILURE');
        }
      })
    ).rejects.toThrow('SIMULATED_TX_FAILURE');

    expect(repo.getChapter(chapter.id)?.status).toBe('approved');
    expect(repo.listTimelineEvents()).toHaveLength(0);
    expect(repo.listForeshadowing()).toHaveLength(0);
    expect(repo.listLoreEntries()).toHaveLength(0);
    expect(repo.listCharacterSnapshots('char-hero')).toHaveLength(1);
    expect(repo.listMemoryChunks()).toHaveLength(0);

    // 2. Normal commit succeeds with filtered unknown IDs and deduped lore/foreshadowing
    const ok = await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter,
      versionId: version.id,
      finalProse: version.contentMd,
      enableVolumeSummary: false
    });

    expect(ok.chapter.status).toBe('finalized');
    expect(ok.plantedForeshadowingCount).toBe(1);
    expect(ok.createdLoreCount).toBe(0);
    expect(ok.createdLoreCandidateCount).toBe(1);
    expect(repo.listLoreEntries()).toHaveLength(0);
    expect(repo.listLoreCandidates('pending')).toHaveLength(1);
    expect(ok.skippedReferences.length).toBe(3);
    expect(ok.indexedChunkCount).toBeGreaterThanOrEqual(2);
    expect(repo.listCharacterSnapshots('char-hero')).toHaveLength(2);
    expect(repo.listTimelineEvents()).toHaveLength(1);
  });

  it('BookGateService enforces sequential approval gates and seeds valid V2 character cards', async () => {
    const { repo, book } = setupRepo();
    const llm = createFakeLlm({
      async onJson(_role, req) {
        if (req.schemaName === 'architect_world_and_master_outline') {
          return {
            data: {
              world_rules: {
                era_and_geography: '东洲九峰',
                power_or_tech_system: [
                  {
                    tier_order: 1,
                    name: '练气',
                    capability_boundary: '御气百步',
                    scarce_resource: '灵石'
                  }
                ],
                factions: [
                  {
                    name: '青崖宗',
                    alignment: '正道',
                    core_interest: '守住灵脉',
                    keys: ['青崖']
                  }
                ],
                hard_taboos: ['不可逆转生死']
              },
              core_characters: [
                {
                  name: '陆青',
                  aliases: ['阿青'],
                  role_tier: 'protagonist',
                  personality: '冷静谨慎',
                  speech_style: '话少直白',
                  initial_location: '青崖外门',
                  initial_power_realm: '练气一层',
                  core_motivation: '追查兄长下落',
                  secret: '身负旧碑残印',
                  arc_goal: '揭开九峰往事'
                }
              ],
              master_outline: {
                logline: '外门少年追查旧碑真相。',
                central_conflict: '宗门灵脉枯竭与上古契约。',
                volumes: [
                  {
                    volume_index: 1,
                    title: '风起青崖',
                    estimated_chapters: 3,
                    arc_goal: '站稳脚跟并取得内门资格',
                    protagonist_growth: '从练气一层突破至三层',
                    key_foreshadowing_to_plant: ['裂纹玉佩'],
                    transition_hook: '接获下山查案任务'
                  }
                ]
              }
            },
            rawText: '{}',
            repaired: false,
            model: 'mock-arch',
            providerId: 'mock',
            usage: ZERO_USAGE,
            costUsd: 0.02
          };
        }

        return {
          data: {
            chapters: [
              {
                chapter_index: 1,
                title: '山雨入门',
                outline_brief: '陆青雨夜拜入青崖外门，察觉值守弟子异样。',
                featured_character_names: ['陆青'],
                chapter_hook: '墙角发现旧徽记',
                foreshadowing_actions: []
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-arch',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.01
        };
      }
    });

    const gate = new BookGateService(llm);
    const bp = await gate.generateWorldAndMasterOutline(repo, book.id, {
      userPremise: '少年入宗查兄长失踪案'
    });
    expect(bp.volumes).toHaveLength(1);
    expect(bp.createdCharacterCount).toBe(1);
    expect(bp.createdLoreCount).toBe(1);
    expect(bp.book.masterOutlineStatus).toBe('draft');

    // Seeded character is valid SillyTavern V2 JSON
    const hero = repo.listCharacters()[0]!;
    const v2 = parseCharaCardV2Json(JSON.parse(hero.coreCardV2Json));
    expect(v2.spec).toBe('chara_card_v2');
    expect(v2.data.name).toBe('陆青');
    expect(repo.getLatestSnapshotBeforeChapter(hero.id, 1)?.location).toBe('青崖外门');

    const vol1 = bp.volumes[0]!;
    // Cannot generate volume chapters or approve volume before master outline approved
    await expect(
      gate.generateVolumeChapters(repo, book.id, vol1.id, { chapterCount: 1 })
    ).rejects.toBeInstanceOf(PipelineGateError);
    expect(() => gate.approveVolume(repo, book.id, vol1.id)).toThrow(
      PipelineGateError
    );
    expect(() => gate.assertVolumeReadyForBatch(repo, book.id, vol1.id)).toThrow(
      PipelineGateError
    );

    gate.approveMasterOutline(repo, book.id);
    // Still blocked until volume has chapters & is approved
    expect(() => gate.approveVolume(repo, book.id, vol1.id)).toThrow(
      PipelineGateError
    );

    const arcs = await gate.generateVolumeChapters(repo, book.id, vol1.id, {
      chapterCount: 1
    });
    expect(arcs.chapters).toHaveLength(1);
    expect(arcs.volume.outlineStatus).toBe('draft');
    expect(() => gate.assertVolumeReadyForBatch(repo, book.id, vol1.id)).toThrow(
      PipelineGateError
    );

    gate.approveVolume(repo, book.id, vol1.id);
    const ready = gate.assertVolumeReadyForBatch(repo, book.id, vol1.id);
    expect(ready.volume.outlineStatus).toBe('approved');
    expect(ready.chapters).toHaveLength(1);
  });
});
