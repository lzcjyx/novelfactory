import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import type { GeminiContextCacheRecord } from '@shared/types/domain';

export const DEFAULT_GEMINI_CACHE_TTL_SEC = 3600;
export const MIN_EXPLICIT_GEMINI_CACHE_TOKENS = 4096;

/**
 * Manages Gemini explicit `cachedContents` registry metadata and TTL expiry cleanup.
 * When live API creation is executed, callers register the returned cache resource name
 * so stale/expired caches are tracked and purged without orphan billing.
 */
export class GeminiCacheManager {
  constructor(
    private readonly globalRepo: GlobalRepositoryPort,
    private readonly clock: ClockPort = { nowMs: () => Date.now() }
  ) {}

  buildCachedContentRequest(params: {
    model: string;
    systemInstruction: string;
    displayName: string;
    ttlSeconds?: number;
  }): Record<string, unknown> {
    const ttl = Math.max(60, Math.min(86_400, params.ttlSeconds ?? DEFAULT_GEMINI_CACHE_TTL_SEC));
    return {
      model: params.model.startsWith('models/') ? params.model : `models/${params.model}`,
      displayName: params.displayName.slice(0, 120),
      systemInstruction: {
        parts: [{ text: params.systemInstruction }]
      },
      ttl: `${ttl}s`
    };
  }

  registerCache(params: {
    name: string;
    providerId: string;
    model: string;
    bookId: string;
    tokenCount: number;
    ttlSeconds?: number;
  }): GeminiContextCacheRecord {
    const ttlMs = (params.ttlSeconds ?? DEFAULT_GEMINI_CACHE_TTL_SEC) * 1000;
    const record = {
      name: params.name,
      providerId: params.providerId,
      model: params.model,
      bookId: params.bookId,
      tokenCount: Math.max(0, params.tokenCount),
      expiresAt: this.clock.nowMs() + ttlMs
    };
    if (this.globalRepo.upsertGeminiCache) {
      return this.globalRepo.upsertGeminiCache(record);
    }
    return { ...record, createdAt: this.clock.nowMs() };
  }

  listActive(bookId?: string): GeminiContextCacheRecord[] {
    const now = this.clock.nowMs();
    return (this.globalRepo.listGeminiCaches?.(bookId) ?? []).filter((c) => c.expiresAt > now);
  }

  listAll(bookId?: string): GeminiContextCacheRecord[] {
    return this.globalRepo.listGeminiCaches?.(bookId) ?? [];
  }

  cleanupExpired(): { removedCount: number } {
    const removedCount = this.globalRepo.deleteExpiredGeminiCaches?.(this.clock.nowMs()) ?? 0;
    return { removedCount };
  }

  /**
   * Calls Gemini REST `POST /v1beta/cachedContents` when an API key is provided and
   * the shared prefix exceeds the minimum profitable threshold (`4096` tokens).
   * Otherwise skips honestly so callers continue using zero-fee implicit caching.
   */
  async createRemoteCache(params: {
    baseUrl?: string | null;
    apiKey?: string | null;
    providerId: string;
    model: string;
    bookId: string;
    displayName: string;
    systemInstruction: string;
    ttlSeconds?: number;
    fetchImpl?: typeof fetch;
  }): Promise<
    | { skipped: true; reason: string }
    | { skipped: false; record: GeminiContextCacheRecord }
  > {
    if (!params.apiKey) {
      return { skipped: true, reason: '未配置 Gemini API Key，继续使用隐式前缀缓存。' };
    }
    const estTokens = estimateTokenCount(params.systemInstruction);
    if (estTokens < MIN_EXPLICIT_GEMINI_CACHE_TOKENS) {
      return {
        skipped: true,
        reason: `共享前缀仅约 ${estTokens} tokens（低于 ${MIN_EXPLICIT_GEMINI_CACHE_TOKENS}），跳过显式缓存以节省存储费。`
      };
    }
    const root = (params.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const apiRoot = root.endsWith('/v1beta') ? root : `${root}/v1beta`;
    const fetchFn = params.fetchImpl ?? fetch;
    const body = this.buildCachedContentRequest({
      model: params.model,
      systemInstruction: params.systemInstruction,
      displayName: params.displayName,
      ttlSeconds: params.ttlSeconds
    });
    const res = await fetchFn(`${apiRoot}/cachedContents?key=${encodeURIComponent(params.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      throw new Error(`Gemini cachedContents 创建失败：HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      name?: string;
      expireTime?: string;
      usageMetadata?: { totalTokenCount?: number };
    };
    if (!json.name) {
      throw new Error('Gemini cachedContents 响应缺少 name 字段。');
    }
    const expiresAt = json.expireTime
      ? Date.parse(json.expireTime)
      : this.clock.nowMs() + (params.ttlSeconds ?? DEFAULT_GEMINI_CACHE_TTL_SEC) * 1000;
    const record = this.globalRepo.upsertGeminiCache
      ? this.globalRepo.upsertGeminiCache({
          name: json.name,
          providerId: params.providerId,
          model: params.model,
          bookId: params.bookId,
          tokenCount: json.usageMetadata?.totalTokenCount ?? estTokens,
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.clock.nowMs() + 3600_000
        })
      : {
          name: json.name,
          providerId: params.providerId,
          model: params.model,
          bookId: params.bookId,
          tokenCount: json.usageMetadata?.totalTokenCount ?? estTokens,
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.clock.nowMs() + 3600_000,
          createdAt: this.clock.nowMs()
        };
    return { skipped: false, record };
  }

  async deleteRemoteCache(params: {
    baseUrl?: string | null;
    apiKey?: string | null;
    name: string;
    fetchImpl?: typeof fetch;
  }): Promise<{ ok: boolean; deletedRemote: boolean }> {
    let deletedRemote = false;
    if (params.apiKey) {
      const root = (params.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
      const apiRoot = root.endsWith('/v1beta') ? root : `${root}/v1beta`;
      const fetchFn = params.fetchImpl ?? fetch;
      const cleanName = params.name.replace(/^\/+/, '');
      const res = await fetchFn(
        `${apiRoot}/${cleanName}?key=${encodeURIComponent(params.apiKey)}`,
        { method: 'DELETE' }
      );
      deletedRemote = res.ok || res.status === 404;
    }
    this.globalRepo.deleteGeminiCacheByName?.(params.name);
    return { ok: true, deletedRemote };
  }
}
