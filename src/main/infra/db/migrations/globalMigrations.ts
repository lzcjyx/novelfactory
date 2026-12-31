import { DEFAULT_MODEL_PRICING } from '@shared/contracts/ai';
import { DEFAULT_BANNED_AI_PHRASES } from '@shared/presets/genres';
import type { SqliteMigration } from '../migrationRunner';

export const GLOBAL_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: '001_init_global_schema',
    up(db) {
      db.exec(`
        CREATE TABLE app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE ai_providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          provider_type TEXT NOT NULL,
          base_url TEXT,
          encrypted_api_key TEXT,
          api_key_masked TEXT,
          timeout_ms INTEGER NOT NULL DEFAULT 60000,
          extra_headers_json TEXT NOT NULL DEFAULT '{}',
          is_enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE model_routing_presets (
          role TEXT PRIMARY KEY,
          primary_provider_id TEXT NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT,
          primary_model TEXT NOT NULL,
          primary_temperature REAL,
          primary_max_output_tokens INTEGER,
          primary_thinking_json TEXT NOT NULL DEFAULT '{}',
          fallback_provider_id TEXT REFERENCES ai_providers(id) ON DELETE SET NULL,
          fallback_model TEXT,
          fallback_temperature REAL,
          fallback_max_output_tokens INTEGER,
          fallback_thinking_json TEXT NOT NULL DEFAULT '{}',
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE model_pricing (
          provider_type TEXT NOT NULL,
          model_pattern TEXT NOT NULL,
          input_per_million_usd REAL NOT NULL,
          output_per_million_usd REAL NOT NULL,
          cached_input_per_million_usd REAL NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (provider_type, model_pattern)
        );

        CREATE TABLE books_index (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          db_path TEXT NOT NULL,
          genre_preset TEXT NOT NULL,
          target_total_words INTEGER NOT NULL,
          word_count INTEGER NOT NULL DEFAULT 0,
          last_opened_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE usage_logs (
          id TEXT PRIMARY KEY,
          book_id TEXT,
          chapter_id TEXT,
          pipeline_run_id TEXT,
          agent_role TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          prompt_tokens INTEGER NOT NULL,
          completion_tokens INTEGER NOT NULL,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          cached_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL,
          cost_usd REAL NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          success INTEGER NOT NULL DEFAULT 1,
          error_code TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX idx_usage_logs_created_at ON usage_logs(created_at DESC);
        CREATE INDEX idx_usage_logs_book_id ON usage_logs(book_id, created_at DESC);
        CREATE INDEX idx_books_index_last_opened ON books_index(last_opened_at DESC, updated_at DESC);
      `);

      const now = Date.now();
      const insertPricing = db.prepare<
        [string, string, number, number, number, number]
      >(
        `INSERT INTO model_pricing (
          provider_type, model_pattern, input_per_million_usd, output_per_million_usd,
          cached_input_per_million_usd, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      );

      for (const entry of DEFAULT_MODEL_PRICING) {
        insertPricing.run(
          entry.providerType,
          entry.modelPattern,
          entry.pricing.inputPerMillionUsd,
          entry.pricing.outputPerMillionUsd,
          entry.pricing.cachedInputPerMillionUsd ?? 0,
          now
        );
      }

      const insertSetting = db.prepare<[string, string, number]>(
        'INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)'
      );
      insertSetting.run(
        'global_banned_ai_phrases',
        JSON.stringify(DEFAULT_BANNED_AI_PHRASES),
        now
      );
      insertSetting.run('ui_theme', JSON.stringify('dark'), now);
    }
  },
  {
    version: 2,
    name: '002_add_prompt_templates',
    up(db) {
      db.exec(`
        CREATE TABLE prompt_templates (
          prompt_key TEXT PRIMARY KEY,
          preset_id TEXT NOT NULL DEFAULT 'baseline',
          system_template TEXT NOT NULL,
          user_template TEXT NOT NULL,
          version_no INTEGER NOT NULL DEFAULT 1,
          note TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE prompt_template_history (
          id TEXT PRIMARY KEY,
          prompt_key TEXT NOT NULL,
          preset_id TEXT NOT NULL,
          version_no INTEGER NOT NULL,
          system_template TEXT NOT NULL,
          user_template TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );

        CREATE INDEX idx_prompt_history_key_ver
          ON prompt_template_history(prompt_key, version_no DESC);
      `);
    }
  },
  {
    version: 3,
    name: '003_add_style_skill_packs',
    up(db) {
      db.exec(`
        CREATE TABLE style_skill_packs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          source_title TEXT NOT NULL DEFAULT '',
          genre_hint TEXT NOT NULL DEFAULT '',
          pack_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_style_skill_packs_updated
          ON style_skill_packs(updated_at DESC);
      `);
    }
  },
  {
    version: 4,
    name: '004_add_series_cache_batch',
    up(db) {
      db.exec(`
        CREATE TABLE series (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          shared_timeline_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE series_books (
          series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
          book_id TEXT NOT NULL,
          reading_order INTEGER NOT NULL DEFAULT 1,
          role_label TEXT NOT NULL DEFAULT '主线',
          added_at INTEGER NOT NULL,
          PRIMARY KEY (series_id, book_id)
        );

        CREATE TABLE gemini_context_caches (
          name TEXT PRIMARY KEY,
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          book_id TEXT NOT NULL,
          token_count INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE batch_jobs (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL,
          volume_id TEXT NOT NULL,
          provider_type TEXT NOT NULL DEFAULT 'openai',
          status TEXT NOT NULL DEFAULT 'exported',
          jsonl_path TEXT NOT NULL,
          chapter_count INTEGER NOT NULL DEFAULT 0,
          estimated_cost_usd REAL NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_series_books_book_id ON series_books(book_id);
        CREATE INDEX idx_gemini_caches_expires ON gemini_context_caches(expires_at);
        CREATE INDEX idx_batch_jobs_book ON batch_jobs(book_id, created_at DESC);
      `);
    }
  },
  {
    version: 5,
    name: '005_route_sampling_and_cache_options',
    up(db) {
      db.exec(`
        ALTER TABLE model_routing_presets ADD COLUMN primary_options_json TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE model_routing_presets ADD COLUMN fallback_options_json TEXT NOT NULL DEFAULT '{}';
      `);
    }
  }
];
