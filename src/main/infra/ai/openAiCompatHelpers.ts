import OpenAI from 'openai';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam
} from 'openai/resources/chat/completions';
import type {
  CreateEmbeddingResponse,
  EmbeddingCreateParams
} from 'openai/resources/embeddings';
import type {
  LlmBaseRequest,
  PricingLookupPort,
  ProviderRuntimeConfig
} from '@main/domain/ports';
import type {
  ModelBinding,
  ProviderType,
  ThinkingOptions,
  TokenUsage
} from '@shared/types/domain';
import {
  DEFAULT_PROVIDER_ENDPOINTS,
  isOpenRouterClaudeModel
} from '@shared/contracts/ai';
import { AiGatewayError } from './errors';

type OpenAIRequestOptions = Parameters<OpenAI['embeddings']['create']>[1];

export interface OpenAICompatModelEntry {
  id: string;
  owned_by?: string;
}

export interface OpenAICompatClientLike {
  chat: {
    completions: {
      create(
        body: ChatCompletionCreateParamsNonStreaming,
        options?: OpenAIRequestOptions
      ): Promise<ChatCompletion>;
      create(
        body: ChatCompletionCreateParamsStreaming,
        options?: OpenAIRequestOptions
      ): Promise<AsyncIterable<ChatCompletionChunk>>;
    };
  };
  embeddings: {
    create(
      body: EmbeddingCreateParams,
      options?: OpenAIRequestOptions
    ): Promise<CreateEmbeddingResponse>;
  };
  models?: {
    list(
      options?: OpenAIRequestOptions
    ): PromiseLike<{ data?: OpenAICompatModelEntry[] } | AsyncIterable<OpenAICompatModelEntry>>;
  };
}

export type OpenAICompatClientFactory = (
  provider: ProviderRuntimeConfig
) => OpenAICompatClientLike;

export const ZERO_PRICING_LOOKUP: PricingLookupPort = {
  getPricing: () => ({
    inputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0
  })
};

export const SUPPORTED_OPENAI_COMPAT_TYPES: ReadonlySet<ProviderType> = new Set([
  'deepseek',
  'openai',
  'openrouter',
  'siliconflow',
  'ollama',
  'openai_compatible'
]);

export function resolveBaseUrl(provider: ProviderRuntimeConfig): string {
  const configured = provider.baseUrl?.trim();
  if (configured) {
    return configured;
  }
  const fallback = DEFAULT_PROVIDER_ENDPOINTS[provider.providerType];
  if (fallback) {
    return fallback;
  }
  throw new AiGatewayError(
    `Provider "${provider.id}" (${provider.providerType}) requires a baseUrl.`,
    {
      code: 'INVALID_REQUEST',
      retryable: false,
      providerId: provider.id
    }
  );
}

export function defaultOpenAiClientFactory(
  provider: ProviderRuntimeConfig
): OpenAICompatClientLike {
  const requiresApiKey = provider.providerType !== 'ollama';
  if (requiresApiKey && !provider.apiKey) {
    throw new AiGatewayError(
      `Provider "${provider.id}" (${provider.providerType}) is missing an API key.`,
      {
        code: 'AUTH_ERROR',
        retryable: false,
        providerId: provider.id
      }
    );
  }

  return new OpenAI({
    apiKey: provider.apiKey || 'ollama',
    baseURL: resolveBaseUrl(provider),
    timeout: provider.timeoutMs,
    maxRetries: 0,
    ...(Object.keys(provider.extraHeaders).length > 0
      ? { defaultHeaders: provider.extraHeaders }
      : {})
  });
}

export function isDeepSeekReasoner(
  provider: ProviderRuntimeConfig,
  model: string
): boolean {
  return (
    provider.providerType === 'deepseek' &&
    model.toLowerCase().includes('reasoner')
  );
}

/**
 * Maps provider-agnostic ThinkingOptions onto OpenAI-compatible request fields:
 * - For DeepSeek (`deepseek`):
 *   - `enabled: false` -> `thinking: { type: 'disabled' }`
 *   - `enabled: true` -> `thinking: { type: 'enabled' }`
 *   - `level` -> `reasoning_effort` (minimal/low/medium/high/xhigh)
 *   Legacy `deepseek-reasoner` always runs thinking mode and ignores `thinking: disabled`.
 * - For generic OpenAI-compatible endpoints (`openai_compatible`):
 *   - `enabled: false` -> `reasoning_effort: 'none'` (never emits DeepSeek-only `thinking`)
 *   - `level` -> `reasoning_effort` (minimal/low/medium/high/xhigh)
 *   - `enabled: true` without `level` -> omitted so upstream uses its default
 */
export function buildThinkingParams(
  provider: ProviderRuntimeConfig,
  model: string,
  options?: ThinkingOptions
): Record<string, unknown> {
  if (!options) {
    return {};
  }

  if (provider.providerType === 'deepseek') {
    if (isDeepSeekReasoner(provider, model)) {
      return {};
    }
    if (options.enabled === false) {
      return { thinking: { type: 'disabled' } };
    }
    const params: Record<string, unknown> = {};
    if (options.enabled === true) {
      params.thinking = { type: 'enabled' };
    }
    if (options.level) {
      params.reasoning_effort = options.level;
    }
    return params;
  }

  if (provider.providerType === 'openai_compatible') {
    if (options.enabled === false) {
      return { reasoning_effort: 'none' };
    }
    if (options.level) {
      return { reasoning_effort: options.level };
    }
    return {};
  }

  return {};
}

const MIN_CACHE_CONTROL_CHARS = 1024;

function shouldApplyCacheControl(
  provider: ProviderRuntimeConfig,
  binding: ModelBinding,
  request: LlmBaseRequest,
  systemText: string
): boolean {
  if (systemText.length < MIN_CACHE_CONTROL_CHARS) {
    return false;
  }
  if (request.enableCacheControl === false || binding.cacheControl === false) {
    return false;
  }
  if (request.enableCacheControl === true || binding.cacheControl === true) {
    return true;
  }
  return (
    provider.providerType === 'openrouter' &&
    isOpenRouterClaudeModel(binding.model)
  );
}

export function buildSamplingParams(
  provider: ProviderRuntimeConfig,
  binding: ModelBinding,
  request: LlmBaseRequest,
  omitSampling: boolean
): Record<string, unknown> {
  if (omitSampling) {
    return {};
  }
  const opts = request.samplingOptions ?? binding.samplingOptions;
  if (!opts) {
    return {};
  }
  const params: Record<string, unknown> = {};
  if (
    provider.providerType === 'ollama' ||
    provider.providerType === 'openai_compatible'
  ) {
    if (opts.repeatPenalty !== undefined) {
      params.repeat_penalty = opts.repeatPenalty;
    }
    if (opts.minP !== undefined) {
      params.min_p = opts.minP;
    }
  }
  if (opts.logitBias && Object.keys(opts.logitBias).length > 0) {
    params.logit_bias = opts.logitBias;
  }
  return params;
}

export function buildMessages(
  request: LlmBaseRequest,
  options: {
    extraSystemSuffix?: string;
    cacheControl?: boolean;
    provider?: ProviderRuntimeConfig;
    binding?: ModelBinding;
  } = {}
): ChatCompletionMessageParam[] {
  const messages: ChatCompletionMessageParam[] = [];
  const systemParts: string[] = [];

  if (request.systemPrompt?.trim()) {
    systemParts.push(request.systemPrompt.trim());
  }

  if (request.messages && request.messages.length > 0) {
    for (const msg of request.messages) {
      if (msg.role === 'system') {
        if (msg.content.trim()) {
          systemParts.push(msg.content.trim());
        }
      } else {
        messages.push({ role: msg.role, content: msg.content });
      }
    }
  }
  if (request.userPrompt !== undefined) {
    messages.push({ role: 'user', content: request.userPrompt });
  }

  const stableSystemText = systemParts.join('\n\n');
  const suffixText = options.extraSystemSuffix?.trim() ?? '';
  const useCacheControl =
    options.cacheControl ??
    (options.provider && options.binding
      ? shouldApplyCacheControl(
          options.provider,
          options.binding,
          request,
          stableSystemText
        )
      : false);

  if (stableSystemText || suffixText) {
    if (useCacheControl && stableSystemText) {
      const contentParts: Array<Record<string, unknown>> = [
        {
          type: 'text',
          text: stableSystemText,
          cache_control: { type: 'ephemeral' }
        }
      ];
      if (suffixText) {
        contentParts.push({
          type: 'text',
          text: suffixText
        });
      }
      messages.unshift({
        role: 'system',
        content: contentParts
      } as unknown as ChatCompletionMessageParam);
    } else {
      const combined = [stableSystemText, suffixText].filter(Boolean).join('\n\n');
      messages.unshift({
        role: 'system',
        content: combined
      });
    }
  }

  return messages;
}

export function extractOpenAiUsage(
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cache_read_input_tokens?: number | null;
    prompt_tokens_details?: {
      cached_tokens?: number | null;
      cache_write_tokens?: number | null;
    } | null;
    completion_tokens_details?: { reasoning_tokens?: number | null } | null;
  } | null
): TokenUsage {
  if (!usage) {
    return {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 0
    };
  }

  const promptTokens = usage.prompt_tokens ?? 0;
  const completionTokens = usage.completion_tokens ?? 0;
  const reasoningTokens =
    usage.completion_tokens_details?.reasoning_tokens ?? 0;
  const cachedTokens =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cache_read_input_tokens ??
    0;
  const totalTokens = usage.total_tokens ?? promptTokens + completionTokens;

  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    cachedTokens,
    totalTokens
  };
}
