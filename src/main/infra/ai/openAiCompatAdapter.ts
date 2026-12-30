import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming
} from 'openai/resources/chat/completions';
import { z } from 'zod';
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
  TokenUsage
} from '@shared/types/domain';
import { isLikelyEmbeddingModel } from '@shared/contracts/ai';
import { AiGatewayError, classifyAiError } from './errors';
import { parseAndValidateStructuredJson } from './jsonRepair';
import {
  buildMessages,
  buildSamplingParams,
  buildThinkingParams,
  defaultOpenAiClientFactory,
  extractOpenAiUsage,
  isDeepSeekReasoner,
  SUPPORTED_OPENAI_COMPAT_TYPES,
  ZERO_PRICING_LOOKUP,
  type OpenAICompatClientFactory,
  type OpenAICompatClientLike,
  type OpenAICompatModelEntry
} from './openAiCompatHelpers';
import { calculateUsageCostUsd } from './pricing';

export type {
  OpenAICompatClientFactory,
  OpenAICompatClientLike,
  OpenAICompatModelEntry
};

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
    return SUPPORTED_OPENAI_COMPAT_TYPES.has(providerType);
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
