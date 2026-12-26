import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BookGateService } from '@main/app/bookGateService';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { BeatPlanner } from '@main/domain/pipeline/beatPlanner';
import { RollingReplanner } from '@main/domain/pipeline/rollingReplanner';
import type { LlmClientPort, LlmStructuredJsonResponse } from '@main/domain/ports';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import {
  computeUnfulfilledForeshadowingActions,
  resolveChapterArcMeta
} from '@shared/utils/chapterArcMeta';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
  }
});

describe('v0.4 P1: SQLite v6 chapter arc metadata columns, legacy fallback, and full downstream wiring', () => {
  it('migrates v5 DB to v6 cleanly and falls back to volume.outlineJson when columns are empty', () => {
    const dir = makeTempDir('nf-v4p1-mig-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    // Run migrations v1..v5 only first to simulate a pre-v0.4 database
    runSqliteMigrations(
      db,
      BOOK_MIGRATIONS.filter((m) => m.version <= 5)
    );

    const now = Date.now();
    db.prepare(
      `INSERT INTO books (id, title, genre_preset, pov_mode, target_total_words, target_chapter_words, world_rules_json, master_outline_json, master_outline_status, style_profile_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('b1', '旧书', 'cn_xuanhuan', 'third_limited', 500000, 5000, '{}', '{}', 'approved', '{}', now, now);

    db.prepare(
      `INSERT INTO volumes (id, book_id, volume_index, title, arc_goal, outline_json, outline_status, summary_text, budget_limit_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'v1',
      'b1',
      1,
      '第一卷',
      '查明旧案',
      JSON.stringify({
        chapters: [
          {
            chapter_index: 1,
            title: '旧灯初亮',
            outline_brief: '老库细纲',
            featured_character_names: ['沈砚'],
            chapter_hook: '门缝塞进一封焦边信',
            foreshadowing_actions: [{ action: 'plant', title: '焦边信', note: '暗藏督查印' }]
          }
        ]
      }),
      'approved',
      '',
      null
    );

    db.prepare(
      `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('c1', 'v1', 1, '旧灯初亮', '老库细纲', '[]', null, 'planned', '', 0, now, now);

    // Upgrade to v6
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const ch = repo.getChapter('c1')!;
    const vol = repo.getVolume('v1')!;
    expect(ch.chapterHook).toBe('');
    expect(ch.featuredCharactersJson).toBe('[]');
    expect(ch.foreshadowingActionsJson).toBe('[]');

    const resolved = resolveChapterArcMeta(ch, vol);
    expect(resolved.source).toBe('volume_outline_fallback');
    expect(resolved.chapterHook).toBe('门缝塞进一封焦边信');
    expect(resolved.featuredCharacterNames).toEqual(['沈砚']);
    expect(resolved.foreshadowingActions).toEqual([
      { action: 'plant', title: '焦边信', note: '暗藏督查印' }
    ]);
    db.close();
  });

  it('persists arc metadata on generate/edit/replan and consumes it in BeatPlanner, ContextAssembler, and foreshadowing checks', async () => {
    const dir = makeTempDir('nf-v4p1-flow-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'b2',
      title: '霜夜执秤',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_000_000,
      targetChapterWords: 5_500,
      worldRulesJson: '{}',
      masterOutlineJson: JSON.stringify({ logline: '查明旧案', central_conflict: '垄断与真相', volumes: [] }),
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v2',
      bookId: book.id,
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '揭开矿口旧账',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    const mockLlm: LlmClientPort = {
      generateTextForRole: async () => {
        throw new Error('unused');
      },
      generateStreamForRole: async function* () {
        throw new Error('unused');
      },
      generateStructuredJsonForRole: async (_role, req) => {
        if (req.schemaName === 'volume_chapter_arcs') {
          return {
            data: {
              chapters: [
                {
                  chapter_index: 1,
                  title: '残页',
                  outline_brief: '沈砚拿到残页。',
                  featured_character_names: ['沈砚'],
                  chapter_hook: '院外传来急促敲门声',
                  foreshadowing_actions: [{ action: 'plant', title: '赤蜡残页', note: '首现总坛印记' }]
                },
                {
                  chapter_index: 2,
                  title: '对质',
                  outline_brief: '沈砚与执事当众对质。',
                  featured_character_names: ['沈砚', '周执事'],
                  chapter_hook: '证人忽然改口',
                  foreshadowing_actions: [{ action: 'resolve', title: '赤蜡残页', note: '揭示伪造印章' }]
                }
              ]
            },
            rawText: '{}',
            model: 'mock',
            providerId: 'mock',
            usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
            costUsd: 0.001,
            latencyMs: 5
          } as unknown as LlmStructuredJsonResponse<never>;
        }
        if (req.schemaName === 'rolling_outline_replanner') {
          return {
            data: {
              rationale: '加强冲突',
              revisions: [
                {
                  chapter_index: 2,
                  title: '当堂对质',
                  outline_brief: '沈砚在矿工见证下当堂对质。',
                  change_reason: '配合第1章线索',
                  featured_character_names: ['沈砚', '周执事'],
                  chapter_hook: '矿工举起铁灯逼执事开箱',
                  foreshadowing_actions: [{ action: 'resolve', title: '赤蜡残页', note: '当众验印' }]
                }
              ]
            },
            rawText: '{}',
            model: 'mock',
            providerId: 'mock',
            usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
            costUsd: 0.001,
            latencyMs: 5
          } as unknown as LlmStructuredJsonResponse<never>;
        }
        // chapter_beat_plan
        expect(req.userPrompt).toContain('院外传来急促敲门声');
        expect(req.userPrompt).toContain('矿工举起铁灯逼执事开箱');
        expect(req.userPrompt).toContain('沈砚、周执事');
        expect(req.userPrompt).toContain('[回收] 《赤蜡残页》');
        return {
          data: {
            continuity_warning: null,
            beats: [
              {
                beat_index: 1,
                scene_location: '矿棚',
                pov_character: '沈砚',
                characters_present: ['沈砚'],
                goal_and_conflict: '试探对质',
                information_delta: '验印',
                forbidden_spoilers: [],
                target_words: 5500
              }
            ]
          },
          rawText: '{}',
          model: 'mock',
          providerId: 'mock',
          usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
          costUsd: 0.001,
          latencyMs: 5
        } as unknown as LlmStructuredJsonResponse<never>;
      }
    };

    const gate = new BookGateService(mockLlm);
    const genRes = await gate.generateVolumeChapters(repo, book.id, vol.id, {
      chapterCount: 2
    });
    expect(genRes.chapters[0]!.chapterHook).toBe('院外传来急促敲门声');
    expect(JSON.parse(genRes.chapters[1]!.featuredCharactersJson!)).toEqual(['沈砚', '周执事']);

    // Finalize ch 1 and seed foreshadowing ledger entry
    repo.updateChapter(genRes.chapters[0]!.id, { status: 'finalized', summaryShort: '发现残页' });
    repo.upsertForeshadowing({
      id: 'fs-noise',
      title: '无关支线传闻',
      description: '茶馆闲话',
      importance: 'main_arc',
      plantedChapterIndex: 1,
      targetResolveVolume: 2,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: '[]',
      lastReferencedChapter: 1
    });
    repo.upsertForeshadowing({
      id: 'fs-wax',
      title: '赤蜡残页',
      description: '总坛印记线索',
      importance: 'flavor',
      plantedChapterIndex: 1,
      targetResolveVolume: 1,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: '[]',
      lastReferencedChapter: 1
    });

    // Apply RollingReplanner revision -> updates structured columns
    const replanner = new RollingReplanner(mockLlm);
    const propOut = await replanner.generateProposal(repo, {
      bookId: book.id,
      volumeId: vol.id,
      triggerChapterIndex: 1,
      maxChapters: 2
    });
    const resolved = replanner.resolveProposal(repo, book.id, propOut.proposal!.id, [
      { chapterId: genRes.chapters[1]!.id, action: 'apply' }
    ]);
    const ch2 = resolved.updatedChapters[0]!;
    expect(ch2.chapterHook).toBe('矿工举起铁灯逼执事开箱');

    // Update via BookGateService.updateChapterOutline keeps both chapter columns & volume JSON synced
    const ch1Edited = gate.updateChapterOutline(repo, genRes.chapters[0]!.id, {
      chapterHook: '院外传来急促敲门声'
    });
    expect(ch1Edited.chapterHook).toBe('院外传来急促敲门声');

    // ContextAssembler boosts planned foreshadowing (even flavor!) above main_arc noise + falls back to ch1 hook
    const assembler = new ContextAssembler(repo);
    const assembled = await assembler.assemble({
      bookId: book.id,
      chapterIndex: 2
    });
    expect(assembled.promptVariables.p1_open_foreshadowing).toContain('[本章计划:resolve]');
    const idxWax = assembled.promptVariables.p1_open_foreshadowing.indexOf('赤蜡残页');
    const idxNoise = assembled.promptVariables.p1_open_foreshadowing.indexOf('无关支线传闻');
    expect(idxWax).toBeGreaterThan(-1);
    expect(idxNoise).toBeGreaterThan(idxWax);
    expect(assembled.promptVariables.prev_chapter_tail_prose).toContain('院外传来急促敲门声');

    // BeatPlanner injects chapter arc meta & prev hook
    const planner = new BeatPlanner(mockLlm);
    await planner.plan({
      book,
      chapter: ch2,
      chapterArcMeta: resolveChapterArcMeta(ch2, repo.getVolume(vol.id)!),
      prevChapterHook: resolveChapterArcMeta(ch1Edited, repo.getVolume(vol.id)!).chapterHook,
      prevChapterTailProse: '',
      featuredCharacterSnapshots: '',
      triggeredLoreCompact: ''
    });

    // Unfulfilled foreshadowing check flags unresolved resolve action on finalized ch2, clears when resolved
    const ch2Meta = resolveChapterArcMeta(ch2, repo.getVolume(vol.id)!);
    expect(
      computeUnfulfilledForeshadowingActions(2, ch2Meta.foreshadowingActions, repo.listForeshadowing())
    ).toHaveLength(1);
    repo.upsertForeshadowing({
      id: 'fs-wax',
      title: '赤蜡残页',
      description: '总坛印记线索',
      importance: 'flavor',
      plantedChapterIndex: 1,
      targetResolveVolume: 1,
      resolvedChapterIndex: 2,
      status: 'resolved',
      relatedCharacterIdsJson: '[]',
      lastReferencedChapter: 2
    });
    expect(
      computeUnfulfilledForeshadowingActions(2, ch2Meta.foreshadowingActions, repo.listForeshadowing())
    ).toHaveLength(0);

    db.close();
  });
});
