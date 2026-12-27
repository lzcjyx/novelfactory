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
import { z } from 'zod';

type OpenAIRequestOptions = Parameters<OpenAI['embeddings']['create']>[1];
import type {
  AiProviderAdapterPort,
  LlmBaseRequest,
  LlmEmbedRequest,
  LlmEmbedResponse,
  LlmStreamEvent,
  LlmStructuredJsonRequest,
  LlmStructuredJsonResponse,
  LlmTextResponse,
  PricingLookupPort,
  ProviderRuntimeConfig
} from '@main/domain/ports';
import type {
  ModelBinding,
  ProviderModelInfo,
  ProviderType,
  ThinkingOptions,
  TokenUsage
} from '@shared/types/domain';
import {
  DEFAULT_PROVIDER_ENDPOINTS,
  isLikelyEmbeddingModel,
  isOpenRouterClaudeModel
} from '@shared/contracts/ai';
import { AiGatewayError, classifyAiError } from './errors';
import { parseAndValidateStructuredJson } from './jsonRepair';
import { calculateUsageCostUsd } from './pricing';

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

const ZERO_PRICING_LOOKUP: PricingLookupPort = {
  getPricing: () => ({
    inputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0
  })
};

const SUPPORTED_TYPES: ReadonlySet<ProviderType> = new Set([
  'deepseek',
  'openai',
  'openrouter',
  'siliconflow',
  'ollama',
  'openai_compatible'
]);

function resolveBaseUrl(provider: ProviderRuntimeConfig): string {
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

function defaultOpenAiClientFactory(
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

function isDeepSeekReasoner(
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
function buildThinkingParams(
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

function buildSamplingParams(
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

function buildMessages(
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

function extractOpenAiUsage(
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

export class OpenAICompatAdapter implements AiProviderAdapterPort {
  private readonly clientFactory: OpenAICompatClientFactory;
  private readonly pricingLookup: PricingLookupPort;

  constructor(options: {
    clientFactory?: OpenAICompatClientFactory;
    pricingLookup?: PricingLookupPort;
  } = {}) {
    this.clientFactory = options.clientFactory ?? defaultOpenAiClientFactory;
    this.pricingLookup = options.pricingLookup ?? ZERO_PRICING_LOOKUP;
  }

  supports(providerType: ProviderType): boolean {
    return SUPPORTED_TYPES.has(providerType);
  }

  async generateText(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmBaseRequest
  ): Promise<LlmTextResponse> {
    const messages = buildMessages(request, { provider, binding });
    const omitSampling = isDeepSeekReasoner(provider, binding.model);
    const temperature = request.temperature ?? binding.temperature;
    const maxTokens = request.maxOutputTokens ?? binding.maxOutputTokens;
    const thinkingParams = buildThinkingParams(
      provider,
      binding.model,
      request.thinking ?? binding.thinking
    );
    const samplingParams = buildSamplingParams(
      provider,
      binding,
      request,
      omitSampling
    );

    const body = {
      model: binding.model,
      messages,
      stream: false as const,
      ...(!omitSampling && temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...samplingParams,
      ...thinkingParams
    } as ChatCompletionCreateParamsNonStreaming;

    try {
      const client = this.clientFactory(provider);
      const response = await client.chat.completions.create(body, {
        signal: request.abortSignal
      });
      const choice = response.choices?.[0];
      const msg = choice?.message as
        | {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
          }
        | undefined;

      const text = msg?.content ?? '';
      const reasoningText = msg?.reasoning_content ?? msg?.reasoning ?? undefined;
      const usage = extractOpenAiUsage(response.usage);
      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(usage, pricing);

      return {
        text,
        ...(reasoningText ? { reasoningText } : {}),
        model: response.model || binding.model,
        providerId: provider.id,
        usage,
        costUsd,
        ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {})
      };
    } catch (err) {
      throw classifyAiError(err, {
        providerId: provider.id,
        model: binding.model,
        abortSignal: request.abortSignal,
        treatUnabortedAbortAsTimeout: true,
        secretsToRedact: [provider.apiKey]
      });
    }
  }

  async *generateStream(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmBaseRequest
  ): AsyncIterable<LlmStreamEvent> {
    const messages = buildMessages(request, { provider, binding });
    const omitSampling = isDeepSeekReasoner(provider, binding.model);
    const temperature = request.temperature ?? binding.temperature;
    const maxTokens = request.maxOutputTokens ?? binding.maxOutputTokens;
    const thinkingParams = buildThinkingParams(
      provider,
      binding.model,
      request.thinking ?? binding.thinking
    );
    const samplingParams = buildSamplingParams(
      provider,
      binding,
      request,
      omitSampling
    );

    const body = {
      model: binding.model,
      messages,
      stream: true as const,
      stream_options: { include_usage: true },
      ...(!omitSampling && temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...samplingParams,
      ...thinkingParams
    } as ChatCompletionCreateParamsStreaming;

    try {
      const client = this.clientFactory(provider);
      const stream = await client.chat.completions.create(body, {
        signal: request.abortSignal
      });

      let fullText = '';
      let fullReasoning = '';
      let resolvedModel = binding.model;
      let finishReason: string | undefined;
      let lastUsage: TokenUsage = {
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens: 0
      };

      for await (const chunk of stream) {
        if (request.abortSignal?.aborted) {
          throw new AiGatewayError('AI stream aborted by caller.', {
            code: 'ABORTED',
            retryable: false,
            providerId: provider.id,
            model: binding.model
          });
        }

        if (chunk.model) {
          resolvedModel = chunk.model;
        }

        const choice = chunk.choices?.[0];
        if (choice) {
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
          const delta = choice.delta as {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
          };

          const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
            fullReasoning += reasoningDelta;
            yield { type: 'reasoning', delta: reasoningDelta };
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            fullText += delta.content;
            yield { type: 'text', delta: delta.content };
          }
        }

        if (chunk.usage) {
          lastUsage = extractOpenAiUsage(chunk.usage);
        }
      }

      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(lastUsage, pricing);

      yield { type: 'usage', usage: lastUsage, costUsd };
      yield {
        type: 'done',
        result: {
          text: fullText,
          ...(fullReasoning ? { reasoningText: fullReasoning } : {}),
          model: resolvedModel,
          providerId: provider.id,
          usage: lastUsage,
          costUsd,
          ...(finishReason ? { finishReason } : {})
        }
      };
    } catch (err) {
      throw classifyAiError(err, {
        providerId: provider.id,
        model: binding.model,
        abortSignal: request.abortSignal,
        treatUnabortedAbortAsTimeout: true,
        secretsToRedact: [provider.apiKey]
      });
    }
  }

  async generateStructuredJson<T>(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmStructuredJsonRequest<T>
  ): Promise<LlmStructuredJsonResponse<T>> {
    const jsonSchema = z.toJSONSchema(request.schema, { unrepresentable: 'any' });
    const schemaHint = [
      'You MUST output ONLY a valid JSON object matching this JSON Schema (no markdown fences, no commentary):',
      JSON.stringify(jsonSchema)
    ].join('\n');

    const messages = buildMessages(request, {
      extraSystemSuffix: schemaHint,
      provider,
      binding
    });
    const omitSampling = isDeepSeekReasoner(provider, binding.model);
    const temperature = request.temperature ?? binding.temperature;
    const maxTokens = request.maxOutputTokens ?? binding.maxOutputTokens;
    const thinkingParams = buildThinkingParams(
      provider,
      binding.model,
      request.thinking ?? binding.thinking
    );
    const samplingParams = buildSamplingParams(
      provider,
      binding,
      request,
      omitSampling
    );

    const body = {
      model: binding.model,
      messages,
      stream: false as const,
      response_format: { type: 'json_object' as const },
      ...(!omitSampling && temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...samplingParams,
      ...thinkingParams
    } as ChatCompletionCreateParamsNonStreaming;

    try {
      const client = this.clientFactory(provider);
      const response = await client.chat.completions.create(body, {
        signal: request.abortSignal
      });
      const choice = response.choices?.[0];
      const msg = choice?.message as
        | {
            content?: string | null;
            reasoning_content?: string | null;
            reasoning?: string | null;
          }
        | undefined;

      const rawText = msg?.content ?? '';
      const reasoningText = msg?.reasoning_content ?? msg?.reasoning ?? undefined;
      const usage = extractOpenAiUsage(response.usage);
      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(usage, pricing);

      const validated = parseAndValidateStructuredJson(rawText, request.schema, {
        providerId: provider.id,
        model: binding.model,
        finishReason: choice?.finish_reason ?? undefined,
        usage,
        costUsd,
        secretsToRedact: [provider.apiKey],
        normalize: request.normalize
      });

      return {
        data: validated.data,
        rawText: validated.rawText,
        repaired: validated.repaired,
        ...(reasoningText ? { reasoningText } : {}),
        model: response.model || binding.model,
        providerId: provider.id,
        usage,
        costUsd,
        ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {})
      };
    } catch (err) {
      throw classifyAiError(err, {
        providerId: provider.id,
        model: binding.model,
        abortSignal: request.abortSignal,
        treatUnabortedAbortAsTimeout: true,
        secretsToRedact: [provider.apiKey]
      });
    }
  }

  async embedContent(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmEmbedRequest
  ): Promise<LlmEmbedResponse> {
    if (provider.providerType === 'deepseek') {
      throw new AiGatewayError(
        'DeepSeek API does not provide an embeddings endpoint; use Gemini/OpenAI/SiliconFlow or local FTS5 fallback.',
        {
          code: 'UNSUPPORTED_OPERATION',
          retryable: false,
          providerId: provider.id,
          model: binding.model
        }
      );
    }

    if (request.texts.length === 0) {
      return {
        vectors: [],
        dimensions: request.outputDimensionality ?? 0,
        model: binding.model,
        providerId: provider.id,
        usage: {
          promptTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cachedTokens: 0,
          totalTokens: 0
        },
        costUsd: 0
      };
    }

    try {
      const client = this.clientFactory(provider);
      const response = await client.embeddings.create(
        {
          model: binding.model,
          input: request.texts,
          ...(request.outputDimensionality !== undefined
            ? { dimensions: request.outputDimensionality }
            : {})
        },
        { signal: request.abortSignal }
      );

      const sorted = [...response.data].sort((a, b) => a.index - b.index);
      const vectors = sorted.map((item) => new Float32Array(item.embedding));
      const dimensions = vectors[0]?.length ?? 0;

      const promptTokens = response.usage?.prompt_tokens ?? 0;
      const totalTokens = response.usage?.total_tokens ?? promptTokens;
      const usage: TokenUsage = {
        promptTokens,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens
      };

      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(usage, pricing);

      return {
        vectors,
        dimensions,
        model: response.model || binding.model,
        providerId: provider.id,
        usage,
        costUsd
      };
    } catch (err) {
      throw classifyAiError(err, {
        providerId: provider.id,
        model: binding.model,
        abortSignal: request.abortSignal,
        treatUnabortedAbortAsTimeout: true,
        secretsToRedact: [provider.apiKey]
      });
    }
  }

  async listModels(
    provider: ProviderRuntimeConfig,
    abortSignal?: AbortSignal
  ): Promise<ProviderModelInfo[]> {
    try {
      const client = this.clientFactory(provider);
      if (!client.models?.list) {
        throw new AiGatewayError(
          `Provider "${provider.id}" (${provider.providerType}) client does not support listing models.`,
          {
            code: 'UNSUPPORTED_OPERATION',
            retryable: false,
            providerId: provider.id
          }
        );
      }

      const rawResponse = await client.models.list(
        abortSignal ? { signal: abortSignal } : undefined
      );
      const rawEntries: OpenAICompatModelEntry[] = [];
      const MAX_MODELS = 5000;

      if (rawResponse && typeof rawResponse === 'object') {
        const iterable = rawResponse as Partial<AsyncIterable<OpenAICompatModelEntry>>;
        if (typeof iterable[Symbol.asyncIterator] === 'function') {
          for await (const entry of iterable as AsyncIterable<OpenAICompatModelEntry>) {
            if (abortSignal?.aborted) {
              throw new AiGatewayError('AI model listing aborted by caller.', {
                code: 'ABORTED',
                retryable: false,
                providerId: provider.id
              });
            }
            rawEntries.push(entry);
            if (rawEntries.length >= MAX_MODELS) {
              break;
            }
          }
        } else if (Array.isArray((rawResponse as { data?: unknown }).data)) {
          for (const entry of (rawResponse as { data: OpenAICompatModelEntry[] }).data) {
            rawEntries.push(entry);
            if (rawEntries.length >= MAX_MODELS) {
              break;
            }
          }
        }
      }

      const seen = new Map<string, ProviderModelInfo>();
      for (const entry of rawEntries) {
        const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
        if (!id || seen.has(id)) {
          continue;
        }
        const ownedBy =
          typeof entry.owned_by === 'string' && entry.owned_by.trim()
            ? entry.owned_by.trim()
            : undefined;
        seen.set(id, {
          id,
          ...(ownedBy ? { ownedBy } : {}),
          isEmbedding: isLikelyEmbeddingModel(id)
        });
      }

      return [...seen.values()].sort((a, b) =>
        a.id.localeCompare(b.id, undefined, { sensitivity: 'base' })
      );
    } catch (err) {
      throw classifyAiError(err, {
        providerId: provider.id,
        abortSignal,
        treatUnabortedAbortAsTimeout: true,
        secretsToRedact: [provider.apiKey]
      });
    }
  }
}
