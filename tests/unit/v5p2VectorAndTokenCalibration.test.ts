import { describe, expect, it } from 'vitest';
import {
  estimateTokenCount,
  resolveTokenModelFamily
} from '@main/domain/memory/tokenCounter';
import { float32ArrayToBytes } from '@main/infra/retrieval/vectorMath';
import {
  tryLoadSqliteVecAdapter,
  VectorIndexCache
} from '@main/infra/retrieval/vectorIndexCache';
import type { MemoryChunkRecord } from '@shared/types/domain';

function makeChunk(
  id: string,
  chapterIndex: number,
  vec: number[],
  model = 'bge-m3'
): MemoryChunkRecord {
  const f32 = new Float32Array(vec);
  return {
    id,
    sourceType: 'chapter_prose',
    sourceId: `ch-${chapterIndex}`,
    chapterIndex,
    chunkText: `正文片段 ${id}`,
    segmentedTokens: `正文 ${id}`,
    embeddingModel: model,
    embeddingDim: f32.length,
    embeddingBlob: float32ArrayToBytes(f32)
  };
}

describe('V5 P2: VectorIndexCache & model-family token calibration', () => {
  it('reuses normalized flat slab cache on repeated queries and invalidates on write', () => {
    const cache = new VectorIndexCache();
    const chunks = [
      makeChunk('c1', 1, [1, 0, 0, 0]),
      makeChunk('c2', 2, [0.8, 0.6, 0, 0]),
      makeChunk('c3', 3, [0, 0, 1, 0])
    ];

    const first = cache.scoreEligibleChunks({
      eligibleChunks: chunks,
      queryVector: new Float32Array([1, 0, 0, 0]),
      queryModel: 'bge-m3'
    });
    expect(first.embeddedChunkCount).toBe(3);
    expect(first.compatibleChunkCount).toBe(3);
    expect(first.scored.map((s) => s.chunkId)).toEqual(['c1', 'c2']);
    expect(first.scored[0]!.similarity).toBeCloseTo(1, 5);
    expect(cache.stats().rebuilds).toBe(1);
    expect(cache.stats().hits).toBe(0);

    const second = cache.scoreEligibleChunks({
      eligibleChunks: chunks,
      queryVector: new Float32Array([0, 0, 1, 0]),
      queryModel: 'bge-m3'
    });
    expect(second.scored.map((s) => s.chunkId)).toEqual(['c3']);
    expect(cache.stats().rebuilds).toBe(1);
    expect(cache.stats().hits).toBe(1);

    cache.invalidate();
    cache.scoreEligibleChunks({
      eligibleChunks: chunks,
      queryVector: new Float32Array([1, 0, 0, 0]),
      queryModel: 'bge-m3'
    });
    expect(cache.stats().rebuilds).toBe(2);
  });

  it('gracefully skips incompatible model vectors and handles absent sqlite-vec', () => {
    const cache = new VectorIndexCache();
    const chunks = [makeChunk('c1', 1, [1, 0], 'old-model')];
    const res = cache.scoreEligibleChunks({
      eligibleChunks: chunks,
      queryVector: new Float32Array([1, 0]),
      queryModel: 'new-model'
    });
    expect(res.embeddedChunkCount).toBe(1);
    expect(res.compatibleChunkCount).toBe(0);
    expect(res.scored).toHaveLength(0);

    // Optional native sqlite-vec is not installed in default CI/Electron builds.
    expect(tryLoadSqliteVecAdapter({})).toBeNull();
  });

  it('calibrates Chinese token counts per model family while preserving default baseline', () => {
    const prose = '青锋剑气横扫百丈，陆沉压低气息躲过残破石碑后骤然刺出的暗器。'.repeat(10);
    const baseline = estimateTokenCount(prose);
    const deepseek = estimateTokenCount(prose, { modelId: 'deepseek-chat' });
    const gemini = estimateTokenCount(prose, { modelId: 'gemini-2.5-pro' });
    const qwen = estimateTokenCount(prose, { modelId: 'qwen-plus' });
    const claude = estimateTokenCount(prose, { modelId: 'anthropic/claude-sonnet-4' });

    expect(resolveTokenModelFamily('deepseek-reasoner')).toBe('deepseek');
    expect(resolveTokenModelFamily('gemini-2.5-flash')).toBe('gemini');
    expect(resolveTokenModelFamily('anthropic/claude-sonnet-4')).toBe('claude');
    expect(resolveTokenModelFamily('gpt-4.1')).toBe('openai');
    expect(resolveTokenModelFamily('qwen2.5-72b')).toBe('qwen');
    expect(resolveTokenModelFamily('llama-3.3')).toBe('ollama');
    expect(resolveTokenModelFamily('custom-unknown')).toBe('default');

    expect(deepseek).toBeLessThan(baseline);
    expect(gemini).toBeLessThan(baseline);
    expect(qwen).toBeLessThan(baseline);
    expect(claude).toBeLessThan(baseline);
    expect(deepseek).toBeLessThan(claude);
  });
});
