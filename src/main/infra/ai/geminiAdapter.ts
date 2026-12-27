import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type EmbedContentParameters,
  type EmbedContentResponse,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type ListModelsParameters,
  type Model as GeminiModelInfo,
  type Pager,
  type ThinkingConfig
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
  ThinkingLevelOption,
  ThinkingOptions,
  TokenUsage
} from '@shared/types/domain';
import { AiGatewayError, classifyAiError } from './errors';
import { parseAndValidateStructuredJson } from './jsonRepair';
import { calculateUsageCostUsd } from './pricing';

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

function mapThinkingLevel(level: ThinkingLevelOption): ThinkingLevel {
  switch (level) {
    case 'minimal':
      return ThinkingLevel.MINIMAL;
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    case 'high':
      return ThinkingLevel.HIGH;
    case 'xhigh':
      return ThinkingLevel.XHIGH;
  }
}

function mapLevelToBudget(level: ThinkingLevelOption): number {
  switch (level) {
    case 'minimal':
      return 128;
    case 'low':
      return 1024;
    case 'medium':
      return 4096;
    case 'high':
      return 8192;
    case 'xhigh':
      return 16384;
  }
}

function supportsGeminiThinking(model: string): boolean {
  const lower = model.toLowerCase();
  if (lower.includes('embedding')) {
    return false;
  }
  if (/gemini-(?:1\.|2\.0)/.test(lower)) {
    return false;
  }
  return true;
}

function buildThinkingConfig(
  model: string,
  options?: ThinkingOptions
): ThinkingConfig | undefined {
  if (!options || !supportsGeminiThinking(model)) {
    return undefined;
  }

  const lower = model.toLowerCase();
  const isGemini25 = lower.includes('gemini-2.5');
  const isGemini25Pro = lower.includes('gemini-2.5-pro');
  const isGemini3Pro = lower.includes('gemini-3-pro');

  const config: ThinkingConfig = {};
  if (options.enabled === false) {
    if (isGemini25) {
      const requested = options.budgetTokens ?? 0;
      config.thinkingBudget = isGemini25Pro ? Math.max(128, requested) : requested;
    } else if (options.level) {
      config.thinkingLevel =
        isGemini3Pro && options.level === 'minimal'
          ? ThinkingLevel.LOW
          : mapThinkingLevel(options.level);
    } else {
      config.thinkingLevel = isGemini3Pro
        ? ThinkingLevel.LOW
        : ThinkingLevel.MINIMAL;
    }
    return config;
  }

  if (isGemini25) {
    if (options.budgetTokens !== undefined) {
      config.thinkingBudget = isGemini25Pro
        ? Math.max(128, options.budgetTokens)
        : options.budgetTokens;
    } else if (options.level) {
      config.thinkingBudget = mapLevelToBudget(options.level);
    }
  } else {
    if (options.budgetTokens !== undefined) {
      config.thinkingBudget = options.budgetTokens;
    }
    if (options.level) {
      config.thinkingLevel = mapThinkingLevel(options.level);
    }
  }

  if (options.enabled === true && config.thinkingBudget !== 0) {
    config.includeThoughts = true;
  }

  return Object.keys(config).length > 0 ? config : undefined;
}

const GEMINI_SUPPORTED_JSON_SCHEMA_KEYS = new Set([
  '$id',
  '$defs',
  '$ref',
  '$anchor',
  'type',
  'format',
  'title',
  'description',
  'enum',
  'items',
  'prefixItems',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'anyOf',
  'oneOf',
  'properties',
  'additionalProperties',
  'required',
  'propertyOrdering',
  'nullable'
]);

const GEMINI_OPENAPI_UPPERCASE_TYPES = new Set([
  'OBJECT',
  'ARRAY',
  'STRING',
  'NUMBER',
  'INTEGER',
  'BOOLEAN',
  'NULL',
  'TYPE_UNSPECIFIED'
]);

function isGeminiOpenApiTypeSchema(node: unknown): boolean {
  if (!node || typeof node !== 'object') {
    return false;
  }
  if (Array.isArray(node)) {
    return node.some((item) => isGeminiOpenApiTypeSchema(item));
  }
  const obj = node as Record<string, unknown>;
  if (
    typeof obj['type'] === 'string' &&
    GEMINI_OPENAPI_UPPERCASE_TYPES.has(obj['type'])
  ) {
    return true;
  }
  return Object.values(obj).some(
    (value) => typeof value === 'object' && value !== null && isGeminiOpenApiTypeSchema(value)
  );
}

function sanitizeGeminiJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeGeminiJsonSchema(item));
  }
  if (!node || typeof node !== 'object') {
    return node;
  }
  const obj = node as Record<string, unknown>;

  // Per Gemini responseJsonSchema spec: when $ref is present, only $-prefixed keys are allowed.
  if (typeof obj['$ref'] === 'string') {
    const refOnly: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (key.startsWith('$') && key !== '$schema') {
        refOnly[key] = value;
      }
    }
    return refOnly;
  }

  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === '$schema' || key === 'propertyNames') {
      continue;
    }
    if (key === 'const') {
      if (typeof value === 'string' || typeof value === 'number') {
        cleaned['enum'] = [value];
      }
      continue;
    }
    if (key === 'exclusiveMinimum' && typeof value === 'number') {
      if (cleaned['minimum'] === undefined) {
        cleaned['minimum'] = value;
      }
      continue;
    }
    if (key === 'exclusiveMaximum' && typeof value === 'number') {
      if (cleaned['maximum'] === undefined) {
        cleaned['maximum'] = value;
      }
      continue;
    }
    if (!GEMINI_SUPPORTED_JSON_SCHEMA_KEYS.has(key)) {
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const propsOut: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        propsOut[propKey] = sanitizeGeminiJsonSchema(propVal);
      }
      cleaned[key] = propsOut;
      continue;
    }
    if (key === '$defs' && value && typeof value === 'object' && !Array.isArray(value)) {
      const defsOut: Record<string, unknown> = {};
      for (const [defKey, defVal] of Object.entries(value as Record<string, unknown>)) {
        defsOut[defKey] = sanitizeGeminiJsonSchema(defVal);
      }
      cleaned[key] = defsOut;
      continue;
    }
    cleaned[key] = sanitizeGeminiJsonSchema(value);
  }
  return cleaned;
}

function buildGeminiContentsAndSystem(request: LlmBaseRequest): {
  systemInstruction?: string;
  contents: string | Content[];
} {
  const systemParts: string[] = [];
  if (request.systemPrompt?.trim()) {
    systemParts.push(request.systemPrompt.trim());
  }

  if (request.messages && request.messages.length > 0) {
    const contents: Content[] = [];
    for (const msg of request.messages) {
      if (msg.role === 'system') {
        if (msg.content.trim()) {
          systemParts.push(msg.content.trim());
        }
        continue;
      }
      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: msg.content }]
      });
    }
    if (request.userPrompt !== undefined) {
      contents.push({
        role: 'user',
        parts: [{ text: request.userPrompt }]
      });
    }
    return {
      systemInstruction:
        systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
      contents:
        contents.length > 0
          ? contents
          : [{ role: 'user', parts: [{ text: '' }] }]
    };
  }

  return {
    systemInstruction:
      systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    contents: request.userPrompt ?? ''
  };
}

function extractGeminiUsage(response?: GenerateContentResponse): TokenUsage {
  const meta = response?.usageMetadata;
  if (!meta) {
    return {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 0
    };
  }

  const promptTokens = meta.promptTokenCount ?? 0;
  const answerTokens = meta.candidatesTokenCount ?? 0;
  const reasoningTokens = meta.thoughtsTokenCount ?? 0;
  const completionTokens = answerTokens + reasoningTokens;
  const cachedTokens = meta.cachedContentTokenCount ?? 0;
  const totalTokens = meta.totalTokenCount ?? promptTokens + completionTokens;

  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    cachedTokens,
    totalTokens
  };
}

function extractGeminiTextParts(response: GenerateContentResponse): {
  text: string;
  reasoningText: string;
} {
  const parts = response.candidates?.[0]?.content?.parts;
  if (parts && parts.length > 0) {
    let text = '';
    let reasoningText = '';
    for (const part of parts) {
      if (typeof part.text !== 'string') {
        continue;
      }
      if (part.thought) {
        reasoningText += part.text;
      } else {
        text += part.text;
      }
    }
    return { text, reasoningText };
  }

  return {
    text: response.text ?? '',
    reasoningText: ''
  };
}

/**
 * Evaluates whether explicit Gemini `cachedContents` would beat automatic implicit
 * prefix caching for a batch run.
 * Implicit caching activates automatically on byte-identical `systemInstruction`
 * prefixes with zero storage cost or orphan-TTL risk; explicit caching only breaks
 * even when the shared prefix is large (>= 4,096 tokens) across >= 15 sequential calls.
 */
export function evaluateGeminiExplicitCacheEligibility(params: {
  estimatedPrefixTokens: number;
  plannedCallsInBatch: number;
}): {
  recommended: 'implicit' | 'explicit_candidate';
  reason: string;
} {
  if (params.estimatedPrefixTokens >= 4096 && params.plannedCallsInBatch >= 15) {
    return {
      recommended: 'explicit_candidate',
      reason: `共享前缀约 ${params.estimatedPrefixTokens}t 且连跑 ${params.plannedCallsInBatch} 轮，具备显式 cachedContents 评估价值；当前默认使用零存储费的隐式前缀缓存。`
    };
  }
  return {
    recommended: 'implicit',
    reason: '当前前缀规模或批跑轮次更适合零存储费的隐式前缀缓存。'
  };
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
      ...(systemInstruction ? { systemInstruction } : {}),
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
      ...(systemInstruction ? { systemInstruction } : {}),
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
      ...(systemInstruction ? { systemInstruction } : {}),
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
