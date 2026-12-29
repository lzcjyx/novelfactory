import type {
  BookRepositoryPort,
  EmbeddingClientPort,
  LoreSimilarityMatch,
  LoreSimilarityPort,
  MemoryChunkBuilderPort,
  MemoryChunkPrepareInput,
  MemoryRetrievalHit,
  MemoryRetrievalQuery,
  MemoryRetrievalResult,
  MemoryRetrieverPort,
  RerankerClientPort
} from '@main/domain/ports';
import { isAbortError } from '@main/infra/ai/errors';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type {
  MemoryChunkRecord,
  ModelBinding,
  VectorIndexRebuildMode,
  VectorIndexStatus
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
import { VectorIndexCache } from './vectorIndexCache';

export const FTS_FALLBACK_NOTICE =
  '当前启用本地语义增强检索（FTS5 + 实体别名共振）';

export function createModelRouterEmbeddingClient(
  router: ModelRouter,
  binding: ModelBinding,
  context?: { bookId?: string }
): EmbeddingClientPort {
  return {
    model: binding.model,
    async embed(texts, taskType, abortSignal) {
      const response = await router.embedContent(binding, {
        texts,
        taskType,
        abortSignal,
        ...(context?.bookId ? { metadata: { bookId: context.bookId } } : {})
      });
      return response.vectors;
    }
  };
}

export type IndexMemoryInput = MemoryChunkPrepareInput;

export const DEFAULT_LORE_SIMILARITY_THRESHOLD = 0.78;
const MAX_EMBEDDING_BATCH_SIZE = 32;
const MAX_EMBEDDING_QUERY_CHARS = 4_000;

export class HybridRetriever
  implements MemoryRetrieverPort, MemoryChunkBuilderPort, LoreSimilarityPort
{
  private embeddingClient: EmbeddingClientPort | null;
  private rerankerClient: RerankerClientPort | null;
  private readonly vectorIndexCache = new VectorIndexCache();

  constructor(
    private readonly repo: BookRepositoryPort,
    options: {
      embeddingClient?: EmbeddingClientPort | null;
      rerankerClient?: RerankerClientPort | null;
    } = {}
  ) {
    this.embeddingClient = options.embeddingClient ?? null;
    this.rerankerClient = options.rerankerClient ?? null;
  }

  setEmbeddingClient(client: EmbeddingClientPort | null): void {
    this.embeddingClient = client;
    this.vectorIndexCache.invalidate();
  }

  invalidateVectorCache(): void {
    this.vectorIndexCache.invalidate();
  }

  getVectorCacheStats() {
    return this.vectorIndexCache.stats();
  }

  setRerankerClient(client: RerankerClientPort | null): void {
    this.rerankerClient = client;
  }

  hasEmbeddingClient(): boolean {
    return this.embeddingClient !== null;
  }

  hasRerankerClient(): boolean {
    return this.rerankerClient !== null;
  }

  inspectVectorIndexStatus(
    bookId: string,
    effectiveMode: 'hybrid' | 'fts_fallback',
    boundProviderName: string | null,
    isRebuilding: boolean
  ): VectorIndexStatus {
    const boundModel = this.embeddingClient?.model.trim() || null;
    const chunks = this.repo.listMemoryChunks();
    let indexedChunks = 0;
    let missingChunks = 0;
    let staleModelChunks = 0;
    const pendingChapterIdSet = new Set<string>();

    for (const chunk of chunks) {
      const hasVec = Boolean(chunk.embeddingBlob && chunk.embeddingDim);
      const chunkModel = (chunk.embeddingModel ?? '').trim();
      const isStale = Boolean(hasVec && boundModel && chunkModel !== boundModel);
      if (!hasVec) {
        missingChunks += 1;
        if (chunk.sourceType === 'chapter_prose' || chunk.sourceType === 'chapter_summary') {
          pendingChapterIdSet.add(chunk.sourceId);
        }
      } else if (isStale) {
        staleModelChunks += 1;
        if (chunk.sourceType === 'chapter_prose' || chunk.sourceType === 'chapter_summary') {
          pendingChapterIdSet.add(chunk.sourceId);
        }
      } else {
        indexedChunks += 1;
      }
    }

    return {
      bookId,
      effectiveMode,
      boundModel,
      boundProviderName,
      totalChunks: chunks.length,
      indexedChunks,
      missingChunks,
      staleModelChunks,
      pendingChapterIds: [...pendingChapterIdSet],
      isRebuilding
    };
  }

  /**
   * Re-computes embeddings in batches of 32 without deleting existing chunks up front.
   * Safe under cancellation or partial batch failure: committed batches persist, while
   * any chunk whose text changed concurrently is skipped rather than overwritten with stale vectors.
   */
  async rebuildVectorIndex(options: {
    mode: VectorIndexRebuildMode;
    chapterIds?: readonly string[];
    abortSignal?: AbortSignal;
    onProgress?: (progress: {
      status: 'running' | 'completed' | 'cancelled' | 'degraded';
      totalChunks: number;
      processedChunks: number;
      updatedChunks: number;
      failedBatches: number;
      message?: string;
    }) => void;
  }): Promise<{
    status: 'completed' | 'cancelled' | 'degraded';
    totalChunks: number;
    processedChunks: number;
    updatedChunks: number;
    failedBatches: number;
    message: string;
  }> {
    if (!this.embeddingClient) {
      throw new Error('未启用有效的 Embedding 模型，无法重建向量索引（Mode B FTS5 仍可正常使用）。');
    }
    const modelName = this.embeddingClient.model.trim();
    const chapterIdSet =
      options.chapterIds && options.chapterIds.length > 0
        ? new Set(options.chapterIds)
        : null;

    const allChunks = this.repo.listMemoryChunks();
    const targets = allChunks.filter((chunk) => {
      if (options.mode === 'all') {
        return true;
      }
      if (options.mode === 'chapters') {
        if (!chapterIdSet) {
          return false;
        }
        return (
          (chunk.sourceType === 'chapter_prose' ||
            chunk.sourceType === 'chapter_summary') &&
          chapterIdSet.has(chunk.sourceId)
        );
      }
      const hasVec = Boolean(chunk.embeddingBlob && chunk.embeddingDim);
      if (!hasVec) {
        return true;
      }
      return (chunk.embeddingModel ?? '').trim() !== modelName;
    });

    const totalChunks = targets.length;
    if (totalChunks === 0) {
      const message = '当前所有目标切片均已匹配最新向量模型，无需重建。';
      options.onProgress?.({
        status: 'completed',
        totalChunks: 0,
        processedChunks: 0,
        updatedChunks: 0,
        failedBatches: 0,
        message
      });
      return {
        status: 'completed',
        totalChunks: 0,
        processedChunks: 0,
        updatedChunks: 0,
        failedBatches: 0,
        message
      };
    }

    let processedChunks = 0;
    let updatedChunks = 0;
    let failedBatches = 0;
    let cancelled = false;

    options.onProgress?.({
      status: 'running',
      totalChunks,
      processedChunks: 0,
      updatedChunks: 0,
      failedBatches: 0,
      message: `准备重建 ${totalChunks} 个切片向量…`
    });

    for (let offset = 0; offset < targets.length; offset += MAX_EMBEDDING_BATCH_SIZE) {
      if (options.abortSignal?.aborted) {
        cancelled = true;
        break;
      }

      const batch = targets.slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE);
      let vectors: Float32Array[] | null = null;
      let batchError: string | undefined;

      try {
        const embedded = await this.embeddingClient.embed(
          batch.map((c) => c.chunkText),
          'RETRIEVAL_DOCUMENT',
          options.abortSignal
        );
        if (embedded.length === batch.length) {
          vectors = embedded;
        } else {
          batchError = `返回向量数量不一致（期望 ${batch.length}，实际 ${embedded.length}）`;
        }
      } catch (err) {
        if (isAbortError(err, options.abortSignal)) {
          cancelled = true;
          break;
        }
        batchError = err instanceof Error ? err.message : String(err);
      }

      if (vectors) {
        let batchUpdated = 0;
        this.repo.transaction(() => {
          for (let i = 0; i < batch.length; i += 1) {
            const target = batch[i]!;
            const vec = vectors![i]!;
            const live = this.repo.getMemoryChunk(target.id);
            if (!live || live.chunkText !== target.chunkText) {
              continue;
            }
            this.repo.upsertMemoryChunk({
              ...live,
              embeddingModel: modelName,
              embeddingDim: vec.length,
              embeddingBlob: float32ArrayToBytes(vec)
            });
            batchUpdated += 1;
          }
        });
        if (batchUpdated > 0) {
          this.vectorIndexCache.invalidate();
        }
        updatedChunks += batchUpdated;
      } else {
        failedBatches += 1;
      }

      processedChunks += batch.length;
      options.onProgress?.({
        status: 'running',
        totalChunks,
        processedChunks,
        updatedChunks,
        failedBatches,
        message: batchError
          ? `第 ${Math.floor(offset / MAX_EMBEDDING_BATCH_SIZE) + 1} 批失败（已跳过）：${batchError}`
          : `已处理 ${processedChunks}/${totalChunks} 个切片…`
      });
    }

    if (cancelled) {
      const message = `已取消向量重建（已完成并保留 ${updatedChunks}/${totalChunks} 个切片）。`;
      options.onProgress?.({
        status: 'cancelled',
        totalChunks,
        processedChunks,
        updatedChunks,
        failedBatches,
        message
      });
      return {
        status: 'cancelled',
        totalChunks,
        processedChunks,
        updatedChunks,
        failedBatches,
        message
      };
    }

    const status = failedBatches > 0 ? 'degraded' : 'completed';
    const message =
      failedBatches > 0
        ? `向量重建部分完成：已更新 ${updatedChunks}/${totalChunks} 个切片，${failedBatches} 个批次失败（可稍后重试补齐）。`
        : `向量索引重建完成：共更新 ${updatedChunks} 个切片（模型：${modelName}）。`;
    options.onProgress?.({
      status,
      totalChunks,
      processedChunks,
      updatedChunks,
      failedBatches,
      message
    });
    return {
      status,
      totalChunks,
      processedChunks,
      updatedChunks,
      failedBatches,
      message
    };
  }

  async findSimilarFormalLore(
    candidates: ReadonlyArray<{
      title: string;
      content: string;
      keys?: readonly string[];
    }>,
    options: {
      threshold?: number;
      embedMissingFormalLore?: boolean;
      abortSignal?: AbortSignal;
    } = {}
  ): Promise<Array<LoreSimilarityMatch | null>> {
    const result = await this.checkSimilarFormalLore(candidates, options);
    return result.matches;
  }

  async checkSimilarFormalLore(
    candidates: ReadonlyArray<{
      title: string;
      content: string;
      keys?: readonly string[];
    }>,
    options: {
      threshold?: number;
      embedMissingFormalLore?: boolean;
      abortSignal?: AbortSignal;
    } = {}
  ): Promise<{
    matches: Array<LoreSimilarityMatch | null>;
    degraded: boolean;
    reason?: string;
    formalVectorCount: number;
  }> {
    const empty = candidates.map(() => null);
    if (!this.embeddingClient || candidates.length === 0) {
      return { matches: empty, degraded: false, formalVectorCount: 0 };
    }
    const threshold = options.threshold ?? DEFAULT_LORE_SIMILARITY_THRESHOLD;
    const modelName = this.embeddingClient.model.trim();
    const enabledLore = this.repo.listLoreEntries().filter((entry) => entry.enabled);
    if (enabledLore.length === 0) {
      return { matches: empty, degraded: false, formalVectorCount: 0 };
    }

    const loreById = new Map(enabledLore.map((entry) => [entry.id, entry]));
    const existingChunks = this.repo.listMemoryChunks({ sourceTypes: ['lore'] });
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
            const batchVecs = await this.embeddingClient.embed(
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
          this.repo.transaction(() => {
            for (const [loreId, records] of chunksByLoreId.entries()) {
              this.repo.deleteMemoryChunksBySource('lore', loreId);
              for (const rec of records) {
                this.repo.upsertMemoryChunk(rec);
              }
            }
          });
          this.vectorIndexCache.invalidate();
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
      if (raw.length <= MAX_EMBEDDING_QUERY_CHARS) {
        return raw;
      }
      let cut = MAX_EMBEDDING_QUERY_CHARS;
      const prev = raw.charCodeAt(cut - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        cut -= 1;
      }
      return raw.slice(0, cut);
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
        const embedded = await this.embeddingClient.embed(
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
      const saved = prepared.map((record) => this.repo.upsertMemoryChunk(record));
      this.vectorIndexCache.invalidate();
      return saved;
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
          const modeARes = this.runModeAHybrid({
            eligibleChunks,
            eligibleMap,
            filteredFtsHits,
            queryVector,
            queryModel: this.embeddingClient.model,
            entityTerms,
            foreshadowingHints: query.foreshadowingHints ?? [],
            topK: this.rerankerClient ? Math.max(topK, 20) : topK
          });
          return this.maybeRerank(modeARes, query.queryText, topK, query.abortSignal);
        }
      } catch (err) {
        if (isAbortError(err, query.abortSignal)) {
          throw err;
        }
        // Gracefully degrade to Mode B without blocking creation or batch runs.
      }
    }

    const modeBRes = this.runModeBFallback({
      eligibleChunks,
      eligibleMap,
      filteredFtsHits,
      entityTerms,
      foreshadowingHints: query.foreshadowingHints ?? [],
      topK: this.rerankerClient ? Math.max(topK, 20) : topK
    });
    return this.maybeRerank(modeBRes, query.queryText, topK, query.abortSignal);
  }

  private async maybeRerank(
    result: MemoryRetrievalResult,
    queryText: string,
    topK: number,
    abortSignal?: AbortSignal
  ): Promise<MemoryRetrievalResult> {
    if (
      !this.rerankerClient ||
      !queryText.trim() ||
      result.hits.length <= 1
    ) {
      return {
        ...result,
        hits: result.hits.slice(0, topK)
      };
    }

    const candidates = result.hits.slice(0, 20);
    try {
      const reranked = await this.rerankerClient.rerank(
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
            `rerank(${this.rerankerClient.model}:${item.relevanceScore.toFixed(3)})`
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
    const normalizedQueryModel = params.queryModel.trim();
    const {
      scored: vectorScored,
      embeddedChunkCount,
      compatibleChunkCount
    } = this.vectorIndexCache.scoreEligibleChunks({
      eligibleChunks: params.eligibleChunks,
      queryVector: params.queryVector,
      queryModel: normalizedQueryModel
    });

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
