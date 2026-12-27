import type {
  ProviderRuntimeConfig,
  RerankerClientPort,
  RerankResultItem
} from '@main/domain/ports';
import { DEFAULT_PROVIDER_ENDPOINTS } from '@shared/contracts/ai';
import { redactSecrets } from '@main/infra/security/logRedactor';
import type { ModelBinding } from '@shared/types/domain';

export type RerankerFetchFn = typeof fetch;

function resolveRerankEndpoint(provider: ProviderRuntimeConfig): string {
  const rawBase =
    provider.baseUrl?.trim() || DEFAULT_PROVIDER_ENDPOINTS[provider.providerType];
  if (!rawBase) {
    throw new Error(
      `Reranker provider "${provider.id}" (${provider.providerType}) is missing a baseUrl.`
    );
  }
  const normalized = rawBase.replace(/\/+$/, '');
  if (/\/rerank$/i.test(normalized)) {
    return normalized;
  }
  return `${normalized}/rerank`;
}

/**
 * Standard OpenAI-compatible / SiliconFlow / Jina / vLLM Cross-Encoder rerank client.
 * Calls POST `<baseUrl>/rerank` with `{ model, query, documents, top_n }`.
 */
export class OpenAICompatRerankerClient implements RerankerClientPort {
  readonly model: string;
  private readonly provider: ProviderRuntimeConfig;
  private readonly fetchFn: RerankerFetchFn;

  constructor(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    options: { fetchFn?: RerankerFetchFn } = {}
  ) {
    this.provider = provider;
    this.model = binding.model.trim();
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async rerank(
    query: string,
    documents: string[],
    topN: number,
    abortSignal?: AbortSignal
  ): Promise<RerankResultItem[]> {
    if (!query.trim() || documents.length === 0 || topN <= 0) {
      return [];
    }
    const endpoint = resolveRerankEndpoint(this.provider);
    const timeoutMs = Math.max(2000, Math.min(this.provider.timeoutMs || 30_000, 30_000));
    const controller = new AbortController();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const onCallerAbort = () => controller.abort();
    if (abortSignal) {
      if (abortSignal.aborted) {
        const err = new Error('Rerank request aborted.');
        err.name = 'AbortError';
        throw err;
      }
      abortSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...this.provider.extraHeaders
      };
      if (this.provider.apiKey) {
        headers.Authorization = `Bearer ${this.provider.apiKey}`;
      }

      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          query,
          documents,
          top_n: Math.min(topN, documents.length)
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(
          redactSecrets(
            `Rerank HTTP ${response.status}: ${errBody.slice(0, 200)}`,
            [this.provider.apiKey]
          )
        );
      }

      const payload = (await response.json()) as {
        results?: Array<{ index?: unknown; relevance_score?: unknown }>;
      };
      if (!Array.isArray(payload.results)) {
        throw new Error('Rerank response missing results array.');
      }

      return payload.results
        .filter(
          (item): item is { index: number; relevance_score: number } =>
            typeof item?.index === 'number' &&
            Number.isInteger(item.index) &&
            item.index >= 0 &&
            item.index < documents.length &&
            typeof item?.relevance_score === 'number' &&
            Number.isFinite(item.relevance_score)
        )
        .map((item) => ({
          index: item.index,
          relevanceScore: item.relevance_score
        }))
        .sort((a, b) => b.relevanceScore - a.relevanceScore)
        .slice(0, topN);
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}
