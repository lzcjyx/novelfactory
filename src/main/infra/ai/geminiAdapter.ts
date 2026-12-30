import {
  GoogleGenAI,
  type EmbedContentParameters,
  type EmbedContentResponse,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type ListModelsParameters,
  type Model as GeminiModelInfo,
  type Pager
} from '@google/genai';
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
import { isLikelyEmbeddingModel } from '@shared/contracts/ai';
import type {
  ModelBinding,
  ProviderModelInfo,
  ProviderType,
  TokenUsage
} from '@shared/types/domain';
import { AiGatewayError, classifyAiError } from './errors';
import {
  buildGeminiContentsAndSystem,
  buildThinkingConfig,
  evaluateGeminiExplicitCacheEligibility,
  extractGeminiTextParts,
  extractGeminiUsage,
  isGeminiOpenApiTypeSchema,
  sanitizeGeminiJsonSchema
} from './geminiSchemaAndConfig';
import { parseAndValidateStructuredJson } from './jsonRepair';
import { calculateUsageCostUsd } from './pricing';

export { evaluateGeminiExplicitCacheEligibility };

export interface GeminiModelsClient {
  generateContent(
    params: GenerateContentParameters
  ): Promise<GenerateContentResponse>;
  generateContentStream(
    params: GenerateContentParameters
  ): Promise<AsyncIterable<GenerateContentResponse>>;
  embedContent(params: EmbedContentParameters): Promise<EmbedContentResponse>;
  list?(params?: ListModelsParameters): Promise<Pager<GeminiModelInfo>>;
}

export interface GeminiClientLike {
  models: GeminiModelsClient;
}

export type GeminiClientFactory = (
  provider: ProviderRuntimeConfig
) => GeminiClientLike;

const ZERO_PRICING_LOOKUP: PricingLookupPort = {
  getPricing: () => ({
    inputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0
  })
};

function defaultGeminiClientFactory(
  provider: ProviderRuntimeConfig
): GeminiClientLike {
  if (!provider.apiKey) {
    throw new AiGatewayError(
      `Gemini provider "${provider.id}" is missing an API key.`,
      {
        code: 'AUTH_ERROR',
        retryable: false,
        providerId: provider.id
      }
    );
  }

  return new GoogleGenAI({
    apiKey: provider.apiKey,
    httpOptions: {
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      ...(Object.keys(provider.extraHeaders).length > 0
        ? { headers: provider.extraHeaders }
        : {}),
      timeout: provider.timeoutMs,
      // Keep retry ownership in RetryPolicy for deterministic backoff & failover.
      retryOptions: { attempts: 1 }
    }
  });
}

export class GeminiAdapter implements AiProviderAdapterPort {
  private readonly clientFactory: GeminiClientFactory;
  private readonly pricingLookup: PricingLookupPort;

  constructor(options: {
    clientFactory?: GeminiClientFactory;
    pricingLookup?: PricingLookupPort;
  } = {}) {
    this.clientFactory = options.clientFactory ?? defaultGeminiClientFactory;
    this.pricingLookup = options.pricingLookup ?? ZERO_PRICING_LOOKUP;
  }

  supports(providerType: ProviderType): boolean {
    return providerType === 'gemini';
  }

  async generateText(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmBaseRequest
  ): Promise<LlmTextResponse> {
    const { systemInstruction, contents } = buildGeminiContentsAndSystem(request);
    const thinkingConfig = buildThinkingConfig(
      binding.model,
      request.thinking ?? binding.thinking
    );

    const config: GenerateContentConfig = {
      ...(request.cachedContentName
        ? { cachedContent: request.cachedContentName }
        : systemInstruction
          ? { systemInstruction }
          : {}),
      ...(request.temperature !== undefined || binding.temperature !== undefined
        ? { temperature: request.temperature ?? binding.temperature }
        : {}),
      ...(request.maxOutputTokens !== undefined ||
      binding.maxOutputTokens !== undefined
        ? { maxOutputTokens: request.maxOutputTokens ?? binding.maxOutputTokens }
        : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(request.abortSignal ? { abortSignal: request.abortSignal } : {})
    };

    try {
      const client = this.clientFactory(provider);
      const response = await client.models.generateContent({
        model: binding.model,
        contents,
        config
      });

      const { text, reasoningText } = extractGeminiTextParts(response);
      const usage = extractGeminiUsage(response);
      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(usage, pricing);
      const finishReason = response.candidates?.[0]?.finishReason;

      return {
        text,
        ...(reasoningText ? { reasoningText } : {}),
        model: binding.model,
        providerId: provider.id,
        usage,
        costUsd,
        ...(finishReason ? { finishReason } : {})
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
    const { systemInstruction, contents } = buildGeminiContentsAndSystem(request);
    const thinkingConfig = buildThinkingConfig(
      binding.model,
      request.thinking ?? binding.thinking
    );

    const config: GenerateContentConfig = {
      ...(request.cachedContentName
        ? { cachedContent: request.cachedContentName }
        : systemInstruction
          ? { systemInstruction }
          : {}),
      ...(request.temperature !== undefined || binding.temperature !== undefined
        ? { temperature: request.temperature ?? binding.temperature }
        : {}),
      ...(request.maxOutputTokens !== undefined ||
      binding.maxOutputTokens !== undefined
        ? { maxOutputTokens: request.maxOutputTokens ?? binding.maxOutputTokens }
        : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(request.abortSignal ? { abortSignal: request.abortSignal } : {})
    };

    try {
      const client = this.clientFactory(provider);
      const stream = await client.models.generateContentStream({
        model: binding.model,
        contents,
        config
      });

      let fullText = '';
      let fullReasoning = '';
      let lastUsage: TokenUsage = {
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens: 0
      };
      let finishReason: string | undefined;

      for await (const chunk of stream) {
        if (request.abortSignal?.aborted) {
          throw new AiGatewayError('AI stream aborted by caller.', {
            code: 'ABORTED',
            retryable: false,
            providerId: provider.id,
            model: binding.model
          });
        }

        const { text: chunkText, reasoningText: chunkThought } =
          extractGeminiTextParts(chunk);

        if (chunkThought) {
          fullReasoning += chunkThought;
          yield { type: 'reasoning', delta: chunkThought };
        }
        if (chunkText) {
          fullText += chunkText;
          yield { type: 'text', delta: chunkText };
        }

        if (chunk.usageMetadata) {
          lastUsage = extractGeminiUsage(chunk);
        }
        const chunkFinish = chunk.candidates?.[0]?.finishReason;
        if (chunkFinish) {
          finishReason = chunkFinish;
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
          model: binding.model,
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
    const { systemInstruction, contents } = buildGeminiContentsAndSystem(request);
    const thinkingConfig = buildThinkingConfig(
      binding.model,
      request.thinking ?? binding.thinking
    );

    const explicitOpenApiSchema =
      request.geminiSchema !== undefined &&
      isGeminiOpenApiTypeSchema(request.geminiSchema);

    const schemaConfigPart: Partial<GenerateContentConfig> =
      request.geminiSchema !== undefined
        ? explicitOpenApiSchema
          ? { responseSchema: request.geminiSchema as GenerateContentConfig['responseSchema'] }
          : { responseJsonSchema: sanitizeGeminiJsonSchema(request.geminiSchema) }
        : {
            responseJsonSchema: sanitizeGeminiJsonSchema(
              z.toJSONSchema(request.schema, { unrepresentable: 'any' })
            )
          };

    const config: GenerateContentConfig = {
      ...(request.cachedContentName
        ? { cachedContent: request.cachedContentName }
        : systemInstruction
          ? { systemInstruction }
          : {}),
      ...(request.temperature !== undefined || binding.temperature !== undefined
        ? { temperature: request.temperature ?? binding.temperature }
        : {}),
      ...(request.maxOutputTokens !== undefined ||
      binding.maxOutputTokens !== undefined
        ? { maxOutputTokens: request.maxOutputTokens ?? binding.maxOutputTokens }
        : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(request.abortSignal ? { abortSignal: request.abortSignal } : {}),
      responseMimeType: 'application/json',
      ...schemaConfigPart
    };

    try {
      const client = this.clientFactory(provider);
      const response = await client.models.generateContent({
        model: binding.model,
        contents,
        config
      });

      const { text, reasoningText } = extractGeminiTextParts(response);
      const usage = extractGeminiUsage(response);
      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(usage, pricing);

      const finishReason = response.candidates?.[0]?.finishReason;
      const validated = parseAndValidateStructuredJson(text, request.schema, {
        providerId: provider.id,
        model: binding.model,
        finishReason: finishReason ?? undefined,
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
        model: binding.model,
        providerId: provider.id,
        usage,
        costUsd,
        ...(finishReason ? { finishReason } : {})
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
      const response = await client.models.embedContent({
        model: binding.model,
        contents: request.texts,
        config: {
          ...(request.taskType ? { taskType: request.taskType } : {}),
          ...(request.outputDimensionality !== undefined
            ? { outputDimensionality: request.outputDimensionality }
            : {}),
          ...(request.abortSignal ? { abortSignal: request.abortSignal } : {})
        }
      });

      const embeddings = response.embeddings ?? [];
      if (embeddings.length !== request.texts.length) {
        throw new AiGatewayError(
          `Gemini embedContent returned ${embeddings.length} vectors for ${request.texts.length} inputs.`,
          {
            code: 'SERVER_ERROR',
            retryable: false,
            providerId: provider.id,
            model: binding.model
          }
        );
      }

      const vectors = embeddings.map((item, idx) => {
        if (!item.values || item.values.length === 0) {
          throw new AiGatewayError(
            `Gemini embedContent returned empty vector at index ${idx}.`,
            {
              code: 'SERVER_ERROR',
              retryable: false,
              providerId: provider.id,
              model: binding.model
            }
          );
        }
        return new Float32Array(item.values);
      });

      const dimensions = vectors[0]?.length ?? 0;
      const promptTokens =
        response.usageMetadata?.promptTokenCount ??
        embeddings.reduce(
          (sum, item) => sum + (item.statistics?.tokenCount ?? 0),
          0
        );
      const usage: TokenUsage = {
        promptTokens,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens: response.usageMetadata?.totalTokenCount ?? promptTokens
      };

      const pricing = this.pricingLookup.getPricing(
        provider.providerType,
        binding.model
      );
      const costUsd = calculateUsageCostUsd(usage, pricing);

      return {
        vectors,
        dimensions,
        model: binding.model,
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
      if (!client.models.list) {
        throw new AiGatewayError(
          `Gemini provider "${provider.id}" client does not support listing models.`,
          {
            code: 'UNSUPPORTED_OPERATION',
            retryable: false,
            providerId: provider.id
          }
        );
      }

      const pager = await client.models.list({
        config: {
          pageSize: 100,
          ...(abortSignal ? { abortSignal } : {})
        }
      });

      const seen = new Map<string, ProviderModelInfo>();
      const MAX_MODELS = 1000;
      let count = 0;

      for await (const model of pager) {
        if (abortSignal?.aborted) {
          throw new AiGatewayError('AI model listing aborted by caller.', {
            code: 'ABORTED',
            retryable: false,
            providerId: provider.id
          });
        }
        count += 1;
        const rawName = typeof model?.name === 'string' ? model.name.trim() : '';
        const id = rawName.replace(/^models\//, '').trim();
        if (!id || seen.has(id)) {
          if (count >= MAX_MODELS) break;
          continue;
        }
        const actions = Array.isArray(model?.supportedActions)
          ? model.supportedActions
          : [];
        if (
          actions.length > 0 &&
          !actions.includes('generateContent') &&
          !actions.includes('embedContent')
        ) {
          if (count >= MAX_MODELS) break;
          continue;
        }
        const displayName =
          typeof model?.displayName === 'string' &&
          model.displayName.trim() &&
          model.displayName.trim() !== id
            ? model.displayName.trim()
            : undefined;
        const isEmbedding =
          actions.length > 0
            ? actions.includes('embedContent') &&
              !actions.includes('generateContent')
            : isLikelyEmbeddingModel(id);

        seen.set(id, {
          id,
          ...(displayName ? { displayName } : {}),
          isEmbedding
        });

        if (count >= MAX_MODELS) {
          break;
        }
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
