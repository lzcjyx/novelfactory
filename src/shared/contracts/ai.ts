import { z } from 'zod';
import type { ModelPricing, ProviderType } from '../types/domain';

export const AgentRoleSchema = z.enum([
  'architect',
  'planner',
  'writer',
  'critic',
  'extractor'
]);

export const ProviderTypeSchema = z.enum([
  'gemini',
  'deepseek',
  'openai',
  'openrouter',
  'siliconflow',
  'ollama',
  'openai_compatible'
]);

export const ThinkingLevelSchema = z.enum([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh'
]);

export const ThinkingOptionsSchema = z.object({
  enabled: z.boolean().optional(),
  level: ThinkingLevelSchema.optional(),
  budgetTokens: z.number().int().min(0).optional()
});

export const SamplingOptionsSchema = z.object({
  repeatPenalty: z.number().min(0).max(3).optional(),
  minP: z.number().min(0).max(1).optional(),
  logitBias: z.record(z.string(), z.number().min(-100).max(100)).optional()
});

export const ModelBindingSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
  thinking: ThinkingOptionsSchema.optional(),
  cacheControl: z.boolean().optional(),
  samplingOptions: SamplingOptionsSchema.optional()
});

export interface RoleRoutePresetEntry {
  thinkingLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  maxOutputTokens: number;
}

export interface RoutePresetDefinition {
  id:
    | 'long_balanced'
    | 'quality_cost_hybrid'
    | 'heterogeneous_economy'
    | 'fast_economy'
    | 'deep_polish';
  label: string;
  summary: string;
  recommendationNote?: string;
  roleModelHints?: Partial<Record<z.infer<typeof AgentRoleSchema>, string>>;
  roles: Record<z.infer<typeof AgentRoleSchema>, RoleRoutePresetEntry>;
}

/**
 * One-click thinking & output-token presets applied to the 5 agent roles.
 * Never overwrites the user's bound providers or model IDs.
 */
export const RECOMMENDED_ROUTE_PRESETS: readonly RoutePresetDefinition[] = [
  {
    id: 'long_balanced',
    label: '长章均衡（推荐）',
    summary: 'Writer medium / 16384，Critic high / 16384，Architect high / 16384',
    roles: {
      architect: { thinkingLevel: 'high', maxOutputTokens: 16384 },
      planner: { thinkingLevel: 'low', maxOutputTokens: 8192 },
      writer: { thinkingLevel: 'medium', maxOutputTokens: 16384 },
      critic: { thinkingLevel: 'high', maxOutputTokens: 16384 },
      extractor: { thinkingLevel: 'off', maxOutputTokens: 8192 }
    }
  },
  {
    id: 'quality_cost_hybrid',
    label: '质量-成本双优',
    summary:
      '黄金三章/高潮章 Writer 建议切 gemini-4-hydrogen-high，其余批量/规划/抽取走 deepseek-flash',
    recommendationNote:
      '混编推荐（基于 V7 P3 双模型实测）：将 Writer 前 3 章或卷末高潮章设为 gemini-4-hydrogen-high（Critic 85.0 / Beta 76.7），批量初稿、Planner 与 Extractor 默认绑定 deepseek-flash（吃满 35–38% 缓存命中，单章成本低至约 1/10）。若代理未透传 cachedTokens，关键章建议优先直连官方端点或启用 Gemini 显式 cachedContents。本预设仅调整思考档位与输出上限，不会覆盖已绑定的供应商与模型 ID。',
    roleModelHints: {
      architect: '建议：deepseek-flash（低成本蓝图策划）',
      planner: '建议：deepseek-flash（关闭思考，吃满缓存）',
      writer: '黄金三章/高潮章：gemini-4-hydrogen-high；批量初稿可切 deepseek-flash',
      critic: '建议：gemini-4-hydrogen-high（强审）或 deepseek-flash + 自动返修',
      extractor: '建议：deepseek-flash（关闭思考，高性价比抽取）'
    },
    roles: {
      architect: { thinkingLevel: 'medium', maxOutputTokens: 16384 },
      planner: { thinkingLevel: 'off', maxOutputTokens: 6144 },
      writer: { thinkingLevel: 'medium', maxOutputTokens: 16384 },
      critic: { thinkingLevel: 'high', maxOutputTokens: 16384 },
      extractor: { thinkingLevel: 'off', maxOutputTokens: 6144 }
    }
  },
  {
    id: 'heterogeneous_economy',
    label: '异构省钱（推荐混搭）',
    summary: 'Planner / Extractor off / 6144（建议绑非推理轻量模型），Writer medium / 16384，Critic high / 16384',
    recommendationNote:
      '提示：部分推理模型（如经代理网关的 gemini-4-hydrogen）即使设置 thinking: false 仍会产生隐式内部推理 Token。将 Planner / Extractor 手动切换为非推理轻量模型（如 deepseek-flash），仅让 Writer / Critic 使用主力模型，可显著降低批跑费用。本预设不会覆盖已绑定的供应商与模型 ID。',
    roleModelHints: {
      architect: '建议：主力策划模型',
      planner: '建议：轻量非推理模型（如 deepseek-flash）',
      writer: '建议：主力写作模型',
      critic: '建议：强逻辑审计模型',
      extractor: '建议：轻量非推理模型（如 deepseek-flash）'
    },
    roles: {
      architect: { thinkingLevel: 'high', maxOutputTokens: 16384 },
      planner: { thinkingLevel: 'off', maxOutputTokens: 6144 },
      writer: { thinkingLevel: 'medium', maxOutputTokens: 16384 },
      critic: { thinkingLevel: 'high', maxOutputTokens: 16384 },
      extractor: { thinkingLevel: 'off', maxOutputTokens: 6144 }
    }
  },
  {
    id: 'fast_economy',
    label: '省钱疾速',
    summary: 'Writer low / 12288，Critic medium / 8192，Planner & Extractor off',
    roles: {
      architect: { thinkingLevel: 'medium', maxOutputTokens: 12288 },
      planner: { thinkingLevel: 'off', maxOutputTokens: 4096 },
      writer: { thinkingLevel: 'low', maxOutputTokens: 12288 },
      critic: { thinkingLevel: 'medium', maxOutputTokens: 8192 },
      extractor: { thinkingLevel: 'off', maxOutputTokens: 4096 }
    }
  },
  {
    id: 'deep_polish',
    label: '深度精修',
    summary: 'Architect / Writer / Critic 全部 high / 24576',
    roles: {
      architect: { thinkingLevel: 'high', maxOutputTokens: 24576 },
      planner: { thinkingLevel: 'medium', maxOutputTokens: 12288 },
      writer: { thinkingLevel: 'high', maxOutputTokens: 24576 },
      critic: { thinkingLevel: 'high', maxOutputTokens: 24576 },
      extractor: { thinkingLevel: 'low', maxOutputTokens: 8192 }
    }
  }
];

export const AgentRouteConfigSchema = z.object({
  role: AgentRoleSchema,
  primary: ModelBindingSchema,
  fallback: ModelBindingSchema.optional()
});

export const ProviderConfigInputSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  providerType: ProviderTypeSchema,
  baseUrl: z.string().url().nullable().optional(),
  apiKey: z.string().nullable().optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).default(180_000),
  extraHeaders: z.record(z.string(), z.string()).default({}),
  isEnabled: z.boolean().default(true)
});

export const ModelPricingSchema = z.object({
  inputPerMillionUsd: z.number().nonnegative(),
  outputPerMillionUsd: z.number().nonnegative(),
  cachedInputPerMillionUsd: z.number().nonnegative().optional()
});

export const AI_RUNTIME_SETTINGS_KEY = 'ai_runtime_settings';

export const DEFAULT_AI_RUNTIME_SETTINGS = {
  sessionLimitCooldownMs: 5000,
  interStageDelayMs: 0
} as const;

export const BetaReaderSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  platformTaste: z.enum(['standard', 'qidian', 'fanqie', 'jinjiang']).default('standard'),
  blockingThreshold: z.number().int().min(1).max(100).nullable().default(null),
  role: z.enum(['extractor', 'planner', 'critic']).default('extractor')
});

export const DEFAULT_BETA_READER_SETTINGS = {
  enabled: false,
  platformTaste: 'standard' as const,
  blockingThreshold: null,
  role: 'extractor' as const
};

export const AiRuntimeSettingsSchema = z.object({
  sessionLimitCooldownMs: z
    .number()
    .int()
    .min(0)
    .max(120_000)
    .default(DEFAULT_AI_RUNTIME_SETTINGS.sessionLimitCooldownMs),
  interStageDelayMs: z
    .number()
    .int()
    .min(0)
    .max(60_000)
    .default(DEFAULT_AI_RUNTIME_SETTINGS.interStageDelayMs),
  betaReader: BetaReaderSettingsSchema.optional(),
  enableExplicitGeminiCache: z.boolean().optional()
});

export type AiRuntimeSettings = z.infer<typeof AiRuntimeSettingsSchema>;

function parseFiniteSettingNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function resolveAiRuntimeSettings(raw: unknown): AiRuntimeSettings {
  const parsed = AiRuntimeSettingsSchema.safeParse(raw ?? {});
  if (parsed.success) {
    return parsed.data;
  }
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawCooldown = parseFiniteSettingNumber(obj['sessionLimitCooldownMs']);
  const rawStageDelay = parseFiniteSettingNumber(obj['interStageDelayMs']);
  const parsedBeta = BetaReaderSettingsSchema.safeParse(obj['betaReader']);
  return {
    sessionLimitCooldownMs:
      rawCooldown !== undefined
        ? Math.max(0, Math.min(120_000, Math.round(rawCooldown)))
        : DEFAULT_AI_RUNTIME_SETTINGS.sessionLimitCooldownMs,
    interStageDelayMs:
      rawStageDelay !== undefined
        ? Math.max(0, Math.min(60_000, Math.round(rawStageDelay)))
        : DEFAULT_AI_RUNTIME_SETTINGS.interStageDelayMs,
    ...(parsedBeta.success ? { betaReader: parsedBeta.data } : {}),
    ...(typeof obj['enableExplicitGeminiCache'] === 'boolean'
      ? { enableExplicitGeminiCache: obj['enableExplicitGeminiCache'] }
      : {})
  };
}

export const TokenUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().default(0),
  cachedTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative()
});

export const DEFAULT_PROVIDER_ENDPOINTS: Record<ProviderType, string | null> = {
  gemini: null,
  deepseek: 'https://api.deepseek.com',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  ollama: 'http://localhost:11434/v1',
  openai_compatible: null
};

const NON_EMBEDDING_PROVIDERS: ReadonlySet<ProviderType> = new Set(['deepseek']);

export function supportsEmbeddings(providerType: ProviderType): boolean {
  return !NON_EMBEDDING_PROVIDERS.has(providerType);
}

const EMBEDDING_MODEL_PATTERN =
  /(?:embed|embedding|text-embedding|(?:^|[-_/])(?:bge|m3e|gte|e5)(?:[-_/]|$))/i;
const RERANK_MODEL_PATTERN = /rerank/i;

export function isLikelyEmbeddingModel(modelId: string): boolean {
  return (
    EMBEDDING_MODEL_PATTERN.test(modelId) && !RERANK_MODEL_PATTERN.test(modelId)
  );
}

export function isLikelyRerankModel(modelId: string): boolean {
  return RERANK_MODEL_PATTERN.test(modelId);
}

export function isOpenRouterClaudeModel(modelId: string): boolean {
  return /^(?:anthropic\/)?claude/i.test(modelId.trim());
}

export interface DefaultPricingEntry {
  providerType: ProviderType;
  modelPattern: string;
  pricing: ModelPricing;
}

/**
 * Reference USD pricing per 1M tokens. Users can override any entry in global.sqlite.
 * DeepSeek V4.1/V4 models use official Peak rates (Off-Peak is 50% lower).
 * Gemini 4 Hydrogen uses official Standard Paid Tier rates (thinking tokens billed as output);
 * the same reference row is seeded for `openai_compatible` gateways serving `gemini-4-hydrogen`.
 * SiliconFlow standard `BAAI/bge-m3` is Free ($0/M); `Pro/BAAI/bge-m3` is ~¥0.07/M (~$0.01/M).
 */
export const DEFAULT_MODEL_PRICING: readonly DefaultPricingEntry[] = [
  {
    providerType: 'deepseek',
    modelPattern: 'deepseek-flash',
    pricing: {
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 1.2,
      cachedInputPerMillionUsd: 0.006
    }
  },
  {
    providerType: 'deepseek',
    modelPattern: 'deepseek-v4-pro',
    pricing: {
      inputPerMillionUsd: 1.32,
      outputPerMillionUsd: 3.96,
      cachedInputPerMillionUsd: 0.044
    }
  },
  {
    providerType: 'deepseek',
    modelPattern: 'deepseek-chat',
    pricing: {
      inputPerMillionUsd: 0.27,
      outputPerMillionUsd: 1.1,
      cachedInputPerMillionUsd: 0.07
    }
  },
  {
    providerType: 'deepseek',
    modelPattern: 'deepseek-reasoner',
    pricing: {
      inputPerMillionUsd: 0.55,
      outputPerMillionUsd: 2.19,
      cachedInputPerMillionUsd: 0.14
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'deepseek-flash',
    pricing: {
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 1.2,
      cachedInputPerMillionUsd: 0.006
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'deepseek-v4-pro',
    pricing: {
      inputPerMillionUsd: 1.32,
      outputPerMillionUsd: 3.96,
      cachedInputPerMillionUsd: 0.044
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'deepseek-chat',
    pricing: {
      inputPerMillionUsd: 0.27,
      outputPerMillionUsd: 1.1,
      cachedInputPerMillionUsd: 0.07
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'deepseek-reasoner',
    pricing: {
      inputPerMillionUsd: 0.55,
      outputPerMillionUsd: 2.19,
      cachedInputPerMillionUsd: 0.14
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'gemini-4-carbon',
    pricing: {
      inputPerMillionUsd: 2.0,
      outputPerMillionUsd: 12.0,
      cachedInputPerMillionUsd: 0.5
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'gemini-4-neon',
    pricing: {
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10.0,
      cachedInputPerMillionUsd: 0.31
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'gemini-2.5-pro',
    pricing: {
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10.0,
      cachedInputPerMillionUsd: 0.3125
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'gemini-2.5-flash',
    pricing: {
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 2.5,
      cachedInputPerMillionUsd: 0.075
    }
  },
  {
    providerType: 'siliconflow',
    modelPattern: 'BAAI/bge-m3',
    pricing: {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    }
  },
  {
    providerType: 'openrouter',
    modelPattern: 'anthropic/claude-sonnet-4',
    pricing: {
      inputPerMillionUsd: 3.0,
      outputPerMillionUsd: 15.0,
      cachedInputPerMillionUsd: 0.3
    }
  },
  {
    providerType: 'openrouter',
    modelPattern: 'anthropic/claude-opus-4',
    pricing: {
      inputPerMillionUsd: 15.0,
      outputPerMillionUsd: 75.0,
      cachedInputPerMillionUsd: 1.5
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-4-carbon',
    pricing: {
      inputPerMillionUsd: 2.0,
      outputPerMillionUsd: 12.0,
      cachedInputPerMillionUsd: 0.5
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-4-neon',
    pricing: {
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10.0,
      cachedInputPerMillionUsd: 0.31
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-4-hydrogen',
    pricing: {
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5,
      cachedInputPerMillionUsd: 0.075
    }
  },
  {
    providerType: 'openai_compatible',
    modelPattern: 'gemini-4-hydrogen',
    pricing: {
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5,
      cachedInputPerMillionUsd: 0.075
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-3.5-flash-lite',
    pricing: {
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0.4,
      cachedInputPerMillionUsd: 0.025
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-2.5-pro',
    pricing: {
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10.0,
      cachedInputPerMillionUsd: 0.3125
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-2.5-flash',
    pricing: {
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 2.5,
      cachedInputPerMillionUsd: 0.075
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-2.5-flash-lite',
    pricing: {
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0.4,
      cachedInputPerMillionUsd: 0.025
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-3-pro-preview',
    pricing: {
      inputPerMillionUsd: 2.0,
      outputPerMillionUsd: 12.0,
      cachedInputPerMillionUsd: 0.5
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-3-flash-preview',
    pricing: {
      inputPerMillionUsd: 0.5,
      outputPerMillionUsd: 3.0,
      cachedInputPerMillionUsd: 0.125
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-embedding-001',
    pricing: {
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    }
  },
  {
    providerType: 'gemini',
    modelPattern: 'gemini-embedding-2',
    pricing: {
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    }
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4.1',
    pricing: {
      inputPerMillionUsd: 2.0,
      outputPerMillionUsd: 8.0,
      cachedInputPerMillionUsd: 0.5
    }
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4.1-mini',
    pricing: {
      inputPerMillionUsd: 0.4,
      outputPerMillionUsd: 1.6,
      cachedInputPerMillionUsd: 0.1
    }
  },
  {
    providerType: 'openai',
    modelPattern: 'gpt-4o',
    pricing: {
      inputPerMillionUsd: 2.5,
      outputPerMillionUsd: 10.0,
      cachedInputPerMillionUsd: 1.25
    }
  },
  {
    providerType: 'openai',
    modelPattern: 'text-embedding-3-small',
    pricing: {
      inputPerMillionUsd: 0.02,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    }
  },
  {
    providerType: 'openai',
    modelPattern: 'text-embedding-3-large',
    pricing: {
      inputPerMillionUsd: 0.13,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    }
  },
  {
    providerType: 'ollama',
    modelPattern: '*',
    pricing: {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    }
  }
];

function matchPricingRows(
  entries: readonly DefaultPricingEntry[],
  normalizedModel: string
): ModelPricing | null {
  const exact = entries.find((e) => e.modelPattern.toLowerCase() === normalizedModel);
  if (exact) {
    return exact.pricing;
  }
  const prefixMatches = entries
    .filter((e) => e.modelPattern !== '*')
    .map((e) => {
      const raw = e.modelPattern.trim().toLowerCase();
      const prefix = raw.endsWith('*') ? raw.slice(0, -1) : raw;
      return { entry: e, prefix };
    })
    .filter(({ prefix }) => prefix.length > 0 && normalizedModel.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  if (prefixMatches.length > 0) {
    return prefixMatches[0]!.entry.pricing;
  }
  const wildcard = entries.find((e) => e.modelPattern === '*');
  return wildcard ? wildcard.pricing : null;
}

/**
 * Resolves default reference USD pricing using exact -> longest-prefix -> wildcard matching.
 * Used by Eval harnesses and offline cost calculators so reports do not silently show $0.0000.
 */
export function lookupDefaultModelPricing(
  providerType: ProviderType,
  model: string
): ModelPricing {
  const normalizedModel = model.trim().toLowerCase();
  if (!normalizedModel) {
    return { inputPerMillionUsd: 0, outputPerMillionUsd: 0, cachedInputPerMillionUsd: 0 };
  }
  const scoped = DEFAULT_MODEL_PRICING.filter((e) => e.providerType === providerType);
  const direct = matchPricingRows(scoped, normalizedModel);
  if (direct) {
    return direct;
  }
  if (providerType === 'openai_compatible') {
    const cross = matchPricingRows(
      DEFAULT_MODEL_PRICING.filter((e) => e.modelPattern !== '*'),
      normalizedModel
    );
    if (cross) {
      return cross;
    }
  }
  return { inputPerMillionUsd: 0, outputPerMillionUsd: 0, cachedInputPerMillionUsd: 0 };
}
