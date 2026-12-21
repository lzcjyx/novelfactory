import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CharacterStateService,
  RollbackService,
  diffCharacterSnapshots
} from '@main/domain/state';
import { analyzeStyle } from '@main/domain/style';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import {
  HybridRetriever,
  buildFtsOrQuery,
  bytesToFloat32Array,
  chunkTextForMemory,
  computeRrfScores,
  cosineSimilarity,
  extractQueryKeywords,
  float32ArrayToBytes,
  segmentChineseForFts
} from '@main/infra/retrieval';

describe('Retrieval Primitives, Character State Deltas & Edge Cases', () => {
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

  function createRepo(): BookRepository {
    const dir = mkdtempSync(join(tmpdir(), 'nf-state-unit-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    return new BookRepository(db);
  }

  it('segments mixed Chinese/English text cleanly, preserves proper-noun bigrams, and chunks long prose with overlap', () => {
    expect(segmentChineseForFts('')).toBe('');
    expect(segmentChineseForFts('，。！？……')).toBe('');

    const segmented = segmentChineseForFts(
      '林渊在矿洞里拾起黑铁残剑，测试Gemini接口与v2协议。'
    );
    expect(segmented).toContain('林渊');
    expect(segmented).toContain('黑铁');
    expect(segmented).toContain('残剑');
    expect(segmented).toContain('gemini');
    expect(segmented.split(' ')).not.toContain('在');

    const keywords = extractQueryKeywords('“林渊”的:黑铁残剑(v2)*?');
    const ftsOr = buildFtsOrQuery(keywords);
    expect(ftsOr).toContain('OR');
    expect(ftsOr).not.toContain('"');
    expect(ftsOr).not.toContain('*');

    expect(chunkTextForMemory('')).toEqual([]);
    const repeatedPara = '林渊沿着石阶缓步下行。'.repeat(6);
    const longDoc = [repeatedPara, repeatedPara, '结尾段落。', 'A'.repeat(240)].join('\n');
    const chunks = chunkTextForMemory(longDoc, {
      maxChunkChars: 120,
      overlapChars: 25
    });
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.some((c) => c.includes('结尾段落'))).toBe(true);
  });

  it('handles unaligned Float32Array buffers, edge cosine similarities, and RRF fusion accurately', () => {
    const vecA = new Float32Array([1, 2, 3]);
    const packed = float32ArrayToBytes(vecA);

    // Create intentionally unaligned byteOffset = 1
    const unalignedBacking = new Uint8Array(packed.byteLength + 1);
    unalignedBacking.set(packed, 1);
    const unalignedSlice = unalignedBacking.subarray(1);
    expect(unalignedSlice.byteOffset % 4).toBe(1);

    const restored = bytesToFloat32Array(unalignedSlice);
    expect(Array.from(restored)).toEqual([1, 2, 3]);

    expect(() => bytesToFloat32Array(new Uint8Array([1, 2, 3]))).toThrow();
    expect(cosineSimilarity(new Float32Array([0, 0]), new Float32Array([1, 0]))).toBe(0);
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))).toBe(0);
    expect(
      cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))
    ).toBeCloseTo(0, 6);

    const rrf = computeRrfScores(
      [
        { items: ['doc-a', 'doc-b'], weight: 1 },
        { items: ['doc-b', 'doc-c'], weight: 1 }
      ],
      60
    );
    expect(rrf.get('doc-b')!).toBeGreaterThan(rrf.get('doc-a')!);
    expect(rrf.get('doc-a')!).toBeGreaterThan(rrf.get('doc-c')!);
  });

  it('merges incremental character deltas, clamps relationships, skips no-op writes, and preserves ch 0 on K=1 rollback', () => {
    const repo = createRepo();
    const stateService = new CharacterStateService();
    const rollbackService = new RollbackService(stateService);

    repo.createBook({
      id: 'b1',
      title: '测试',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100_000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    repo.createVolume({
      id: 'v1',
      bookId: 'b1',
      volumeIndex: 1,
      title: '卷一',
      arcGoal: '目标',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    repo.createChapter({
      id: 'ch1',
      volumeId: 'v1',
      chapterIndex: 1,
      title: '第一章',
      outlineBrief: '起笔',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '摘要',
      wordCount: 0
    });

    repo.upsertCharacter({
      id: 'c1',
      name: '主角',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacter({
      id: 'c2',
      name: '宿敌',
      aliasesJson: '[]',
      roleTier: 'antagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });

    repo.upsertCharacterSnapshot({
      id: 's0',
      characterId: 'c1',
      effectiveChapterIndex: 0,
      location: '青石镇',
      powerRealm: '凡人',
      physicalMentalStatus: '健康',
      inventoryJson: '["木剑","干粮"]',
      relationshipsJson: '[{"targetId":"c2","attitudeScore":-40,"label":"敌意","note":"旧怨"}]',
      knownSecretsJson: '["秘密A"]',
      isAlive: true,
      sourceChapterId: null
    });

    // No-op delta skips writing redundant snapshot
    const noopResult = stateService.applyChapterCharacterDeltas(repo, 1, 'ch1', [
      {
        characterId: 'c1',
        location: null,
        powerRealm: null,
        physicalMentalStatus: null
      }
    ]);
    expect(noopResult.updatedSnapshots).toHaveLength(0);
    expect(noopResult.diffs[0]?.hasChanges).toBe(false);

    // Meaningful delta updates inventory, relationships (clamped to [-100, 100]), secrets
    const ch1Update = stateService.applyChapterCharacterDeltas(repo, 1, 'ch1', [
      {
        characterId: 'c1',
        location: '断魂崖',
        inventoryRemove: ['干粮'],
        inventoryAdd: ['青铜令', '木剑'], // duplicate 木剑 should dedupe
        relationshipChanges: [
          {
            targetCharacterId: 'c2',
            attitudeDelta: -90, // -40 - 90 => clamped to -100
            newLabel: '死敌',
            reason: '偷袭'
          }
        ],
        newlyLearnedSecrets: ['秘密A', '秘密B']
      }
    ]);

    expect(ch1Update.updatedSnapshots).toHaveLength(1);
    const snap1 = ch1Update.updatedSnapshots[0]!;
    expect(snap1.location).toBe('断魂崖');
    expect(snap1.powerRealm).toBe('凡人');
    expect(snap1.inventory).toEqual(['木剑', '青铜令']);
    expect(snap1.relationships[0]?.attitudeScore).toBe(-100);
    expect(snap1.knownSecrets).toEqual(['秘密A', '秘密B']);

    const snap0 = stateService.getCharacterStateBeforeChapter(repo, 'c1', 1)!;
    const diff = diffCharacterSnapshots(snap0, snap1);
    expect(diff.locationChanged).toEqual({ from: '青石镇', to: '断魂崖' });
    expect(diff.inventoryAdded).toEqual(['青铜令']);
    expect(diff.inventoryRemoved).toEqual(['干粮']);
    expect(diff.secretsAdded).toEqual(['秘密B']);

    // Invalid rollback chapter indexes throw
    expect(() => rollbackService.rollbackToChapter(repo, 0)).toThrow();
    expect(() => rollbackService.rollbackToChapter(repo, -2)).toThrow();
    expect(() => rollbackService.rollbackToChapter(repo, 1.5)).toThrow();

    // Rollback to K=1 wipes chapter 1 snapshot but preserves initial chapter 0 baseline
    const rb = rollbackService.rollbackToChapter(repo, 1);
    expect(rb.report.deletedSnapshots).toBe(1);
    expect(rb.restoredWorldState.asOfChapterIndex).toBe(0);
    expect(rb.restoredWorldState.characterStates.get('c1')?.location).toBe('青石镇');
  });

  it('handles empty prose and non-false-positive Chinese compounds in StyleGuard', () => {
    const emptyReport = analyzeStyle({
      prose: '',
      povMode: 'third_limited'
    });
    expect(emptyReport.wordCount).toBe(0);
    expect(emptyReport.passed).toBe(true);

    const compoundProse =
      '林渊忘我地演练剑招，对敌我双方的战力差距已有定计，他自我克制，绝不唯我独尊。';
    const compoundReport = analyzeStyle({
      prose: compoundProse,
      povMode: 'third_limited',
      povCharacterName: '林渊'
    });
    expect(compoundReport.povIssues).toEqual([]);
    expect(compoundReport.passed).toBe(true);
  });

  it('purges stale chunks on re-index, filters FTS before LIMIT, suppresses unrelated Mode B proximity filler, and handles punctuation FTS queries', async () => {
    const repo = createRepo();
    const retriever = new HybridRetriever(repo);

    // 1. Re-indexing shorter text purges deleted tail chunks from SQLite + FTS5
    await retriever.indexTextChunks({
      sourceType: 'chapter_prose',
      sourceId: 'ch-1',
      chapterIndex: 1,
      text: `${'第一段普通内容。\n'.repeat(20)}结尾出现了独一无二的九阳神功秘籍。`,
      maxChunkChars: 100,
      overlapChars: 10
    });
    const beforeRewrite = await retriever.retrieve({
      queryText: '九阳神功',
      currentChapterIndex: 2
    });
    expect(beforeRewrite.hits.length).toBeGreaterThan(0);

    await retriever.indexTextChunks({
      sourceType: 'chapter_prose',
      sourceId: 'ch-1',
      chapterIndex: 1,
      text: '重写后的简短第一章，完全没有那本秘籍。',
      maxChunkChars: 100,
      overlapChars: 10
    });
    const afterRewrite = await retriever.retrieve({
      queryText: '九阳神功',
      currentChapterIndex: 2
    });
    expect(afterRewrite.hits).toEqual([]);

    // 2. FTS5 pre-LIMIT filtering ensures excluded future chapters cannot starve ch 1
    await retriever.indexTextChunks({
      sourceType: 'chapter_prose',
      sourceId: 'ch-1',
      chapterIndex: 1,
      text: '第1章林渊在矿洞里发现了一枚微弱的青铜古印。'
    });
    for (let ch = 10; ch <= 60; ch += 1) {
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: `ch-${ch}`,
        chapterIndex: ch,
        text: `第${ch}章青铜古印青铜古印青铜古印连续爆发。`
      });
    }
    const filteredFts = await retriever.retrieve({
      queryText: '青铜古印',
      currentChapterIndex: 10,
      topK: 5
    });
    expect(filteredFts.hits.some((h) => h.chunk.chapterIndex === 1)).toBe(true);

    // 3. Mode B must not return unrelated chapter 1 chunks solely from foreshadowing chapter proximity
    await retriever.indexTextChunks({
      sourceType: 'chapter_prose',
      sourceId: 'ch-2',
      chapterIndex: 2,
      text: '清晨大家上山采药晒干。'
    });
    await retriever.indexTextChunks({
      sourceType: 'chapter_prose',
      sourceId: 'ch-5',
      chapterIndex: 5,
      text: '星阵启动，光芒冲天。'
    });
    const modeB = await retriever.retrieve({
      queryText: '星阵启动',
      currentChapterIndex: 9,
      foreshadowingHints: [
        {
          id: 'fs-unrelated',
          title: '古玉秘密',
          plantedChapterIndex: 2,
          lastReferencedChapter: 2
        }
      ],
      topK: 5
    });
    expect(modeB.hits.map((h) => h.chunk.chapterIndex)).toEqual([5]);

    // 4. Pure punctuation & malformed FTS queries never throw
    for (const q of ['-', '+', '.', '/', '\\', '@#$', 'NOT AND OR', '""', '()', '*^']) {
      expect(() => repo.searchMemoryChunksFts(q, 5)).not.toThrow();
    }
    expect(buildFtsOrQuery(['AND', '---', '林渊', 'OR'])).toBe('林渊');
  });

  it('chunks long lore and chapter_summary safely, batches embeddings at <=32, and rejects mismatched embeddingModel even with identical dims', async () => {
    const repo = createRepo();
    const batchSizes: number[] = [];
    const retriever = new HybridRetriever(repo, {
      embeddingClient: {
        model: 'BAAI/bge-m3',
        async embed(texts) {
          batchSizes.push(texts.length);
          return texts.map(() => new Float32Array([1, 0, 0, 0]));
        }
      }
    });

    const hugeLore = `${'玄霄宗北境古阵记录，禁止无代价逆转生死。'.repeat(12)}\n`.repeat(45);
    const loreChunks = await retriever.indexTextChunks({
      sourceType: 'lore',
      sourceId: 'lore-long',
      chapterIndex: 0,
      text: hugeLore,
      maxChunkChars: 300,
      overlapChars: 40
    });
    expect(loreChunks.length).toBeGreaterThan(32);
    expect(loreChunks.every((c) => c.embeddingBlob !== null && c.embeddingModel === 'BAAI/bge-m3')).toBe(true);
    expect(batchSizes.every((size) => size <= 32)).toBe(true);

    const summaryChunks = await retriever.indexTextChunks({
      sourceType: 'chapter_summary',
      sourceId: 'ch-1',
      chapterIndex: 1,
      text: '主角在北境矿洞发现残剑。'.repeat(100),
      maxChunkChars: 300,
      overlapChars: 40
    });
    expect(summaryChunks.length).toBeGreaterThan(2);
    expect(summaryChunks.every((c) => c.embeddingBlob !== null)).toBe(true);

    // Inject a same-dim (4d) chunk from a DIFFERENT embedding model; Mode A must NOT score it via vector cosine
    repo.upsertMemoryChunk({
      id: 'lore:foreign:0',
      sourceType: 'lore',
      sourceId: 'lore-foreign',
      chapterIndex: 1,
      chunkText: '无关外国模型条目',
      segmentedTokens: '无关 外国 模型',
      embeddingModel: 'other-provider-4d',
      embeddingDim: 4,
      embeddingBlob: float32ArrayToBytes(new Float32Array([1, 0, 0, 0]))
    });

    const res = await retriever.retrieve({
      queryText: '玄霄宗古阵',
      currentChapterIndex: 5,
      topK: 10
    });
    expect(res.mode).toBe('hybrid');
    expect(res.hits.some((h) => h.chunk.id === 'lore:foreign:0')).toBe(false);
    expect(res.hits.some((h) => h.chunk.sourceId === 'lore-long')).toBe(true);

    // When ALL embedded chunks come from a different model (same dim), degrade to Mode B with a re-index notice
    const switchedRetriever = new HybridRetriever(repo, {
      embeddingClient: {
        model: 'brand-new-model-4d',
        async embed(texts) {
          return texts.map(() => new Float32Array([1, 0, 0, 0]));
        }
      }
    });
    const switchedRes = await switchedRetriever.retrieve({
      queryText: '玄霄宗古阵',
      currentChapterIndex: 5,
      topK: 5
    });
    expect(switchedRes.mode).toBe('fts_fallback');
    expect(switchedRes.notice).toContain('brand-new-model-4d');
    expect(switchedRes.hits.some((h) => h.chunk.id === 'lore:foreign:0')).toBe(false);
    expect(switchedRes.hits.some((h) => h.chunk.sourceId === 'lore-long')).toBe(true);
  });
});
