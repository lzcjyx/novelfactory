import type { SqliteMigration } from '../migrationRunner';

/**
 * Single-book database (`novel.sqlite`) schema matching SPEC 4.1.
 * Includes all core domain tables plus the FTS5 virtual table for memory_chunks.
 */
export const BOOK_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: '001_init_book_schema',
    up(db) {
      db.exec(`
        -- 1. Books metadata & global story settings
        CREATE TABLE books (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          genre_preset TEXT NOT NULL,
          pov_mode TEXT NOT NULL,
          target_total_words INTEGER NOT NULL,
          target_chapter_words INTEGER NOT NULL DEFAULT 5500,
          world_rules_json TEXT NOT NULL,
          master_outline_json TEXT NOT NULL,
          master_outline_status TEXT NOT NULL,
          style_profile_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- 2. Volumes / Arcs (Level 2)
        CREATE TABLE volumes (
          id TEXT PRIMARY KEY,
          book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
          volume_index INTEGER NOT NULL,
          title TEXT NOT NULL,
          arc_goal TEXT NOT NULL,
          outline_json TEXT NOT NULL,
          outline_status TEXT NOT NULL,
          summary_text TEXT NOT NULL DEFAULT '',
          budget_limit_usd REAL,
          UNIQUE(book_id, volume_index)
        );

        -- 3. Chapters (Level 3)
        CREATE TABLE chapters (
          id TEXT PRIMARY KEY,
          volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
          chapter_index INTEGER NOT NULL,
          title TEXT NOT NULL,
          outline_brief TEXT NOT NULL,
          beats_json TEXT NOT NULL DEFAULT '[]',
          active_version_id TEXT,
          status TEXT NOT NULL,
          summary_short TEXT NOT NULL DEFAULT '',
          word_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(chapter_index)
        );

        -- 4. Chapter version history
        CREATE TABLE chapter_versions (
          id TEXT PRIMARY KEY,
          chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
          version_no INTEGER NOT NULL,
          source TEXT NOT NULL,
          content_md TEXT NOT NULL,
          context_manifest_json TEXT NOT NULL,
          critic_report_json TEXT,
          model_used TEXT NOT NULL,
          token_usage_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE(chapter_id, version_no)
        );

        -- 5. Dual-layer character cards: static core (V2 compatible)
        CREATE TABLE characters (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          role_tier TEXT NOT NULL,
          core_card_v2_json TEXT NOT NULL,
          avatar_png BLOB,
          arc_plan_json TEXT NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        -- 6. Dual-layer character cards: chapter-versioned dynamic snapshots
        CREATE TABLE character_snapshots (
          id TEXT PRIMARY KEY,
          character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
          effective_chapter_index INTEGER NOT NULL,
          location TEXT NOT NULL DEFAULT '',
          power_realm TEXT NOT NULL DEFAULT '',
          physical_mental_status TEXT NOT NULL DEFAULT '',
          inventory_json TEXT NOT NULL DEFAULT '[]',
          relationships_json TEXT NOT NULL DEFAULT '[]',
          known_secrets_json TEXT NOT NULL DEFAULT '[]',
          is_alive INTEGER NOT NULL DEFAULT 1,
          source_chapter_id TEXT REFERENCES chapters(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          UNIQUE(character_id, effective_chapter_index)
        );

        -- 7. Lorebook / Codex entries
        CREATE TABLE lore_entries (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          keys_json TEXT NOT NULL,
          secondary_keys_json TEXT NOT NULL DEFAULT '[]',
          content TEXT NOT NULL,
          constant INTEGER NOT NULL DEFAULT 0,
          selective INTEGER NOT NULL DEFAULT 1,
          insertion_order INTEGER NOT NULL DEFAULT 100,
          token_estimate INTEGER NOT NULL DEFAULT 0,
          unlocked_chapter_index INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1
        );

        -- 8. Foreshadowing & Timeline ledgers
        CREATE TABLE foreshadowing_ledger (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          importance TEXT NOT NULL,
          planted_chapter_index INTEGER NOT NULL,
          target_resolve_volume INTEGER,
          resolved_chapter_index INTEGER,
          status TEXT NOT NULL,
          related_character_ids_json TEXT NOT NULL DEFAULT '[]',
          last_referenced_chapter INTEGER NOT NULL
        );

        CREATE TABLE timeline_events (
          id TEXT PRIMARY KEY,
          chapter_index INTEGER NOT NULL,
          story_time_label TEXT NOT NULL,
          location TEXT NOT NULL,
          event_summary TEXT NOT NULL,
          participants_json TEXT NOT NULL DEFAULT '[]'
        );

        -- 9. Hierarchical 10-chapter rolling arc summaries
        CREATE TABLE arc_chunk_summaries (
          id TEXT PRIMARY KEY,
          volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
          start_chapter INTEGER NOT NULL,
          end_chapter INTEGER NOT NULL,
          summary_text TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        -- 10. Hybrid retrieval chunks & FTS5 virtual table
        CREATE TABLE memory_chunks (
          id TEXT PRIMARY KEY,
          source_type TEXT NOT NULL,
          source_id TEXT NOT NULL,
          chapter_index INTEGER NOT NULL DEFAULT 0,
          chunk_text TEXT NOT NULL,
          segmented_tokens TEXT NOT NULL,
          embedding_model TEXT,
          embedding_dim INTEGER,
          embedding_blob BLOB
        );

        CREATE VIRTUAL TABLE memory_chunks_fts USING fts5(
          chunk_id UNINDEXED,
          segmented_tokens,
          tokenize='unicode61'
        );

        -- 11. Batch pipeline execution & stage checkpoint table
        CREATE TABLE pipeline_runs (
          id TEXT PRIMARY KEY,
          volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
          start_chapter_index INTEGER NOT NULL,
          end_chapter_index INTEGER NOT NULL,
          current_chapter_index INTEGER NOT NULL,
          current_stage TEXT NOT NULL,
          status TEXT NOT NULL,
          pause_reason TEXT,
          retry_count INTEGER NOT NULL DEFAULT 0,
          spent_usd REAL NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_chapters_volume_order ON chapters(volume_id, chapter_index);
        CREATE INDEX idx_chapter_versions_chapter ON chapter_versions(chapter_id, version_no DESC);
        CREATE INDEX idx_snapshots_lookup ON character_snapshots(character_id, effective_chapter_index DESC);
        CREATE INDEX idx_lore_enabled_order ON lore_entries(enabled, insertion_order ASC);
        CREATE INDEX idx_foreshadowing_status ON foreshadowing_ledger(status, planted_chapter_index);
        CREATE INDEX idx_timeline_chapter ON timeline_events(chapter_index);
        CREATE INDEX idx_arc_chunks_volume ON arc_chunk_summaries(volume_id, start_chapter);
        CREATE INDEX idx_memory_chunks_chapter ON memory_chunks(chapter_index);
        CREATE INDEX idx_memory_chunks_source ON memory_chunks(source_type, source_id);
        CREATE INDEX idx_pipeline_runs_volume_status ON pipeline_runs(volume_id, status);
      `);
    }
  },
  {
    version: 2,
    name: '002_add_lore_character_ownership',
    up(db) {
      db.exec(`
        ALTER TABLE lore_entries ADD COLUMN owner_character_id TEXT REFERENCES characters(id) ON DELETE CASCADE;
        ALTER TABLE lore_entries ADD COLUMN v2_meta_json TEXT NOT NULL DEFAULT '{}';
        CREATE INDEX idx_lore_owner_character ON lore_entries(owner_character_id);
      `);
    }
  },
  {
    version: 3,
    name: '003_add_draft_characters_lore_candidates_and_replans',
    up(db) {
      db.exec(`
        ALTER TABLE characters ADD COLUMN is_draft INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE characters ADD COLUMN source_chapter_index INTEGER;

        CREATE TABLE lore_candidates (
          id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          keys_json TEXT NOT NULL DEFAULT '[]',
          secondary_keys_json TEXT NOT NULL DEFAULT '[]',
          content TEXT NOT NULL,
          source_chapter_id TEXT REFERENCES chapters(id) ON DELETE SET NULL,
          source_chapter_index INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending',
          resolved_lore_id TEXT REFERENCES lore_entries(id) ON DELETE SET NULL,
          review_note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_lore_candidates_status ON lore_candidates(status, source_chapter_index DESC);
        CREATE INDEX idx_lore_candidates_chapter ON lore_candidates(source_chapter_index);

        CREATE TABLE outline_replan_proposals (
          id TEXT PRIMARY KEY,
          volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
          trigger_chapter_index INTEGER NOT NULL,
          start_chapter_index INTEGER NOT NULL,
          end_chapter_index INTEGER NOT NULL,
          rationale TEXT NOT NULL DEFAULT '',
          items_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_replan_proposals_volume_status ON outline_replan_proposals(volume_id, status, created_at DESC);
      `);
    }
  },
  {
    version: 4,
    name: '004_add_lore_candidate_kind_and_similarity',
    up(db) {
      db.exec(`
        ALTER TABLE lore_candidates ADD COLUMN kind TEXT NOT NULL DEFAULT 'new';
        ALTER TABLE lore_candidates ADD COLUMN target_lore_id TEXT REFERENCES lore_entries(id) ON DELETE SET NULL;
        ALTER TABLE lore_candidates ADD COLUMN append_keys_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE lore_candidates ADD COLUMN similarity_score REAL;
        ALTER TABLE lore_candidates ADD COLUMN similar_lore_id TEXT REFERENCES lore_entries(id) ON DELETE SET NULL;
        ALTER TABLE lore_candidates ADD COLUMN similar_lore_title TEXT;
        ALTER TABLE lore_candidates ADD COLUMN similarity_model TEXT;

        CREATE INDEX idx_lore_candidates_kind_status ON lore_candidates(kind, status);
      `);
    }
  },
  {
    version: 5,
    name: '005_add_style_samples',
    up(db) {
      db.exec(`
        CREATE TABLE style_samples (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          scene_tag TEXT NOT NULL DEFAULT 'general',
          content TEXT NOT NULL,
          source_chapter_index INTEGER,
          pinned INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_style_samples_enabled_tag ON style_samples(enabled, scene_tag);
      `);
    }
  },
  {
    version: 6,
    name: '006_add_chapter_arc_metadata_columns',
    up(db) {
      db.exec(`
        ALTER TABLE chapters ADD COLUMN chapter_hook TEXT NOT NULL DEFAULT '';
        ALTER TABLE chapters ADD COLUMN featured_characters_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE chapters ADD COLUMN foreshadowing_actions_json TEXT NOT NULL DEFAULT '[]';
      `);
    }
  },
  {
    version: 7,
    name: '007_add_book_prompt_overrides',
    up(db) {
      db.exec(`
        CREATE TABLE book_prompt_overrides (
          prompt_key TEXT PRIMARY KEY,
          preset_id TEXT NOT NULL DEFAULT 'baseline',
          system_template TEXT NOT NULL,
          user_template TEXT NOT NULL,
          version_no INTEGER NOT NULL DEFAULT 1,
          note TEXT NOT NULL DEFAULT '',
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE book_prompt_history (
          id TEXT PRIMARY KEY,
          prompt_key TEXT NOT NULL,
          preset_id TEXT NOT NULL,
          version_no INTEGER NOT NULL,
          system_template TEXT NOT NULL,
          user_template TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );

        CREATE INDEX idx_book_prompt_history_key_ver
          ON book_prompt_history(prompt_key, version_no DESC);
      `);
    }
  },
  {
    version: 8,
    name: '008_add_structured_state_machine',
    up(db) {
      db.exec(`
        ALTER TABLE character_snapshots ADD COLUMN permanent_traits_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE character_snapshots ADD COLUMN asymmetric_beliefs_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE timeline_events ADD COLUMN story_day_offset INTEGER;
        ALTER TABLE timeline_events ADD COLUMN time_slot TEXT;

        CREATE TABLE unique_items (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          is_unique INTEGER NOT NULL DEFAULT 1,
          current_holder_id TEXT REFERENCES characters(id) ON DELETE SET NULL,
          holder_history_json TEXT NOT NULL DEFAULT '[]',
          location TEXT NOT NULL DEFAULT '',
          last_chapter_index INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX idx_unique_items_holder ON unique_items(current_holder_id);
      `);
    }
  },
  {
    version: 9,
    name: '009_add_lore_activation_state',
    up(db) {
      db.exec(`
        CREATE TABLE lore_activation_state (
          lore_id TEXT PRIMARY KEY REFERENCES lore_entries(id) ON DELETE CASCADE,
          last_activated_chapter INTEGER NOT NULL,
          sticky_until_chapter INTEGER,
          cooldown_until_chapter INTEGER
        );
      `);
    }
  }
];
