import { ModelBindingSchema } from '@shared/contracts/ai';
import type {
  AgentRole,
  AgentRouteConfig,
  ModelBinding,
  ProviderProfileMeta,
  ProviderType,
  ThinkingOptions
} from '@shared/types/domain';

export interface ProviderRow {
  id: string;
  name: string;
  provider_type: string;
  base_url: string | null;
  encrypted_api_key: string | null;
  api_key_masked: string | null;
  timeout_ms: number;
  extra_headers_json: string;
  is_enabled: number;
  created_at: number;
  updated_at: number;
}

export interface RouteRow {
  role: string;
  primary_provider_id: string;
  primary_model: string;
  primary_temperature: number | null;
  primary_max_output_tokens: number | null;
  primary_thinking_json: string;
  primary_options_json: string;
  fallback_provider_id: string | null;
  fallback_model: string | null;
  fallback_temperature: number | null;
  fallback_max_output_tokens: number | null;
  fallback_thinking_json: string;
  fallback_options_json: string;
  updated_at: number;
}

export interface PricingRow {
  provider_type: string;
  model_pattern: string;
  input_per_million_usd: number;
  output_per_million_usd: number;
  cached_input_per_million_usd: number;
  updated_at: number;
}

export interface BookIndexRow {
  id: string;
  title: string;
  slug: string;
  db_path: string;
  genre_preset: string;
  target_total_words: number;
  word_count: number;
  last_opened_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface UsageLogRow {
  id: string;
  book_id: string | null;
  chapter_id: string | null;
  pipeline_run_id: string | null;
  agent_role: string;
  provider_id: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  cost_usd: number;
  duration_ms: number;
  success: number;
  error_code: string | null;
  created_at: number;
}

export function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapProviderMeta(row: ProviderRow): ProviderProfileMeta {
  return {
    id: row.id,
    name: row.name,
    providerType: row.provider_type as ProviderType,
    baseUrl: row.base_url,
    hasApiKey: Boolean(row.encrypted_api_key),
    apiKeyMasked: row.api_key_masked,
    timeoutMs: row.timeout_ms,
    extraHeaders: parseJsonSafe<Record<string, string>>(row.extra_headers_json, {}),
    isEnabled: row.is_enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const routeOptions = ModelBindingSchema.pick({ samplingOptions: true, cacheControl: true });

export function encodeRouteOptions(binding?: ModelBinding): string {
  return JSON.stringify(routeOptions.parse(binding ?? {}));
}

function decodeRouteOptions(raw: string) {
  const parsed = routeOptions.safeParse(parseJsonSafe(raw, {}));
  return parsed.success ? parsed.data : {};
}

export function mapRouteRow(row: RouteRow): AgentRouteConfig {
  const primaryThinking = parseJsonSafe<ThinkingOptions>(
    row.primary_thinking_json,
    {}
  );
  const primary: ModelBinding = {
    providerId: row.primary_provider_id,
    model: row.primary_model,
    ...decodeRouteOptions(row.primary_options_json),
    ...(row.primary_temperature !== null
      ? { temperature: row.primary_temperature }
      : {}),
    ...(row.primary_max_output_tokens !== null
      ? { maxOutputTokens: row.primary_max_output_tokens }
      : {}),
    ...(Object.keys(primaryThinking).length > 0
      ? { thinking: primaryThinking }
      : {})
  };

  let fallback: ModelBinding | undefined;
  if (row.fallback_provider_id && row.fallback_model) {
    const fallbackThinking = parseJsonSafe<ThinkingOptions>(
      row.fallback_thinking_json,
      {}
    );
    fallback = {
      providerId: row.fallback_provider_id,
      model: row.fallback_model,
      ...decodeRouteOptions(row.fallback_options_json),
      ...(row.fallback_temperature !== null
        ? { temperature: row.fallback_temperature }
        : {}),
      ...(row.fallback_max_output_tokens !== null
        ? { maxOutputTokens: row.fallback_max_output_tokens }
        : {}),
      ...(Object.keys(fallbackThinking).length > 0
        ? { thinking: fallbackThinking }
        : {})
    };
  }

  return {
    role: row.role as AgentRole,
    primary,
    ...(fallback ? { fallback } : {})
  };
}
