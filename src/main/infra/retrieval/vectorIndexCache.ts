import { createRequire } from 'node:module';
import type { MemoryChunkRecord } from '@shared/types/domain';
import { bytesToFloat32Array } from './vectorMath';

export interface OptionalSqliteVecAdapter {
  readonly loaded: true;
  readonly version: string;
}

/**
 * Attempts to load optional native `sqlite-vec` into a `better-sqlite3` database.
 * Keeps `npmRebuild: false` and CI/Windows packaging zero-risk: when `sqlite-vec`
 * is not installed or incompatible with the current Electron ABI, returns `null`
 * and `HybridRetriever` seamlessly falls back to `VectorIndexCache` + `Float32Array`.
 */
export function tryLoadSqliteVecAdapter(db: unknown): OptionalSqliteVecAdapter | null {
  try {
    const req = createRequire(import.meta.url);
    const packageName = ['sqlite', 'vec'].join('-');
    const mod = req(packageName) as
      | { load?: (database: unknown) => void }
      | undefined;
    if (!mod || typeof mod.load !== 'function') {
      return null;
    }
    mod.load(db);
    const maybeDb = db as {
      prepare?: (sql: string) => { get: () => { v?: string } | undefined };
    };
    const row = maybeDb.prepare?.('SELECT vec_version() AS v').get();
    return {
      loaded: true,
      version: typeof row?.v === 'string' ? row.v : 'unknown'
    };
  } catch {
    return null;
  }
}

interface SlabEntry {
  chunkId: string;
  chapterIndex: number;
  sourceType: MemoryChunkRecord['sourceType'];
  sourceId: string;
  offset: number;
}

interface CachedSlab {
  model: string;
  dim: number;
  entries: SlabEntry[];
  indexById: Map<string, number>;
  /** L2-normalized flat Float32 matrix: row `i` sits at `[i * dim .. (i+1) * dim)`. */
  matrix: Float32Array;
  /** FNV-1a-style lightweight fingerprint of eligible chunk ids + lengths. */
  signature: string;
}

function normalizeInto(src: Float32Array, dst: Float32Array, offset: number): boolean {
  let normSq = 0;
  for (let i = 0; i < src.length; i += 1) {
    const v = src[i]!;
    normSq += v * v;
  }
  if (normSq <= 0) {
    return false;
  }
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < src.length; i += 1) {
    dst[offset + i] = src[i]! * inv;
  }
  return true;
}

function computeChunkSignature(
  chunks: readonly MemoryChunkRecord[],
  model: string,
  dim: number
): string {
  let hash = 2166136261;
  let count = 0;
  for (const chunk of chunks) {
    if (
      !chunk.embeddingBlob ||
      chunk.embeddingDim !== dim ||
      (chunk.embeddingModel ?? '').trim() !== model
    ) {
      continue;
    }
    count += 1;
    const id = chunk.id;
    for (let i = 0; i < id.length; i += 1) {
      hash ^= id.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= chunk.chapterIndex;
    hash = Math.imul(hash, 16777619);
    hash ^= chunk.embeddingBlob.byteLength;
    hash = Math.imul(hash, 16777619);
  }
  return `${model}:${dim}:${count}:${hash >>> 0}`;
}

/**
 * High-throughput flat Float32Array slab cache for 6,000-20,000+ chunks.
 * Eliminates repeated BLOB deserialization and per-query normalization overhead,
 * while strictly honoring `eligibleIds` (chapter_index pre-filtering / anti-spoiler).
 */
export class VectorIndexCache {
  private cached: CachedSlab | null = null;
  private hits = 0;
  private rebuilds = 0;

  invalidate(): void {
    this.cached = null;
  }

  stats(): { cachedRows: number; dim: number; model: string | null; hits: number; rebuilds: number } {
    return {
      cachedRows: this.cached?.entries.length ?? 0,
      dim: this.cached?.dim ?? 0,
      model: this.cached?.model ?? null,
      hits: this.hits,
      rebuilds: this.rebuilds
    };
  }

  /**
   * Scores eligible chunks against `queryVector` via pre-normalized flat matrix dot product.
   * Returns `{ scored, embeddedChunkCount, compatibleChunkCount }`.
   */
  scoreEligibleChunks(params: {
    eligibleChunks: readonly MemoryChunkRecord[];
    queryVector: Float32Array;
    queryModel: string;
  }): {
    scored: Array<{ chunkId: string; similarity: number }>;
    embeddedChunkCount: number;
    compatibleChunkCount: number;
  } {
    const model = params.queryModel.trim();
    const dim = params.queryVector.length;
    if (dim === 0) {
      return { scored: [], embeddedChunkCount: 0, compatibleChunkCount: 0 };
    }

    let embeddedChunkCount = 0;
    let compatibleChunkCount = 0;
    for (const chunk of params.eligibleChunks) {
      if (!chunk.embeddingBlob || !chunk.embeddingDim) {
        continue;
      }
      embeddedChunkCount += 1;
      if (
        (chunk.embeddingModel ?? '').trim() === model &&
        chunk.embeddingDim === dim
      ) {
        compatibleChunkCount += 1;
      }
    }

    if (compatibleChunkCount === 0) {
      return { scored: [], embeddedChunkCount, compatibleChunkCount: 0 };
    }

    const sig = computeChunkSignature(params.eligibleChunks, model, dim);
    if (!this.cached || this.cached.signature !== sig) {
      const compatible = params.eligibleChunks.filter(
        (chunk): chunk is MemoryChunkRecord & { embeddingBlob: Uint8Array; embeddingDim: number } =>
          Boolean(
            chunk.embeddingBlob &&
              chunk.embeddingDim === dim &&
              (chunk.embeddingModel ?? '').trim() === model
          )
      );
      const matrix = new Float32Array(compatible.length * dim);
      const entries: SlabEntry[] = [];
      const indexById = new Map<string, number>();

      for (const chunk of compatible) {
        const rawVec = bytesToFloat32Array(chunk.embeddingBlob);
        if (rawVec.length !== dim) {
          continue;
        }
        const rowIndex = entries.length;
        const offset = rowIndex * dim;
        if (!normalizeInto(rawVec, matrix, offset)) {
          continue;
        }
        entries.push({
          chunkId: chunk.id,
          chapterIndex: chunk.chapterIndex,
          sourceType: chunk.sourceType,
          sourceId: chunk.sourceId,
          offset
        });
        indexById.set(chunk.id, rowIndex);
      }

      this.cached = {
        model,
        dim,
        entries,
        indexById,
        matrix,
        signature: sig
      };
      this.rebuilds += 1;
    } else {
      this.hits += 1;
    }

    const normalizedQuery = new Float32Array(dim);
    if (!normalizeInto(params.queryVector, normalizedQuery, 0)) {
      return { scored: [], embeddedChunkCount, compatibleChunkCount };
    }

    const slab = this.cached;
    const matrix = slab.matrix;
    const scored: Array<{ chunkId: string; similarity: number }> = [];

    for (let row = 0; row < slab.entries.length; row += 1) {
      const entry = slab.entries[row]!;
      const offset = entry.offset;
      let dot = 0;
      for (let j = 0; j < dim; j += 1) {
        dot += matrix[offset + j]! * normalizedQuery[j]!;
      }
      if (dot > 0) {
        scored.push({ chunkId: entry.chunkId, similarity: dot });
      }
    }

    return { scored, embeddedChunkCount, compatibleChunkCount };
  }
}
