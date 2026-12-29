import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import type { GeminiContextCacheRecord } from '@shared/types/domain';

export const DEFAULT_GEMINI_CACHE_TTL_SEC = 3600;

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
}
