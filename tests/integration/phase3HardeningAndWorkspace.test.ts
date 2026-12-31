import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type {
  LlmBaseRequest,
  LlmClientPort,
  LlmStreamEvent,
  SecretVaultPort
} from '@main/domain/ports';
import {
  BookGateService,
  BookWorkspaceManager,
  PipelineGateError,
  PipelineLockError,
  PipelineRunner,
  PipelineStateError
} from '@main/app';
import { SceneWriter, StateExtractor } from '@main/domain/pipeline';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { GeminiAdapter } from '@main/infra/ai/geminiAdapter';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import { OpenAICompatAdapter } from '@main/infra/ai/openAiCompatAdapter';
import { RetryPolicy } from '@main/infra/ai/retryPolicy';
import { HybridRetriever } from '@main/infra/retrieval';
import {
  createMinimalPng,
  embedCharaCardV2InPng,
  extractCharaCardV2FromPng
} from '@main/infra/formats/charaCardV2';
import {
  ArchitectBlueprintSchema,
  BeatPlanResultSchema,
  CriticReportSchema,
  StateExtractionSchema,
  VolumeChapterArcsSchema
} from '@shared/contracts/pipeline';
import { IPC_CHANNELS } from '@shared/contracts/channels';

const registeredHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    removeHandler: (channel: string) => {
      registeredHandlers.delete(channel);
    },
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      registeredHandlers.set(channel, handler);
    }
  }
}));

import { registerIpcHandlers } from '@main/ipc/registerHandlers';
import { HealthService } from '@main/app/healthService';

const MOCK_USAGE = {
  promptTokens: 400,
  completionTokens: 300,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 700
};

function createFakeVault(corruptCiphertext?: string): SecretVaultPort {
  return {
    isEncryptionAvailable: () => true,
    encrypt: (plaintext) => `ENC:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
    decrypt: (ciphertext) => {
      if (corruptCiphertext && ciphertext === corruptCiphertext) {
        throw new Error('DPAPI_DECRYPT_FAILED');
      }
      if (!ciphertext.startsWith('ENC:')) {
        throw new Error('Invalid ciphertext');
      }
      return Buffer.from(ciphertext.slice(4), 'base64').toString('utf8');
    }
  };
}

function makeSimpleBook(repo: BookRepository, chapterCount = 3, budgetLimitUsd: number | null = null) {
  const book = repo.createBook({
    id: 'book-h',
    title: '试炼之书',
    genrePreset: 'cn_xuanhuan',
    povMode: 'third_limited',
    targetTotalWords: 100_000,
    targetChapterWords: 1000,
    worldRulesJson: JSON.stringify({
      era_and_geography: '北境',
      power_or_tech_system: [],
      factions: [],
      hard_taboos: ['不可御空']
    }),
    masterOutlineJson: JSON.stringify({
      logline: '主线',
      central_conflict: '冲突',
      volumes: [
        {
          volume_index: 1,
          title: '第一卷',
          estimated_chapters: chapterCount,
          arc_goal: '通关试炼',
          transition_hook: '北门开启'
        }
      ]
    }),
    masterOutlineStatus: 'draft',
    styleProfileJson: JSON.stringify({
      toneDescription: '冷峻',
      fewShotSamples: ['风吹古道。'],
      bannedPhrases: ['禁词一']
    })
  });

  const volume = repo.createVolume({
    id: 'vol-1',
    bookId: book.id,
    volumeIndex: 1,
    title: '第一卷',
    arcGoal: '通关试炼',
    outlineJson: JSON.stringify({
      volume_index: 1,
      title: '第一卷',
      transition_hook: '北门开启'
    }),
    outlineStatus: 'draft',
    summaryText: '',
    budgetLimitUsd
  });

  for (let i = 1; i <= chapterCount; i += 1) {
    repo.createChapter({
      id: `ch-${i}`,
      volumeId: volume.id,
      chapterIndex: i,
      title: `第${i}章`,
      outlineBrief: `第${i}章细纲推进。`,
      beatsJson: '[]',
      activeVersionId: null,
      status: 'planned',
      summaryShort: '',
      wordCount: 0
    });
  }

  repo.upsertCharacter({
    id: 'char-1',
    name: '林远',
    aliasesJson: JSON.stringify(['阿远']),
    roleTier: 'protagonist',
    coreCardV2Json: JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: { name: '林远', description: '主角', personality: '谨慎' }
    }),
    avatarPng: null,
    arcPlanJson: '{}',
    isActive: true
  });
  repo.upsertCharacterSnapshot({
    id: 'snap-0',
    characterId: 'char-1',
    effectiveChapterIndex: 0,
    location: '山门',
    powerRealm: '凡人',
    physicalMentalStatus: '正常',
    inventoryJson: '[]',
    relationshipsJson: '[]',
    knownSecretsJson: '[]',
    isAlive: true,
    sourceChapterId: null
  });

  return { book, volume };
}

describe('Phase 3 Hardening, Workspace Lifecycle & Real ModelRouter Integration', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];
  const managers: BookWorkspaceManager[] = [];

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.closeAll();
    }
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

  function setupBookDb(chapterCount = 3, budgetLimitUsd: number | null = null) {
    const dir = mkdtempSync(join(tmpdir(), 'nf-p3-hard-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const { book, volume } = makeSimpleBook(repo, chapterCount, budgetLimitUsd);
    return { dir, db, repo, book, volume };
  }

  it('blocks approval gate bypasses via updateVolume/updateMasterOutline/blank outlineBrief and preserves transition_hook on multi-batch arc generation', async () => {
    const { repo, book, volume } = setupBookDb(2);
    const llm: LlmClientPort = {
      async generateStructuredJsonForRole(_role, req) {
        const isBatch2 = (req.userPrompt ?? '').includes('起始章号：第 3 章');
        return {
          data: req.schema.parse({
            chapters: isBatch2
              ? [
                  {
                    chapter_index: 3,
                    title: '第三章',
                    outline_brief: '推进北门线索',
                    featured_character_names: ['林远'],
                    chapter_hook: '门开了',
                    foreshadowing_actions: []
                  }
                ]
              : [
                  {
                    chapter_index: 1,
                    title: '第一章重写',
                    outline_brief: '初入北境',
                    featured_character_names: ['林远'],
                    chapter_hook: '遇险',
                    foreshadowing_actions: []
                  }
                ]
          }),
          rawText: '{}',
          repaired: false,
          model: 'mock-arch',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.01
        };
      },
      async generateTextForRole() {
        throw new Error('unused');
      },
      async *generateStreamForRole() {
        yield* [];
      }
    };

    const gate = new BookGateService(llm);

    // 1. updateVolume cannot elevate to approved or completed directly
    expect(() =>
      gate.updateVolume(repo, book.id, volume.id, { outlineStatus: 'approved' })
    ).toThrow(PipelineGateError);
    expect(() =>
      gate.updateVolume(repo, book.id, volume.id, { outlineStatus: 'completed' })
    ).toThrow(PipelineGateError);
    expect(() =>
      gate.updateVolume(repo, book.id, volume.id, { budgetLimitUsd: -1 })
    ).toThrow(PipelineStateError);

    // 2. keepApproved cannot keep approved status when outline JSON is invalid
    gate.approveMasterOutline(repo, book.id);
    expect(() =>
      gate.updateMasterOutline(repo, book.id, {
        masterOutlineJson: '{}',
        keepApproved: true
      })
    ).toThrow(PipelineGateError);

    // 3. Clearing a chapter outlineBrief blocks assertVolumeReadyForBatch even if volume was approved
    gate.approveVolume(repo, book.id, volume.id);
    gate.updateChapterOutline(repo, 'ch-2', { outlineBrief: '   ' });
    expect(() => gate.assertVolumeReadyForBatch(repo, book.id, volume.id)).toThrow(
      PipelineGateError
    );
    gate.updateChapterOutline(repo, 'ch-2', { outlineBrief: '恢复第2章细纲' });

    // 4. Multi-batch generateVolumeChapters preserves transition_hook and merges chapters instead of overwriting
    await gate.generateVolumeChapters(repo, book.id, volume.id, {
      chapterCount: 1,
      startChapterIndex: 1
    });
    const afterBatch1 = JSON.parse(repo.getVolume(volume.id)!.outlineJson) as {
      transition_hook?: string;
      chapters: Array<{ chapter_index: number }>;
    };
    expect(afterBatch1.transition_hook).toBe('北门开启');
    expect(afterBatch1.chapters.map((c) => c.chapter_index)).toEqual([1]);

    await gate.generateVolumeChapters(repo, book.id, volume.id, {
      chapterCount: 1,
      startChapterIndex: 3
    });
    const afterBatch2 = JSON.parse(repo.getVolume(volume.id)!.outlineJson) as {
      transition_hook?: string;
      chapters: Array<{ chapter_index: number }>;
    };
    expect(afterBatch2.transition_hook).toBe('北门开启');
    expect(afterBatch2.chapters.map((c) => c.chapter_index)).toEqual([1, 3]);
  });

  it('prevents pauseRun from wiping paused_critic/paused_budget gates, supports immediate resumeRun after pauseRun, and exercises retry_critic / retry_write / runSingleChapter / forceApproveChapter', async () => {
    const { repo, book, volume } = setupBookDb(2);
    const retriever = new HybridRetriever(repo);
    const writerPrompts: string[] = [];
    let criticCalls = 0;
    let streamStartedResolve!: () => void;
    const streamStarted = new Promise<void>((r) => {
      streamStartedResolve = r;
    });
    let pauseOnFirstStream = false;

    const llm: LlmClientPort = {
      async generateStructuredJsonForRole(role, req) {
        if (role === 'planner') {
          return {
            data: req.schema.parse({
              continuity_warning: null,
              beats: [
                {
                  beat_index: 1,
                  scene_location: '北门',
                  pov_character: '林远',
                  characters_present: ['林远'],
                  goal_and_conflict: '试探守卫',
                  information_delta: '口令',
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
          criticCalls += 1;
          // First pass fails on score/critical. The repair scores well but still leaks a secret.
          const fail = criticCalls === 1;
          const leaksAfterRepair = criticCalls === 2;
          return {
            data: req.schema.parse({
              total_score: fail ? 55 : 88,
              passed: !fail,
              dimension_scores: {
                world_consistency: fail ? 12 : 26,
                character_ooc_and_info_gap: fail ? 14 : 22,
                pacing_and_transition: fail ? 14 : 22,
                prose_style_and_pov: fail ? 15 : 18
              },
              issues: leaksAfterRepair
                ? [{
                    severity: 'major',
                    category: 'info_leak',
                    quote: '林远说出了口令',
                    explanation: '守卫尚未透露口令',
                    fix_instruction: '改为试探'
                  }]
                : fail
                ? [
                    {
                      severity: 'critical',
                      category: 'lore_conflict',
                      quote: '林远御空飞行',
                      explanation: '违反不可御空铁律',
                      fix_instruction: '改为步行'
                    }
                  ]
                : [],
              overall_repair_prompt: fail ? '改成步行' : null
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
            chapter_summary_short: '本章摘要',
            timeline_event: {
              story_time_label: '第1日',
              location: '北门',
              event_summary: '过门',
              participant_character_ids: ['char-1']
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
      async *generateStreamForRole(_role, req: LlmBaseRequest): AsyncIterable<LlmStreamEvent> {
        writerPrompts.push(req.userPrompt ?? '');
        if (pauseOnFirstStream) {
          pauseOnFirstStream = false;
          yield { type: 'text', delta: '林远走近石门。' };
          streamStartedResolve();
          await new Promise<void>((resolve) => {
            req.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        const prose = '林远踏着青石步行穿过北门，风雪扑面而来。'.repeat(8);
        yield { type: 'text', delta: prose };
        yield {
          type: 'done',
          result: {
            text: prose,
            model: 'mock-writer',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.01
          }
        };
      },
      async generateTextForRole() {
        return {
          text: '卷摘要',
          model: 'mock-sum',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.005
        };
      }
    };

    const gate = new BookGateService(llm);
    gate.approveMasterOutline(repo, book.id);
    gate.approveVolume(repo, book.id, volume.id);

    const runner = new PipelineRunner({
      llm,
      gateService: gate,
      retriever,
      chunkBuilder: retriever
    });

    // Reject missing chapter range upfront before wasting tokens
    await expect(
      runner.startVolumeRun({
        repo,
        bookId: book.id,
        volumeId: volume.id,
        startChapterIndex: 1,
        endChapterIndex: 5
      })
    ).rejects.toBeInstanceOf(PipelineStateError);

    // 1. Run ch 1 via runSingleChapter -> hits paused_critic and returns runId
    const single = await runner.runSingleChapter({
      repo,
      bookId: book.id,
      chapterId: 'ch-1',
      options: { maxCriticRetries: 1, passThreshold: 75 }
    });
    expect(single.status).toBe('paused_critic');
    expect(criticCalls).toBe(2);
    expect(single.pauseReason).toContain('major/info_leak');
    expect(single.pauseReason).not.toContain('低于阈值');
    expect(single.runId).toBeTruthy();

    // 2. pauseRun MUST NOT clobber paused_critic status!
    const afterPause = runner.pauseRun(repo, book.id, single.runId);
    expect(afterPause.status).toBe('paused_critic');
    await expect(
      runner.resumeRun({ repo, bookId: book.id, runId: single.runId })
    ).rejects.toBeInstanceOf(PipelineGateError);

    // 3. retry_write injects humanFeedback and marks version source as critic_rewrite
    const retriedWrite = await runner.resumeRun({
      repo,
      bookId: book.id,
      runId: single.runId,
      action: 'retry_write',
      humanFeedback: '必须强调林远步行穿过石桥',
      options: { maxCriticRetries: 1, passThreshold: 75 }
    });
    expect(retriedWrite.status).toBe('completed');
    expect(writerPrompts[writerPrompts.length - 1]).toContain('必须强调林远步行穿过石桥');
    expect(repo.listChapterVersions('ch-1').at(-1)?.source).toBe('critic_rewrite');

    // 4. Test pauseRun -> IMMEDIATE resumeRun without waiting (lock handoff) on ch 2
    pauseOnFirstStream = true;
    const ch2Promise = runner.startVolumeRun({
      repo,
      bookId: book.id,
      volumeId: volume.id,
      startChapterIndex: 2,
      endChapterIndex: 2
    });
    await streamStarted;
    const ch2Run = repo.listPipelineRuns(volume.id).find((r) => r.startChapterIndex === 2)!;
    const pausedCh2 = runner.pauseRun(repo, book.id, ch2Run.id);
    expect(pausedCh2.status).toBe('paused_user');

    // Immediately call resumeRun WITHOUT awaiting ch2Promise first
    const resumedCh2 = await runner.resumeRun({
      repo,
      bookId: book.id,
      runId: ch2Run.id
    });
    const firstLoopResult = await ch2Promise;
    expect(firstLoopResult.status).toBe('paused_user');
    expect(resumedCh2.status).toBe('completed');
    expect(repo.getChapter('ch-2')?.status).toBe('finalized');

    // 5. Exercise forceApproveChapter standalone helper + retry_critic resume
    criticCalls = 0;
    const ch1ReRun = await runner.runSingleChapter({
      repo,
      bookId: book.id,
      chapterId: 'ch-1',
      startStage: 'critic',
      options: { maxCriticRetries: 0, passThreshold: 75 }
    });
    expect(ch1ReRun.status).toBe('paused_critic');
    criticCalls = 10; // now passes
    const retriedCritic = await runner.resumeRun({
      repo,
      bookId: book.id,
      runId: ch1ReRun.runId,
      action: 'retry_critic',
      options: { maxCriticRetries: 0, passThreshold: 75 }
    });
    expect(retriedCritic.status).toBe('completed');

    // Standalone forceApproveChapter on a paused_critic run transitions run to paused_user at extract
    criticCalls = 0;
    const ch1PausedAgain = await runner.runSingleChapter({
      repo,
      bookId: book.id,
      chapterId: 'ch-1',
      startStage: 'critic',
      options: { maxCriticRetries: 0, passThreshold: 75 }
    });
    const forced = runner.forceApproveChapter(
      repo,
      book.id,
      'ch-1',
      ch1PausedAgain.runId
    );
    expect(forced.chapter.status).toBe('approved');
    expect(forced.run?.status).toBe('paused_user');
    expect(forced.run?.currentStage).toBe('extract');
  });

  it('SceneWriter rejects empty prose and respects abortSignal between segmented beats', async () => {
    const { book } = setupBookDb(1);
    const emptyLlm: LlmClientPort = {
      async generateStructuredJsonForRole() {
        throw new Error('unused');
      },
      async generateTextForRole() {
        throw new Error('unused');
      },
      async *generateStreamForRole() {
        yield {
          type: 'done',
          result: {
            text: '   ',
            model: 'mock',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0
          }
        };
      }
    };

    const writer = new SceneWriter(emptyLlm);
    const chapter = {
      id: 'ch-1',
      volumeId: 'vol-1',
      chapterIndex: 1,
      title: '空输出测试',
      outlineBrief: '测试',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'generating' as const,
      summaryShort: '',
      wordCount: 0,
      createdAt: 0,
      updatedAt: 0
    };
    const promptVariables = {
      pov_mode: 'third_limited' as const,
      banned_phrases_list: '',
      style_few_shot_samples: '',
      p0_world_rules: '',
      p1_character_cards_and_snapshots: '',
      p1_open_foreshadowing: '',
      p2_triggered_lore: '',
      p2_rolling_summaries: '',
      p3_rag_memories: '',
      prev_chapter_tail_prose: '',
      chapter_mission: ''
    };

    await expect(
      writer.writeChapter({ book, chapter, promptVariables, beats: [] })
    ).rejects.toThrow(/empty prose/i);

    await expect(
      writer.repairDraft({
        book,
        chapter,
        promptVariables,
        beats: [],
        originalDraft: '原稿内容',
        criticIssues: [],
        overallRepairPrompt: null,
        localRuleWarnings: []
      })
    ).rejects.toThrow(/empty prose/i);

    const controller = new AbortController();
    let streamCount = 0;
    const segWriter = new SceneWriter({
      async generateStructuredJsonForRole() {
        throw new Error('unused');
      },
      async generateTextForRole() {
        throw new Error('unused');
      },
      async *generateStreamForRole() {
        streamCount += 1;
        controller.abort();
        yield { type: 'text', delta: '第一节拍内容。' };
        yield {
          type: 'done',
          result: {
            text: '第一节拍内容。',
            model: 'mock',
            providerId: 'mock',
            usage: MOCK_USAGE,
            costUsd: 0.01
          }
        };
      }
    });

    await expect(
      segWriter.writeChapter({
        book: { ...book, targetChapterWords: 4500 },
        chapter,
        promptVariables,
        abortSignal: controller.signal,
        beats: [
          {
            beat_index: 1,
            scene_location: 'A',
            pov_character: '林远',
            characters_present: ['林远'],
            goal_and_conflict: '1',
            information_delta: '1',
            forbidden_spoilers: [],
            target_words: 2200
          },
          {
            beat_index: 2,
            scene_location: 'B',
            pov_character: '林远',
            characters_present: ['林远'],
            goal_and_conflict: '2',
            information_delta: '2',
            forbidden_spoilers: [],
            target_words: 2300
          }
        ]
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(streamCount).toBe(1);
  });

  it('StateExtractor replaces timeline events & chapter-sourced snapshots on re-extraction and only creates contiguous arc chunk summaries', async () => {
    const { repo, book, volume } = setupBookDb(4);
    const retriever = new HybridRetriever(repo);
    const ch1 = repo.getChapter('ch-1')!;
    const v1 = repo.createChapterVersion({
      id: 'v-1',
      chapterId: 'ch-1',
      source: 'ai_initial',
      contentMd: '林远抵达石碑。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(MOCK_USAGE)
    });

    let call = 0;
    const extLlm: LlmClientPort = {
      async generateStructuredJsonForRole(_role, req) {
        call += 1;
        return {
          data: req.schema.parse({
            chapter_summary_short: `摘要${call}`,
            timeline_event: {
              story_time_label: `时间${call}`,
              location: '石碑',
              event_summary: `事件${call}`,
              participant_character_ids: ['char-1']
            },
            // First extract updates char-1 at ch 1; second extract has NO delta for char-1 -> stale ch-1 snapshot must be removed!
            character_deltas:
              call === 1
                ? [{ character_id: 'char-1', location: '石碑前' }]
                : [],
            foreshadowing_updates: [],
            new_lore_candidates: []
          }),
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.002
        };
      },
      async generateTextForRole() {
        return {
          text: '连续两章块摘要',
          model: 'mock-sum',
          providerId: 'mock',
          usage: MOCK_USAGE,
          costUsd: 0.003
        };
      },
      async *generateStreamForRole() {
        yield* [];
      }
    };

    const extractor = new StateExtractor(extLlm, { chunkBuilder: retriever });
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: v1.id,
      finalProse: v1.contentMd,
      arcChunkSize: 2,
      enableVolumeSummary: false
    });
    expect(repo.listTimelineEvents()).toHaveLength(1);
    expect(repo.listCharacterSnapshots('char-1')).toHaveLength(2);

    // Re-extract ch 1 -> timeline event replaced (still 1 row), stale ch-1 snapshot removed (back to ch-0 only)
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: repo.getChapter('ch-1')!,
      versionId: v1.id,
      finalProse: '修订后正文。',
      arcChunkSize: 2,
      enableVolumeSummary: false
    });
    expect(repo.listTimelineEvents()).toHaveLength(1);
    expect(repo.listTimelineEvents()[0]?.eventSummary).toBe('事件2');
    expect(repo.listCharacterSnapshots('char-1')).toHaveLength(1);

    // Out-of-order finalize ch 3 (gap at ch 2): MUST NOT create an arc chunk covering [1, 3]!
    const ch3 = repo.getChapter('ch-3')!;
    const v3 = repo.createChapterVersion({
      id: 'v-3',
      chapterId: 'ch-3',
      source: 'ai_initial',
      contentMd: '第3章正文。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(MOCK_USAGE)
    });
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch3,
      versionId: v3.id,
      finalProse: v3.contentMd,
      arcChunkSize: 2,
      enableVolumeSummary: false
    });
    expect(repo.listArcChunkSummaries(volume.id)).toHaveLength(0);

    // Finalizing ch 2 now makes [1, 2] contiguous -> creates arc chunk [1, 2]!
    const ch2 = repo.getChapter('ch-2')!;
    const v2 = repo.createChapterVersion({
      id: 'v-2',
      chapterId: 'ch-2',
      source: 'ai_initial',
      contentMd: '第2章正文。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(MOCK_USAGE)
    });
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch2,
      versionId: v2.id,
      finalProse: v2.contentMd,
      arcChunkSize: 2,
      enableVolumeSummary: false
    });
    const arcs = repo.listArcChunkSummaries(volume.id);
    expect(arcs).toHaveLength(1);
    expect(arcs[0]?.startChapter).toBe(1);
    expect(arcs[0]?.endChapter).toBe(2);
  });

  it('exercises BookWorkspaceManager disk lifecycle, V2 JSON/PNG round-trip preserving avatarPng, lore match test, BOOK_UPDATE style merge, rollback resetting paused_user runs, and corrupt DPAPI redaction safety', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-wm-'));
    tempDirs.push(dir);
    const globalDb = openSqliteDatabase(join(dir, 'global.sqlite'));
    openDbs.push(globalDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);

    const vault = createFakeVault('ENC:CORRUPT_VALUE');
    const globalRepo = new GlobalRepository(globalDb, vault);
    globalRepo.saveProvider({
      id: 'prov-good',
      name: 'DeepSeek',
      providerType: 'deepseek',
      apiKey: 'sk-validSecretKey1234567890'
    });
    // Inject a corrupted ciphertext row directly to prove error handlers do NOT crash during secret redaction
    globalDb
      .prepare(
        `INSERT INTO ai_providers (id, name, provider_type, base_url, encrypted_api_key, api_key_masked, timeout_ms, extra_headers_json, is_enabled, created_at, updated_at)
         VALUES ('prov-bad', 'Broken', 'openai', NULL, 'ENC:CORRUPT_VALUE', 'sk-***bad', 30000, '{}', 1, 1, 1)`
      )
      .run();

    const router = ModelRouter.fromGlobalRepository(globalRepo);
    const wm = new BookWorkspaceManager({
      booksRootDir: join(dir, 'books'),
      globalRepo,
      modelRouter: router
    });
    managers.push(wm);

    const created = wm.createBook({
      title: '青峰剑录',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 120_000,
      targetChapterWords: 1200,
      styleProfile: {
        toneDescription: '古朴',
        fewShotSamples: ['雨打青瓦。'],
        bannedPhrases: ['老套词']
      }
    });
    const bookId = created.book.id;
    expect(wm.listBooks()).toHaveLength(1);

    // Import V2 PNG with private character_book lore
    const sourcePng = embedCharaCardV2InPng(createMinimalPng(), {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '苏岚',
        description: '剑修',
        personality: '冷淡',
        scenario: '',
        first_mes: '',
        mes_example: '',
        extensions: { novelFactory: { aliases: ['岚师姐'] } },
        character_book: {
          entries: [
            {
              keys: ['霜华剑'],
              content: '苏岚的佩剑。',
              enabled: true,
              insertion_order: 20,
              selective: false
            }
          ]
        }
      }
    });
    const pngImported = wm.importCharacterV2Png({
      bookId,
      pngBase64: Buffer.from(sourcePng).toString('base64'),
      roleTier: 'major'
    });
    expect(pngImported.importedLoreCount).toBe(1);
    expect(pngImported.character.avatarPng).not.toBeNull();

    // JSON re-import targeting same characterId MUST preserve existing avatarPng
    const updatedJson = JSON.stringify({
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '苏岚',
        description: '进阶剑修',
        personality: '果断',
        extensions: { novelFactory: { aliases: ['岚师姐'] } }
      }
    });
    const jsonImported = wm.importCharacterV2Json({
      bookId,
      characterId: pngImported.character.id,
      jsonText: updatedJson
    });
    expect(jsonImported.character.avatarPng).not.toBeNull();

    const exportedPng = wm.exportCharacterV2Png({
      bookId,
      characterId: pngImported.character.id
    });
    const roundTripped = extractCharaCardV2FromPng(
      Buffer.from(exportedPng.pngBase64, 'base64')
    );
    expect(roundTripped.data.description).toBe('进阶剑修');

    const exportedJson = wm.exportCharacterV2Json({
      bookId,
      characterId: pngImported.character.id
    });
    expect(JSON.parse(exportedJson.jsonText).spec).toBe('chara_card_v2');

    // Lore trigger simulation & manual lore indexing into memory_chunks
    const savedLore = await wm.upsertLoreEntry({
      bookId,
      category: 'location',
      title: '玄剑峰',
      keysJson: JSON.stringify(['玄剑峰']),
      secondaryKeysJson: '[]',
      content: '苏岚居所，山顶藏有霜华剑。',
      constant: false,
      selective: false,
      insertionOrder: 10,
      unlockedChapterIndex: 0,
      enabled: true
    });
    const loreMatch = wm.testLoreMatch({
      bookId,
      seedText: '林远登上玄剑峰拜访岚师姐。',
      currentChapterIndex: 1
    });
    expect(loreMatch.dynamicEntries.some((e) => e.title === '玄剑峰')).toBe(true);
    expect(loreMatch.matchedCharacters.some((c) => c.name === '苏岚')).toBe(true);

    // Manually added lore entry must be indexed into memory_chunks; disabling removes its chunks
    const loreChunksBefore = wm
      .ensureOpened(bookId)
      .repo.listMemoryChunks({ sourceTypes: ['lore'] })
      .filter((c) => c.sourceId === savedLore.id);
    expect(loreChunksBefore.length).toBeGreaterThanOrEqual(1);
    await wm.upsertLoreEntry({
      bookId,
      id: savedLore.id,
      category: 'location',
      title: '玄剑峰',
      keysJson: JSON.stringify(['玄剑峰']),
      secondaryKeysJson: '[]',
      content: '苏岚居所，山顶藏有霜华剑。',
      constant: false,
      selective: false,
      insertionOrder: 10,
      unlockedChapterIndex: 0,
      enabled: false
    });
    const loreChunksAfter = wm
      .ensureOpened(bookId)
      .repo.listMemoryChunks({ sourceTypes: ['lore'] })
      .filter((c) => c.sourceId === savedLore.id);
    expect(loreChunksAfter).toHaveLength(0);

    // DeepSeek provider must be rejected by saveEmbeddingBinding and legacy setting degrades to fts_fallback
    expect(() =>
      wm.saveEmbeddingBinding({ providerId: 'prov-good', model: 'deepseek-flash' })
    ).toThrow(/不支持 Embedding/i);
    globalRepo.setSetting('embedding_binding', {
      providerId: 'prov-good',
      model: 'deepseek-flash'
    });
    expect(wm.getEmbeddingBindingStatus().effectiveMode).toBe('fts_fallback');
    globalRepo.setSetting('embedding_binding', null);

    // IPC BOOK_UPDATE merges partial styleProfile instead of wiping existing fields
    registeredHandlers.clear();
    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 1 },
        runtime: {
          getVersions: () => ({ electronVersion: '45', nodeVersion: '24', platform: 'win32' }),
          getAppMeta: () => ({ name: 'NF', version: '0.1.0', isPackaged: false })
        }
      }),
      workspaceManager: wm,
      globalRepo,
      modelRouter: router
    });

    const updateBookHandler = registeredHandlers.get(IPC_CHANNELS.BOOK_UPDATE)!;
    const updatedBook = (await updateBookHandler(
      {},
      { bookId, styleProfile: { toneDescription: '凌厉' } }
    )) as { styleProfileJson: string };
    const mergedStyle = JSON.parse(updatedBook.styleProfileJson) as {
      toneDescription?: string;
      fewShotSamples?: string[];
      bannedPhrases?: string[];
    };
    expect(mergedStyle.toneDescription).toBe('凌厉');
    expect(mergedStyle.fewShotSamples).toEqual(['雨打青瓦。']);
    expect(mergedStyle.bannedPhrases).toEqual(['老套词']);

    // Corrupt DPAPI row must NOT mask the real IPC error
    const openHandler = registeredHandlers.get(IPC_CHANNELS.BOOK_OPEN)!;
    await expect(openHandler({}, { bookId: 'missing-book' })).rejects.toThrow(
      /not found/i
    );

    // Rollback rewinds paused_user / failed pipeline_runs past targetChapterIndex
    const ctx = wm.ensureOpened(bookId);
    const vol = ctx.repo.createVolume({
      id: 'v-rb',
      bookId,
      volumeIndex: 1,
      title: '卷一',
      arcGoal: '目标',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    for (let i = 1; i <= 3; i += 1) {
      ctx.repo.createChapter({
        id: `rb-ch-${i}`,
        volumeId: vol.id,
        chapterIndex: i,
        title: `章${i}`,
        outlineBrief: `细纲${i}`,
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
    }
    ctx.repo.upsertPipelineRun({
      id: 'paused-run',
      volumeId: vol.id,
      startChapterIndex: 1,
      endChapterIndex: 3,
      currentChapterIndex: 3,
      currentStage: 'critic',
      status: 'paused_user',
      pauseReason: 'manual',
      retryCount: 1,
      spentUsd: 0.02
    });
    wm.rollbackToChapter({ bookId, targetChapterIndex: 2 });
    const rewound = ctx.repo.getPipelineRun('paused-run')!;
    expect(rewound.currentChapterIndex).toBe(2);
    expect(rewound.currentStage).toBe('beat');
    expect(rewound.retryCount).toBe(0);

    // Rollback must be blocked while pipelineRunner holds the book lock
    vi.spyOn(ctx.pipelineRunner, 'isBookLocked').mockReturnValueOnce(true);
    expect(() => wm.rollbackToChapter({ bookId, targetChapterIndex: 2 })).toThrow(
      PipelineLockError
    );

    // Reopen from disk confirms persistence
    wm.closeAll();
    const wm2 = new BookWorkspaceManager({
      booksRootDir: join(dir, 'books'),
      globalRepo,
      modelRouter: router
    });
    managers.push(wm2);
    const reopened = wm2.openBook(bookId);
    expect(reopened.characters.some((c) => c.name === '苏岚')).toBe(true);
    expect(wm2.listBooks()[0]?.lastOpenedAt).not.toBeNull();
  });

  it('integrates real ModelRouter + OpenAICompatAdapter + GeminiAdapter (mock SDK clients) inside PipelineRunner with 429 retry, fallback switch, schema JSON conversion, and exact usage_logs cost reconciliation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-router-e2e-'));
    tempDirs.push(dir);
    const globalDb = openSqliteDatabase(join(dir, 'global.sqlite'));
    const bookDb = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(globalDb, bookDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
    runSqliteMigrations(bookDb, BOOK_MIGRATIONS);

    // Sanity-check all 5 Phase 3 schemas convert cleanly through Zod v4 toJSONSchema
    for (const schema of [
      ArchitectBlueprintSchema,
      VolumeChapterArcsSchema,
      BeatPlanResultSchema,
      CriticReportSchema,
      StateExtractionSchema
    ]) {
      const converted = z.toJSONSchema(schema, { unrepresentable: 'any' });
      expect(converted).toBeTruthy();
    }

    const globalRepo = new GlobalRepository(globalDb, createFakeVault());
    globalRepo.saveProvider({
      id: 'ds-primary',
      name: 'DeepSeek',
      providerType: 'deepseek',
      apiKey: 'sk-fakeDeepSeekKey1234567890'
    });
    globalRepo.saveProvider({
      id: 'gm-backup',
      name: 'Gemini',
      providerType: 'gemini',
      apiKey: 'AIzaFakeGeminiKey123456789012'
    });

    // Primary for writer fails once with 429 then succeeds; planner falls back to Gemini
    let dsWriterAttempts = 0;
    let dsPlannerAttempts = 0;
    let geminiPlannerCalled = 0;

    const openAiAdapter = new OpenAICompatAdapter({
      pricingLookup: globalRepo,
      clientFactory: () => ({
        chat: {
          completions: {
            async create(body) {
              if (!body.stream) {
                if (body.model === 'deepseek-chat' && (body.messages[0]?.content as string)?.includes('分镜导演')) {
                  dsPlannerAttempts += 1;
                  const err = Object.assign(new Error('bad auth'), { status: 401 });
                  throw err;
                }
                const isCritic = JSON.stringify(body.messages).includes('资深出版总编');
                const content = isCritic
                  ? JSON.stringify({
                      total_score: 91,
                      passed: true,
                      dimension_scores: {
                        world_consistency: 28,
                        character_ooc_and_info_gap: 23,
                        pacing_and_transition: 22,
                        prose_style_and_pov: 18
                      },
                      issues: [],
                      overall_repair_prompt: null
                    })
                  : JSON.stringify({
                      chapter_summary_short: '林远穿过北门。',
                      timeline_event: {
                        story_time_label: '第1日',
                        location: '北门',
                        event_summary: '过门',
                        participant_character_ids: ['char-1']
                      },
                      character_deltas: [],
                      foreshadowing_updates: [],
                      new_lore_candidates: []
                    });
                return {
                  model: body.model,
                  choices: [{ message: { content }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }
                } as never;
              }

              dsWriterAttempts += 1;
              if (dsWriterAttempts === 1) {
                throw Object.assign(new Error('rate limit'), { status: 429 });
              }
              return (async function* () {
                yield {
                  choices: [
                    { delta: { reasoning_content: '构思开篇。', content: '北风卷雪，林远走过青石北门。' } }
                  ]
                };
                yield {
                  choices: [{ delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 2000, completion_tokens: 1000, total_tokens: 3000 }
                };
              })() as never;
            }
          }
        },
        embeddings: {
          async create() {
            throw new Error('unused');
          }
        }
      })
    });

    const geminiAdapter = new GeminiAdapter({
      pricingLookup: globalRepo,
      clientFactory: () => ({
        models: {
          async generateContent() {
            geminiPlannerCalled += 1;
            return {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          continuity_warning: null,
                          beats: [
                            {
                              beat_index: 1,
                              scene_location: '北门',
                              pov_character: '林远',
                              characters_present: ['林远'],
                              goal_and_conflict: '进门',
                              information_delta: '线索',
                              forbidden_spoilers: [],
                              target_words: 800
                            }
                          ]
                        })
                      }
                    ]
                  },
                  finishReason: 'STOP'
                }
              ],
              usageMetadata: {
                promptTokenCount: 1000,
                candidatesTokenCount: 400,
                totalTokenCount: 1400
              }
            } as never;
          },
          async generateContentStream() {
            throw new Error('unused');
          },
          async embedContent() {
            throw new Error('unused');
          }
        }
      })
    });

    const router = ModelRouter.fromGlobalRepository(globalRepo, {
      adapters: [geminiAdapter, openAiAdapter],
      retryPolicy: new RetryPolicy(
        { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 },
        { sleep: async () => undefined }
      )
    });

    globalRepo.upsertAgentRoute({
      role: 'planner',
      primary: { providerId: 'ds-primary', model: 'deepseek-chat' },
      fallback: { providerId: 'gm-backup', model: 'gemini-2.5-flash' }
    });
    for (const role of ['writer', 'critic', 'extractor'] as const) {
      globalRepo.upsertAgentRoute({
        role,
        primary: { providerId: 'ds-primary', model: 'deepseek-chat' }
      });
    }

    const repo = new BookRepository(bookDb);
    const { book, volume } = makeSimpleBook(repo, 1);
    const gate = new BookGateService(router);
    gate.approveMasterOutline(repo, book.id);
    gate.approveVolume(repo, book.id, volume.id);

    const retriever = new HybridRetriever(repo);
    const runner = new PipelineRunner({
      llm: router,
      gateService: gate,
      retriever,
      chunkBuilder: retriever
    });

    const run = await runner.startVolumeRun({
      repo,
      bookId: book.id,
      volumeId: volume.id,
      startChapterIndex: 1,
      endChapterIndex: 1,
      options: { enableVolumeSummary: false }
    });

    expect(run.status).toBe('completed');
    expect(dsPlannerAttempts).toBe(1);
    expect(geminiPlannerCalled).toBe(1);
    expect(dsWriterAttempts).toBe(2); // 1 x 429 retry + 1 success

    const usageSummary = globalRepo.getUsageSummary({ bookId: book.id });
    expect(usageSummary.totalCostUsd).toBeGreaterThan(0);
    expect(run.spentUsd).toBeCloseTo(usageSummary.totalCostUsd, 6);
    expect(globalRepo.listUsageLogs(20).some((log) => log.providerId === 'gm-backup' && log.success)).toBe(true);
  });
});
