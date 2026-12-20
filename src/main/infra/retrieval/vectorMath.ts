export function float32ArrayToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

export function bytesToFloat32Array(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) {
    throw new Error(
      `Invalid Float32Array byte length ${bytes.byteLength}: must be divisible by 4.`
    );
  }
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength / 4
    );
  }
  const aligned = new Uint8Array(bytes.byteLength);
  aligned.set(bytes);
  return new Float32Array(aligned.buffer, 0, aligned.byteLength / 4);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  if (normA <= 0 || normB <= 0) {
    return 0;
  }

  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface RankedIdList {
  items: readonly string[];
  weight?: number;
}

/**
 * Reciprocal Rank Fusion (RRF): sum_i weight_i / (k + rank_i), where rank_i is 1-based.
 */
export function computeRrfScores(
  rankedLists: readonly RankedIdList[],
  k = 60
): Map<string, number> {
  const scores = new Map<string, number>();

  for (const list of rankedLists) {
    const weight = list.weight ?? 1;
    for (let idx = 0; idx < list.items.length; idx += 1) {
      const id = list.items[idx]!;
      const contribution = weight / (k + idx + 1);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
    }
  }

  return scores;
}
