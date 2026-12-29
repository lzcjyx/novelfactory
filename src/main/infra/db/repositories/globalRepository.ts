import { randomUUID } from 'node:crypto';
import type {
  ClockPort,
  GlobalRepositoryPort,
  ProviderRuntimeConfig,
  SaveProviderInput,
  SecretVaultPort,
  UsageRecordInput
} from '@main/domain/ports';
import {
  DEFAULT_MODEL_PRICING,
  DEFAULT_PROVIDER_ENDPOINTS
} from '@shared/contracts/ai';
import type {
  AgentRole,
  AgentRouteConfig,
  BatchJobRecord,
  BookIndexRecord,
  GeminiContextCacheRecord,
  GenrePresetId,
  ModelBinding,
  ModelPricing,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  ProviderProfileMeta,
  ProviderType,
  SeriesBookLink,
  SeriesRecord,
  SeriesWithBooks,
  StyleSkillPackRecord,
  ThinkingOptions,
  UsageLogRecord,
  UsageRoleBreakdown,
  UsageRoleKey,
  UsageSummary
} from '@shared/types/domain';
import {
  mapBatchJobRow,
  mapGeminiCacheRow,
  mapSeriesBookRow,
  mapSeriesRow,
  type BatchJobRow,
  type GeminiCacheRow,
  type SeriesBookRow,
  type SeriesRow
} from './seriesAndSyncHelpers';
import {
  mapStyleSkillPackRow,
  type StyleSkillPackRow
} from './structuredStateHelpers';
import {
  compareUsageRoles,
  computeCacheHitRate
} from '@shared/utils/usageMetrics';
import { maskApiKeyPreview } from '@main/infra/security/logRedactor';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';

interface ProviderRow {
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

interface RouteRow {
  role: string;
  primary_provider_id: string;
  primary_model: string;
  primary_temperature: number | null;
  primary_max_output_tokens: number | null;
  primary_thinking_json: string;
  fallback_provider_id: string | null;
  fallback_model: string | null;
  fallback_temperature: number | null;
  fallback_max_output_tokens: number | null;
  fallback_thinking_json: string;
  updated_at: number;
}

interface PricingRow {
  provider_type: string;
  model_pattern: string;
  input_per_million_usd: number;
  output_per_million_usd: number;
  cached_input_per_million_usd: number;
  updated_at: number;
}

interface BookIndexRow {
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

interface UsageLogRow {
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

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class GlobalRepository implements GlobalRepositoryPort {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly vault: SecretVaultPort,
    private readonly clock: ClockPort = { nowMs: () => Date.now() }
  ) {}

  transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
  }

  getSetting<T = unknown>(key: string): T | null {
    const row = this.db
      .prepare<[string], { value_json: string }>(
        'SELECT value_json FROM app_settings WHERE key = ?'
      )
      .get(key);
    if (!row) {
      return null;
    }
    return JSON.parse(row.value_json) as T;
  }

  setSetting(key: string, value: unknown): void {
    const now = this.clock.nowMs();
    this.db
      .prepare<[string, string, number]>(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), now);
  }

  listSettings(): Record<string, unknown> {
    const rows = this.db
      .prepare<[], { key: string; value_json: string }>(
        'SELECT key, value_json FROM app_settings ORDER BY key ASC'
      )
      .all();
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      out[row.key] = JSON.parse(row.value_json);
    }
    return out;
  }

  listPromptTemplates(): PromptTemplateRecord[] {
    const rows = this.db
      .prepare<
        [],
        {
          prompt_key: string;
          preset_id: string;
          system_template: string;
          user_template: string;
          version_no: number;
          note: string;
          updated_at: number;
        }
      >('SELECT * FROM prompt_templates ORDER BY prompt_key ASC')
      .all();
    return rows.map((row) => ({
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'global',
      presetId: row.preset_id as PromptPresetId,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      versionNo: row.version_no,
      note: row.note,
      updatedAt: row.updated_at
    }));
  }

  getPromptTemplate(promptKey: PromptTemplateKey): PromptTemplateRecord | null {
    const row = this.db
      .prepare<
        [string],
        {
          prompt_key: string;
          preset_id: string;
          system_template: string;
          user_template: string;
          version_no: number;
          note: string;
          updated_at: number;
        }
      >('SELECT * FROM prompt_templates WHERE prompt_key = ?')
      .get(promptKey);
    if (!row) return null;
    return {
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'global',
      presetId: row.preset_id as PromptPresetId,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      versionNo: row.version_no,
      note: row.note,
      updatedAt: row.updated_at
    };
  }

  savePromptTemplate(input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const maxVerRow = this.db
        .prepare<[string], { max_ver: number | null }>(
          'SELECT MAX(version_no) AS max_ver FROM prompt_template_history WHERE prompt_key = ?'
        )
        .get(input.promptKey);
      const nextVersion = (maxVerRow?.max_ver ?? 0) + 1;
      const note = (input.note ?? '').trim();

      this.db
        .prepare<
          [string, string, string, string, number, string, number]
        >(
          `INSERT INTO prompt_templates (
            prompt_key, preset_id, system_template, user_template, version_no, note, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(prompt_key) DO UPDATE SET
            preset_id = excluded.preset_id,
            system_template = excluded.system_template,
            user_template = excluded.user_template,
            version_no = excluded.version_no,
            note = excluded.note,
            updated_at = excluded.updated_at`
        )
        .run(
          input.promptKey,
          input.presetId,
          input.systemTemplate,
          input.userTemplate,
          nextVersion,
          note,
          now
        );

      this.db
        .prepare<
          [string, string, string, number, string, string, string, number]
        >(
          `INSERT INTO prompt_template_history (
            id, prompt_key, preset_id, version_no, system_template, user_template, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          randomUUID(),
          input.promptKey,
          input.presetId,
          nextVersion,
          input.systemTemplate,
          input.userTemplate,
          note,
          now
        );

      return {
        promptKey: input.promptKey,
        scope: 'global',
        presetId: input.presetId,
        systemTemplate: input.systemTemplate,
        userTemplate: input.userTemplate,
        versionNo: nextVersion,
        note,
        updatedAt: now
      };
    });
  }

  deletePromptTemplate(promptKey: PromptTemplateKey): number {
    return this.db
      .prepare<[string]>('DELETE FROM prompt_templates WHERE prompt_key = ?')
      .run(promptKey).changes;
  }

  listPromptTemplateHistory(
    promptKey: PromptTemplateKey
  ): PromptTemplateHistoryRecord[] {
    const rows = this.db
      .prepare<
        [string],
        {
          id: string;
          prompt_key: string;
          preset_id: string;
          version_no: number;
          system_template: string;
          user_template: string;
          note: string;
          created_at: number;
        }
      >(
        'SELECT * FROM prompt_template_history WHERE prompt_key = ? ORDER BY version_no DESC LIMIT 30'
      )
      .all(promptKey);
    return rows.map((row) => ({
      id: row.id,
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'global',
      presetId: row.preset_id as PromptPresetId,
      versionNo: row.version_no,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      note: row.note,
      createdAt: row.created_at
    }));
  }

  getPromptTemplateHistoryById(
    historyId: string
  ): PromptTemplateHistoryRecord | null {
    const row = this.db
      .prepare<
        [string],
        {
          id: string;
          prompt_key: string;
          preset_id: string;
          version_no: number;
          system_template: string;
          user_template: string;
          note: string;
          created_at: number;
        }
      >('SELECT * FROM prompt_template_history WHERE id = ?')
      .get(historyId);
    if (!row) return null;
    return {
      id: row.id,
      promptKey: row.prompt_key as PromptTemplateKey,
      scope: 'global',
      presetId: row.preset_id as PromptPresetId,
      versionNo: row.version_no,
      systemTemplate: row.system_template,
      userTemplate: row.user_template,
      note: row.note,
      createdAt: row.created_at
    };
  }

  saveProvider(input: SaveProviderInput): ProviderProfileMeta {
    return this.persistProvider(input, undefined);
  }

  async saveProviderAsync(input: SaveProviderInput): Promise<ProviderProfileMeta> {
    let preEncrypted: { encryptedKey: string | null; maskedKey: string | null } | undefined;
    if (input.apiKey !== undefined) {
      if (input.apiKey === null || input.apiKey.trim() === '') {
        preEncrypted = { encryptedKey: null, maskedKey: null };
      } else {
        const cleanKey = input.apiKey.trim();
        const encryptedKey = this.vault.encryptAsync
          ? await this.vault.encryptAsync(cleanKey)
          : this.vault.encrypt(cleanKey);
        preEncrypted = {
          encryptedKey,
          maskedKey: maskApiKeyPreview(cleanKey)
        };
      }
    }
    return this.persistProvider(input, preEncrypted);
  }

  async warmSecretVaultAsync(): Promise<{ warmed: number; rotated: number }> {
    if (!this.vault.decryptAsync) {
      return { warmed: 0, rotated: 0 };
    }
    const rows = this.db
      .prepare<[], { id: string; encrypted_api_key: string }>(
        'SELECT id, encrypted_api_key FROM ai_providers WHERE encrypted_api_key IS NOT NULL'
      )
      .all();
    let warmed = 0;
    let rotated = 0;
    for (const row of rows) {
      try {
        const res = await this.vault.decryptAsync(row.encrypted_api_key);
        warmed += 1;
        if (res.reEncryptedCiphertext) {
          this.db
            .prepare<[string, number, string]>(
              'UPDATE ai_providers SET encrypted_api_key = ?, updated_at = ? WHERE id = ?'
            )
            .run(res.reEncryptedCiphertext, this.clock.nowMs(), row.id);
          rotated += 1;
        }
      } catch {
        // Keep unreadable rows intact so the user can re-enter the API key in settings.
      }
    }
    return { warmed, rotated };
  }

  private persistProvider(
    input: SaveProviderInput,
    preEncrypted?: { encryptedKey: string | null; maskedKey: string | null }
  ): ProviderProfileMeta {
    return this.transaction(() => {
      const now = this.clock.nowMs();
      const existing = this.db
        .prepare<[string], ProviderRow>('SELECT * FROM ai_providers WHERE id = ?')
        .get(input.id);

      let encryptedKey: string | null = existing?.encrypted_api_key ?? null;
      let maskedKey: string | null = existing?.api_key_masked ?? null;

      if (preEncrypted !== undefined) {
        if (
          existing?.encrypted_api_key &&
          existing.encrypted_api_key !== preEncrypted.encryptedKey
        ) {
          this.vault.evictCachedCiphertext?.(existing.encrypted_api_key);
        }
        encryptedKey = preEncrypted.encryptedKey;
        maskedKey = preEncrypted.maskedKey;
      } else if (input.apiKey !== undefined) {
        if (input.apiKey === null || input.apiKey.trim() === '') {
          if (existing?.encrypted_api_key) {
            this.vault.evictCachedCiphertext?.(existing.encrypted_api_key);
          }
          encryptedKey = null;
          maskedKey = null;
        } else {
          const cleanKey = input.apiKey.trim();
          const nextCiphertext = this.vault.encrypt(cleanKey);
          if (
            existing?.encrypted_api_key &&
            existing.encrypted_api_key !== nextCiphertext
          ) {
            this.vault.evictCachedCiphertext?.(existing.encrypted_api_key);
          }
          encryptedKey = nextCiphertext;
          maskedKey = maskApiKeyPreview(cleanKey);
        }
      }

      const normalizedInputBaseUrl =
        input.baseUrl !== undefined
          ? input.baseUrl === null || input.baseUrl.trim() === ''
            ? null
            : input.baseUrl.trim()
          : undefined;

      const resolvedBaseUrl =
        normalizedInputBaseUrl !== undefined
          ? normalizedInputBaseUrl ?? DEFAULT_PROVIDER_ENDPOINTS[input.providerType]
          : existing
            ? existing.provider_type !== input.providerType &&
              existing.base_url ===
                DEFAULT_PROVIDER_ENDPOINTS[existing.provider_type as ProviderType]
              ? DEFAULT_PROVIDER_ENDPOINTS[input.providerType]
              : existing.base_url
            : DEFAULT_PROVIDER_ENDPOINTS[input.providerType];

      const timeoutMs = input.timeoutMs ?? existing?.timeout_ms ?? 180_000;
      const extraHeadersJson =
        input.extraHeaders !== undefined
          ? JSON.stringify(input.extraHeaders)
          : existing?.extra_headers_json ?? '{}';
      const isEnabled =
        input.isEnabled !== undefined
          ? input.isEnabled
            ? 1
            : 0
          : existing?.is_enabled ?? 1;
      const createdAt = existing?.created_at ?? now;

      this.db
        .prepare<
          [
            string,
            string,
            string,
            string | null,
            string | null,
            string | null,
            number,
            string,
            number,
            number,
            number
          ]
        >(
          `INSERT INTO ai_providers (
            id, name, provider_type, base_url, encrypted_api_key, api_key_masked,
            timeout_ms, extra_headers_json, is_enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            provider_type = excluded.provider_type,
            base_url = excluded.base_url,
            encrypted_api_key = excluded.encrypted_api_key,
            api_key_masked = excluded.api_key_masked,
            timeout_ms = excluded.timeout_ms,
            extra_headers_json = excluded.extra_headers_json,
            is_enabled = excluded.is_enabled,
            updated_at = excluded.updated_at`
        )
        .run(
          input.id,
          input.name,
          input.providerType,
          resolvedBaseUrl,
          encryptedKey,
          maskedKey,
          timeoutMs,
          extraHeadersJson,
          isEnabled,
          createdAt,
          now
        );

      const saved = this.getProviderMeta(input.id);
      if (!saved) {
        throw new Error(`Failed to reload saved provider "${input.id}"`);
      }
      return saved;
    });
  }

  listProviders(): ProviderProfileMeta[] {
    const rows = this.db
      .prepare<[], ProviderRow>(
        'SELECT * FROM ai_providers ORDER BY created_at ASC, name ASC'
      )
      .all();
    return rows.map((row) => this.mapProviderMeta(row));
  }

  getProviderMeta(id: string): ProviderProfileMeta | null {
    const row = this.db
      .prepare<[string], ProviderRow>('SELECT * FROM ai_providers WHERE id = ?')
      .get(id);
    return row ? this.mapProviderMeta(row) : null;
  }

  getDecryptedProvider(id: string): ProviderRuntimeConfig | null {
    const row = this.db
      .prepare<[string], ProviderRow>('SELECT * FROM ai_providers WHERE id = ?')
      .get(id);
    if (!row) {
      return null;
    }

    const decryptedKey = row.encrypted_api_key
      ? this.vault.decrypt(row.encrypted_api_key)
      : null;

    return {
      id: row.id,
      name: row.name,
      providerType: row.provider_type as ProviderType,
      baseUrl: row.base_url,
      apiKey: decryptedKey,
      timeoutMs: row.timeout_ms,
      extraHeaders: parseJsonSafe<Record<string, string>>(row.extra_headers_json, {}),
      isEnabled: row.is_enabled === 1
    };
  }

  deleteProvider(id: string): void {
    const existing = this.db
      .prepare<[string], { encrypted_api_key: string | null }>(
        'SELECT encrypted_api_key FROM ai_providers WHERE id = ?'
      )
      .get(id);
    if (existing?.encrypted_api_key) {
      this.vault.evictCachedCiphertext?.(existing.encrypted_api_key);
    }
    this.db.prepare<[string]>('DELETE FROM ai_providers WHERE id = ?').run(id);
  }

  upsertAgentRoute(route: AgentRouteConfig): void {
    const now = this.clock.nowMs();
    this.db
      .prepare<
        [
          string,
          string,
          string,
          number | null,
          number | null,
          string,
          string | null,
          string | null,
          number | null,
          number | null,
          string,
          number
        ]
      >(
        `INSERT INTO model_routing_presets (
          role,
          primary_provider_id, primary_model, primary_temperature, primary_max_output_tokens, primary_thinking_json,
          fallback_provider_id, fallback_model, fallback_temperature, fallback_max_output_tokens, fallback_thinking_json,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(role) DO UPDATE SET
          primary_provider_id = excluded.primary_provider_id,
          primary_model = excluded.primary_model,
          primary_temperature = excluded.primary_temperature,
          primary_max_output_tokens = excluded.primary_max_output_tokens,
          primary_thinking_json = excluded.primary_thinking_json,
          fallback_provider_id = excluded.fallback_provider_id,
          fallback_model = excluded.fallback_model,
          fallback_temperature = excluded.fallback_temperature,
          fallback_max_output_tokens = excluded.fallback_max_output_tokens,
          fallback_thinking_json = excluded.fallback_thinking_json,
          updated_at = excluded.updated_at`
      )
      .run(
        route.role,
        route.primary.providerId,
        route.primary.model,
        route.primary.temperature ?? null,
        route.primary.maxOutputTokens ?? null,
        JSON.stringify(route.primary.thinking ?? {}),
        route.fallback?.providerId ?? null,
        route.fallback?.model ?? null,
        route.fallback?.temperature ?? null,
        route.fallback?.maxOutputTokens ?? null,
        JSON.stringify(route.fallback?.thinking ?? {}),
        now
      );
  }

  getAgentRoute(role: AgentRole): AgentRouteConfig | null {
    const row = this.db
      .prepare<[string], RouteRow>(
        'SELECT * FROM model_routing_presets WHERE role = ?'
      )
      .get(role);
    return row ? this.mapRouteRow(row) : null;
  }

  listAgentRoutes(): AgentRouteConfig[] {
    const rows = this.db
      .prepare<[], RouteRow>('SELECT * FROM model_routing_presets ORDER BY role ASC')
      .all();
    return rows.map((row) => this.mapRouteRow(row));
  }

  /**
   * Inserts newly added default pricing entries into existing global.sqlite databases
   * without overwriting any user-edited rates.
   */
  ensureDefaultPricingSeeded(): number {
    const now = this.clock.nowMs();
    const stmt = this.db.prepare<
      [string, string, number, number, number, number]
    >(
      `INSERT OR IGNORE INTO model_pricing (
        provider_type, model_pattern, input_per_million_usd, output_per_million_usd,
        cached_input_per_million_usd, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    );
    let inserted = 0;
    this.transaction(() => {
      for (const entry of DEFAULT_MODEL_PRICING) {
        const res = stmt.run(
          entry.providerType,
          entry.modelPattern,
          entry.pricing.inputPerMillionUsd,
          entry.pricing.outputPerMillionUsd,
          entry.pricing.cachedInputPerMillionUsd ?? 0,
          now
        );
        inserted += res.changes;
      }
    });
    return inserted;
  }

  upsertPricing(
    providerType: ProviderType,
    modelPattern: string,
    pricing: ModelPricing
  ): void {
    const now = this.clock.nowMs();
    this.db
      .prepare<[string, string, number, number, number, number]>(
        `INSERT INTO model_pricing (
          provider_type, model_pattern, input_per_million_usd,
          output_per_million_usd, cached_input_per_million_usd, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_type, model_pattern) DO UPDATE SET
          input_per_million_usd = excluded.input_per_million_usd,
          output_per_million_usd = excluded.output_per_million_usd,
          cached_input_per_million_usd = excluded.cached_input_per_million_usd,
          updated_at = excluded.updated_at`
      )
      .run(
        providerType,
        modelPattern,
        pricing.inputPerMillionUsd,
        pricing.outputPerMillionUsd,
        pricing.cachedInputPerMillionUsd ?? 0,
        now
      );
  }

  listPricing(): Array<{
    providerType: ProviderType;
    modelPattern: string;
    pricing: ModelPricing;
  }> {
    const rows = this.db
      .prepare<[], PricingRow>(
        'SELECT * FROM model_pricing ORDER BY provider_type ASC, model_pattern ASC'
      )
      .all();
    return rows.map((row) => ({
      providerType: row.provider_type as ProviderType,
      modelPattern: row.model_pattern,
      pricing: {
        inputPerMillionUsd: row.input_per_million_usd,
        outputPerMillionUsd: row.output_per_million_usd,
        cachedInputPerMillionUsd: row.cached_input_per_million_usd
      }
    }));
  }

  getPricing(providerType: ProviderType, model: string): ModelPricing {
    const rows = this.db
      .prepare<[string], PricingRow>(
        'SELECT * FROM model_pricing WHERE provider_type = ?'
      )
      .all(providerType);

    if (rows.length === 0) {
      return { inputPerMillionUsd: 0, outputPerMillionUsd: 0, cachedInputPerMillionUsd: 0 };
    }

    const normalizedModel = model.trim().toLowerCase();
    const exact = rows.find(
      (row) => row.model_pattern.toLowerCase() === normalizedModel
    );
    if (exact) {
      return {
        inputPerMillionUsd: exact.input_per_million_usd,
        outputPerMillionUsd: exact.output_per_million_usd,
        cachedInputPerMillionUsd: exact.cached_input_per_million_usd
      };
    }

    const prefixMatches = rows
      .filter((row) => row.model_pattern !== '*')
      .map((row) => {
        const rawPattern = row.model_pattern.trim().toLowerCase();
        const prefix = rawPattern.endsWith('*')
          ? rawPattern.slice(0, -1)
          : rawPattern;
        return { row, prefix };
      })
      .filter(
        ({ prefix }) => prefix.length > 0 && normalizedModel.startsWith(prefix)
      )
      .sort((a, b) => b.prefix.length - a.prefix.length);

    if (prefixMatches.length > 0) {
      const best = prefixMatches[0]!.row;
      return {
        inputPerMillionUsd: best.input_per_million_usd,
        outputPerMillionUsd: best.output_per_million_usd,
        cachedInputPerMillionUsd: best.cached_input_per_million_usd
      };
    }

    const wildcard = rows.find((row) => row.model_pattern === '*');
    if (wildcard) {
      return {
        inputPerMillionUsd: wildcard.input_per_million_usd,
        outputPerMillionUsd: wildcard.output_per_million_usd,
        cachedInputPerMillionUsd: wildcard.cached_input_per_million_usd
      };
    }

    return { inputPerMillionUsd: 0, outputPerMillionUsd: 0, cachedInputPerMillionUsd: 0 };
  }

  upsertBookIndex(entry: BookIndexRecord): void {
    this.db
      .prepare<
        [
          string,
          string,
          string,
          string,
          string,
          number,
          number,
          number | null,
          number,
          number
        ]
      >(
        `INSERT INTO books_index (
          id, title, slug, db_path, genre_preset, target_total_words,
          word_count, last_opened_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          slug = excluded.slug,
          db_path = excluded.db_path,
          genre_preset = excluded.genre_preset,
          target_total_words = excluded.target_total_words,
          word_count = excluded.word_count,
          last_opened_at = excluded.last_opened_at,
          updated_at = excluded.updated_at`
      )
      .run(
        entry.id,
        entry.title,
        entry.slug,
        entry.dbPath,
        entry.genrePreset,
        entry.targetTotalWords,
        entry.wordCount,
        entry.lastOpenedAt,
        entry.createdAt,
        entry.updatedAt
      );
  }

  listBooksIndex(): BookIndexRecord[] {
    const rows = this.db
      .prepare<[], BookIndexRow>(
        'SELECT * FROM books_index ORDER BY COALESCE(last_opened_at, updated_at) DESC'
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      slug: row.slug,
      dbPath: row.db_path,
      genrePreset: row.genre_preset as GenrePresetId,
      targetTotalWords: row.target_total_words,
      wordCount: row.word_count,
      lastOpenedAt: row.last_opened_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  deleteBookIndex(bookId: string): void {
    this.db.prepare<[string]>('DELETE FROM books_index WHERE id = ?').run(bookId);
  }

  recordUsage(input: UsageRecordInput): void {
    const now = this.clock.nowMs();
    this.db
      .prepare<
        [
          string,
          string | null,
          string | null,
          string | null,
          string,
          string,
          string,
          number,
          number,
          number,
          number,
          number,
          number,
          number,
          number,
          string | null,
          number
        ]
      >(
        `INSERT INTO usage_logs (
          id, book_id, chapter_id, pipeline_run_id, agent_role, provider_id, model,
          prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, total_tokens,
          cost_usd, duration_ms, success, error_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        randomUUID(),
        input.bookId ?? null,
        input.chapterId ?? null,
        input.pipelineRunId ?? null,
        input.agentRole,
        input.providerId,
        input.model,
        input.usage.promptTokens,
        input.usage.completionTokens,
        input.usage.reasoningTokens,
        input.usage.cachedTokens,
        input.usage.totalTokens,
        input.costUsd,
        input.durationMs,
        input.success ? 1 : 0,
        input.errorCode ?? null,
        now
      );
  }

  listUsageLogs(limit = 100): UsageLogRecord[] {
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(10_000, Math.floor(limit)))
      : 100;
    const rows = this.db
      .prepare<[number], UsageLogRow>(
        'SELECT * FROM usage_logs ORDER BY created_at DESC LIMIT ?'
      )
      .all(safeLimit);
    return rows.map((row) => ({
      id: row.id,
      bookId: row.book_id,
      chapterId: row.chapter_id,
      pipelineRunId: row.pipeline_run_id,
      agentRole: row.agent_role as UsageLogRecord['agentRole'],
      providerId: row.provider_id,
      model: row.model,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      reasoningTokens: row.reasoning_tokens,
      cachedTokens: row.cached_tokens,
      totalTokens: row.total_tokens,
      costUsd: row.cost_usd,
      durationMs: row.duration_ms,
      success: row.success === 1,
      errorCode: row.error_code,
      createdAt: row.created_at
    }));
  }

  getUsageSummary(filter?: { bookId?: string; sinceMs?: number }): UsageSummary {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.bookId) {
      clauses.push('book_id = ?');
      params.push(filter.bookId);
    }
    if (filter?.sinceMs !== undefined) {
      clauses.push('created_at >= ?');
      params.push(filter.sinceMs);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare<
        unknown[],
        {
          agent_role: string;
          total_calls: number;
          failed_calls: number;
          prompt_tokens: number | null;
          cached_tokens: number | null;
          effective_cached_tokens: number | null;
          completion_tokens: number | null;
          reasoning_tokens: number | null;
          total_tokens: number | null;
          total_cost: number | null;
        }
      >(
        `SELECT
          agent_role,
          COUNT(*) AS total_calls,
          SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed_calls,
          SUM(prompt_tokens) AS prompt_tokens,
          SUM(cached_tokens) AS cached_tokens,
          SUM(CASE WHEN prompt_tokens > 0 THEN MAX(0, MIN(cached_tokens, prompt_tokens)) ELSE 0 END) AS effective_cached_tokens,
          SUM(completion_tokens) AS completion_tokens,
          SUM(reasoning_tokens) AS reasoning_tokens,
          SUM(total_tokens) AS total_tokens,
          SUM(cost_usd) AS total_cost
         FROM usage_logs ${whereClause}
         GROUP BY agent_role`
      )
      .all(...params);

    let totalCalls = 0;
    let failedCalls = 0;
    let promptTokens = 0;
    let cachedTokens = 0;
    let effectiveCachedTokens = 0;
    let completionTokens = 0;
    let reasoningTokens = 0;
    let totalTokens = 0;
    let totalCostUsd = 0;

    const byRole: UsageRoleBreakdown[] = rows
      .map((row) => {
        const rCalls = row.total_calls ?? 0;
        const rFailed = row.failed_calls ?? 0;
        const rPrompt = row.prompt_tokens ?? 0;
        const rCached = row.cached_tokens ?? 0;
        const rEffectiveCached = row.effective_cached_tokens ?? 0;
        const rCompletion = row.completion_tokens ?? 0;
        const rReasoning = row.reasoning_tokens ?? 0;
        const rTotal = row.total_tokens ?? 0;
        const rCost = row.total_cost ?? 0;

        totalCalls += rCalls;
        failedCalls += rFailed;
        promptTokens += rPrompt;
        cachedTokens += rCached;
        effectiveCachedTokens += rEffectiveCached;
        completionTokens += rCompletion;
        reasoningTokens += rReasoning;
        totalTokens += rTotal;
        totalCostUsd += rCost;

        return {
          role: row.agent_role as UsageRoleKey,
          totalCalls: rCalls,
          failedCalls: rFailed,
          promptTokens: rPrompt,
          cachedTokens: rCached,
          completionTokens: rCompletion,
          reasoningTokens: rReasoning,
          totalTokens: rTotal,
          totalCostUsd: Number(rCost.toFixed(8)),
          cacheHitRate: computeCacheHitRate(rPrompt, rEffectiveCached)
        };
      })
      .sort((a, b) => compareUsageRoles(a.role, b.role));

    return {
      totalCalls,
      failedCalls,
      promptTokens,
      cachedTokens,
      completionTokens,
      reasoningTokens,
      totalTokens,
      totalCostUsd: Number(totalCostUsd.toFixed(8)),
      cacheHitRate: computeCacheHitRate(promptTokens, effectiveCachedTokens),
      byRole
    };
  }

  private mapProviderMeta(row: ProviderRow): ProviderProfileMeta {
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

  listStyleSkillPacks(): StyleSkillPackRecord[] {
    const rows = this.db
      .prepare<[], StyleSkillPackRow>(
        'SELECT * FROM style_skill_packs ORDER BY updated_at DESC'
      )
      .all();
    return rows.map(mapStyleSkillPackRow);
  }

  getStyleSkillPack(packId: string): StyleSkillPackRecord | null {
    const row = this.db
      .prepare<[string], StyleSkillPackRow>(
        'SELECT * FROM style_skill_packs WHERE id = ?'
      )
      .get(packId);
    return row ? mapStyleSkillPackRow(row) : null;
  }

  saveStyleSkillPack(
    input: Omit<StyleSkillPackRecord, 'createdAt' | 'updatedAt'>
  ): StyleSkillPackRecord {
    const now = this.clock.nowMs();
    const existing = this.getStyleSkillPack(input.id);
    const createdAt = existing?.createdAt ?? now;
    this.db
      .prepare<[string, string, string, string, string, number, number]>(
        `INSERT INTO style_skill_packs (
          id, name, source_title, genre_hint, pack_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          source_title = excluded.source_title,
          genre_hint = excluded.genre_hint,
          pack_json = excluded.pack_json,
          updated_at = excluded.updated_at`
      )
      .run(
        input.id,
        input.name,
        input.sourceTitle,
        input.genreHint,
        input.packJson,
        createdAt,
        now
      );
    return {
      ...input,
      createdAt,
      updatedAt: now
    };
  }

  deleteStyleSkillPack(packId: string): number {
    return this.db
      .prepare<[string]>('DELETE FROM style_skill_packs WHERE id = ?')
      .run(packId).changes;
  }

  listSeries(): SeriesWithBooks[] {
    const seriesRows = this.db
      .prepare<[], SeriesRow>('SELECT * FROM series ORDER BY updated_at DESC')
      .all();
    const linkRows = this.db
      .prepare<[], SeriesBookRow>(
        'SELECT * FROM series_books ORDER BY reading_order ASC, added_at ASC'
      )
      .all();
    const linksBySeries = new Map<string, SeriesBookLink[]>();
    for (const row of linkRows) {
      const list = linksBySeries.get(row.series_id) ?? [];
      list.push(mapSeriesBookRow(row));
      linksBySeries.set(row.series_id, list);
    }
    return seriesRows.map((row) => ({
      ...mapSeriesRow(row),
      books: linksBySeries.get(row.id) ?? []
    }));
  }

  upsertSeries(input: {
    id: string;
    name: string;
    description: string;
    sharedTimelineJson: string;
  }): SeriesRecord {
    const now = this.clock.nowMs();
    const existing = this.db
      .prepare<[string], SeriesRow>('SELECT * FROM series WHERE id = ?')
      .get(input.id);
    const createdAt = existing?.created_at ?? now;
    this.db
      .prepare<[string, string, string, string, number, number]>(
        `INSERT INTO series (id, name, description, shared_timeline_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           shared_timeline_json = excluded.shared_timeline_json,
           updated_at = excluded.updated_at`
      )
      .run(input.id, input.name, input.description, input.sharedTimelineJson, createdAt, now);
    return {
      id: input.id,
      name: input.name,
      description: input.description,
      sharedTimelineJson: input.sharedTimelineJson,
      createdAt,
      updatedAt: now
    };
  }

  deleteSeries(seriesId: string): number {
    return this.db
      .prepare<[string]>('DELETE FROM series WHERE id = ?')
      .run(seriesId).changes;
  }

  linkBookToSeries(link: Omit<SeriesBookLink, 'addedAt'>): void {
    const now = this.clock.nowMs();
    this.db
      .prepare<[string, string, number, string, number]>(
        `INSERT INTO series_books (series_id, book_id, reading_order, role_label, added_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(series_id, book_id) DO UPDATE SET
           reading_order = excluded.reading_order,
           role_label = excluded.role_label`
      )
      .run(link.seriesId, link.bookId, link.readingOrder, link.roleLabel, now);
  }

  unlinkBookFromSeries(seriesId: string, bookId: string): number {
    return this.db
      .prepare<[string, string]>('DELETE FROM series_books WHERE series_id = ? AND book_id = ?')
      .run(seriesId, bookId).changes;
  }

  listGeminiCaches(bookId?: string): GeminiContextCacheRecord[] {
    const rows = bookId
      ? this.db
          .prepare<[string], GeminiCacheRow>(
            'SELECT * FROM gemini_context_caches WHERE book_id = ? ORDER BY expires_at DESC'
          )
          .all(bookId)
      : this.db
          .prepare<[], GeminiCacheRow>(
            'SELECT * FROM gemini_context_caches ORDER BY expires_at DESC'
          )
          .all();
    return rows.map(mapGeminiCacheRow);
  }

  upsertGeminiCache(
    record: Omit<GeminiContextCacheRecord, 'createdAt'>
  ): GeminiContextCacheRecord {
    const now = this.clock.nowMs();
    const existing = this.db
      .prepare<[string], GeminiCacheRow>('SELECT * FROM gemini_context_caches WHERE name = ?')
      .get(record.name);
    const createdAt = existing?.created_at ?? now;
    this.db
      .prepare<[string, string, string, string, number, number, number]>(
        `INSERT INTO gemini_context_caches (
          name, provider_id, model, book_id, token_count, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          token_count = excluded.token_count,
          expires_at = excluded.expires_at`
      )
      .run(
        record.name,
        record.providerId,
        record.model,
        record.bookId,
        record.tokenCount,
        record.expiresAt,
        createdAt
      );
    return { ...record, createdAt };
  }

  deleteExpiredGeminiCaches(nowMs: number): number {
    return this.db
      .prepare<[number]>('DELETE FROM gemini_context_caches WHERE expires_at <= ?')
      .run(nowMs).changes;
  }

  deleteGeminiCacheByName(name: string): number {
    return this.db
      .prepare<[string]>('DELETE FROM gemini_context_caches WHERE name = ?')
      .run(name).changes;
  }

  listBatchJobs(bookId?: string): BatchJobRecord[] {
    const rows = bookId
      ? this.db
          .prepare<[string], BatchJobRow>(
            'SELECT * FROM batch_jobs WHERE book_id = ? ORDER BY created_at DESC'
          )
          .all(bookId)
      : this.db
          .prepare<[], BatchJobRow>('SELECT * FROM batch_jobs ORDER BY created_at DESC')
          .all();
    return rows.map(mapBatchJobRow);
  }

  upsertBatchJob(
    record: Omit<BatchJobRecord, 'createdAt' | 'updatedAt'>
  ): BatchJobRecord {
    const now = this.clock.nowMs();
    const existing = this.db
      .prepare<[string], BatchJobRow>('SELECT * FROM batch_jobs WHERE id = ?')
      .get(record.id);
    const createdAt = existing?.created_at ?? now;
    this.db
      .prepare<[string, string, string, string, string, string, number, number, number, number]>(
        `INSERT INTO batch_jobs (
          id, book_id, volume_id, provider_type, status, jsonl_path,
          chapter_count, estimated_cost_usd, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          jsonl_path = excluded.jsonl_path,
          chapter_count = excluded.chapter_count,
          estimated_cost_usd = excluded.estimated_cost_usd,
          updated_at = excluded.updated_at`
      )
      .run(
        record.id,
        record.bookId,
        record.volumeId,
        record.providerType,
        record.status,
        record.jsonlPath,
        record.chapterCount,
        record.estimatedCostUsd,
        createdAt,
        now
      );
    return { ...record, createdAt, updatedAt: now };
  }

  private mapRouteRow(row: RouteRow): AgentRouteConfig {
    const primaryThinking = parseJsonSafe<ThinkingOptions>(
      row.primary_thinking_json,
      {}
    );
    const primary: ModelBinding = {
      providerId: row.primary_provider_id,
      model: row.primary_model,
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
}
