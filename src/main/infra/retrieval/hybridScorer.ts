import type {
  MemoryRetrievalHit,
  MemoryRetrievalQuery,
  MemoryRetrievalResult,
  RerankerClientPort
} from '@main/domain/ports';
import { isAbortError } from '@main/infra/ai/errors';
import type { MemoryChunkRecord } from '@shared/types/domain';
import { computeRrfScores } from './vectorMath';
import type { VectorIndexCache } from './vectorIndexCache';

export const FTS_FALLBACK_NOTICE =
  '当前启用本地语义增强检索（FTS5 + 实体别名共振）';

export function dedupeNormalizedTerms(terms: readonly string[]): string[] {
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

export function findMatchingEntities(
  chunkText: string,
  entityTerms: readonly string[]
): string[] {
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

export function computeForeshadowingAffinity(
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
    const matchedKeywords = (hint.keywords ?? []).filter(
      (kw) => kw.trim().length >= 2 && lowerText.includes(kw.trim().toLowerCase())
    );
    const keywordMatch = matchedKeywords.length > 0;

    if (titleMatch || relatedTermMatch || keywordMatch) {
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

    if (keywordMatch) {
      const kwScore = matchedKeywords.length >= 2 ? 0.68 : 0.55;
      if (kwScore > bestScore) {
        bestScore = kwScore;
        bestLabel = `foreshadowing_keyword(${hint.title}:${matchedKeywords[0]})`;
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

export function runModeBFallbackImpl(params: {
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

    const entityMatches = findMatchingEntities(chunk.chunkText, params.entityTerms);
    const entityScore =
      entityMatches.length > 0
        ? Math.min(1, entityMatches.length / entityDenominator)
        : 0;

    const foreshadowAffinity = computeForeshadowingAffinity(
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

export function runModeAHybridImpl(params: {
  vectorIndexCache: VectorIndexCache;
  eligibleChunks: MemoryChunkRecord[];
  eligibleMap: Map<string, MemoryChunkRecord>;
  filteredFtsHits: Array<{ chunkId: string; rank: number }>;
  queryVector: Float32Array;
  queryModel: string;
  entityTerms: string[];
  foreshadowingHints: NonNullable<MemoryRetrievalQuery['foreshadowingHints']>;
  topK: number;
}): MemoryRetrievalResult {
  const normalizedQueryModel = params.queryModel.trim();
  const {
    scored: vectorScored,
    embeddedChunkCount,
    compatibleChunkCount
  } = params.vectorIndexCache.scoreEligibleChunks({
    eligibleChunks: params.eligibleChunks,
    queryVector: params.queryVector,
    queryModel: normalizedQueryModel
  });

  if (embeddedChunkCount > 0 && compatibleChunkCount === 0) {
    const fallback = runModeBFallbackImpl({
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

    const entityMatches = findMatchingEntities(chunk.chunkText, params.entityTerms);
    const foreshadowMatch = computeForeshadowingAffinity(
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

export async function maybeRerankImpl(
  rerankerClient: RerankerClientPort | null,
  result: MemoryRetrievalResult,
  queryText: string,
  topK: number,
  abortSignal?: AbortSignal
): Promise<MemoryRetrievalResult> {
  if (!rerankerClient || !queryText.trim() || result.hits.length <= 1) {
    return {
      ...result,
      hits: result.hits.slice(0, topK)
    };
  }

  const candidates = result.hits.slice(0, 20);
  try {
    const reranked = await rerankerClient.rerank(
      queryText,
      candidates.map((hit) => hit.chunk.chunkText),
      topK,
      abortSignal
    );
    if (reranked.length === 0) {
      return {
        ...result,
        hits: candidates.slice(0, topK)
      };
    }
    const nextHits: MemoryRetrievalHit[] = [];
    for (const item of reranked) {
      const hit = candidates[item.index];
      if (!hit) continue;
      nextHits.push({
        ...hit,
        score: Number(item.relevanceScore.toFixed(6)),
        reasons: [
          ...hit.reasons,
          `rerank(${rerankerClient.model}:${item.relevanceScore.toFixed(3)})`
        ]
      });
    }
    return {
      ...result,
      hits: nextHits.length > 0 ? nextHits : candidates.slice(0, topK)
    };
  } catch (err) {
    if (isAbortError(err, abortSignal)) {
      throw err;
    }
    // Gracefully degrade to RRF ordering without failing chapter generation.
    return {
      ...result,
      hits: candidates.slice(0, topK),
      notice: result.notice
        ? `${result.notice}（Reranker 暂不可用，已回退 RRF 排序）`
        : 'Reranker 暂不可用，已回退 RRF 排序'
    };
  }
}
