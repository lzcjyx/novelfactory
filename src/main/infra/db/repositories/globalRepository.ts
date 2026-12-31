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
  UsageLogRecord,
  UsageSummary
} from '@shared/types/domain';
import { maskApiKeyPreview } from '@main/infra/security/logRedactor';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';
import {
  encodeRouteOptions,
  mapProviderMeta,
  mapRouteRow,
  parseJsonSafe,
  type BookIndexRow,
  type PricingRow,
  type ProviderRow,
  type RouteRow
} from './globalRowMappers';
import {
  deletePromptTemplateImpl,
  deleteStyleSkillPackImpl,
  getPromptTemplateHistoryByIdImpl,
  getPromptTemplateImpl,
  getStyleSkillPackImpl,
  listPromptTemplateHistoryImpl,
  listPromptTemplatesImpl,
  listStyleSkillPacksImpl,
  savePromptTemplateImpl,
  saveStyleSkillPackImpl
} from './globalPromptAndDnaRepo';
import {
  deleteExpiredGeminiCachesImpl,
  deleteGeminiCacheByNameImpl,
  deleteSeriesImpl,
  linkBookToSeriesImpl,
  listBatchJobsImpl,
  listGeminiCachesImpl,
  listSeriesImpl,
  unlinkBookFromSeriesImpl,
  upsertBatchJobImpl,
  upsertGeminiCacheImpl,
  upsertSeriesImpl
} from './globalSeriesAndSyncRepo';
import {
  getUsageSummaryImpl,
  listUsageLogsImpl,
  recordUsageImpl
} from './globalUsageRepo';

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
    return listPromptTemplatesImpl(this.db);
  }

  getPromptTemplate(promptKey: PromptTemplateKey): PromptTemplateRecord | null {
    return getPromptTemplateImpl(this.db, promptKey);
  }

  savePromptTemplate(input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord {
    return savePromptTemplateImpl(
      this.db,
      this.clock,
      (fn) => this.transaction(fn),
      input
    );
  }

  deletePromptTemplate(promptKey: PromptTemplateKey): number {
    return deletePromptTemplateImpl(this.db, promptKey);
  }

  listPromptTemplateHistory(
    promptKey: PromptTemplateKey
  ): PromptTemplateHistoryRecord[] {
    return listPromptTemplateHistoryImpl(this.db, promptKey);
  }

  getPromptTemplateHistoryById(
    historyId: string
  ): PromptTemplateHistoryRecord | null {
    return getPromptTemplateHistoryByIdImpl(this.db, historyId);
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
    return rows.map((row) => mapProviderMeta(row));
  }

  getProviderMeta(id: string): ProviderProfileMeta | null {
    const row = this.db
      .prepare<[string], ProviderRow>('SELECT * FROM ai_providers WHERE id = ?')
      .get(id);
    return row ? mapProviderMeta(row) : null;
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
          string,
          string,
          number
        ]
      >(
        `INSERT INTO model_routing_presets (
          role,
          primary_provider_id, primary_model, primary_temperature, primary_max_output_tokens, primary_thinking_json,
          fallback_provider_id, fallback_model, fallback_temperature, fallback_max_output_tokens, fallback_thinking_json,
          primary_options_json, fallback_options_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          primary_options_json = excluded.primary_options_json,
          fallback_options_json = excluded.fallback_options_json,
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
        encodeRouteOptions(route.primary),
        encodeRouteOptions(route.fallback),
        now
      );
  }

  getAgentRoute(role: AgentRole): AgentRouteConfig | null {
    const row = this.db
      .prepare<[string], RouteRow>(
        'SELECT * FROM model_routing_presets WHERE role = ?'
      )
      .get(role);
    return row ? mapRouteRow(row) : null;
  }

  listAgentRoutes(): AgentRouteConfig[] {
    const rows = this.db
      .prepare<[], RouteRow>('SELECT * FROM model_routing_presets ORDER BY role ASC')
      .all();
    return rows.map((row) => mapRouteRow(row));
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
    recordUsageImpl(this.db, this.clock, input);
  }

  listUsageLogs(limit = 100): UsageLogRecord[] {
    return listUsageLogsImpl(this.db, limit);
  }

  getUsageSummary(filter?: { bookId?: string; sinceMs?: number }): UsageSummary {
    return getUsageSummaryImpl(this.db, filter);
  }

  listStyleSkillPacks(): StyleSkillPackRecord[] {
    return listStyleSkillPacksImpl(this.db);
  }

  getStyleSkillPack(packId: string): StyleSkillPackRecord | null {
    return getStyleSkillPackImpl(this.db, packId);
  }

  saveStyleSkillPack(
    input: Omit<StyleSkillPackRecord, 'createdAt' | 'updatedAt'>
  ): StyleSkillPackRecord {
    return saveStyleSkillPackImpl(this.db, this.clock, input);
  }

  deleteStyleSkillPack(packId: string): number {
    return deleteStyleSkillPackImpl(this.db, packId);
  }

  listSeries(): SeriesWithBooks[] {
    return listSeriesImpl(this.db);
  }

  upsertSeries(input: {
    id: string;
    name: string;
    description: string;
    sharedTimelineJson: string;
  }): SeriesRecord {
    return upsertSeriesImpl(this.db, this.clock, input);
  }

  deleteSeries(seriesId: string): number {
    return deleteSeriesImpl(this.db, seriesId);
  }

  linkBookToSeries(link: Omit<SeriesBookLink, 'addedAt'>): void {
    linkBookToSeriesImpl(this.db, this.clock, link);
  }

  unlinkBookFromSeries(seriesId: string, bookId: string): number {
    return unlinkBookFromSeriesImpl(this.db, seriesId, bookId);
  }

  listGeminiCaches(bookId?: string): GeminiContextCacheRecord[] {
    return listGeminiCachesImpl(this.db, bookId);
  }

  upsertGeminiCache(
    record: Omit<GeminiContextCacheRecord, 'createdAt'>
  ): GeminiContextCacheRecord {
    return upsertGeminiCacheImpl(this.db, this.clock, record);
  }

  deleteExpiredGeminiCaches(nowMs: number): number {
    return deleteExpiredGeminiCachesImpl(this.db, nowMs);
  }

  deleteGeminiCacheByName(name: string): number {
    return deleteGeminiCacheByNameImpl(this.db, name);
  }

  listBatchJobs(bookId?: string): BatchJobRecord[] {
    return listBatchJobsImpl(this.db, bookId);
  }

  upsertBatchJob(
    record: Omit<BatchJobRecord, 'createdAt' | 'updatedAt'>
  ): BatchJobRecord {
    return upsertBatchJobImpl(this.db, this.clock, record);
  }
}
