import { randomUUID } from 'node:crypto';
import type { ClockPort } from '@main/domain/ports';
import { StateExtractor } from '@main/domain/pipeline/stateExtractor';
import { buildReplacementPlan, searchChapters } from '@main/domain/search';
import {
  chunkTextForMemory,
  createModelRouterEmbeddingClient,
  HybridRetriever,
  OpenAICompatRerankerClient,
  segmentChineseForFts
} from '@main/infra/retrieval';
import { supportsEmbeddings } from '@shared/contracts/ai';
import type {
  CrossChapterReplaceResult,
  CrossChapterSearchResult,
  EmbeddingBindingStatus,
  ModelBinding,
  ReextractChapterStateResult,
  RerankerBindingStatus,
  VectorIndexRebuildMode,
  VectorIndexRebuildResult,
  VectorIndexStatus
} from '@shared/types/domain';
import { PipelineLockError, PipelineStateError } from '../pipelineErrors';
import {
  parseStringArray,
  type BookWorkspaceManagerDeps,
  type OpenedBookContext
} from './types';

export interface SearchVectorHost {
  deps: BookWorkspaceManagerDeps;
  clock: ClockPort;
  startingBatchBooks: Set<string>;
  restoringBooks: Set<string>;
  rebuildingBooks: Map<string, AbortController>;
  reextractingBooks: Set<string>;
  syncBookIndex: (bookId: string) => void;
  refreshAllEmbeddingClients: () => void;
}

function assertNotBusy(host: SearchVectorHost, ctx: OpenedBookContext, bookId: string, msg: string) {
  if (
    ctx.pipelineRunner.isBookLocked(bookId) ||
    host.startingBatchBooks.has(bookId) ||
    host.restoringBooks.has(bookId) ||
    host.rebuildingBooks.has(bookId) ||
    host.reextractingBooks.has(bookId)
  ) {
    throw new PipelineLockError(msg);
  }
}

export function searchAcrossChaptersImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    query: string;
    matchCase?: boolean;
    includeTitles?: boolean;
    includeOutlines?: boolean;
  }
): CrossChapterSearchResult {
  const volumes = ctx.repo.listVolumes(input.bookId);
  const chapters = ctx.repo.listChaptersByBook(input.bookId);
  const activeContentByVersionId = new Map<string, string>();
  for (const ch of chapters) {
    if (ch.activeVersionId) {
      const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
      if (ver) {
        activeContentByVersionId.set(ch.activeVersionId, ver.contentMd);
      }
    }
  }
  return searchChapters({
    volumes,
    chapters,
    activeContentByVersionId,
    query: input.query,
    matchCase: input.matchCase,
    includeTitles: input.includeTitles,
    includeOutlines: input.includeOutlines
  });
}

export function replaceAcrossChaptersImpl(
  host: SearchVectorHost,
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    query: string;
    replaceWith: string;
    matchCase?: boolean;
    includeTitles?: boolean;
    includeOutlines?: boolean;
    chapterIds: string[];
    expectedVersionIds?: Record<string, string | null>;
  }
): CrossChapterReplaceResult {
  assertNotBusy(
    host,
    ctx,
    input.bookId,
    '当前有运行中的流水线任务，请先暂停或等待完成后再执行跨章批量替换。'
  );

  const result = ctx.repo.transaction(() => {
    const chapters = ctx.repo.listChaptersByBook(input.bookId);
    const activeContentByVersionId = new Map<string, string>();
    for (const ch of chapters) {
      if (ch.activeVersionId) {
        const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
        if (ver) {
          activeContentByVersionId.set(ch.activeVersionId, ver.contentMd);
        }
      }
    }

    const plan = buildReplacementPlan({
      chapters,
      activeContentByVersionId,
      query: input.query,
      replaceWith: input.replaceWith,
      matchCase: input.matchCase,
      includeTitles: input.includeTitles,
      includeOutlines: input.includeOutlines,
      selectedChapterIds: input.chapterIds,
      expectedVersionIds: input.expectedVersionIds
    });

    const entityTermSet = new Set<string>();
    if (input.replaceWith.trim()) {
      entityTermSet.add(input.replaceWith.trim());
    }
    for (const char of ctx.repo.listCharacters()) {
      if (char.name.trim()) entityTermSet.add(char.name.trim());
      for (const alias of parseStringArray(char.aliasesJson)) {
        if (alias.trim()) entityTermSet.add(alias.trim());
      }
    }
    for (const lore of ctx.repo.listLoreEntries()) {
      if (lore.title.trim()) entityTermSet.add(lore.title.trim());
      for (const key of parseStringArray(lore.keysJson)) {
        if (key.trim()) entityTermSet.add(key.trim());
      }
    }
    const extraTerms = entityTermSet.size > 0 ? [...entityTermSet] : undefined;

    const updatedChapterIds: string[] = [];
    const newVersionIds: Record<string, string> = {};
    let proseChaptersUpdated = 0;
    let metadataChaptersUpdated = 0;

    for (const item of plan.updates) {
      const ch = item.chapter;
      if (item.titleChanged || item.outlineChanged) {
        ctx.repo.updateChapter(ch.id, {
          ...(item.titleChanged ? { title: item.nextTitle } : {}),
          ...(item.outlineChanged ? { outlineBrief: item.nextOutlineBrief } : {})
        });
        metadataChaptersUpdated += 1;
      }

      if (item.proseChanged && item.nextProse !== null) {
        const priorVersion = ch.activeVersionId
          ? ctx.repo.getChapterVersion(ch.activeVersionId)
          : null;
        const version = ctx.repo.createChapterVersion({
          id: randomUUID(),
          chapterId: ch.id,
          source: 'human_edit',
          contentMd: item.nextProse,
          contextManifestJson: priorVersion?.contextManifestJson ?? '{}',
          criticReportJson: null,
          modelUsed: 'batch_replace',
          tokenUsageJson: JSON.stringify({
            promptTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 0
          })
        });
        ctx.repo.setActiveChapterVersion(ch.id, version.id);
        newVersionIds[ch.id] = version.id;
        proseChaptersUpdated += 1;

        ctx.repo.deleteMemoryChunksBySource('chapter_prose', ch.id);
        const pieces = chunkTextForMemory(item.nextProse);
        pieces.forEach((piece, idx) => {
          const segmented = segmentChineseForFts(piece, {
            includeBigrams: true,
            extraTerms
          });
          ctx.repo.upsertMemoryChunk({
            id: `chapter_prose:${ch.id}:${idx}`,
            sourceType: 'chapter_prose',
            sourceId: ch.id,
            chapterIndex: ch.chapterIndex,
            chunkText: piece,
            segmentedTokens: segmented || piece,
            embeddingModel: null,
            embeddingDim: null,
            embeddingBlob: null
          });
        });
      }

      updatedChapterIds.push(ch.id);
    }

    return {
      query: plan.query,
      replaceWith: plan.replaceWith,
      chaptersUpdated: updatedChapterIds.length,
      proseChaptersUpdated,
      metadataChaptersUpdated,
      totalReplacements: plan.totalReplacements,
      updatedChapterIds,
      newVersionIds,
      skippedChapters: plan.skipped
    };
  });

  if (result.chaptersUpdated > 0) {
    host.syncBookIndex(input.bookId);
  }
  const embeddingStatus = getEmbeddingBindingStatusImpl(host.deps);
  if (embeddingStatus.effectiveMode === 'hybrid' && result.proseChaptersUpdated > 0) {
    return {
      ...result,
      vectorReindexNeededChapterIds: Object.keys(result.newVersionIds)
    };
  }
  return result;
}

export function getVectorIndexStatusImpl(
  host: SearchVectorHost,
  ctx: OpenedBookContext,
  bookId: string
): VectorIndexStatus {
  const embeddingStatus = getEmbeddingBindingStatusImpl(host.deps);
  const providerMeta = embeddingStatus.binding?.providerId
    ? host.deps.globalRepo.getProviderMeta(embeddingStatus.binding.providerId)
    : null;
  return ctx.retriever.inspectVectorIndexStatus(
    bookId,
    embeddingStatus.effectiveMode,
    providerMeta?.name ?? null,
    host.rebuildingBooks.has(bookId)
  );
}

export async function rebuildVectorIndexImpl(
  host: SearchVectorHost,
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    mode?: VectorIndexRebuildMode;
    chapterIds?: string[];
  }
): Promise<VectorIndexRebuildResult> {
  const { bookId } = input;
  const mode: VectorIndexRebuildMode = input.mode ?? 'missing_or_stale';
  assertNotBusy(
    host,
    ctx,
    bookId,
    '当前书库有运行中的流水线、备份恢复、状态重抽或向量重建任务，请等待完成后重试。'
  );

  const embeddingStatus = getEmbeddingBindingStatusImpl(host.deps);
  if (embeddingStatus.effectiveMode !== 'hybrid') {
    throw new PipelineStateError(
      '当前未启用有效的 Embedding 模型（处于 Mode B FTS5 模式），请先在「工厂与设置」绑定可用向量模型。'
    );
  }

  const jobId = randomUUID();
  const controller = new AbortController();
  host.rebuildingBooks.set(bookId, controller);
  try {
    const res = await ctx.retriever.rebuildVectorIndex({
      mode,
      chapterIds: input.chapterIds,
      abortSignal: controller.signal,
      onProgress: (progress) => {
        host.deps.onVectorIndexProgress?.({
          bookId,
          jobId,
          mode,
          ...progress,
          timestamp: host.clock.nowMs()
        });
      }
    });
    return {
      bookId,
      jobId,
      mode,
      ...res
    };
  } catch (error) {
    host.deps.onVectorIndexProgress?.({
      bookId,
      jobId,
      mode,
      status: 'failed',
      totalChunks: 0,
      processedChunks: 0,
      updatedChunks: 0,
      failedBatches: 1,
      message: error instanceof Error ? error.message : String(error),
      timestamp: host.clock.nowMs()
    });
    throw error;
  } finally {
    if (host.rebuildingBooks.get(bookId) === controller) {
      host.rebuildingBooks.delete(bookId);
    }
  }
}

export async function reextractChapterStateImpl(
  host: SearchVectorHost,
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    chapterId: string;
  }
): Promise<ReextractChapterStateResult> {
  const { bookId, chapterId } = input;
  assertNotBusy(
    host,
    ctx,
    bookId,
    '当前书库有运行中的流水线、备份恢复、状态重抽或向量重建任务，请等待完成后重试。'
  );

  const book = ctx.repo.getBook(bookId);
  const chapter = ctx.repo.getChapter(chapterId);
  if (!book || !chapter) {
    throw new PipelineStateError('未找到目标书籍或章节。');
  }
  const volume = ctx.repo.getVolume(chapter.volumeId);
  if (!volume) {
    throw new PipelineStateError('未找到目标章节所属卷记录。');
  }
  if (!chapter.activeVersionId) {
    throw new PipelineStateError('该章节尚无已保存正文，请先写作并保存后再重抽状态。');
  }
  const activeVersion = ctx.repo.getChapterVersion(chapter.activeVersionId);
  if (!activeVersion || !activeVersion.contentMd.trim()) {
    throw new PipelineStateError('该章节当前正文为空，无法抽取状态。');
  }

  host.reextractingBooks.add(bookId);
  try {
    const extractor = new StateExtractor(host.deps.modelRouter, {
      chunkBuilder: ctx.retriever,
      loreSimilarity: ctx.retriever
    });
    const res = await extractor.extractAndCommit({
      repo: ctx.repo,
      book,
      volume,
      chapter,
      versionId: activeVersion.id,
      finalProse: activeVersion.contentMd,
      enableVolumeSummary: false
    });
    host.syncBookIndex(bookId);
    return {
      chapter: res.chapter,
      updatedSnapshotCount: res.updatedSnapshotCount,
      createdDraftCharacterCount: res.createdDraftCharacterCount,
      plantedForeshadowingCount: res.plantedForeshadowingCount,
      updatedForeshadowingCount: res.updatedForeshadowingCount,
      createdLoreCandidateCount: res.createdLoreCandidateCount,
      createdLoreUpdateCandidateCount: res.createdLoreUpdateCandidateCount ?? 0,
      indexedChunkCount: res.indexedChunkCount,
      skippedReferences: res.skippedReferences,
      costUsd: res.costUsd,
      usage: res.usage
    };
  } finally {
    host.reextractingBooks.delete(bookId);
  }
}

export function getEmbeddingBindingStatusImpl(
  deps: BookWorkspaceManagerDeps
): EmbeddingBindingStatus {
  const binding = deps.globalRepo.getSetting<ModelBinding | null>('embedding_binding');
  if (!binding?.providerId || !binding?.model) {
    return {
      binding: null,
      effectiveMode: 'fts_fallback',
      notice:
        '未配置 Embedding 模型，当前自动启用 Mode B 本地增强检索（FTS5 + 实体共现 + 伏笔加权）。'
    };
  }
  const provider = deps.globalRepo.getProviderMeta(binding.providerId);
  if (!provider) {
    return {
      binding,
      effectiveMode: 'fts_fallback',
      notice: `绑定的供应商 "${binding.providerId}" 不存在，已自动降级为 Mode B（FTS5 检索）。`
    };
  }
  if (!provider.isEnabled) {
    return {
      binding,
      effectiveMode: 'fts_fallback',
      notice: `绑定的供应商 "${provider.name}" 已禁用，已自动降级为 Mode B（FTS5 检索）。`
    };
  }
  if (!supportsEmbeddings(provider.providerType)) {
    return {
      binding,
      effectiveMode: 'fts_fallback',
      notice: `供应商 "${provider.name}"（${provider.providerType}）不支持 Embedding 接口，已自动降级为 Mode B（FTS5 检索）。`
    };
  }
  return {
    binding,
    effectiveMode: 'hybrid',
    notice: `已启用 Mode A 混合检索：${provider.name} / ${binding.model} + 本地 FTS5 RRF 融合。`
  };
}

export function saveEmbeddingBindingImpl(
  host: SearchVectorHost,
  binding: ModelBinding | null
): EmbeddingBindingStatus {
  if (binding !== null) {
    const provider = host.deps.globalRepo.getProviderMeta(binding.providerId);
    if (!provider) {
      throw new PipelineStateError(
        `Embedding provider "${binding.providerId}" does not exist.`
      );
    }
    if (!supportsEmbeddings(provider.providerType)) {
      throw new PipelineStateError(
        `供应商 "${provider.name}"（${provider.providerType}）不支持 Embedding 接口，请选择 SiliconFlow / OpenAI / Gemini / Ollama 或其他兼容供应商，或清除绑定以使用 Mode B。`
      );
    }
  }
  host.deps.globalRepo.setSetting('embedding_binding', binding);
  host.refreshAllEmbeddingClients();
  return getEmbeddingBindingStatusImpl(host.deps);
}

export function getRerankerBindingStatusImpl(
  deps: BookWorkspaceManagerDeps
): RerankerBindingStatus {
  const binding = deps.globalRepo.getSetting<ModelBinding | null>('reranker_binding');
  if (!binding?.providerId || !binding?.model) {
    return { binding: null, enabled: false, providerName: null };
  }
  const provider = deps.globalRepo.getProviderMeta(binding.providerId);
  if (!provider || !provider.isEnabled) {
    return { binding, enabled: false, providerName: provider?.name ?? null };
  }
  return { binding, enabled: true, providerName: provider.name };
}

export function saveRerankerBindingImpl(
  host: SearchVectorHost,
  binding: ModelBinding | null
): RerankerBindingStatus {
  if (binding !== null) {
    const provider = host.deps.globalRepo.getProviderMeta(binding.providerId);
    if (!provider) {
      throw new PipelineStateError(
        `Reranker provider "${binding.providerId}" does not exist.`
      );
    }
    if (!binding.model.trim()) {
      throw new PipelineStateError('请填写 Reranker 模型 ID。');
    }
  }
  host.deps.globalRepo.setSetting('reranker_binding', binding);
  host.refreshAllEmbeddingClients();
  return getRerankerBindingStatusImpl(host.deps);
}

export function refreshEmbeddingClientImpl(
  deps: BookWorkspaceManagerDeps,
  retriever: HybridRetriever,
  bookId: string
): void {
  const embeddingBinding =
    deps.globalRepo.getSetting<ModelBinding | null>('embedding_binding');
  if (embeddingBinding?.providerId && embeddingBinding?.model) {
    const provider = deps.globalRepo.getProviderMeta(embeddingBinding.providerId);
    if (provider?.isEnabled && supportsEmbeddings(provider.providerType)) {
      retriever.setEmbeddingClient(
        createModelRouterEmbeddingClient(deps.modelRouter, embeddingBinding, {
          bookId
        })
      );
      return;
    }
  }
  retriever.setEmbeddingClient(null);
}

export function refreshRerankerClientImpl(
  deps: BookWorkspaceManagerDeps,
  retriever: HybridRetriever
): void {
  const rerankerBinding =
    deps.globalRepo.getSetting<ModelBinding | null>('reranker_binding');
  if (rerankerBinding?.providerId && rerankerBinding?.model) {
    try {
      const provider = deps.globalRepo.getDecryptedProvider(rerankerBinding.providerId);
      if (provider?.isEnabled) {
        retriever.setRerankerClient(
          new OpenAICompatRerankerClient(provider, rerankerBinding)
        );
        return;
      }
    } catch {
      // Ignore undecryptable credentials so book opening never crashes.
    }
  }
  retriever.setRerankerClient(null);
}
