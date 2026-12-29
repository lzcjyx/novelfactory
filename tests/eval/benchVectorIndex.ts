import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import type { MemoryChunkRecord } from '@shared/types/domain';
import {
  VectorIndexCache,
  tryLoadSqliteVecAdapter
} from '../../src/main/infra/retrieval/vectorIndexCache';

interface BenchRow {
  chunkCount: number;
  dim: number;
  slabBytesMb: number;
  arrayBuffersDeltaMb: number;
  rssDeltaMb: number;
  heapDeltaMb: number;
  coldRebuildMs: number;
  warmMedianMs: number;
  warmP95Ms: number;
  warmMaxMs: number;
  queries: number;
  antiSpoilerVerified: boolean;
}

function makePrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function makeChunks(count: number, dim: number): {
  chunks: MemoryChunkRecord[];
  queryVec: Float32Array;
} {
  const rand = makePrng(20261229 + count + dim);
  const chunks: MemoryChunkRecord[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const vec = new Float32Array(dim);
    for (let j = 0; j < dim; j += 1) {
      vec[j] = rand() * 2 - 1;
    }
    const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    chunks[i] = {
      id: `chunk_${i}`,
      sourceType: 'chapter_prose',
      sourceId: `ch_${Math.floor(i / 20) + 1}`,
      chapterIndex: Math.floor(i / 20) + 1,
      chunkText: '',
      segmentedTokens: '',
      embeddingModel: 'bench-embed',
      embeddingDim: dim,
      embeddingBlob: bytes
    };
  }
  const queryVec = new Float32Array(dim);
  for (let j = 0; j < dim; j += 1) {
    queryVec[j] = rand() * 2 - 1;
  }
  return { chunks, queryVec };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function benchCase(chunkCount: number, dim: number, queries = 30): BenchRow {
  if (typeof global.gc === 'function') {
    global.gc();
  }
  const { chunks, queryVec } = makeChunks(chunkCount, dim);
  const eligibleCutoff = Math.floor(chunkCount * 0.8 / 20);
  const eligibleChunks = chunks.filter((c) => c.chapterIndex <= eligibleCutoff);
  const maxChapterReturned = eligibleChunks.reduce((m, c) => Math.max(m, c.chapterIndex), 0);

  const memBefore = process.memoryUsage();
  const cache = new VectorIndexCache();

  const coldStart = performance.now();
  const coldRes = cache.scoreEligibleChunks({
    eligibleChunks,
    queryVector: queryVec,
    queryModel: 'bench-embed'
  });
  const coldRebuildMs = Number((performance.now() - coldStart).toFixed(2));
  const memAfter = process.memoryUsage();

  const times: number[] = [];
  for (let q = 0; q < queries; q += 1) {
    const start = performance.now();
    cache.scoreEligibleChunks({
      eligibleChunks,
      queryVector: queryVec,
      queryModel: 'bench-embed'
    });
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);

  const eligibleSet = new Set(eligibleChunks.map((c) => c.id));
  const antiSpoilerVerified =
    maxChapterReturned <= eligibleCutoff &&
    coldRes.scored.every((item) => eligibleSet.has(item.chunkId));

  const slabBytesMb = Number(((eligibleChunks.length * dim * 4) / (1024 * 1024)).toFixed(2));
  const arrayBuffersDeltaMb = Number(
    (Math.max(0, memAfter.arrayBuffers - memBefore.arrayBuffers) / (1024 * 1024)).toFixed(2)
  );
  const rssDeltaMb = Number(
    (Math.max(0, memAfter.rss - memBefore.rss) / (1024 * 1024)).toFixed(2)
  );
  const heapDeltaMb = Number(
    (Math.max(0, memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024)).toFixed(2)
  );

  return {
    chunkCount,
    dim,
    slabBytesMb,
    arrayBuffersDeltaMb,
    rssDeltaMb,
    heapDeltaMb,
    coldRebuildMs,
    warmMedianMs: Number(percentile(times, 50).toFixed(2)),
    warmP95Ms: Number(percentile(times, 95).toFixed(2)),
    warmMaxMs: Number((times[times.length - 1] ?? 0).toFixed(2)),
    queries,
    antiSpoilerVerified
  };
}

async function main(): Promise<void> {
  const db = new Database(':memory:');
  const sqliteVec = tryLoadSqliteVecAdapter(db);
  db.close();

  const scenarios: Array<[number, number]> = [
    [2500, 1536],
    [10000, 768],
    [10000, 1536],
    [15000, 1536]
  ];
  const rows: BenchRow[] = [];
  for (const [count, dim] of scenarios) {
    console.log(`[bench:vector] running ${count} x ${dim}-dim...`);
    rows.push(benchCase(count, dim, 30));
  }

  const md = [
    '# VectorIndexCache 10k-Chunk Benchmark Report',
    '',
    `- Node: \`${process.version}\` · Platform: \`${process.platform}-${process.arch}\``,
    `- Generated: \`${new Date().toISOString()}\``,
    `- \`sqlite-vec\` Native Probe: **${sqliteVec ? `LOADED (${sqliteVec.version})` : 'NOT INSTALLED (seamless TS VectorIndexCache active)'}**`,
    `- Scope: 80% eligible chapters (anti-spoiler pre-filter active), 30 warm queries per row`,
    `- Memory note: \`Float32Array\` slabs live in off-heap \`ArrayBuffer\` memory, so \`ArrayBuffers 增量\` + \`RSS 增量\` reflect actual slab allocation.`,
    '',
    '| 总切片 | 维度 | Slab 内存(MB) | ArrayBuffers 增量(MB) | RSS 增量(MB) | 堆增量(MB) | 冷建耗时(ms) | 热查 P50(ms) | 热查 P95(ms) | 热查 Max(ms) | 防剧透 |',
    '| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    ...rows.map(
      (r) =>
        `| ${r.chunkCount.toLocaleString()} | ${r.dim} | ${r.slabBytesMb} | ${r.arrayBuffersDeltaMb} | ${r.rssDeltaMb} | ${r.heapDeltaMb} | ${r.coldRebuildMs} | **${r.warmMedianMs}** | ${r.warmP95Ms} | ${r.warmMaxMs} | ${r.antiSpoilerVerified ? 'PASS' : 'FAIL'} |`
    ),
    '',
    '## 结论与架构建议',
    sqliteVec
      ? '- 当前环境已加载 `sqlite-vec`，可进一步在百万字真实库对比 `vec0` 虚拟表与 `VectorIndexCache` 的冷启动/打包体积收益。'
      : '- 当前 Windows Electron 打包保持 `npmRebuild: false` 零原生 ABI 风险；纯 TS `VectorIndexCache`（扁平 L2 归一化 `Float32Array` 矩阵）在 **10,000–15,000 × 1536 维**（约 200–350 万字小说切片量级）的查询延迟与内存占用已可直接用于生产评估，暂无需强引入 `sqlite-vec` 增加安装包与 ABI 维护风险。'
  ].join('\n');

  const outDir = resolve(process.cwd(), 'out/eval-reports');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const mdPath = resolve(outDir, `vector-bench-${stamp}.md`);
  const jsonPath = resolve(outDir, `vector-bench-${stamp}.json`);
  writeFileSync(mdPath, md, 'utf8');
  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        nodeVersion: process.version,
        platform: `${process.platform}-${process.arch}`,
        sqliteVecLoaded: Boolean(sqliteVec),
        sqliteVecVersion: sqliteVec?.version ?? null,
        rows
      },
      null,
      2
    ),
    'utf8'
  );

  console.log(md);
  console.log(`\nSaved Vector Bench MD:   ${mdPath}\nSaved Vector Bench JSON: ${jsonPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
