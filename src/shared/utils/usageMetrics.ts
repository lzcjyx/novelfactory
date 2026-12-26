import type { UsageRoleKey, UsageSummary } from '../types/domain';

export const CORE_USAGE_ROLES = [
  'architect',
  'planner',
  'writer',
  'critic',
  'extractor'
] as const satisfies readonly UsageRoleKey[];

export const ALL_USAGE_ROLE_ORDER: readonly UsageRoleKey[] = [
  ...CORE_USAGE_ROLES,
  'embedding',
  'connection_test'
];

export const USAGE_ROLE_META: Record<
  UsageRoleKey,
  { label: string; shortLabel: string }
> = {
  architect: { label: 'Architect 策划师', shortLabel: '策划' },
  planner: { label: 'Planner 分镜师', shortLabel: '分镜' },
  writer: { label: 'Writer 写手', shortLabel: '写手' },
  critic: { label: 'Critic 审计官', shortLabel: '审计' },
  extractor: { label: 'Extractor 档案员', shortLabel: '档案' },
  embedding: { label: 'Embedding 向量', shortLabel: '向量' },
  connection_test: { label: '连通性测试', shortLabel: '测连' }
};

export function createEmptyUsageSummary(): UsageSummary {
  return {
    totalCalls: 0,
    failedCalls: 0,
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    cacheHitRate: null,
    byRole: []
  };
}

/**
 * Computes Prompt Caching hit rate strictly within [0, 1].
 * Returns null when promptTokens <= 0 so UI can show "—" instead of a misleading 0.0%.
 */
export function computeCacheHitRate(
  promptTokens: number,
  effectiveCachedTokens: number
): number | null {
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) {
    return null;
  }
  const safeCached = Number.isFinite(effectiveCachedTokens)
    ? Math.max(0, Math.min(promptTokens, effectiveCachedTokens))
    : 0;
  return Number((safeCached / promptTokens).toFixed(6));
}

export function formatCacheHitRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return '—';
  }
  const clamped = Math.max(0, Math.min(1, rate));
  return `${(clamped * 100).toFixed(1)}%`;
}

export function compareUsageRoles(a: string, b: string): number {
  const ia = ALL_USAGE_ROLE_ORDER.indexOf(a as UsageRoleKey);
  const ib = ALL_USAGE_ROLE_ORDER.indexOf(b as UsageRoleKey);
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return a.localeCompare(b);
}
