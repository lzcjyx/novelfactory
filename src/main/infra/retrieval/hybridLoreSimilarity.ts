import type {
  BookRepositoryPort,
  EmbeddingClientPort,
  LoreSimilarityMatch
} from '@main/domain/ports';
import { isAbortError } from '@main/infra/ai/errors';
import type { MemoryChunkRecord } from '@shared/types/domain';
import {
  chunkTextForMemory,
  segmentChineseForFts
} from './chineseTokenizer';
import {
  bytesToFloat32Array,
  cosineSimilarity,
  float32ArrayToBytes
} from './vectorMath';

export const DEFAULT_LORE_SIMILARITY_THRESHOLD = 0.78;
export const MAX_EMBEDDING_BATCH_SIZE = 32;
export const MAX_EMBEDDING_QUERY_CHARS = 4_000;

export function truncateForEmbedding(raw: string): string {
  if (raw.length <= MAX_EMBEDDING_QUERY_CHARS) {
    return raw;
  }
  let cut = MAX_EMBEDDING_QUERY_CHARS;
  const prev = raw.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    cut -= 1;
  }
  return raw.slice(0, cut);
}

export async function checkSimilarFormalLoreImpl(params: {
  repo: BookRepositoryPort;
  embeddingClient: EmbeddingClientPort | null;
  invalidateVectorCache: () => void;
  candidates: ReadonlyArray<{
    title: string;
    content: string;
    keys?: readonly string[];
  }>;
  options: {
    threshold?: number;
    embedMissingFormalLore?: boolean;
    abortSignal?: AbortSignal;
  };
}): Promise<{
  matches: Array<LoreSimilarityMatch | null>;
  degraded: boolean;
  reason?: string;
  formalVectorCount: number;
}> {
  const { repo, embeddingClient, invalidateVectorCache, candidates, options } = params;
  const empty = candidates.map(() => null);
  if (!embeddingClient || candidates.length === 0) {
    return { matches: empty, degraded: false, formalVectorCount: 0 };
  }
  const threshold = options.threshold ?? DEFAULT_LORE_SIMILARITY_THRESHOLD;
  const modelName = embeddingClient.model.trim();
  const enabledLore = repo.listLoreEntries().filter((entry) => entry.enabled);
  if (enabledLore.length === 0) {
    return { matches: empty, degraded: false, formalVectorCount: 0 };
  }

  const loreById = new Map(enabledLore.map((entry) => [entry.id, entry]));
  const existingChunks = repo.listMemoryChunks({ sourceTypes: ['lore'] });
  const vectorsByLoreId = new Map<string, Float32Array[]>();

  for (const chunk of existingChunks) {
    if (!loreById.has(chunk.sourceId)) {
      continue;
    }
    if (
      !chunk.embeddingBlob ||
      !chunk.embeddingDim ||
      (chunk.embeddingModel ?? '').trim() !== modelName
    ) {
      continue;
    }
    const vec = bytesToFloat32Array(chunk.embeddingBlob);
    const list = vectorsByLoreId.get(chunk.sourceId);
    if (list) {
      list.push(vec);
    } else {
      vectorsByLoreId.set(chunk.sourceId, [vec]);
    }
  }

  let degraded = false;
  let reason: string | undefined;

  if (options.embedMissingFormalLore) {
    const missingEntries = enabledLore.filter(
      (entry) => !vectorsByLoreId.has(entry.id)
    );
    if (missingEntries.length > 0) {
      const pendingPieces: Array<{
        entry: (typeof missingEntries)[number];
        pieceIndex: number;
        piece: string;
        extraTerms: string[];
      }> = [];
      for (const entry of missingEntries) {
        const extraTerms: string[] = [entry.title];
        try {
          const k1 = JSON.parse(entry.keysJson);
          if (Array.isArray(k1)) {
            extraTerms.push(...k1.filter((x): x is string => typeof x === 'string'));
          }
        } catch {
          // ignore malformed keysJson
        }
        const pieces = chunkTextForMemory(`${entry.title}\n${entry.content}`);
        for (let i = 0; i < pieces.length; i += 1) {
          pendingPieces.push({ entry, pieceIndex: i, piece: pieces[i]!, extraTerms });
        }
      }

      const embeddedPieces: Float32Array[] = [];
      try {
        for (
          let offset = 0;
          offset < pendingPieces.length;
          offset += MAX_EMBEDDING_BATCH_SIZE
        ) {
          if (options.abortSignal?.aborted) {
            const abortErr = new Error('Lore similarity check aborted.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const batch = pendingPieces
            .slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE)
            .map((item) => item.piece);
          const batchVecs = await embeddingClient.embed(
            batch,
            'RETRIEVAL_DOCUMENT',
            options.abortSignal
          );
          if (batchVecs.length !== batch.length) {
            degraded = true;
            reason = 'Embedding 返回向量数量与输入不一致';
            break;
          }
          embeddedPieces.push(...batchVecs);
        }
      } catch (err) {
        if (isAbortError(err, options.abortSignal)) {
          throw err;
        }
        degraded = true;
        reason = err instanceof Error ? err.message : String(err);
      }

      if (!degraded && embeddedPieces.length === pendingPieces.length) {
        const chunksByLoreId = new Map<string, MemoryChunkRecord[]>();
        for (let i = 0; i < pendingPieces.length; i += 1) {
          const item = pendingPieces[i]!;
          const vec = embeddedPieces[i]!;
          const segmented = segmentChineseForFts(item.piece, {
            extraTerms: item.extraTerms,
            includeBigrams: true
          });
          const record: MemoryChunkRecord = {
            id: `lore:${item.entry.id}:${item.pieceIndex}`,
            sourceType: 'lore',
            sourceId: item.entry.id,
            chapterIndex: item.entry.unlockedChapterIndex,
            chunkText: item.piece,
            segmentedTokens: segmented || item.piece,
            embeddingModel: modelName,
            embeddingDim: vec.length,
            embeddingBlob: float32ArrayToBytes(vec)
          };
          const list = chunksByLoreId.get(item.entry.id);
          if (list) {
            list.push(record);
          } else {
            chunksByLoreId.set(item.entry.id, [record]);
          }
          const vecList = vectorsByLoreId.get(item.entry.id);
          if (vecList) {
            vecList.push(vec);
          } else {
            vectorsByLoreId.set(item.entry.id, [vec]);
          }
        }
        repo.transaction(() => {
          for (const [loreId, records] of chunksByLoreId.entries()) {
            repo.deleteMemoryChunksBySource('lore', loreId);
            for (const rec of records) {
              repo.upsertMemoryChunk(rec);
            }
          }
        });
        invalidateVectorCache();
      }
    }
  }

  if (vectorsByLoreId.size === 0) {
    return {
      matches: empty,
      degraded,
      ...(reason ? { reason } : {}),
      formalVectorCount: 0
    };
  }

  if (degraded) {
    return {
      matches: empty,
      degraded: true,
      ...(reason ? { reason } : {}),
      formalVectorCount: vectorsByLoreId.size
    };
  }

  const candidateTexts = candidates.map((cand) => {
    const keyLine =
      cand.keys && cand.keys.length > 0 ? `\n关键词：${cand.keys.join('、')}` : '';
    const raw = `${cand.title}${keyLine}\n${cand.content}`.trim();
    return truncateForEmbedding(raw);
  });

  const candidateVectors: Float32Array[] = [];
  try {
    for (let offset = 0; offset < candidateTexts.length; offset += MAX_EMBEDDING_BATCH_SIZE) {
      if (options.abortSignal?.aborted) {
        const abortErr = new Error('Lore similarity check aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const batch = candidateTexts.slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE);
      const embedded = await embeddingClient.embed(
        batch,
        'RETRIEVAL_DOCUMENT',
        options.abortSignal
      );
      if (embedded.length !== batch.length) {
        return {
          matches: empty,
          degraded: true,
          reason: 'Embedding 返回向量数量与输入不一致',
          formalVectorCount: vectorsByLoreId.size
        };
      }
      candidateVectors.push(...embedded);
    }
  } catch (err) {
    if (isAbortError(err, options.abortSignal)) {
      throw err;
    }
    // Gracefully degrade when embedding provider errors out.
    return {
      matches: empty,
      degraded: true,
      reason: err instanceof Error ? err.message : String(err),
      formalVectorCount: vectorsByLoreId.size
    };
  }

  const matches = candidateVectors.map((candVec) => {
    let best: LoreSimilarityMatch | null = null;
    for (const [loreId, loreVecs] of vectorsByLoreId.entries()) {
      const loreEntry = loreById.get(loreId);
      if (!loreEntry) {
        continue;
      }
      for (const loreVec of loreVecs) {
        if (loreVec.length !== candVec.length) {
          continue;
        }
        const score = cosineSimilarity(candVec, loreVec);
        if (score >= threshold && (!best || score > best.score)) {
          best = {
            loreId,
            title: loreEntry.title,
            score: Number(score.toFixed(4)),
            model: modelName
          };
        }
      }
    }
    return best;
  });

  return {
    matches,
    degraded: false,
    formalVectorCount: vectorsByLoreId.size
  };
}
