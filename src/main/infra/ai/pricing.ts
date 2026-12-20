import type { ModelPricing, TokenUsage } from '@shared/types/domain';

export const ZERO_TOKEN_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 0
};

/**
 * Computes USD cost from normalized TokenUsage and per-million token rates.
 */
export function calculateUsageCostUsd(
  usage: TokenUsage,
  pricing: ModelPricing
): number {
  const cachedTokens = Math.max(0, Math.min(usage.cachedTokens, usage.promptTokens));
  const nonCachedPromptTokens = Math.max(0, usage.promptTokens - cachedTokens);
  const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd;

  const inputCost = (nonCachedPromptTokens / 1_000_000) * pricing.inputPerMillionUsd;
  const cachedCost = (cachedTokens / 1_000_000) * cachedRate;
  const outputCost =
    (Math.max(0, usage.completionTokens) / 1_000_000) * pricing.outputPerMillionUsd;

  const total = inputCost + cachedCost + outputCost;
  return Number(total.toFixed(8));
}
