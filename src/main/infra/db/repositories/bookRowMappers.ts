import type {
  ApprovalStatus,
  BookRecord,
  ChapterRecord,
  ChapterStatus,
  ChapterVersionRecord,
  ChapterVersionSource,
  CharacterRecord,
  CharacterSnapshotRecord,
  GenrePresetId,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreCategory,
  LoreEntryRecord,
  MemoryChunkRecord,
  MemoryChunkSourceType,
  PovMode,
  ReplanProposalRecord,
  ReplanProposalStatus,
  RoleTier,
  VolumeRecord
} from '@shared/types/domain';


export interface BookRow {
  id: string;
  title: string;
  genre_preset: string;
  pov_mode: string;
  target_total_words: number;
  target_chapter_words: number;
  world_rules_json: string;
  master_outline_json: string;
  master_outline_status: string;
  style_profile_json: string;
  created_at: number;
  updated_at: number;
}

export interface VolumeRow {
  id: string;
  book_id: string;
  volume_index: number;
  title: string;
  arc_goal: string;
  outline_json: string;
  outline_status: string;
  summary_text: string;
  budget_limit_usd: number | null;
}

export interface ChapterRow {
  id: string;
  volume_id: string;
  chapter_index: number;
  title: string;
  outline_brief: string;
  chapter_hook: string;
  featured_characters_json: string;
  foreshadowing_actions_json: string;
  beats_json: string;
  active_version_id: string | null;
  status: string;
  summary_short: string;
  word_count: number;
  created_at: number;
  updated_at: number;
}

export interface ChapterVersionRow {
  id: string;
  chapter_id: string;
  version_no: number;
  source: string;
  content_md: string;
  context_manifest_json: string;
  critic_report_json: string | null;
  model_used: string;
  token_usage_json: string;
  created_at: number;
}

export interface CharacterRow {
  id: string;
  name: string;
  aliases_json: string;
  role_tier: string;
  core_card_v2_json: string;
  avatar_png: Buffer | null;
  arc_plan_json: string;
  is_active: number;
  is_draft: number;
  source_chapter_index: number | null;
  created_at: number;
  updated_at: number;
}

export interface CharacterSnapshotRow {
  id: string;
  character_id: string;
  effective_chapter_index: number;
  location: string;
  power_realm: string;
  physical_mental_status: string;
  inventory_json: string;
  relationships_json: string;
  known_secrets_json: string;
  permanent_traits_json?: string;
  asymmetric_beliefs_json?: string;
  is_alive: number;
  source_chapter_id: string | null;
  created_at: number;
}

export interface LoreRow {
  id: string;
  category: string;
  title: string;
  keys_json: string;
  secondary_keys_json: string;
  content: string;
  constant: number;
  selective: number;
  insertion_order: number;
  token_estimate: number;
  unlocked_chapter_index: number;
  enabled: number;
  owner_character_id: string | null;
  v2_meta_json: string;
}

export interface LoreCandidateRow {
  id: string;
  kind: string;
  target_lore_id: string | null;
  append_keys_json: string;
  similarity_score: number | null;
  similar_lore_id: string | null;
  similar_lore_title: string | null;
  similarity_model: string | null;
  category: string;
  title: string;
  keys_json: string;
  secondary_keys_json: string;
  content: string;
  source_chapter_id: string | null;
  source_chapter_index: number;
  status: string;
  resolved_lore_id: string | null;
  review_note: string;
  created_at: number;
  updated_at: number;
}

export interface ReplanProposalRow {
  id: string;
  volume_id: string;
  trigger_chapter_index: number;
  start_chapter_index: number;
  end_chapter_index: number;
  rationale: string;
  items_json: string;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface ForeshadowingRow {
  id: string;
  title: string;
  description: string;
  importance: string;
  planted_chapter_index: number;
  target_resolve_volume: number | null;
  resolved_chapter_index: number | null;
  status: string;
  related_character_ids_json: string;
  last_referenced_chapter: number;
}

export interface TimelineRow {
  id: string;
  chapter_index: number;
  story_time_label: string;
  location: string;
  event_summary: string;
  participants_json: string;
  story_day_offset?: number | null;
  time_slot?: string | null;
}

export interface ArcChunkSummaryRow {
  id: string;
  volume_id: string;
  start_chapter: number;
  end_chapter: number;
  summary_text: string;
  created_at: number;
}

export interface MemoryChunkRow {
  id: string;
  source_type: string;
  source_id: string;
  chapter_index: number;
  chunk_text: string;
  segmented_tokens: string;
  embedding_model: string | null;
  embedding_dim: number | null;
  embedding_blob: Buffer | null;
}

export interface PipelineRunRow {
  id: string;
  volume_id: string;
  start_chapter_index: number;
  end_chapter_index: number;
  current_chapter_index: number;
  current_stage: string;
  status: string;
  pause_reason: string | null;
  retry_count: number;
  spent_usd: number;
  created_at: number;
  updated_at: number;
}

export function mapBook(row: BookRow): BookRecord {
    return {
      id: row.id,
      title: row.title,
      genrePreset: row.genre_preset as GenrePresetId,
      povMode: row.pov_mode as PovMode,
      targetTotalWords: row.target_total_words,
      targetChapterWords: row.target_chapter_words,
      worldRulesJson: row.world_rules_json,
      masterOutlineJson: row.master_outline_json,
      masterOutlineStatus: row.master_outline_status as 'draft' | 'approved',
      styleProfileJson: row.style_profile_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
}

export function mapVolume(row: VolumeRow): VolumeRecord {
    return {
      id: row.id,
      bookId: row.book_id,
      volumeIndex: row.volume_index,
      title: row.title,
      arcGoal: row.arc_goal,
      outlineJson: row.outline_json,
      outlineStatus: row.outline_status as ApprovalStatus,
      summaryText: row.summary_text,
      budgetLimitUsd: row.budget_limit_usd
    };
}

export function mapChapter(row: ChapterRow): ChapterRecord {
    return {
      id: row.id,
      volumeId: row.volume_id,
      chapterIndex: row.chapter_index,
      title: row.title,
      outlineBrief: row.outline_brief,
      chapterHook: row.chapter_hook ?? '',
      featuredCharactersJson: row.featured_characters_json ?? '[]',
      foreshadowingActionsJson: row.foreshadowing_actions_json ?? '[]',
      beatsJson: row.beats_json,
      activeVersionId: row.active_version_id,
      status: row.status as ChapterStatus,
      summaryShort: row.summary_short,
      wordCount: row.word_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
}

export function mapChapterVersion(row: ChapterVersionRow): ChapterVersionRecord {
    return {
      id: row.id,
      chapterId: row.chapter_id,
      versionNo: row.version_no,
      source: row.source as ChapterVersionSource,
      contentMd: row.content_md,
      contextManifestJson: row.context_manifest_json,
      criticReportJson: row.critic_report_json,
      modelUsed: row.model_used,
      tokenUsageJson: row.token_usage_json,
      createdAt: row.created_at
    };
}

export function mapCharacter(row: CharacterRow): CharacterRecord {
    return {
      id: row.id,
      name: row.name,
      aliasesJson: row.aliases_json,
      roleTier: row.role_tier as RoleTier,
      coreCardV2Json: row.core_card_v2_json,
      avatarPng: row.avatar_png ? new Uint8Array(row.avatar_png) : null,
      arcPlanJson: row.arc_plan_json,
      isActive: row.is_active === 1,
      isDraft: row.is_draft === 1,
      sourceChapterIndex: row.source_chapter_index,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
}

export function mapSnapshot(row: CharacterSnapshotRow): CharacterSnapshotRecord {
    return {
      id: row.id,
      characterId: row.character_id,
      effectiveChapterIndex: row.effective_chapter_index,
      location: row.location,
      powerRealm: row.power_realm,
      physicalMentalStatus: row.physical_mental_status,
      inventoryJson: row.inventory_json,
      relationshipsJson: row.relationships_json,
      knownSecretsJson: row.known_secrets_json,
      permanentTraitsJson: row.permanent_traits_json ?? '[]',
      asymmetricBeliefsJson: row.asymmetric_beliefs_json ?? '[]',
      isAlive: row.is_alive === 1,
      sourceChapterId: row.source_chapter_id,
      createdAt: row.created_at
    };
}

export function mapLoreRow(row: LoreRow): LoreEntryRecord {
    return {
      id: row.id,
      category: row.category as LoreCategory,
      title: row.title,
      keysJson: row.keys_json,
      secondaryKeysJson: row.secondary_keys_json,
      content: row.content,
      constant: row.constant === 1,
      selective: row.selective === 1,
      insertionOrder: row.insertion_order,
      tokenEstimate: row.token_estimate,
      unlockedChapterIndex: row.unlocked_chapter_index,
      enabled: row.enabled === 1,
      ownerCharacterId: row.owner_character_id,
      v2MetaJson: row.v2_meta_json
    };
}

export function mapLoreCandidateRow(row: LoreCandidateRow): LoreCandidateRecord {
    return {
      id: row.id,
      kind: row.kind === 'update' ? 'update' : 'new',
      targetLoreId: row.target_lore_id,
      appendKeysJson: row.append_keys_json,
      similarityScore: row.similarity_score,
      similarLoreId: row.similar_lore_id,
      similarLoreTitle: row.similar_lore_title,
      similarityModel: row.similarity_model,
      category: row.category as LoreCategory,
      title: row.title,
      keysJson: row.keys_json,
      secondaryKeysJson: row.secondary_keys_json,
      content: row.content,
      sourceChapterId: row.source_chapter_id,
      sourceChapterIndex: row.source_chapter_index,
      status: row.status as LoreCandidateStatus,
      resolvedLoreId: row.resolved_lore_id,
      reviewNote: row.review_note,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
}

export function mapReplanProposalRow(row: ReplanProposalRow): ReplanProposalRecord {
    return {
      id: row.id,
      volumeId: row.volume_id,
      triggerChapterIndex: row.trigger_chapter_index,
      startChapterIndex: row.start_chapter_index,
      endChapterIndex: row.end_chapter_index,
      rationale: row.rationale,
      itemsJson: row.items_json,
      status: row.status as ReplanProposalStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
}

export function mapMemoryChunkRow(row: MemoryChunkRow): MemoryChunkRecord {
    return {
      id: row.id,
      sourceType: row.source_type as MemoryChunkSourceType,
      sourceId: row.source_id,
      chapterIndex: row.chapter_index,
      chunkText: row.chunk_text,
      segmentedTokens: row.segmented_tokens,
      embeddingModel: row.embedding_model,
      embeddingDim: row.embedding_dim,
      embeddingBlob: row.embedding_blob ? new Uint8Array(row.embedding_blob) : null
    };
}

