import { afterEach, assert, beforeEach, describe, expect, it } from 'vitest';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { ChapterPipeline } from '@main/domain/pipeline/chapterPipeline';
import { zeroUsage } from '@main/domain/pipeline/chapterPipelineHelpers';
import { buildSinglePassWriterPrompt, SceneWriter } from '@main/domain/pipeline/sceneWriter';
import { StateExtractor } from '@main/domain/pipeline/stateExtractor';
import type { LlmClientPort } from '@main/domain/ports';
import { BOOK_MIGRATIONS, BookRepository, openSqliteDatabase, runSqliteMigrations, type SqliteDatabase } from '@main/infra/db';
import { HybridRetriever } from '@main/infra/retrieval';
import { SceneBeatSchema } from '@shared/contracts/pipeline';
import type { BookRecord, VolumeRecord } from '@shared/types/domain';
import { computeUnfulfilledForeshadowingActions } from '@shared/utils/chapterArcMeta';
import { buildRecallDiagnostics, recordMockPlants, seedEvalBookDatabase } from '../eval/evalHarnessHelpers';
import { EVAL_FORESHADOWING_SEEDS, evalPlantActions, getEvalChapters } from '../eval/fixture';

let db: SqliteDatabase;
let repo: BookRepository;
let book: BookRecord;
let volume: VolumeRecord;
const beat = SceneBeatSchema.parse({ beat_index: 1, scene_location: '破庙', goal_and_conflict: '翻开密信' });
const clue = '林渊就着火光拾起缺角的铜片，翻来覆去，看见一抹浅浅的暗纹。';
const fixed = '林渊就着火光拾起缺角的铜片，翻到背面，认出了副牌上的暗纹。';
const draft = Array.from({ length: 24 }, (_, i) => i === 10 ? clue :
  '第' + (i + 1) + '处灰墙已经斑驳。雪粒扑进窗棂，几名守军从门边经过，脚步声逐渐远去。'
).join('\n\n');

beforeEach(() => {
  db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  repo = new BookRepository(db);
  ({ book, volume } = seedEvalBookDatabase(repo, getEvalChapters(4), 1));
});
afterEach(() => db.close());

function model(outputs: string[], updates: unknown[] = []) {
  const writes: string[] = [];
  const reviews: string[] = [];
  const extractions: string[] = [];
  const meta = { model: 'offline', providerId: 'test', costUsd: 0, usage: zeroUsage() };
  const llm: LlmClientPort = {
    async generateTextForRole() { throw new Error('unexpected generation'); },
    async *generateStreamForRole(_role, req) {
      const text = outputs[writes.length];
      if (!text) throw new Error('unexpected writer call');
      writes.push(req.userPrompt ?? '');
      yield { type: 'done', result: { ...meta, text } };
    },
    async generateStructuredJsonForRole(role, req) {
      if (role === 'critic') reviews.push(req.userPrompt ?? '');
      if (role === 'extractor') extractions.push(req.userPrompt ?? '');
      const data = req.schema.parse(role === 'planner' ? { beats: [beat] } : role === 'critic' ? {
        total_score: 99, passed: true, issues: [],
        dimension_scores: { world_consistency: 30, character_ooc_and_info_gap: 25, pacing_and_transition: 25, prose_style_and_pov: 19 }
      } : { chapter_summary_short: '入庙', timeline_event: { event_summary: '查验物证' }, foreshadowing_updates: updates });
      return { ...meta, data, rawText: '{}', repaired: false };
    }
  };
  return { llm, writes, reviews, extractions };
}

function run(llm: LlmClientPort) {
  return new ChapterPipeline(llm).runChapter({ repo, book, volume, runId: 'check',
    chapter: repo.getChapterByIndex(3)!, options: { maxCriticRetries: 1, autoExpandUnderLength: false } });
}

describe('V9 P2.5-1 planned clues, final prose and retrieval are independent', () => {
  it('reserves P0 for a legacy plant without inventing a ledger entry or changing the cached prefix', async () => {
    expect(repo.listForeshadowing()).toEqual([]);
    repo.updateVolume(volume.id, { outlineJson: JSON.stringify({ chapters: [
      { chapter_index: 3, foreshadowing_actions: evalPlantActions(3) }
    ] }) });
    const chapter = repo.updateChapter('eval-ch-3', { foreshadowingActionsJson: '[]' });
    const assembler = new ContextAssembler(repo);
    const assembled = await assembler.assemble({ bookId: book.id, chapterIndex: 3, totalInputBudgetTokens: 1000 });
    const { promptVariables, manifest } = assembled;
    expect(manifest.items).toContainEqual(expect.objectContaining({ id: 'p0:plant:3', tier: 'P0' }));
    expect(manifest.foreshadowingIds).toEqual([]);
    expect(promptVariables.p1_open_foreshadowing).not.toContain('副牌');
    const { prompt } = buildSinglePassWriterPrompt({ book, chapter, beats: [], promptVariables }, {
      systemTemplate: '只写正文', userTemplate: '{{chapter_beats_formatted}}'
    });
    expect(prompt.systemPrompt).not.toContain('副牌');
    expect(prompt.userPrompt).toContain('须逐一写出原词：副牌');
    const earlier = await assembler.assemble({ bookId: book.id, chapterIndex: 2 });
    expect(earlier.promptVariables.plant_tasks).toBeUndefined();
    expect(repo.listForeshadowing()).toEqual([]);
  });

  it('blocks a 99-point omission, patches only its real paragraph and extracts only after a passing review', async () => {
    const m = model([draft, fixed], [{ action: 'plant', title: '缺角副牌', description: '火光下认出副牌' }]);
    const result = await run(m.llm);
    expect(m.writes[0]).toContain('须逐一写出原词：副牌');
    expect(m.writes[1]).toContain('局部定点修补');
    expect(m.writes[1]).toContain('补入原词「副牌」');
    expect(m.reviews).toHaveLength(2);
    expect(m.extractions).toHaveLength(1);
    assert(result.outcome === 'finalized');
    expect(result.version?.contentMd).toBe(draft.replace(clue, fixed));
    const original = repo.listChapterVersions('eval-ch-3').find((v) => v.source === 'ai_initial')!;
    expect(JSON.parse(original.criticReportJson!)).toMatchObject({
      passed: false, total_score: 99, plantEvidence: [{ status: 'missing' }], issues: [{ quote: clue }]
    });
    expect(result.criticReport?.plantEvidence?.[0]?.status).toBe('matched');
    expect(repo.listForeshadowing()).toMatchObject([{ title: '缺角副牌', plantedChapterIndex: 3 }]);
  });

  it('pauses after one ineffective rewrite and never records the planned seed as fact', async () => {
    const absent = draft.replace(clue, '他听见背后又一阵脚步声。');
    const m = model([absent, absent]);
    const result = await run(m.llm);
    expect(m.writes).toHaveLength(2);
    expect(m.writes[1]).toContain('须逐一写出原词：副牌');
    expect(m.reviews).toHaveLength(2);
    assert(result.outcome === 'paused_critic');
    expect(result).toMatchObject({ retryCount: 1, chapter: { status: 'critic_paused' } });
    expect(result.criticReport?.blockReason).toContain('伏笔埋设未通过');
    expect(m.extractions).toEqual([]);
    expect(repo.listForeshadowing()).toEqual([]);
  });

  it('checks all preceding beats, not the previous chapter tail, and stops requesting a completed plant', async () => {
    const { promptVariables } = await new ContextAssembler(repo).assemble({
      bookId: book.id, chapterIndex: 3, prevChapterTailProse: '前一章提过副牌。'
    });
    const m = model(['夜雪刚停。', fixed, '门外有人。']);
    await new SceneWriter(m.llm).writeChapter({ book, chapter: repo.getChapterByIndex(3)!, promptVariables,
      segmented: true, autoExpandUnderLength: false, beats: [1, 2, 3].map((beat_index) => ({ ...beat, beat_index })) });
    expect(m.writes.map((prompt) => prompt.includes('本章埋设任务'))).toEqual([true, true, false]);
  });

  it('ignores future ledger entries and unsubstantiated plant updates even on a direct extraction', async () => {
    const chapter = repo.getChapterByIndex(3)!;
    const version = repo.createChapterVersion({ id: 'manual', chapterId: chapter.id, source: 'ai_initial',
      contentMd: draft, contextManifestJson: '{}', criticReportJson: null, modelUsed: 'offline', tokenUsageJson: '{}' });
    repo.setActiveChapterVersion(chapter.id, version.id);
    repo.upsertForeshadowing({ id: 'future', title: '缺角副牌', description: '后文', importance: 'main_arc',
      plantedChapterIndex: 4, status: 'open', resolvedChapterIndex: null, lastReferencedChapter: 4,
      targetResolveVolume: null, relatedCharacterIdsJson: '[]' });
    const m = model([], [{ action: 'resolve', foreshadowing_id: 'future' },
      { action: 'plant', title: '《缺角副牌》', description: '缺少原词' },
      { action: 'plant', title: '铜片', description: '正文里的其他物件' }]);
    const result = await new StateExtractor(m.llm).extractAndCommit({ repo, book, volume, chapter,
      versionId: version.id, finalProse: draft });
    expect(m.extractions[0]).not.toContain('缺角副牌');
    expect(result.skippedReferences).toHaveLength(2);
    expect(result.plantedForeshadowingCount).toBe(1);
    expect(repo.listForeshadowing().find((row) => row.id === 'future')?.status).toBe('open');
    expect(computeUnfulfilledForeshadowingActions(3, evalPlantActions(3), repo.listForeshadowing())).toHaveLength(1);
  });

  it('distinguishes a Top-5 hit on 缺角 from evidence and ignores unrelated chunks containing 副牌', async () => {
    const retriever = new HybridRetriever(repo);
    recordMockPlants(repo, 3, clue);
    expect(repo.listForeshadowing()).toEqual([]);
    await retriever.indexTextChunks({ sourceId: 'eval-ch-3', sourceType: 'chapter_prose', chapterIndex: 3, text: clue });
    const rows = await buildRecallDiagnostics({ retriever, queryChapterIndex: 8,
      seeds: EVAL_FORESHADOWING_SEEDS, plantedProseByChapter: new Map([[3, clue]]),
      contextChunks: [{ sourceType: 'chapter_prose', chapterIndex: 2, chunkText: fixed },
        { sourceType: 'lore', chapterIndex: 3, chunkText: fixed }] });
    expect(rows[1]).toMatchObject({ hit: true, seedTermsInPlanted: ['缺角'], checkable: false,
      missingRequiredTerms: ['副牌'], sourceInContext: false, allRequiredInContext: false });
  });
});
