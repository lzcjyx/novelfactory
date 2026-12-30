import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import {
  BOOK_MIGRATIONS,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { HybridRetriever } from '@main/infra/retrieval/hybridRetriever';
import { EVAL_FORESHADOWING_SEEDS, getEvalChapters } from '../eval/fixture';
import {
  buildFallbackSummary,
  buildRecallDiagnostics,
  loadEvalCheckpoint,
  replayCompletedChapterIntoDb,
  saveEvalCheckpointAtomic,
  seedEvalBookDatabase,
  validateCheckpointCompatibility,
  type EvalCheckpointPayload
} from '../eval/evalHarnessHelpers';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('V8 P1+ Eval closed-loop helpers: checkpointing, evidence, and ContextAssembler replay', () => {
  it('saves/loads checkpoints atomically and enforces mode/model/chapter compatibility', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-eval-ckpt-'));
    tempDirs.push(dir);
    const ckptPath = join(dir, 'ckpt.json');

    expect(loadEvalCheckpoint(ckptPath)).toBeNull();

    const payload: EvalCheckpointPayload = {
      version: 1,
      label: 'test-10ch',
      mode: 'real',
      model: 'openai_compatible:gemini-4-hydrogen-high',
      totalChapters: 10,
      budgetLimitUsd: 5,
      updatedAt: '2026-12-29T15:10:00.000Z',
      completedChapters: []
    };
    saveEvalCheckpointAtomic(ckptPath, payload);

    const loaded = loadEvalCheckpoint(ckptPath);
    expect(loaded).toEqual(payload);
    expect(() =>
      validateCheckpointCompatibility(loaded!, {
        mode: 'real',
        model: 'openai_compatible:gemini-4-hydrogen-high',
        totalChapters: 10
      })
    ).not.toThrow();
    expect(() =>
      validateCheckpointCompatibility(loaded!, {
        mode: 'real',
        model: 'deepseek:deepseek-flash',
        totalChapters: 10
      })
    ).toThrow(/model mismatch/i);
    expect(() =>
      validateCheckpointCompatibility(loaded!, {
        mode: 'mock',
        model: 'openai_compatible:gemini-4-hydrogen-high',
        totalChapters: 10
      })
    ).toThrow(/mode mismatch/i);
    expect(() =>
      validateCheckpointCompatibility(loaded!, {
        mode: 'real',
        model: 'openai_compatible:gemini-4-hydrogen-high',
        totalChapters: 3
      })
    ).toThrow(/chapter count mismatch/i);
  });

  it('replays chapters into SQLite so ContextAssembler injects rolling summaries, snapshots, and RAG evidence', async () => {
    const chapters = getEvalChapters(8);
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const { book } = seedEvalBookDatabase(repo, chapters, 5);
      const retriever = new HybridRetriever(repo);

      for (const ch of chapters.slice(0, 7)) {
        await replayCompletedChapterIntoDb(repo, retriever, {
          sample: {
            chapterIndex: ch.chapterIndex,
            title: ch.title,
            targetWords: 900,
            prose: ch.mockDraft,
            criticScore: 86,
            criticPassed: true,
            oocIssueCount: 0,
            betaReport: null,
            promptTokens: 1000,
            cachedTokens: 0,
            costUsd: 0.01,
            durationMs: 100
          },
          summaryShort: buildFallbackSummary(ch.title, ch.mockDraft),
          oocIssues: [],
          ragRetrievedChapters: [],
          triggeredLoreTitles: [],
          stickyActiveTitles: [],
          suppressedLoreIds: [],
          loreActivationState: {},
          snapshotsAfterChapter:
            ch.chapterIndex === 1
              ? [
                  {
                    id: 'snap-lin-1',
                    characterId: 'char-lin',
                    effectiveChapterIndex: 1,
                    location: '黑水驿',
                    powerRealm: '引火境',
                    physicalMentalStatus: '左掌微烫',
                    inventoryJson: '["断刃"]',
                    relationshipsJson: '[]',
                    knownSecretsJson: '["秤砣夹铅"]',
                    permanentTraitsJson: '[]',
                    asymmetricBeliefsJson: '[]',
                    isAlive: true,
                    sourceChapterId: 'eval-ch-1',
                    createdAt: 1000
                  }
                ]
              : [],
          stateExtractStatus: 'mock'
        });
      }

      const assembler = new ContextAssembler(repo, { retriever });
      const ch8Assembled = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 8,
        chapterTitle: chapters[7]!.title,
        chapterOutlineBrief: chapters[7]!.outlineBrief,
        prevChapterTailProse: chapters[6]!.mockDraft.slice(-200),
        featuredCharacterIds: ['char-lin', 'char-su']
      });
      expect(ch8Assembled.promptVariables.p2_rolling_summaries).toContain('黑水渡口');
      expect(ch8Assembled.promptVariables.p2_rolling_summaries).toContain('冰裂寒潭');
      expect(ch8Assembled.promptVariables.p1_character_cards_and_snapshots).toContain('秤砣夹铅');
      expect(ch8Assembled.promptVariables.p1_open_foreshadowing).toContain('老铜秤与暗红印泥');

      // Chapter 2 hints at a chipped object, but only chapter 3 identifies the badge.
      const diag = await buildRecallDiagnostics({
        retriever,
        plantedProseByChapter: new Map(chapters.slice(0, 7).map((ch) => [ch.chapterIndex, ch.mockDraft])),
        queryChapterIndex: 8,
        seeds: EVAL_FORESHADOWING_SEEDS
      });
      const scaleDiag = diag.find((d) => d.seedId === 'fs-copper-scale')!;
      expect(scaleDiag.seedTermsInCh1).toContain('秤砣');
      expect(scaleDiag.hit).toBe(true);
      expect(scaleDiag.ch1HitRank).not.toBeNull();

      const badgeDiag = diag.find((d) => d.seedId === 'fs-badge-half')!;
      expect(badgeDiag.seedTermsInCh1).toEqual([]);
      expect(badgeDiag.plantedChapterIndex).toBe(3);
      expect(badgeDiag.seedTermsInPlanted).toContain('副牌');
      expect(badgeDiag.hit).toBe(true);
      expect(badgeDiag.ch1HitRank).toBeNull();
    } finally {
      db.close();
    }
  });
});
