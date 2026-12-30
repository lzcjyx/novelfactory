import {
  ThinkingLevel,
  type Content,
  type GenerateContentResponse,
  type ThinkingConfig
} from '@google/genai';
import type { LlmBaseRequest } from '@main/domain/ports';
import type {
  ThinkingLevelOption,
  ThinkingOptions,
  TokenUsage
} from '@shared/types/domain';

export function mapThinkingLevel(level: ThinkingLevelOption): ThinkingLevel {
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

export function mapLevelToBudget(level: ThinkingLevelOption): number {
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

export function supportsGeminiThinking(model: string): boolean {
  const lower = model.toLowerCase();
  if (lower.includes('embedding')) {
    return false;
  }
  if (/gemini-(?:1\.|2\.0)/.test(lower)) {
    return false;
  }
  return true;
}

export function buildThinkingConfig(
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

export function isGeminiOpenApiTypeSchema(node: unknown): boolean {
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

export function sanitizeGeminiJsonSchema(node: unknown): unknown {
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

export function buildGeminiContentsAndSystem(request: LlmBaseRequest): {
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

export function extractGeminiUsage(response?: GenerateContentResponse): TokenUsage {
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

export function extractGeminiTextParts(response: GenerateContentResponse): {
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
