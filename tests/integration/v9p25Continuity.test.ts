import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { buildReviewFacts, criticPreviousContext } from '@main/domain/memory/contextFormatters';
import { reviewContinuity } from '@main/domain/memory/continuity';
import { zeroUsage } from '@main/domain/pipeline/chapterPipelineHelpers';
import { CriticGate } from '@main/domain/pipeline/criticGate';
import { StateExtractor } from '@main/domain/pipeline/stateExtractor';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import { itemsBeforeChapter } from '@main/domain/state/itemTimeline';
import type { LlmClientPort } from '@main/domain/ports';
import { BOOK_MIGRATIONS, BookRepository, openSqliteDatabase, runSqliteMigrations, type SqliteDatabase } from '@main/infra/db';
import type { BookRecord, VolumeRecord } from '@shared/types/domain';
import { seedEvalBookDatabase } from '../eval/evalHarnessHelpers';
import { getEvalChapters } from '../eval/fixture';

let db: SqliteDatabase;
let repo: BookRepository;
let book: BookRecord;
let volume: VolumeRecord;
let prompts: string[];
let serial: number;
const state = new CharacterStateService();
const lin = 'char-lin';
const su = 'char-su';
const topic = '守将已死';
const item = { id: 'letter', name: '油纸信封', description: '未启封', currentHolderId: lin,
  lastChapterIndex: 0, holderHistoryJson: '[]', isUnique: true, location: '驿站' };
const give = '林渊把油纸信封递给苏砚。';
const transfer = { item_name: item.name, action: 'transfer', to_character_id: su, evidence_quote: give };
const recipient = { character_id: su, unique_item_transfers: [{ item_name: item.name, action: 'acquire', evidence_quote: give }] };

beforeEach(() => {
  db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  repo = new BookRepository(db);
  ({ book, volume } = seedEvalBookDatabase(repo, getEvalChapters(6), 1));
  prompts = [];
  serial = 0;
});
afterEach(() => db.close());

function stub(deltas: unknown[]): LlmClientPort {
  return {
    async generateTextForRole() { throw new Error('unexpected generation'); },
    generateStreamForRole() { throw new Error('unexpected repair'); },
    async generateStructuredJsonForRole(role, req) {
      prompts.push(req.userPrompt ?? '');
      const data = req.schema.parse(role === 'critic' ? {
        total_score: 94, passed: true, issues: [],
        dimension_scores: { world_consistency: 28, character_ooc_and_info_gap: 23, pacing_and_transition: 24, prose_style_and_pov: 19 }
      } : { chapter_summary_short: '查验', timeline_event: { event_summary: '查验物证' }, character_deltas: deltas });
      return { data, rawText: '{}', repaired: false, model: 'mock', providerId: 'test', costUsd: 0, usage: zeroUsage() };
    }
  };
}

async function extract(chapterIndex: number, prose: string, deltas: unknown[], onCommitInTransaction?: () => void) {
  const chapter = repo.getChapterByIndex(chapterIndex)!;
  const version = repo.createChapterVersion({ id: 'v-' + (++serial), chapterId: chapter.id, source: 'ai_initial',
    contentMd: prose, contextManifestJson: '{}', criticReportJson: null, modelUsed: 'mock', tokenUsageJson: '{}' });
  return new StateExtractor(stub(deltas)).extractAndCommit({
    repo, book, volume, chapter, versionId: version.id, finalProse: prose, onCommitInTransaction
  });
}

async function assemble(chapterIndex: number) {
  return new ContextAssembler(repo).assemble({ bookId: book.id, chapterIndex, featuredCharacterIds: [lin, su] });
}

describe('V9 P2.5-2 cognition snapshots and historical item custody', () => {
  it('retains bounded real tail evidence even when a previous summary omits it, never promoting planned hooks', async () => {
    const summary = '林渊夺信逃离。';
    const evidence = '苏砚从草垛后探出手。';
    repo.updateChapter('eval-ch-2', { chapterHook: '尚未写出的交接' });
    expect(criticPreviousContext(await assemble(3), summary)).toBe(summary);
    await extract(2, '不应进入节选。' + '雪'.repeat(600) + evidence, []);
    const assembled = await assemble(3);
    const previous = criticPreviousContext(assembled, summary);
    expect(previous).toContain(summary);
    expect(previous).toContain(evidence);
    expect(previous).not.toContain('不应进入节选');
    expect(criticPreviousContext(assembled, previous)).toBe(previous);
  });

  it('persists cognition-only and trait-only changes, ignores identical updates, and clears stale prohibitions on disclosure', () => {
    const delta = { characterId: su, asymmetricBeliefs: [{ topic, beliefState: 'unaware' as const, note: '消息尚未送达' }] };
    expect(state.applyChapterCharacterDeltas(repo, 1, 'eval-ch-1', [delta]).updatedSnapshots).toHaveLength(1);
    expect(state.applyChapterCharacterDeltas(repo, 2, 'eval-ch-2', [delta]).updatedSnapshots).toEqual([]);
    const change = state.applyChapterCharacterDeltas(repo, 2, 'eval-ch-2', [{ characterId: su, permanentTraitsAdd: ['断指'] }]);
    expect(change.diffs[0]?.traitsAdded).toEqual(['断指']);
    expect(state.getCharacterStateBeforeChapter(repo, su, 3)?.asymmetricBeliefs).toEqual(delta.asymmetricBeliefs);
    state.applyChapterCharacterDeltas(repo, 3, 'eval-ch-3', [{ characterId: su, newlyLearnedSecrets: [topic] }]);
    expect(state.getCharacterStateBeforeChapter(repo, su, 3)?.knownSecrets).toEqual([]);
    expect(state.getCharacterStateBeforeChapter(repo, su, 4)).toMatchObject({
      knownSecrets: [topic], asymmetricBeliefs: [{ topic, beliefState: 'knows' }], permanentTraits: ['断指']
    });
  });

  it('merges multiple deltas per actor and keeps a false belief separate from facts', async () => {
    await extract(1, '苏砚误信守将已死，右手露出一道旧疤。', [
      { character_id: su, asymmetric_beliefs: [{ topic, belief_state: 'false_belief', note: '假军报' }] },
      { character_id: su, newly_learned_secrets: [topic], permanent_traits_add: ['右手旧疤'] }
    ]);
    const snap = state.getCharacterStateBeforeChapter(repo, su, 2)!;
    expect(snap).toMatchObject({ knownSecrets: [], permanentTraits: ['右手旧疤'], asymmetricBeliefs: [{ beliefState: 'false_belief' }] });
    const { promptVariables: v } = await assemble(2);
    expect(v.anti_info_leak_directive).toContain('误信约束');
    expect(reviewContinuity(v.continuity_frame, '苏砚知道守将已死。')).toEqual([]);
    await extract(2, '苏砚拿到真军报。', []);
    expect(prompts.at(-1)).toContain('false_belief「守将已死」假军报');
  });

  it('rechecks the current draft without treating a local suspicion as a blocking model issue', async () => {
    state.applyChapterCharacterDeltas(repo, 1, 'eval-ch-1', [{ characterId: su,
      asymmetricBeliefs: [{ topic, beliefState: 'unaware', note: '未到场' }] }]);
    const { promptVariables: v, manifest } = await assemble(2);
    expect(manifest.items).toContainEqual(expect.objectContaining({ id: 'p0:continuity:2', tier: 'P0' }));
    const facts = buildReviewFacts(v);
    const gate = new CriticGate(stub([]));
    const check = (draftProse: string) => gate.evaluate({ book, chapter: repo.getChapterByIndex(2)!, draftProse,
      beats: [], prevChapterTailSummary: '', worldAndLoreFacts: facts.worldRulesAndLore,
      characterSnapshotsFacts: facts.characterSnapshots, continuity: v.continuity_frame });
    const first = await check('苏砚知道守将已死。');
    expect(first.report).toMatchObject({ passed: true, criticalCount: 0, issues: [],
      continuitySignals: [{ actor: '苏砚', kind: 'knowledge_gap', sourceChapter: 1 }] });
    expect(prompts[0]).toContain('苏砚此前不知');
    const second = await check('苏砚试探着问：“守将已死？”');
    expect(second.report.continuitySignals).toBeUndefined();
    expect(prompts[1]).not.toContain('苏砚此前不知');
    expect(prompts).toHaveLength(2);
  });

  it('replays ownership before K, tolerates actor ordering, and preserves later history on re-extraction', async () => {
    repo.upsertUniqueItem(item);
    state.applyChapterCharacterDeltas(repo, 1, 'eval-ch-1', [{ characterId: lin, inventoryAdd: [item.name] }]);
    const sender = { character_id: lin, unique_item_transfers: [transfer] };
    await extract(2, give, [recipient, sender]);
    expect(repo.listUniqueItems()[0]?.currentHolderId).toBe(su);
    const returned = '苏砚把油纸信封还给林渊。';
    await extract(4, returned, [{ character_id: su, location: '未来密室', unique_item_transfers: [
      { ...transfer, to_character_id: lin, evidence_quote: returned, description: '已拆封' }
    ] }]);
    await extract(2, give, [sender]);
    const current = repo.listUniqueItems()[0]!;
    expect(current).toMatchObject({ lastChapterIndex: 4, currentHolderId: lin, location: '未来密室' });
    expect(JSON.parse(current.holderHistoryJson).map((r: {chapterIndex: number}) => r.chapterIndex)).toEqual([0, 2, 4]);
    expect(itemsBeforeChapter([current], 2)[0]).toMatchObject({ currentHolderId: lin, location: '驿站' });
    const assembled = await assemble(4);
    expect(assembled.promptVariables.anti_info_leak_directive).toContain('仅由【苏砚】持有');
    expect(assembled.promptVariables.p1_character_cards_and_snapshots).not.toContain('油纸信封');
    expect(state.getCharacterStateBeforeChapter(repo, lin, 4)?.inventory).toEqual([item.name]);
    expect(assembled.promptVariables.anti_info_leak_directive).not.toContain('未来密室');
    expect(prompts.at(-1)).toContain('持有人ID=char-lin');
    expect(prompts.at(-1)).not.toContain('未来密室');
    expect((await assemble(5)).promptVariables.anti_info_leak_directive).toContain('未来密室');
  });

  it('reverts a removed machine-attributed handoff to the original manual baseline', async () => {
    repo.upsertUniqueItem(item);
    await extract(2, give, [{ character_id: lin, unique_item_transfers: [transfer] }]);
    expect(repo.listUniqueItems()[0]?.currentHolderId).toBe(su);
    await extract(2, '林渊没有把油纸信封递给苏砚。', []);
    expect(repo.listUniqueItems()[0]).toMatchObject({ currentHolderId: lin, lastChapterIndex: 0, location: '驿站' });
  });

  it('does not turn mere sight, tentative actions or a wrong recipient into ownership', async () => {
    repo.upsertUniqueItem(item);
    const lines = ['苏砚看见油纸信封。', '林渊打算把油纸信封递给苏砚。', '林渊把油纸信封递给守军。'];
    const result = await extract(2, lines.join(''), [{ character_id: lin,
      unique_item_transfers: lines.map((evidence_quote) => ({ ...transfer, evidence_quote })) }]);
    expect(result.skippedReferences).toHaveLength(3);
    expect(repo.listUniqueItems()[0]).toMatchObject(item);
  });

  it('rejects invalid recipients, fabricated evidence, non-owners, and malformed histories without fabricating a new holder', async () => {
    repo.upsertUniqueItem(item);
    const invalid = await extract(1, give, [
      { character_id: lin, unique_item_transfers: [{ ...transfer, to_character_id: 'no-such-actor' },
        { ...transfer, evidence_quote: '伪造的油纸信封引文' }] },
      { character_id: su, unique_item_transfers: [{ ...transfer, action: 'lose' }] }
    ]);
    expect(invalid.skippedReferences).toHaveLength(3);
    expect(repo.listUniqueItems()[0]).toMatchObject(item);
    repo.upsertUniqueItem({ ...item, holderHistoryJson: '{' });
    const malformed = await extract(2, give, [{ character_id: lin, unique_item_transfers: [transfer] }]);
    expect(malformed.skippedReferences[0]).toContain('保留原账本');
    expect(repo.listUniqueItems()[0]?.holderHistoryJson).toBe('{');
  });

  it('rolls back both custody and cognition when finalization fails', async () => {
    repo.upsertUniqueItem(item);
    await expect(extract(2, give, [{ character_id: lin, unique_item_transfers: [transfer],
      asymmetric_beliefs: [{ topic, belief_state: 'knows' }] }], () => { throw Error('rollback'); })).rejects.toThrow('rollback');
    expect(repo.listUniqueItems()[0]).toMatchObject(item);
    expect(repo.listCharacterSnapshots(lin)).toEqual([]);
  });
});
