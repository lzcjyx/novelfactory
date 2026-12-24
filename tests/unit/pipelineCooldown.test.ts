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
  abortableSleep,
  ChapterPipeline,
  normalizeDelayMs,
  SceneWriter,
  StateExtractor
} from '@main/domain/pipeline';
import { PipelineRunner } from '@main/app/pipelineRunner';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import type { SceneBeat } from '@shared/contracts/pipeline';

const USAGE = {
  promptTokens: 50,
  completionTokens: 20,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 70
};

function makeFakeLlm(opts: {
  onCall?: (label: string) => void;
  criticScores?: number[];
}): LlmClientPort {
  let criticIdx = 0;
  return {
    async generateTextForRole(role: string, _req: LlmBaseRequest): Promise<LlmTextResponse> {
      opts.onCall?.(`text:${role}`);
      return {
        text: '压缩阶段摘要内容。',
        model: 'gpt-6.1-sol',
        providerId: 'easy',
        usage: USAGE,
        costUsd: 0.001
      };
    },
    async generateStructuredJsonForRole<T>(
      role: string,
      req: LlmStructuredJsonRequest<T>
    ): Promise<LlmStructuredJsonResponse<T>> {
      opts.onCall?.(`json:${role}:${req.schemaName ?? 'unknown'}`);
      let data: unknown;
      if (role === 'planner') {
        data = {
          continuity_warning: null,
          beats: [
            {
              beat_index: 1,
              scene_location: '青崖峰',
              pov_character: '陆青',
              characters_present: ['陆青'],
              goal_and_conflict: '调查异象',
              information_delta: '发现痕迹',
              forbidden_spoilers: [],
              target_words: 600
            }
          ]
        };
      } else if (role === 'critic') {
        const score = opts.criticScores?.[criticIdx] ?? 88;
        criticIdx += 1;
        data = {
          total_score: score,
          passed: score >= 75,
          dimension_scores: {
            world_consistency: Math.min(30, Math.round(score * 0.3)),
            character_ooc_and_info_gap: Math.min(25, Math.round(score * 0.25)),
            pacing_and_transition: Math.min(25, Math.round(score * 0.25)),
            prose_style_and_pov: Math.min(20, Math.max(0, score - Math.round(score * 0.8)))
          },
          issues:
            score < 75
              ? [
                  {
                    severity: 'major',
                    category: 'transition_jump',
                    quote: '片段',
                    explanation: '过渡太急',
                    fix_instruction: '补足动作衔接'
                  }
                ]
              : [],
          overall_repair_prompt: score < 75 ? '补足过渡' : null
        };
      } else {
        data = {
          chapter_summary_short: '陆青调查异象并发现痕迹。',
          timeline_event: {
            story_time_label: '第1日',
            location: '青崖峰',
            event_summary: '发现痕迹',
            participant_character_ids: []
          },
          character_deltas: [],
          foreshadowing_updates: [],
          new_lore_candidates: []
        };
      }
      return {
        data: req.schema.parse(data),
        rawText: JSON.stringify(data),
        repaired: false,
        model: 'gpt-6.1-sol',
        providerId: 'easy',
        usage: USAGE,
        costUsd: 0.001
      };
    },
    async *generateStreamForRole(role: string): AsyncIterable<LlmStreamEvent> {
      opts.onCall?.(`stream:${role}`);
      const text = '陆青提灯走进雾中，石阶微湿，远处钟声余韵未歇。';
      yield { type: 'text', delta: text };
      yield {
        type: 'done',
        result: {
          text,
          model: 'gpt-6.1-sol',
          providerId: 'easy',
          usage: USAGE,
          costUsd: 0.002
        }
      };
    }
  };
}

describe('Pipeline inter-stage cooldown & abort handling', () => {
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

  function setupBook(chapterCount = 2) {
    const dir = mkdtempSync(join(tmpdir(), 'nf-cooldown-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const book = repo.createBook({
      id: 'b1',
      title: '冷却测试书',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 50_000,
      targetChapterWords: 800,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const volume = repo.createVolume({
      id: 'v1',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '入门',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const chapters = Array.from({ length: chapterCount }, (_, idx) =>
      repo.createChapter({
        id: `ch-${idx + 1}`,
        volumeId: volume.id,
        chapterIndex: idx + 1,
        title: `第${idx + 1}章`,
        outlineBrief: '调查石阶异象',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      })
    );
    return { repo, book, volume, chapters };
  }

  it('sleeps only between consecutive LLM stages in ChapterPipeline (including repair loop) and skips delay when 0', async () => {
    const timeline: string[] = [];
    const { repo, book, volume, chapters } = setupBook(1);
    const llm = makeFakeLlm({
      onCall: (label) => timeline.push(label),
      criticScores: [60, 88]
    });
    const pipeline = new ChapterPipeline(llm, {
      sleep: async (ms) => {
        timeline.push(`sleep:${ms}`);
      }
    });

    const res = await pipeline.runChapter({
      repo,
      book,
      volume,
      chapter: chapters[0]!,
      runId: 'run-1',
      onEvent: (ev) => {
        if (ev.type === 'stage_change') {
          timeline.push(`stage:${ev.stage}:${ev.attempt}`);
        }
      },
      options: {
        passThreshold: 75,
        maxCriticRetries: 1,
        enableVolumeSummary: false,
        interStageDelayMs: 2500
      }
    });

    expect(res.outcome).toBe('finalized');
    expect(timeline).toEqual([
      'stage:beat:1',
      'json:planner:chapter_beat_plan',
      'stage:assemble:1',
      'sleep:2500',
      'stage:write:1',
      'stream:writer',
      'sleep:2500',
      'stage:critic:1',
      'json:critic:chapter_critic_report',
      'sleep:2500',
      'stage:write:2',
      'stream:writer',
      'sleep:2500',
      'stage:critic:2',
      'json:critic:chapter_critic_report',
      'sleep:2500',
      'stage:extract:1',
      'json:extractor:post_chapter_state_extraction'
    ]);

    // Non-finite delays normalize cleanly to 0 across domain helpers
    expect(normalizeDelayMs(Infinity)).toBe(0);
    expect(normalizeDelayMs(-Infinity)).toBe(0);
    expect(normalizeDelayMs(Number.NaN)).toBe(0);
    expect(normalizeDelayMs(-100)).toBe(0);
    expect(normalizeDelayMs(1250.6)).toBe(1251);

    // Zero delay by default
    const zeroTimeline: string[] = [];
    const { repo: repo2, book: book2, volume: vol2, chapters: chs2 } = setupBook(1);
    const zeroPipeline = new ChapterPipeline(
      makeFakeLlm({ onCall: (label) => zeroTimeline.push(label) }),
      {
        sleep: async (ms) => {
          zeroTimeline.push(`sleep:${ms}`);
        }
      }
    );
    await zeroPipeline.runChapter({
      repo: repo2,
      book: book2,
      volume: vol2,
      chapter: chs2[0]!,
      runId: 'run-2',
      options: { enableVolumeSummary: false }
    });
    expect(zeroTimeline.some((entry) => entry.startsWith('sleep:'))).toBe(false);
  });

  it('does not sleep before initial resumed stage and aborts cleanly during cooldown wait', async () => {
    const timeline: string[] = [];
    const { repo, book, volume, chapters } = setupBook(1);
    repo.updateChapter(chapters[0]!.id, {
      beatsJson: JSON.stringify([
        {
          beat_index: 1,
          scene_location: '青崖',
          pov_character: '陆青',
          characters_present: ['陆青'],
          goal_and_conflict: '试炼',
          information_delta: '线索',
          forbidden_spoilers: [],
          target_words: 600
        }
      ])
    });

    const controller = new AbortController();
    const pipeline = new ChapterPipeline(
      makeFakeLlm({ onCall: (label) => timeline.push(label) }),
      {
        sleep: async (ms, signal) => {
          timeline.push(`sleep:${ms}`);
          controller.abort();
          await abortableSleep(ms, signal);
        }
      }
    );

    await expect(
      pipeline.runChapter({
        repo,
        book,
        volume,
        chapter: chapters[0]!,
        runId: 'run-resume',
        startStage: 'write',
        abortSignal: controller.signal,
        options: { interStageDelayMs: 4000, enableVolumeSummary: false }
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    // Resumed `write` runs without pre-sleep, then abort happens in sleep before `critic`
    expect(timeline).toEqual(['stream:writer', 'sleep:4000']);
  });

  it('sleeps between segmented writer beats and between extractor summary LLM calls', async () => {
    const writerEvents: string[] = [];
    const { book, repo, volume, chapters } = setupBook(2);
    const beats: SceneBeat[] = [1, 2, 3].map((idx) => ({
      beat_index: idx,
      scene_location: `场景${idx}`,
      pov_character: '陆青',
      characters_present: ['陆青'],
      goal_and_conflict: '推进',
      information_delta: '增量',
      forbidden_spoilers: [],
      target_words: 1500
    }));
    const writer = new SceneWriter(
      makeFakeLlm({ onCall: (label) => writerEvents.push(label) }),
      {
        sleep: async (ms) => {
          writerEvents.push(`sleep:${ms}`);
        }
      }
    );
    await writer.writeChapter({
      book: { ...book, targetChapterWords: 4500 },
      chapter: chapters[0]!,
      promptVariables: {
        pov_mode: 'third_limited',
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
      },
      beats,
      segmented: true,
      interCallDelayMs: 1200
    });
    expect(writerEvents).toEqual([
      'stream:writer',
      'sleep:1200',
      'stream:writer',
      'sleep:1200',
      'stream:writer'
    ]);

    // Extractor with chapter 1 already finalized -> chapter 2 triggers arc summary + volume summary
    const extEvents: string[] = [];
    repo.updateChapter(chapters[0]!.id, { status: 'finalized', summaryShort: '第一章摘要。' });
    const v2 = repo.createChapterVersion({
      id: 'ver-2',
      chapterId: chapters[1]!.id,
      source: 'ai_initial',
      contentMd: '第二章正文。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'gpt-6.1-sol',
      tokenUsageJson: JSON.stringify(USAGE)
    });
    const extractor = new StateExtractor(
      makeFakeLlm({ onCall: (label) => extEvents.push(label) }),
      {
        sleep: async (ms) => {
          extEvents.push(`sleep:${ms}`);
        }
      }
    );
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: chapters[1]!,
      versionId: v2.id,
      finalProse: v2.contentMd,
      arcChunkSize: 2,
      enableVolumeSummary: true,
      interCallDelayMs: 900
    });
    expect(extEvents).toEqual([
      'json:extractor:post_chapter_state_extraction',
      'sleep:900',
      'text:extractor',
      'sleep:900',
      'text:extractor'
    ]);

    // Non-finite Infinity delay is ignored (no sleep call) and abort after sleep throws AbortError
    const infSleeps: number[] = [];
    const infExtractor = new StateExtractor(makeFakeLlm({}), {
      sleep: async (ms) => {
        infSleeps.push(ms);
      }
    });
    const { repo: repoInf, book: bookInf, volume: volInf, chapters: chsInf } = setupBook(2);
    repoInf.updateChapter(chsInf[0]!.id, { status: 'finalized', summaryShort: '第一章。' });
    const vInf = repoInf.createChapterVersion({
      id: 'ver-inf',
      chapterId: chsInf[1]!.id,
      source: 'ai_initial',
      contentMd: '第二章。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'gpt-6.1-sol',
      tokenUsageJson: JSON.stringify(USAGE)
    });
    await infExtractor.extractAndCommit({
      repo: repoInf,
      book: bookInf,
      volume: volInf,
      chapter: chsInf[1]!,
      versionId: vInf.id,
      finalProse: vInf.contentMd,
      arcChunkSize: 2,
      enableVolumeSummary: true,
      interCallDelayMs: Number.POSITIVE_INFINITY
    });
    expect(infSleeps).toEqual([]);

    const extController = new AbortController();
    const abortingExtractor = new StateExtractor(makeFakeLlm({}), {
      sleep: async () => {
        extController.abort(); // resolves instead of rejecting — extractor must still guard abortSignal
      }
    });
    const { repo: repoAb, book: bookAb, volume: volAb, chapters: chsAb } = setupBook(2);
    repoAb.updateChapter(chsAb[0]!.id, { status: 'finalized', summaryShort: '第一章。' });
    const vAb = repoAb.createChapterVersion({
      id: 'ver-ab',
      chapterId: chsAb[1]!.id,
      source: 'ai_initial',
      contentMd: '第二章。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'gpt-6.1-sol',
      tokenUsageJson: JSON.stringify(USAGE)
    });
    await expect(
      abortingExtractor.extractAndCommit({
        repo: repoAb,
        book: bookAb,
        volume: volAb,
        chapter: chsAb[1]!,
        versionId: vAb.id,
        finalProse: vAb.contentMd,
        arcChunkSize: 2,
        enableVolumeSummary: true,
        interCallDelayMs: 500,
        abortSignal: extController.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('PipelineRunner applies live getInterStageDelayMs between chapters and honors explicit 0 override', async () => {
    const { repo, book, volume } = setupBook(2);
    const sleeps: number[] = [];
    const runner = new PipelineRunner({
      llm: makeFakeLlm({}),
      getInterStageDelayMs: () => 3000,
      sleep: async (ms) => {
        sleeps.push(ms);
      }
    });

    const run = await runner.startVolumeRun({
      repo,
      bookId: book.id,
      volumeId: volume.id,
      startChapterIndex: 1,
      endChapterIndex: 2,
      options: { enableVolumeSummary: false }
    });
    expect(run.status).toBe('completed');
    // Ch1: beat->write (1), write->critic (2), critic->extract (3)
    // Inter-chapter Ch1->Ch2 (4)
    // Ch2: beat->write (5), write->critic (6), critic->extract (7)
    expect(sleeps).toEqual([3000, 3000, 3000, 3000, 3000, 3000, 3000]);

    // Explicit interStageDelayMs: 0 overrides global 3000ms
    const { repo: repo2, book: book2, volume: vol2 } = setupBook(2);
    const overrideSleeps: number[] = [];
    const runner2 = new PipelineRunner({
      llm: makeFakeLlm({}),
      getInterStageDelayMs: () => 3000,
      sleep: async (ms) => {
        overrideSleeps.push(ms);
      }
    });
    const run2 = await runner2.startVolumeRun({
      repo: repo2,
      bookId: book2.id,
      volumeId: vol2.id,
      startChapterIndex: 1,
      endChapterIndex: 2,
      options: { enableVolumeSummary: false, interStageDelayMs: 0 }
    });
    expect(run2.status).toBe('completed');
    expect(overrideSleeps).toEqual([]);

    // Abort during inter-chapter sleep pauses cleanly at chapter 2 `beat` without running ch2 LLM
    const { repo: repo3, book: book3, volume: vol3 } = setupBook(2);
    const ch3Calls: string[] = [];
    let runner3!: PipelineRunner;
    let activeRunId = '';
    runner3 = new PipelineRunner({
      llm: makeFakeLlm({ onCall: (label) => ch3Calls.push(label) }),
      getInterStageDelayMs: () => 5000,
      onEvent: (ev) => {
        if (ev.type === 'run_status' && !activeRunId) {
          activeRunId = ev.runId;
        }
      },
      sleep: async (ms, signal) => {
        // Trigger pause/abort on the 4th sleep (inter-chapter Ch1->Ch2)
        if (ch3Calls.filter((c) => c === 'json:extractor:post_chapter_state_extraction').length === 1 && ms === 5000 && !signal?.aborted) {
          if (activeRunId) {
            runner3.pauseRun(repo3, book3.id, activeRunId);
          }
          await abortableSleep(ms, signal);
        }
      }
    });
    const pausedRun = await runner3.startVolumeRun({
      repo: repo3,
      bookId: book3.id,
      volumeId: vol3.id,
      startChapterIndex: 1,
      endChapterIndex: 2,
      options: { enableVolumeSummary: false }
    });
    expect(pausedRun.status).toBe('paused_user');
    expect(pausedRun.currentChapterIndex).toBe(2);
    expect(pausedRun.currentStage).toBe('beat');
    expect(ch3Calls.filter((c) => c === 'json:planner:chapter_beat_plan')).toHaveLength(1);
  });
});
