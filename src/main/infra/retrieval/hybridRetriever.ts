import type {
  BookRepositoryPort,
  EmbeddingClientPort,
  MemoryChunkBuilderPort,
  MemoryChunkPrepareInput,
  MemoryRetrievalHit,
  MemoryRetrievalQuery,
  MemoryRetrievalResult,
  MemoryRetrieverPort
} from '@main/domain/ports';
import { isAbortError } from '@main/infra/ai/errors';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type {
  MemoryChunkRecord,
  ModelBinding
} from '@shared/types/domain';
import {
  buildFtsOrQuery,
  chunkTextForMemory,
  extractQueryKeywords,
  segmentChineseForFts
} from './chineseTokenizer';
import {
  bytesToFloat32Array,
  computeRrfScores,
  cosineSimilarity,
  float32ArrayToBytes
} from './vectorMath';

export const FTS_FALLBACK_NOTICE =
  '当前启用本地语义增强检索（FTS5 + 实体别名共振）';

export function createModelRouterEmbeddingClient(
  router: ModelRouter,
  binding: ModelBinding
): EmbeddingClientPort {
  return {
    model: binding.model,
    async embed(texts, taskType, abortSignal) {
      const response = await router.embedContent(binding, {
        texts,
        taskType,
        abortSignal
      });
      return response.vectors;
    }
  };
}

export type IndexMemoryInput = MemoryChunkPrepareInput;

const MAX_EMBEDDING_BATCH_SIZE = 32;
const MAX_EMBEDDING_QUERY_CHARS = 4_000;

export class HybridRetriever implements MemoryRetrieverPort, MemoryChunkBuilderPort {
  private embeddingClient: EmbeddingClientPort | null;

  constructor(
    private readonly repo: BookRepositoryPort,
    options: { embeddingClient?: EmbeddingClientPort | null } = {}
  ) {
    this.embeddingClient = options.embeddingClient ?? null;
  }

  setEmbeddingClient(client: EmbeddingClientPort | null): void {
    this.embeddingClient = client;
  }

  async prepareTextChunks(input: MemoryChunkPrepareInput): Promise<MemoryChunkRecord[]> {
    const pieces = chunkTextForMemory(input.text, {
      maxChunkChars: input.maxChunkChars,
      overlapChars: input.overlapChars
    });

    if (pieces.length === 0) {
      return [];
    }

    let vectors: Float32Array[] | null = null;
    if (this.embeddingClient) {
      try {
        const collected: Float32Array[] = [];
        for (let offset = 0; offset < pieces.length; offset += MAX_EMBEDDING_BATCH_SIZE) {
          if (input.abortSignal?.aborted) {
            const abortErr = new Error('Embedding batch aborted.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const batch = pieces.slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE);
          const embedded = await this.embeddingClient.embed(
            batch,
            'RETRIEVAL_DOCUMENT',
            input.abortSignal
          );
          if (embedded.length !== batch.length) {
            collected.length = 0;
            break;
          }
          collected.push(...embedded);
        }
        if (collected.length === pieces.length) {
          vectors = collected;
        }
      } catch (err) {
        if (isAbortError(err, input.abortSignal)) {
          throw err;
        }
        if (!(input.bestEffortEmbedding ?? true)) {
          throw err;
        }
      }
    }

    const records: MemoryChunkRecord[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      const vec = vectors?.[i];
      const segmented = segmentChineseForFts(piece, {
        extraTerms: input.extraTerms,
        includeBigrams: true
      });
      records.push({
        id: `${input.sourceType}:${input.sourceId}:${i}`,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        chapterIndex: input.chapterIndex,
        chunkText: piece,
        segmentedTokens: segmented || piece,
        embeddingModel: vec && this.embeddingClient ? this.embeddingClient.model : null,
        embeddingDim: vec ? vec.length : null,
        embeddingBlob: vec ? float32ArrayToBytes(vec) : null
      });
    }
    return records;
  }

  async indexTextChunks(input: IndexMemoryInput): Promise<MemoryChunkRecord[]> {
    const prepared = await this.prepareTextChunks(input);
    return this.repo.transaction(() => {
      this.repo.deleteMemoryChunksBySource(input.sourceType, input.sourceId);
      return prepared.map((record) => this.repo.upsertMemoryChunk(record));
    });
  }

  async retrieve(query: MemoryRetrievalQuery): Promise<MemoryRetrievalResult> {
    const topK = Math.max(1, query.topK ?? 8);
    if (query.currentChapterIndex <= 0) {
      return {
        mode: this.embeddingClient ? 'hybrid' : 'fts_fallback',
        ...(this.embeddingClient ? {} : { notice: FTS_FALLBACK_NOTICE }),
        hits: []
      };
    }

    const excludeChapters = new Set(query.excludeChapterIndices ?? []);
    const excludeLoreIds = new Set(query.excludeLoreIds ?? []);

    const eligibleChunks = this.repo
      .listMemoryChunks({ maxChapterIndex: query.currentChapterIndex - 1 })
      .filter((chunk) => {
        if (excludeChapters.has(chunk.chapterIndex)) {
          return false;
        }
        if (chunk.sourceType === 'lore' && excludeLoreIds.has(chunk.sourceId)) {
          return false;
        }
        return true;
      });

    if (eligibleChunks.length === 0) {
      return {
        mode: this.embeddingClient ? 'hybrid' : 'fts_fallback',
        ...(this.embeddingClient ? {} : { notice: FTS_FALLBACK_NOTICE }),
        hits: []
      };
    }

    const eligibleMap = new Map(eligibleChunks.map((chunk) => [chunk.id, chunk]));

    const entityTerms = this.dedupeNormalizedTerms(query.entityTerms ?? []);
    const queryWithEntities = [query.queryText, ...entityTerms].filter(Boolean).join(' ');
    const queryKeywords = extractQueryKeywords(queryWithEntities, {
      extraTerms: entityTerms,
      maxTerms: 28
    });
    const ftsQuery = buildFtsOrQuery(queryKeywords);
    const rawFtsHits = ftsQuery
      ? this.repo.searchMemoryChunksFts(ftsQuery, Math.max(40, topK * 6), {
          maxChapterIndex: query.currentChapterIndex - 1,
          excludeChapterIndices: query.excludeChapterIndices,
          excludeLoreIds: query.excludeLoreIds
        })
      : [];

    const filteredFtsHits = rawFtsHits
      .filter((hit) => eligibleMap.has(hit.chunkId))
      .slice(0, 20);

    if (this.embeddingClient && query.queryText.trim()) {
      try {
        let queryForEmbedding = query.queryText;
        if (queryForEmbedding.length > MAX_EMBEDDING_QUERY_CHARS) {
          let cut = MAX_EMBEDDING_QUERY_CHARS;
          const prev = queryForEmbedding.charCodeAt(cut - 1);
          if (prev >= 0xd800 && prev <= 0xdbff) {
            cut -= 1;
          }
          queryForEmbedding = queryForEmbedding.slice(0, cut);
        }
        const vectors = await this.embeddingClient.embed(
          [queryForEmbedding],
          'RETRIEVAL_QUERY',
          query.abortSignal
        );
        const queryVector = vectors[0];
        if (queryVector && queryVector.length > 0) {
          return this.runModeAHybrid({
            eligibleChunks,
            eligibleMap,
            filteredFtsHits,
            queryVector,
            queryModel: this.embeddingClient.model,
            entityTerms,
            foreshadowingHints: query.foreshadowingHints ?? [],
            topK
          });
        }
      } catch (err) {
        if (isAbortError(err, query.abortSignal)) {
          throw err;
        }
        // Gracefully degrade to Mode B without blocking creation or batch runs.
      }
    }

    return this.runModeBFallback({
      eligibleChunks,
      eligibleMap,
      filteredFtsHits,
      entityTerms,
      foreshadowingHints: query.foreshadowingHints ?? [],
      topK
    });
  }

  private runModeAHybrid(params: {
    eligibleChunks: MemoryChunkRecord[];
    eligibleMap: Map<string, MemoryChunkRecord>;
    filteredFtsHits: Array<{ chunkId: string; rank: number }>;
    queryVector: Float32Array;
    queryModel: string;
    entityTerms: string[];
    foreshadowingHints: NonNullable<MemoryRetrievalQuery['foreshadowingHints']>;
    topK: number;
  }): MemoryRetrievalResult {
    const vectorScored: Array<{ chunkId: string; similarity: number }> = [];
    const normalizedQueryModel = params.queryModel.trim();
    let embeddedChunkCount = 0;
    let compatibleChunkCount = 0;

    for (const chunk of params.eligibleChunks) {
      if (!chunk.embeddingBlob || !chunk.embeddingDim) {
        continue;
      }
      embeddedChunkCount += 1;
      if ((chunk.embeddingModel ?? '').trim() !== normalizedQueryModel) {
        continue;
      }
      if (chunk.embeddingDim !== params.queryVector.length) {
        continue;
      }
      compatibleChunkCount += 1;
      const chunkVector = bytesToFloat32Array(chunk.embeddingBlob);
      const similarity = cosineSimilarity(params.queryVector, chunkVector);
      if (similarity > 0) {
        vectorScored.push({ chunkId: chunk.id, similarity });
      }
    }

    if (embeddedChunkCount > 0 && compatibleChunkCount === 0) {
      const fallback = this.runModeBFallback({
        eligibleChunks: params.eligibleChunks,
        eligibleMap: params.eligibleMap,
        filteredFtsHits: params.filteredFtsHits,
        entityTerms: params.entityTerms,
        foreshadowingHints: params.foreshadowingHints,
        topK: params.topK
      });
      return {
        ...fallback,
        notice: `检测到历史记忆向量与当前 Embedding 模型 "${normalizedQueryModel}" 不匹配，本次已安全降级为 Mode B（FTS5 检索），请重建向量索引以恢复混合向量检索。`
      };
    }

    vectorScored.sort((a, b) => b.similarity - a.similarity);
    const topVector = vectorScored.slice(0, 20);

    const ftsIds = params.filteredFtsHits.map((item) => item.chunkId);
    const vectorIds = topVector.map((item) => item.chunkId);
    const rrfScores = computeRrfScores([
      { items: ftsIds, weight: 1.0 },
      { items: vectorIds, weight: 1.2 }
    ]);

    const ftsRankMap = new Map(
      params.filteredFtsHits.map((item) => [item.chunkId, item.rank])
    );
    const simMap = new Map(topVector.map((item) => [item.chunkId, item.similarity]));

    const hits: MemoryRetrievalHit[] = [];
    for (const [chunkId, baseScore] of rrfScores.entries()) {
      const chunk = params.eligibleMap.get(chunkId);
      if (!chunk) {
        continue;
      }

      const entityMatches = this.findMatchingEntities(chunk.chunkText, params.entityTerms);
      const foreshadowMatch = this.computeForeshadowingAffinity(
        chunk,
        params.foreshadowingHints
      );

      const bonus = entityMatches.length * 0.001 + foreshadowMatch.score * 0.002;
      const reasons: string[] = [];
      const ftsRank = ftsRankMap.get(chunkId);
      const sim = simMap.get(chunkId);
      if (ftsRank !== undefined) {
        reasons.push(`fts_bm25(rank=${ftsRank.toFixed(2)})`);
      }
      if (sim !== undefined) {
        reasons.push(`vector_cosine(${sim.toFixed(3)})`);
      }
      if (entityMatches.length > 0) {
        reasons.push(`entity(${entityMatches.join(',')})`);
      }
      if (foreshadowMatch.label) {
        reasons.push(foreshadowMatch.label);
      }

      hits.push({
        chunk,
        score: baseScore + bonus,
        reasons,
        ...(ftsRank !== undefined ? { ftsRank } : {}),
        ...(sim !== undefined ? { cosineSimilarity: sim } : {})
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.chunk.chapterIndex - a.chunk.chapterIndex;
    });

    return {
      mode: 'hybrid',
      hits: hits.slice(0, params.topK)
    };
  }

  private runModeBFallback(params: {
    eligibleChunks: MemoryChunkRecord[];
    eligibleMap: Map<string, MemoryChunkRecord>;
    filteredFtsHits: Array<{ chunkId: string; rank: number }>;
    entityTerms: string[];
    foreshadowingHints: NonNullable<MemoryRetrievalQuery['foreshadowingHints']>;
    topK: number;
  }): MemoryRetrievalResult {
    const ftsPositionMap = new Map<string, { pos: number; rank: number }>();
    params.filteredFtsHits.forEach((item, idx) => {
      ftsPositionMap.set(item.chunkId, { pos: idx, rank: item.rank });
    });

    const entityDenominator = Math.min(3, Math.max(1, params.entityTerms.length));
    const hits: MemoryRetrievalHit[] = [];

    for (const chunk of params.eligibleChunks) {
      const ftsInfo = ftsPositionMap.get(chunk.id);
      const ftsScore = ftsInfo ? 1 / (1 + ftsInfo.pos * 0.25) : 0;

      const entityMatches = this.findMatchingEntities(chunk.chunkText, params.entityTerms);
      const entityScore =
        entityMatches.length > 0
          ? Math.min(1, entityMatches.length / entityDenominator)
          : 0;

      const foreshadowAffinity = this.computeForeshadowingAffinity(
        chunk,
        params.foreshadowingHints
      );

      if (ftsScore === 0 && entityScore === 0 && !foreshadowAffinity.hasContentMatch) {
        continue;
      }

      const totalScore =
        0.5 * ftsScore + 0.3 * entityScore + 0.2 * foreshadowAffinity.score;

      if (totalScore <= 0) {
        continue;
      }

      const reasons: string[] = [];
      if (ftsInfo) {
        reasons.push(`fts_bm25(rank=${ftsInfo.rank.toFixed(2)})`);
      }
      if (entityMatches.length > 0) {
        reasons.push(`entity_cooccurrence(${entityMatches.join(',')})`);
      }
      if (foreshadowAffinity.label) {
        reasons.push(foreshadowAffinity.label);
      }

      hits.push({
        chunk,
        score: Number(totalScore.toFixed(6)),
        reasons,
        ...(ftsInfo ? { ftsRank: ftsInfo.rank } : {})
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.chunk.chapterIndex - a.chunk.chapterIndex;
    });

    return {
      mode: 'fts_fallback',
      notice: FTS_FALLBACK_NOTICE,
      hits: hits.slice(0, params.topK)
    };
  }

  private dedupeNormalizedTerms(terms: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of terms) {
      const trimmed = raw.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  }

  private findMatchingEntities(chunkText: string, entityTerms: readonly string[]): string[] {
    if (entityTerms.length === 0) {
      return [];
    }
    const lowerText = chunkText.toLowerCase();
    const matched: string[] = [];
    for (const term of entityTerms) {
      if (lowerText.includes(term.toLowerCase())) {
        matched.push(term);
      }
    }
    return matched;
  }

  private computeForeshadowingAffinity(
    chunk: MemoryChunkRecord,
    hints: NonNullable<MemoryRetrievalQuery['foreshadowingHints']>
  ): { score: number; label?: string; hasContentMatch: boolean } {
    if (hints.length === 0) {
      return { score: 0, hasContentMatch: false };
    }

    const lowerText = chunk.chunkText.toLowerCase();
    let bestScore = 0;
    let bestLabel: string | undefined;
    let hasContentMatch = false;

    for (const hint of hints) {
      const titleMatch =
        hint.title.trim().length >= 2 &&
        lowerText.includes(hint.title.trim().toLowerCase());
      const relatedTermMatch = Boolean(
        hint.relatedEntityTerms?.some(
          (term) => term.trim().length >= 2 && lowerText.includes(term.toLowerCase())
        )
      );

      if (titleMatch || relatedTermMatch) {
        hasContentMatch = true;
      }

      if (
        chunk.chapterIndex === hint.plantedChapterIndex ||
        chunk.chapterIndex === hint.lastReferencedChapter
      ) {
        if (1.0 > bestScore) {
          bestScore = 1.0;
          bestLabel = `foreshadowing_proximity(ch=${chunk.chapterIndex},${hint.title})`;
        }
        continue;
      }

      if (titleMatch) {
        if (0.75 > bestScore) {
          bestScore = 0.75;
          bestLabel = `foreshadowing_mention(${hint.title})`;
        }
      }

      if (
        relatedTermMatch &&
        Math.abs(chunk.chapterIndex - hint.plantedChapterIndex) <= 3
      ) {
        if (0.6 > bestScore) {
          bestScore = 0.6;
          bestLabel = `foreshadowing_neighbor(ch=${chunk.chapterIndex},${hint.title})`;
        }
      } else if (Math.abs(chunk.chapterIndex - hint.plantedChapterIndex) === 1) {
        if (0.4 > bestScore) {
          bestScore = 0.4;
          bestLabel = `foreshadowing_adjacent(ch=${chunk.chapterIndex},${hint.title})`;
        }
      }
    }

    return { score: bestScore, label: bestLabel, hasContentMatch };
  }
}
