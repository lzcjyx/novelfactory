import type {
  BookRepositoryPort,
  EmbeddingClientPort,
  LoreSimilarityMatch,
  LoreSimilarityPort,
  MemoryChunkBuilderPort,
  MemoryChunkPrepareInput,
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
import { float32ArrayToBytes } from './vectorMath';
import { VectorIndexCache } from './vectorIndexCache';
import {
  DEFAULT_LORE_SIMILARITY_THRESHOLD,
  MAX_EMBEDDING_BATCH_SIZE,
  checkSimilarFormalLoreImpl,
  truncateForEmbedding
} from './hybridLoreSimilarity';
import {
  FTS_FALLBACK_NOTICE,
  dedupeNormalizedTerms,
  maybeRerankImpl,
  runModeAHybridImpl,
  runModeBFallbackImpl
} from './hybridScorer';

export { DEFAULT_LORE_SIMILARITY_THRESHOLD, FTS_FALLBACK_NOTICE };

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
    return checkSimilarFormalLoreImpl({
      repo: this.repo,
      embeddingClient: this.embeddingClient,
      invalidateVectorCache: () => this.vectorIndexCache.invalidate(),
      candidates,
      options
    });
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

    const entityTerms = dedupeNormalizedTerms(query.entityTerms ?? []);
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
        const queryForEmbedding = truncateForEmbedding(query.queryText);
        const vectors = await this.embeddingClient.embed(
          [queryForEmbedding],
          'RETRIEVAL_QUERY',
          query.abortSignal
        );
        const queryVector = vectors[0];
        if (queryVector && queryVector.length > 0) {
          const modeARes = runModeAHybridImpl({
            vectorIndexCache: this.vectorIndexCache,
            eligibleChunks,
            eligibleMap,
            filteredFtsHits,
            queryVector,
            queryModel: this.embeddingClient.model,
            entityTerms,
            foreshadowingHints: query.foreshadowingHints ?? [],
            topK: this.rerankerClient ? Math.max(topK, 20) : topK
          });
          return maybeRerankImpl(
            this.rerankerClient,
            modeARes,
            query.queryText,
            topK,
            query.abortSignal
          );
        }
      } catch (err) {
        if (isAbortError(err, query.abortSignal)) {
          throw err;
        }
        // Gracefully degrade to Mode B without blocking creation or batch runs.
      }
    }

    const modeBRes = runModeBFallbackImpl({
      eligibleChunks,
      eligibleMap,
      filteredFtsHits,
      entityTerms,
      foreshadowingHints: query.foreshadowingHints ?? [],
      topK: this.rerankerClient ? Math.max(topK, 20) : topK
    });
    return maybeRerankImpl(
      this.rerankerClient,
      modeBRes,
      query.queryText,
      topK,
      query.abortSignal
    );
  }
}
