import type { ProviderProfileMeta, UsageLogRecord } from '@shared/types/domain';

export const PROXY_ZERO_CACHE_THRESHOLD = 3;

export interface ProxyZeroCacheWarning {
  providerId: string;
  providerName: string;
  consecutiveZeroCacheCalls: number;
  latestModel: string;
}

/**
 * Detects enabled `openai_compatible` proxy providers whose most recent N
 * successful calls with promptTokens > 0 all reported `cachedTokens === 0`.
 * Automatically clears once any newer call reports `cachedTokens > 0`.
 */
export function detectProxyZeroCacheWarnings(
  providers: readonly ProviderProfileMeta[],
  logs: readonly UsageLogRecord[],
  threshold = PROXY_ZERO_CACHE_THRESHOLD
): ProxyZeroCacheWarning[] {
  const safeThreshold = Math.max(1, Math.floor(threshold));
  const proxyProviders = providers.filter(
    (p) => p.isEnabled && p.providerType === 'openai_compatible'
  );
  if (proxyProviders.length === 0 || logs.length === 0) {
    return [];
  }

  const orderedLogs = [...logs].sort((a, b) => b.createdAt - a.createdAt);
  const warnings: ProxyZeroCacheWarning[] = [];

  for (const provider of proxyProviders) {
    let consecutive = 0;
    let latestModel = '';
    for (const log of orderedLogs) {
      if (log.providerId !== provider.id || !log.success || log.promptTokens <= 0) {
        continue;
      }
      if (!latestModel) {
        latestModel = log.model;
      }
      if (log.cachedTokens > 0) {
        break;
      }
      consecutive += 1;
    }
    if (consecutive >= safeThreshold) {
      warnings.push({
        providerId: provider.id,
        providerName: provider.name,
        consecutiveZeroCacheCalls: consecutive,
        latestModel
      });
    }
  }

  return warnings;
}
