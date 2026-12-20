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
  BookGateService,
  PipelineGateError,
  PipelineLockError,
  PipelineRunner
} from '@main/app';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { HybridRetriever } from '@main/infra/retrieval';
import type { PipelineStreamEvent } from '@shared/contracts/pipeline';

const MOCK_USAGE = {
  promptTokens: 500,
  completionTokens: 400,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 900
};

function parseChapterNumberFromReq(req: LlmBaseRequest): number {
  const idMatch = req.metadata?.chapterId?.match(/^ch-(\d+)$/);
  if (idMatch) {
    return Number(idMatch[1]);
  }
  const text = req.userPrompt ?? req.systemPrompt ?? '';
  const match = text.match(/第\s*(\d+)\s*章/);
  return match ? Number(match[1]) : 1;
}

describe('Phase 3 Integration: 15-Chapter Batch Pipeline, Critic Pause, Crash Resume & Budget Circuit Breaker', () => {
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

  function setupBook(opts: { volumeChapterCount: number; budgetLimitUsd?: number | null }) {
    const dir = mkdtempSync(join(tmpdir(), 'nf-15ch-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'book-15',
      title: '玄霜长歌',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 150_000,
      targetChapterWords: 1200,
      worldRulesJson: JSON.stringify({
        era_and_geography: '北境霜原与九座仙城',
        power_or_tech_system: [
          {
            tier_order: 1,
            name: '凝气',
            capability_boundary: '御寒百步',
            scarce_resource: '霜晶'
          }
        ],
        hard_taboos: ['凡人不可直视霜碑超过三息']
      }),
      masterOutlineJson: JSON.stringify({
        logline: '守城少年追索旧霜碑下落',
        central_conflict: '霜潮南下与城主隐瞒真相',
        volumes: [
          {
            volume_index: 1,
            title: '霜原初雪',
            estimated_chapters: opts.volumeChapterCount,
            arc_goal: '揭开北墙暗门与玉符秘密',
            protagonist_growth: '突破凝气中期',
            key_foreshadowing_to_plant: ['断纹玉符'],
            transition_hook: '城外古道解封'
          }
        ]
      }),
      masterOutlineStatus: 'draft',
      styleProfileJson: JSON.stringify({
        toneDescription: '冷峻克制',
        bannedPhrases: ['禁忌套话']
      })
    });

    const volume = repo.createVolume({
      id: 'vol-1',
      bookId: book.id,
      volumeIndex: 1,
      title: '霜原初雪',
      arcGoal: '揭开北墙暗门与玉符秘密',
      outlineJson: JSON.stringify({
        chapters: []
      }),
      outlineStatus: 'draft',
      summaryText: '',
      budgetLimitUsd: opts.budgetLimitUsd ?? null
    });

    for (let i = 1; i <= opts.volumeChapterCount; i += 1) {
      repo.createChapter({
        id: `ch-${i}`,
        volumeId: volume.id,
        chapterIndex: i,
        title: `霜原第${i}幕`,
        outlineBrief:
          i === 1
            ? '陆沉在北墙发现半枚断纹玉符，得知旧碑异动。'
            : `陆沉围绕北墙线索继续推进第${i}章冲突。`,
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
    }

    repo.upsertCharacter({
      id: 'char-hero',
      name: '陆沉',
      aliasesJson: JSON.stringify(['阿沉']),
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: '陆沉',
          description: '北墙守卒',
          personality: '沉稳果决',
          mes_example: '“门后有风，先退三步。”'
        }
      }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });

    repo.upsertCharacterSnapshot({
      id: 'snap-hero-0',
      characterId: 'char-hero',
      effectiveChapterIndex: 0,
      location: '北墙哨塔',
      powerRealm: '凡人',
      physicalMentalStatus: '健康',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });

    return { repo, book, volume };
  }

  it('runs 15 chapters covering gate enforcement, book lock, ch5 auto-repair, ch9 paused_critic + force_approve, ch10 arc summary, ch12 crash recovery without replay, and ch15 volume summary', async () => {
    const { repo, book, volume } = setupBook({ volumeChapterCount: 15 });
    const retriever = new HybridRetriever(repo);

    const callLog = {
      beat: new Map<number, number>(),
      write: new Map<number, number>(),
      repair: new Map<number, number>(),
      critic: new Map<number, number>(),
      extract: new Map<number, number>(),
      summarizeArc: 0,
      summarizeVolume: 0
    };
    const bump = (map: Map<number, number>, ch: number) =>
      map.set(ch, (map.get(ch) ?? 0) + 1);

    let ch12CrashedOnce = false;
    let firstPlantedForeshadowId: string | null = null;
    const secretInError = 'sk-mockSecretLeak1234567890';
    let releaseSlowBeat!: () => void;
    let holdCh1Beat = false;
    let ch1BeatStartedResolve!: () => void;
    const ch1BeatStarted = new Promise<void>((resolve) => {
      ch1BeatStartedResolve = resolve;
    });

    const llm: LlmClientPort = {
      async generateStructuredJsonForRole(role, req: LlmStructuredJsonRequest<unknown>): Promise<LlmStructuredJsonResponse<any>> {
        const ch = parseChapterNumberFromReq(req);
        if (role === 'planner') {
          bump(callLog.beat, ch);
          if (ch === 1 && holdCh1Beat) {
            ch1BeatStartedResolve();
            await new Promise<void>((resolve) => {
              releaseSlowBeat = resolve;
            });
          }
          return {
            data: req.schema.parse({
              continuity_warning: null,
              beats: [
                {
                  beat_index: 1,
                  scene_location: '北墙',
                  pov_character: '陆沉',
                  characters_present: ['陆沉'],
                  goal_and_conflict: `推进第${ch}章开头冲突`,
                  information_delta: `线索${ch}`,
                  forbidden_spoilers: [],
                  target_words: 600
                },
                {
                  beat_index: 2,
                  scene_location: '暗门',
                  pov_character: '陆沉',
                  characters_present: ['陆沉'],
                  goal_and_conflict: `推进第${ch}章转折钩子`,
                  information_delta: `新情报${ch}`,
                  forbidden_spoilers: [],
                  target_words: 600
                }
              ]
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-planner',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.005
          };
        }

        if (role === 'critic') {
          bump(callLog.critic, ch);
          const attempt = callLog.critic.get(ch) ?? 1;

          // Chapter 12 simulated process crash during critic on first attempt
          if (ch === 12 && !ch12CrashedOnce) {
            ch12CrashedOnce = true;
            throw new Error(`CRASH_IN_CRITIC using key ${secretInError}`);
          }

          // Chapter 5: fail once (score 62 even though LLM lies passed=true), pass after rewrite
          if (ch === 5 && attempt === 1) {
            return {
              data: req.schema.parse({
                total_score: 62,
                passed: true,
                dimension_scores: {
                  world_consistency: 18,
                  character_ooc_and_info_gap: 16,
                  pacing_and_transition: 14,
                  prose_style_and_pov: 14
                },
                issues: [
                  {
                    severity: 'major',
                    category: 'transition_jump',
                    quote: '陆沉转身便到了城主府。',
                    explanation: '缺少过渡',
                    fix_instruction: '补足穿街而过的交代'
                  }
                ],
                overall_repair_prompt: '补充自然转场'
              }),
              rawText: '{}',
              repaired: false,
              model: 'mock-critic',
              providerId: 'mock',
              usage: MOCK_USAGE,
              costUsd: 0.008
            };
          }

          // Chapter 9: continuously fail with critical issue -> triggers paused_critic
          if (ch === 9) {
            return {
              data: req.schema.parse({
                total_score: 55,
                passed: false,
                dimension_scores: {
                  world_consistency: 12,
                  character_ooc_and_info_gap: 15,
                  pacing_and_transition: 14,
                  prose_style_and_pov: 14
                },
                issues: [
                  {
                    severity: 'critical',
                    category: 'lore_conflict',
                    quote: '他凝视霜碑一整夜。',
                    explanation: '违反凡人不可直视霜碑三息铁律',
                    fix_instruction: '改为只瞥一眼即避开'
                  }
                ],
                overall_repair_prompt: '严格遵循霜碑禁忌'
              }),
              rawText: '{}',
              repaired: false,
              model: 'mock-critic',
              providerId: 'mock',
              usage: MOCK_USAGE,
              costUsd: 0.008
            };
          }

          return {
            data: req.schema.parse({
              total_score: 88,
              passed: true,
              dimension_scores: {
                world_consistency: 27,
                character_ooc_and_info_gap: 22,
                pacing_and_transition: 22,
                prose_style_and_pov: 17
              },
              issues: [],
              overall_repair_prompt: null
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-critic',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.008
          };
        }

        if (role === 'extractor') {
          bump(callLog.extract, ch);
          const existingFs = repo.listForeshadowing();
          if (ch === 1) {
            // plant main arc foreshadowing in ch 1
            return {
              data: req.schema.parse({
                chapter_summary_short: `第1章：陆沉在北墙拾获断纹玉符，察觉霜碑异动。`,
                timeline_event: {
                  story_time_label: '第1日 夜',
                  location: '北墙',
                  event_summary: '拾获断纹玉符',
                  participant_character_ids: ['char-hero']
                },
                character_deltas: [
                  {
                    character_id: 'char-hero',
                    location: '北墙暗门',
                    power_realm: '凡人',
                    inventory_add: ['断纹玉符'],
                    newly_learned_secrets: ['北墙石缝藏有古篆']
                  }
                ],
                foreshadowing_updates: [
                  {
                    action: 'plant',
                    title: '断纹玉符',
                    description: '玉符背面刻有旧霜碑坐标',
                    importance: 'main_arc',
                    target_resolve_volume: 1,
                    related_character_ids: ['char-hero']
                  }
                ],
                new_lore_candidates: []
              }),
              rawText: '{}',
              repaired: false,
              model: 'mock-extractor',
              providerId: 'mock',
              usage: MOCK_USAGE,
              costUsd: 0.004
            };
          }

          if (ch === 7 && existingFs[0]) {
            firstPlantedForeshadowId = existingFs[0].id;
            return {
              data: req.schema.parse({
                chapter_summary_short: `第7章：陆沉比对旧碑残拓，确认断纹玉符指向暗门。`,
                timeline_event: {
                  story_time_label: '第7日',
                  location: '档案库',
                  event_summary: '玉符线索推进',
                  participant_character_ids: ['char-hero']
                },
                character_deltas: [
                  {
                    character_id: 'char-hero',
                    power_realm: '凝气一层'
                  }
                ],
                foreshadowing_updates: [
                  {
                    action: 'hint',
                    foreshadowing_id: existingFs[0].id,
                    note: '玉符铭文与残拓吻合'
                  }
                ],
                new_lore_candidates: []
              }),
              rawText: '{}',
              repaired: false,
              model: 'mock-extractor',
              providerId: 'mock',
              usage: MOCK_USAGE,
              costUsd: 0.004
            };
          }

          if (ch === 15 && firstPlantedForeshadowId) {
            return {
              data: req.schema.parse({
                chapter_summary_short: `第15章：陆沉开启暗门，解开断纹玉符秘密并完成本卷目标。`,
                timeline_event: {
                  story_time_label: '第15日',
                  location: '霜碑密室',
                  event_summary: '回收断纹玉符伏笔',
                  participant_character_ids: ['char-hero']
                },
                character_deltas: [
                  {
                    character_id: 'char-hero',
                    location: '霜碑密室',
                    power_realm: '凝气中期'
                  }
                ],
                foreshadowing_updates: [
                  {
                    action: 'resolve',
                    foreshadowing_id: firstPlantedForeshadowId,
                    note: '暗门开启，玉符归位'
                  }
                ],
                new_lore_candidates: []
              }),
              rawText: '{}',
              repaired: false,
              model: 'mock-extractor',
              providerId: 'mock',
              usage: MOCK_USAGE,
              costUsd: 0.004
            };
          }

          return {
            data: req.schema.parse({
              chapter_summary_short: `第${ch}章：陆沉推进北墙调查并稳步积累线索。`,
              timeline_event: {
                story_time_label: `第${ch}日`,
                location: '北墙',
                event_summary: `第${ch}章调查推进`,
                participant_character_ids: ['char-hero']
              },
              character_deltas: [],
              foreshadowing_updates: [],
              new_lore_candidates: []
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-extractor',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.004
          };
        }

        throw new Error(`Unexpected role: ${role}`);
      },

      async *generateStreamForRole(_role, req: LlmBaseRequest): AsyncIterable<LlmStreamEvent> {
        const ch = parseChapterNumberFromReq(req);
        const isRepair = (req.userPrompt ?? '').includes('待返修原稿');
        if (isRepair) {
          bump(callLog.repair, ch);
        } else {
          bump(callLog.write, ch);
        }
        const prose =
          ch === 1
            ? `北风掠过北墙石垛，陆沉拾起半枚断纹玉符，指尖触及冰冷刻痕。`.repeat(18)
            : `第${ch}章的雪落在石阶上，陆沉沿暗门线索步步推进，冷静观察四周动静。`.repeat(18);
        yield { type: 'reasoning', delta: `思考第${ch}章细节。` };
        yield { type: 'text', delta: prose };
        yield {
          type: 'done',
          result: {
            text: prose,
            model: isRepair ? 'mock-writer-repair' : 'mock-writer',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.01
          }
        };
      },

      async generateTextForRole(_role, req): Promise<LlmTextResponse> {
        const promptText = req.userPrompt ?? '';
        if (promptText.includes('中观剧情块摘要')) {
          callLog.summarizeArc += 1;
          return {
            text: '第1至10章中观摘要：陆沉拾获断纹玉符，突破凝气一层，揭开北墙暗门外围情报。',
            model: 'mock-summarizer',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.006
          };
        }
        callLog.summarizeVolume += 1;
        return {
          text: '第一卷整卷史实摘要：陆沉完成北墙调查，开启暗门并回收断纹玉符伏笔。',
          model: 'mock-summarizer',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.008
        };
      }
    };

    const events: PipelineStreamEvent[] = [];
    const gateService = new BookGateService(llm);
    const runner = new PipelineRunner({
      llm,
      gateService,
      retriever,
      chunkBuilder: retriever,
      onEvent: (evt) => events.push(evt),
      secretsToRedact: () => [secretInError]
    });

    // 1. Gate enforcement before approval
    await expect(
      runner.startVolumeRun({
        repo,
        bookId: book.id,
        volumeId: volume.id,
        startChapterIndex: 1,
        endChapterIndex: 15
      })
    ).rejects.toBeInstanceOf(PipelineGateError);

    gateService.approveMasterOutline(repo, book.id);
    await expect(
      runner.startVolumeRun({
        repo,
        bookId: book.id,
        volumeId: volume.id,
        startChapterIndex: 1,
        endChapterIndex: 15
      })
    ).rejects.toBeInstanceOf(PipelineGateError);

    gateService.approveVolume(repo, book.id, volume.id);

    // 2. Single-book mutex lock check
    holdCh1Beat = true;
    const runPromise = runner.startVolumeRun({
      repo,
      bookId: book.id,
      volumeId: volume.id,
      startChapterIndex: 1,
      endChapterIndex: 15,
      options: { maxCriticRetries: 1, passThreshold: 75 }
    });
    await ch1BeatStarted;
    await expect(
      runner.startVolumeRun({
        repo,
        bookId: book.id,
        volumeId: volume.id,
        startChapterIndex: 1,
        endChapterIndex: 15
      })
    ).rejects.toBeInstanceOf(PipelineLockError);
    holdCh1Beat = false;
    releaseSlowBeat();

    // 3. First stop: Chapter 9 hits paused_critic after 1 auto-repair
    const pauseAt9 = await runPromise;
    expect(pauseAt9.status).toBe('paused_critic');
    expect(pauseAt9.currentChapterIndex).toBe(9);
    expect(pauseAt9.currentStage).toBe('critic');
    expect(repo.getChapterByIndex(9)?.status).toBe('critic_paused');
    // Chapter 5 auto-repaired once and finalized with 2 versions
    expect(callLog.repair.get(5)).toBe(1);
    expect(callLog.critic.get(5)).toBe(2);
    expect(repo.listChapterVersions('ch-5').map((v) => v.source)).toEqual([
      'ai_initial',
      'critic_rewrite'
    ]);
    // Chapter 9 had 1 initial write + 1 repair + 2 critic evaluations
    expect(callLog.write.get(9)).toBe(1);
    expect(callLog.repair.get(9)).toBe(1);
    expect(callLog.critic.get(9)).toBe(2);

    // Cannot blindly resume paused_critic without explicit human decision
    await expect(
      runner.resumeRun({
        repo,
        bookId: book.id,
        runId: pauseAt9.id
      })
    ).rejects.toBeInstanceOf(PipelineGateError);

    // 4. Force approve ch 9 -> resumes straight at `extract`, hits ch 10 arc summary, crashes at ch 12 `critic`
    const crashAt12 = await runner.resumeRun({
      repo,
      bookId: book.id,
      runId: pauseAt9.id,
      action: 'force_approve',
      options: { maxCriticRetries: 1, passThreshold: 75 }
    });
    expect(crashAt12.status).toBe('failed');
    expect(crashAt12.currentChapterIndex).toBe(12);
    expect(crashAt12.currentStage).toBe('critic');
    // Secret key leaked inside exception MUST be redacted
    expect(crashAt12.pauseReason).not.toContain(secretInError);
    expect(crashAt12.pauseReason).toContain('REDACTED');
    // Ch 9 was NOT re-written or re-criticized on force_approve!
    expect(callLog.beat.get(9)).toBe(1);
    expect(callLog.write.get(9)).toBe(1);
    expect(callLog.repair.get(9)).toBe(1);
    expect(callLog.critic.get(9)).toBe(2);
    expect(callLog.extract.get(9)).toBe(1);
    // Ch 10 already triggered the 10-chapter arc chunk summary for [1, 10]
    expect(callLog.summarizeArc).toBe(1);
    expect(repo.listArcChunkSummaries(volume.id)).toHaveLength(1);
    expect(repo.listArcChunkSummaries(volume.id)[0]?.startChapter).toBe(1);
    expect(repo.listArcChunkSummaries(volume.id)[0]?.endChapter).toBe(10);

    // 5. Simulate process restart: instantiate a brand-new PipelineRunner from SQLite state
    const restartedRunner = new PipelineRunner({
      llm,
      gateService,
      retriever,
      chunkBuilder: retriever,
      onEvent: (evt) => events.push(evt)
    });
    const completed = await restartedRunner.resumeRun({
      repo,
      bookId: book.id,
      runId: crashAt12.id,
      options: { maxCriticRetries: 1, passThreshold: 75 }
    });

    expect(completed.status).toBe('completed');
    // Ch 12 resumed at `critic` WITHOUT repeating `beat` or `write`!
    expect(callLog.beat.get(12)).toBe(1);
    expect(callLog.write.get(12)).toBe(1);
    expect(callLog.critic.get(12)).toBe(2); // 1 crashed + 1 resumed success
    expect(callLog.extract.get(12)).toBe(1);

    // 6. Final DB integrity audit across all 15 chapters
    const allChapters = repo.listChaptersByVolume(volume.id);
    expect(allChapters).toHaveLength(15);
    expect(allChapters.every((c) => c.status === 'finalized')).toBe(true);
    expect(callLog.summarizeVolume).toBe(1);

    const updatedVol = repo.getVolume(volume.id)!;
    expect(updatedVol.outlineStatus).toBe('completed');
    expect(updatedVol.summaryText).toContain('第一卷整卷史实摘要');

    const heroSnap = repo.getLatestSnapshotBeforeChapter('char-hero', 16)!;
    expect(heroSnap.powerRealm).toBe('凝气中期');
    expect(heroSnap.location).toBe('霜碑密室');
    expect(JSON.parse(heroSnap.inventoryJson)).toContain('断纹玉符');

    expect(repo.listTimelineEvents()).toHaveLength(15);
    const fs = repo.listForeshadowing();
    expect(fs).toHaveLength(1);
    expect(fs[0]?.status).toBe('resolved');
    expect(fs[0]?.resolvedChapterIndex).toBe(15);

    // Mode B retrieval finds ch 1 clue from chapter 16 perspective
    const searchRes = await retriever.retrieve({
      queryText: '断纹玉符 北墙',
      currentChapterIndex: 16,
      excludeChapterIndices: [12, 13, 14, 15],
      topK: 5
    });
    expect(searchRes.mode).toBe('fts_fallback');
    expect(searchRes.hits.some((h) => h.chunk.chapterIndex === 1)).toBe(true);

    // Events emitted cleanly including reasoning, text, critic, committed, summary
    expect(events.some((e) => e.type === 'writer_reasoning')).toBe(true);
    expect(events.some((e) => e.type === 'writer_text')).toBe(true);
    expect(events.some((e) => e.type === 'summary_generated' && e.kind === 'arc_chunk')).toBe(true);
    expect(events.some((e) => e.type === 'summary_generated' && e.kind === 'volume')).toBe(true);
  });

  it('triggers paused_budget circuit breaker at exact stage and resumes after budget is raised', async () => {
    const { repo, book, volume } = setupBook({
      volumeChapterCount: 3,
      budgetLimitUsd: 0.05
    });
    const retriever = new HybridRetriever(repo);

    let llmCalls = 0;
    const llm: LlmClientPort = {
      async generateStructuredJsonForRole<T>(
        role: string,
        req: LlmStructuredJsonRequest<T>
      ): Promise<LlmStructuredJsonResponse<T>> {
        llmCalls += 1;
        const ch = parseChapterNumberFromReq(req);
        if (role === 'planner') {
          return {
            data: req.schema.parse({
              continuity_warning: null,
              beats: [
                {
                  beat_index: 1,
                  scene_location: '北墙',
                  pov_character: '陆沉',
                  characters_present: ['陆沉'],
                  goal_and_conflict: '试探',
                  information_delta: '线索',
                  forbidden_spoilers: [],
                  target_words: 800
                }
              ]
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-planner',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.02
          };
        }
        if (role === 'critic') {
          return {
            data: req.schema.parse({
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
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-critic',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.02
          };
        }
        return {
          data: req.schema.parse({
            chapter_summary_short: `第${ch}章摘要`,
            timeline_event: {
              story_time_label: `第${ch}日`,
              location: '北墙',
              event_summary: '推进',
              participant_character_ids: ['char-hero']
            },
            character_deltas: [],
            foreshadowing_updates: [],
            new_lore_candidates: []
          }),
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.02
        };
      },
      async *generateStreamForRole() {
        llmCalls += 1;
        const text = '陆沉沿石阶走上城楼，雪势渐大。'.repeat(10);
        yield { type: 'text', delta: text };
        yield {
          type: 'done',
          result: {
            text,
            model: 'mock-writer',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.03
          }
        };
      },
      async generateTextForRole() {
        llmCalls += 1;
        return {
          text: '卷摘要完成。',
          model: 'mock-sum',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.01
        };
      }
    };

    const gateService = new BookGateService(llm);
    gateService.approveMasterOutline(repo, book.id);
    gateService.approveVolume(repo, book.id, volume.id);

    const runner = new PipelineRunner({
      llm,
      gateService,
      retriever,
      chunkBuilder: retriever
    });

    // Ch 1 beat ($0.02) + write ($0.03) = $0.05 >= limit ($0.05) -> MUST pause BEFORE critic!
    const paused = await runner.startVolumeRun({
      repo,
      bookId: book.id,
      volumeId: volume.id,
      startChapterIndex: 1,
      endChapterIndex: 3
    });

    expect(paused.status).toBe('paused_budget');
    expect(paused.currentChapterIndex).toBe(1);
    expect(paused.currentStage).toBe('critic');
    expect(paused.spentUsd).toBeCloseTo(0.05, 6);
    expect(llmCalls).toBe(2); // Only beat + write ran!

    // Resuming without raising budget is blocked
    await expect(
      runner.resumeRun({ repo, bookId: book.id, runId: paused.id })
    ).rejects.toBeInstanceOf(PipelineGateError);

    // Raise budget and resume -> starts directly at ch 1 critic (no wasted beat/write!)
    const resumed = await runner.resumeRun({
      repo,
      bookId: book.id,
      runId: paused.id,
      newBudgetLimitUsd: 1.0
    });
    expect(resumed.status).toBe('completed');
    expect(repo.listChaptersByVolume(volume.id).every((c) => c.status === 'finalized')).toBe(true);
    expect(repo.getVolume(volume.id)?.outlineStatus).toBe('completed');
  });

  it('handles manual pauseRun mid-stream and resumes cleanly from saved checkpoint without repeating beat stage', async () => {
    const { repo, book, volume } = setupBook({ volumeChapterCount: 2 });
    const retriever = new HybridRetriever(repo);
    let beatCallsCh1 = 0;
    let writeCallsCh1 = 0;
    let abortResolve!: () => void;
    let pauseReadyResolve!: () => void;
    const pauseReady = new Promise<void>((resolve) => {
      pauseReadyResolve = resolve;
    });

    const llm: LlmClientPort = {
      async generateStructuredJsonForRole(role, req) {
        const ch = parseChapterNumberFromReq(req);
        if (role === 'planner') {
          if (ch === 1) beatCallsCh1 += 1;
          return {
            data: req.schema.parse({
              continuity_warning: null,
              beats: [
                {
                  beat_index: 1,
                  scene_location: '北墙',
                  pov_character: '陆沉',
                  characters_present: ['陆沉'],
                  goal_and_conflict: '巡逻',
                  information_delta: '线索',
                  forbidden_spoilers: [],
                  target_words: 800
                }
              ]
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-planner',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.005
          };
        }
        if (role === 'critic') {
          return {
            data: req.schema.parse({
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
            }),
            rawText: '{}',
            repaired: false,
            model: 'mock-critic',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.005
          };
        }
        return {
          data: req.schema.parse({
            chapter_summary_short: `第${ch}章摘要`,
            timeline_event: {
              story_time_label: `第${ch}日`,
              location: '北墙',
              event_summary: '巡逻推进',
              participant_character_ids: ['char-hero']
            },
            character_deltas: [],
            foreshadowing_updates: [],
            new_lore_candidates: []
          }),
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.005
        };
      },
      async *generateStreamForRole(_role, req) {
        const ch = parseChapterNumberFromReq(req);
        if (ch === 1) {
          writeCallsCh1 += 1;
          if (writeCallsCh1 === 1) {
            yield { type: 'text', delta: '风雪拍打北墙。' };
            pauseReadyResolve();
            await new Promise<void>((resolve) => {
              abortResolve = resolve;
              req.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
            });
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          }
        }
        const text = `第${ch}章完整正文，陆沉顶着寒风巡查北墙。`.repeat(12);
        yield { type: 'text', delta: text };
        yield {
          type: 'done',
          result: {
            text,
            model: 'mock-writer',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.01
          }
        };
      },
      async generateTextForRole() {
        return {
          text: '两章卷摘要。',
          model: 'mock-sum',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.005
        };
      }
    };

    const gateService = new BookGateService(llm);
    gateService.approveMasterOutline(repo, book.id);
    gateService.approveVolume(repo, book.id, volume.id);

    let capturedRunId = '';
    const runner = new PipelineRunner({
      llm,
      gateService,
      retriever,
      chunkBuilder: retriever,
      onEvent: (evt) => {
        if (evt.type === 'run_status' && !capturedRunId) {
          capturedRunId = evt.runId;
        }
      }
    });

    const runPromise = runner.startVolumeRun({
      repo,
      bookId: book.id,
      volumeId: volume.id,
      startChapterIndex: 1,
      endChapterIndex: 2
    });

    await pauseReady;
    expect(capturedRunId).not.toBe('');
    runner.pauseRun(repo, book.id, capturedRunId);
    abortResolve();

    const paused = await runPromise;
    expect(paused.status).toBe('paused_user');
    expect(paused.currentChapterIndex).toBe(1);
    expect(paused.currentStage).toBe('write');
    expect(beatCallsCh1).toBe(1);

    const resumed = await runner.resumeRun({
      repo,
      bookId: book.id,
      runId: paused.id
    });
    expect(resumed.status).toBe('completed');
    // Beat planner MUST NOT be re-run after resuming paused `write` stage
    expect(beatCallsCh1).toBe(1);
    expect(writeCallsCh1).toBe(2);
    expect(repo.listChaptersByVolume(volume.id).every((c) => c.status === 'finalized')).toBe(true);
  });
});
