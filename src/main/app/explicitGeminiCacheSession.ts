import type {
  BookRepositoryPort,
  GlobalRepositoryPort,
  PromptTemplateResolverPort,
  ProviderRuntimeConfig
} from '@main/domain/ports';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { buildProseWriterPrompt } from '@main/domain/prompts';
import {
  GeminiCacheManager,
  MIN_EXPLICIT_GEMINI_CACHE_TOKENS
} from '@main/infra/ai/geminiCacheManager';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';

export const MIN_EXPLICIT_CACHE_CHAPTERS = 5;

export interface ExplicitGeminiCacheConfig {
  enabled: boolean;
  provider: ProviderRuntimeConfig | null;
  model?: string;
}

export interface ExplicitGeminiCacheSession {
  cacheName: string | null;
  reason: string;
  cleanup: () => Promise<void>;
}

const NOOP_SESSION = (reason: string): ExplicitGeminiCacheSession => ({
  cacheName: null,
  reason,
  cleanup: async () => undefined
});

/**
 * Optionally creates a Gemini explicit `cachedContents` resource for long batch runs
 * when enabled by the user, targeting a direct `gemini` provider, with >= 4,096 prefix tokens
 * and >= 5 chapters (estimated >= 15 sequential calls). Always cleans up in `finally`.
 */
export async function startExplicitGeminiCacheSession(params: {
  enabled: boolean;
  globalRepo?: GlobalRepositoryPort;
  provider: ProviderRuntimeConfig | null;
  model?: string;
  bookId: string;
  bookTitle: string;
  plannedChapterCount: number;
  systemInstruction: string;
  fetchImpl?: typeof fetch;
}): Promise<ExplicitGeminiCacheSession> {
  if (!params.enabled) {
    return NOOP_SESSION('显式缓存开关未启用（默认零存储费隐式前缀缓存）。');
  }
  if (!params.globalRepo || !params.provider) {
    return NOOP_SESSION('未提供 Gemini 提供商配置，已回退隐式前缀缓存。');
  }
  if (params.provider.providerType !== 'gemini') {
    return NOOP_SESSION(`当前通道类型为 ${params.provider.providerType}（非直连 Gemini），已回退隐式前缀缓存。`);
  }
  if (!params.model) {
    return NOOP_SESSION('缺少目标模型名，已回退隐式前缀缓存。');
  }
  if (params.plannedChapterCount < MIN_EXPLICIT_CACHE_CHAPTERS) {
    return NOOP_SESSION(`计划连跑仅 ${params.plannedChapterCount} 章（低于 ${MIN_EXPLICIT_CACHE_CHAPTERS} 章阈值），跳过显式缓存。`);
  }
  const estTokens = estimateTokenCount(params.systemInstruction, { modelId: params.model });
  if (estTokens < MIN_EXPLICIT_GEMINI_CACHE_TOKENS) {
    return NOOP_SESSION(`共享前缀约 ${estTokens}t（低于 ${MIN_EXPLICIT_GEMINI_CACHE_TOKENS}t），跳过显式缓存。`);
  }

  const manager = new GeminiCacheManager(params.globalRepo);
  try {
    const res = await manager.createRemoteCache({
      baseUrl: params.provider.baseUrl,
      apiKey: params.provider.apiKey,
      providerId: params.provider.id,
      model: params.model,
      bookId: params.bookId,
      displayName: `nf-batch-${params.bookTitle}-${params.bookId.slice(0, 8)}`,
      systemInstruction: params.systemInstruction,
      fetchImpl: params.fetchImpl
    });
    if (res.skipped) {
      return NOOP_SESSION(res.reason);
    }
    const createdName = res.record.name;
    let cleaned = false;
    return {
      cacheName: createdName,
      reason: `已创建显式 cachedContents：${createdName}`,
      cleanup: async () => {
        if (cleaned) return;
        cleaned = true;
        await manager
          .deleteRemoteCache({
            baseUrl: params.provider!.baseUrl,
            apiKey: params.provider!.apiKey,
            name: createdName,
            fetchImpl: params.fetchImpl
          })
          .catch(() => undefined);
      }
    };
  } catch (err) {
    return NOOP_SESSION(
      `显式缓存创建失败，已安全降级为隐式前缀缓存：${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export async function prepareBatchExplicitGeminiCache(params: {
  config?: ExplicitGeminiCacheConfig;
  globalRepo?: GlobalRepositoryPort;
  repo: BookRepositoryPort;
  bookId: string;
  firstChapterIndex: number;
  plannedChapterCount: number;
  promptResolver?: PromptTemplateResolverPort | null;
  fetchImpl?: typeof fetch;
}): Promise<ExplicitGeminiCacheSession> {
  if (
    !params.config?.enabled ||
    !params.globalRepo ||
    !params.config.provider ||
    !params.config.model
  ) {
    return NOOP_SESSION('显式缓存未启用或未配置直连 Gemini。');
  }
  if (params.config.provider.providerType !== 'gemini') {
    return NOOP_SESSION('当前非直连 Gemini 通道，跳过显式缓存。');
  }
  if (params.plannedChapterCount < MIN_EXPLICIT_CACHE_CHAPTERS) {
    return NOOP_SESSION(
      `计划连跑仅 ${params.plannedChapterCount} 章（低于 ${MIN_EXPLICIT_CACHE_CHAPTERS} 章阈值），跳过显式缓存。`
    );
  }
  const book = params.repo.getBook(params.bookId);
  if (!book) {
    return NOOP_SESSION('未找到书籍记录，跳过显式缓存。');
  }
  const assembled = await new ContextAssembler(params.repo).assemble({
    bookId: params.bookId,
    chapterIndex: params.firstChapterIndex,
    maxRagHits: 0,
    tokenModelId: params.config.model
  });
  const writerOverride = params.promptResolver?.resolve('prose_scene_writer');
  const prompt = buildProseWriterPrompt({
    povMode: book.povMode,
    bannedPhrasesList: assembled.promptVariables.banned_phrases_list,
    minWords: book.targetChapterWords,
    maxWords: book.targetChapterWords,
    styleFewShotSamples: assembled.promptVariables.style_few_shot_samples,
    p0WorldRules: assembled.promptVariables.p0_world_rules,
    p2TriggeredLore: '',
    p1CharacterCardsAndSnapshots: '',
    p2RollingSummaries: '',
    p3RagMemories: '',
    p1OpenForeshadowing: '',
    prevChapterTailProse: '',
    chapterIndex: params.firstChapterIndex,
    chapterTitle: '',
    chapterBeatsFormatted: '',
    ...(writerOverride ? { systemTemplateOverride: writerOverride.systemTemplate } : {})
  });
  return startExplicitGeminiCacheSession({
    enabled: params.config.enabled,
    globalRepo: params.globalRepo,
    provider: params.config.provider,
    model: params.config.model,
    bookId: params.bookId,
    bookTitle: book.title,
    plannedChapterCount: params.plannedChapterCount,
    systemInstruction: prompt.systemPrompt,
    fetchImpl: params.fetchImpl
  });
}
