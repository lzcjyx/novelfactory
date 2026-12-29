import { z } from 'zod';
import {
  AgentRouteConfigSchema,
  ModelBindingSchema,
  ModelPricingSchema,
  ProviderConfigInputSchema,
  ProviderTypeSchema,
  TokenUsageSchema
} from './ai';

export const GenrePresetIdSchema = z.enum([
  'cn_xuanhuan',
  'cn_urban',
  'scifi',
  'mystery',
  'cn_romance'
]);

export const PovModeSchema = z.enum([
  'third_limited',
  'first_person',
  'third_omniscient'
]);

export const RoleTierSchema = z.enum([
  'protagonist',
  'major',
  'supporting',
  'antagonist'
]);

export const LoreCategorySchema = z.enum([
  'faction',
  'location',
  'magic_tech',
  'item',
  'history',
  'rule'
]);

export const LoreCandidateStatusSchema = z.enum([
  'pending',
  'approved',
  'rejected'
]);

export const LoreCandidateKindSchema = z.enum(['new', 'update']);

export const ReplanProposalStatusSchema = z.enum([
  'pending',
  'partial',
  'applied',
  'rejected'
]);

export const ReplanItemDecisionSchema = z.enum([
  'pending',
  'applied',
  'rejected'
]);

export const ForeshadowingImportanceSchema = z.enum([
  'main_arc',
  'sub_plot',
  'flavor'
]);

export const ForeshadowingStatusSchema = z.enum([
  'open',
  'hinted',
  'resolved',
  'abandoned'
]);

export const PipelineStageSchema = z.enum([
  'beat',
  'assemble',
  'write',
  'critic',
  'extract'
]);

export const PipelineRunStatusSchema = z.enum([
  'running',
  'paused_critic',
  'paused_budget',
  'paused_user',
  'failed',
  'completed'
]);

// =============================================================================
// Prompt 1: World Rules & Master Outline Blueprint
// =============================================================================

export const PowerOrTechTierSchema = z.object({
  tier_order: z.number().int().min(1),
  name: z.string().min(1),
  capability_boundary: z.string().min(1),
  scarce_resource: z.string().default('')
});

export const FactionDraftSchema = z.object({
  name: z.string().min(1),
  alignment: z.string().default('中立'),
  core_interest: z.string().min(1),
  keys: z.array(z.string().min(1)).default([])
});

export const WorldRulesSchema = z.object({
  era_and_geography: z.string().min(1),
  power_or_tech_system: z.array(PowerOrTechTierSchema).default([]),
  factions: z.array(FactionDraftSchema).default([]),
  hard_taboos: z.array(z.string().min(1)).default([])
});

export const CoreCharacterDraftSchema = z.object({
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)).default([]),
  role_tier: RoleTierSchema,
  personality: z.string().min(1),
  speech_style: z.string().default(''),
  initial_location: z.string().default(''),
  initial_power_realm: z.string().default(''),
  core_motivation: z.string().default(''),
  secret: z.string().default(''),
  arc_goal: z.string().default('')
});

export const MasterOutlineVolumeSchema = z.object({
  volume_index: z.number().int().min(1),
  title: z.string().min(1),
  estimated_chapters: z.number().int().min(1).default(30),
  arc_goal: z.string().min(1),
  protagonist_growth: z.string().default(''),
  key_foreshadowing_to_plant: z.array(z.string().min(1)).default([]),
  transition_hook: z.string().default('')
});

export const MasterOutlineSchema = z.object({
  logline: z.string().min(1),
  central_conflict: z.string().min(1),
  volumes: z.array(MasterOutlineVolumeSchema).min(1)
});

export const ArchitectBlueprintSchema = z.object({
  world_rules: WorldRulesSchema,
  core_characters: z.array(CoreCharacterDraftSchema).min(1),
  master_outline: MasterOutlineSchema
});

export type WorldRules = z.infer<typeof WorldRulesSchema>;
export type CoreCharacterDraft = z.infer<typeof CoreCharacterDraftSchema>;
export type MasterOutlineVolume = z.infer<typeof MasterOutlineVolumeSchema>;
export type MasterOutline = z.infer<typeof MasterOutlineSchema>;
export type ArchitectBlueprint = z.infer<typeof ArchitectBlueprintSchema>;

// =============================================================================
// Prompt 2: Volume & Chapter Arcs
// =============================================================================

export const ChapterForeshadowingActionSchema = z.object({
  action: z.enum(['plant', 'hint', 'resolve']),
  title: z.string().min(1),
  note: z.string().default('')
});

export const ChapterArcPlanItemSchema = z.object({
  chapter_index: z.number().int().min(1),
  title: z.string().min(1),
  outline_brief: z.string().min(1),
  featured_character_names: z.array(z.string().min(1)).default([]),
  chapter_hook: z.string().default(''),
  foreshadowing_actions: z.array(ChapterForeshadowingActionSchema).default([])
});

export const VolumeChapterArcsSchema = z.object({
  chapters: z.array(ChapterArcPlanItemSchema).min(1)
});

export type ChapterArcPlanItem = z.infer<typeof ChapterArcPlanItemSchema>;
export type VolumeChapterArcs = z.infer<typeof VolumeChapterArcsSchema>;

// =============================================================================
// Prompt 3: Beat Planner
// =============================================================================

export const SceneBeatSchema = z.object({
  beat_index: z.number().int().min(1),
  scene_location: z.string().min(1),
  pov_character: z.string().default(''),
  characters_present: z.array(z.string().min(1)).default([]),
  goal_and_conflict: z.string().min(1),
  information_delta: z.string().default(''),
  forbidden_spoilers: z.array(z.string().min(1)).default([]),
  target_words: z.number().int().min(50).default(700)
});

export const BeatPlanResultSchema = z.object({
  continuity_warning: z.string().nullable().default(null),
  beats: z.array(SceneBeatSchema).min(1).max(8)
});

export type SceneBeat = z.infer<typeof SceneBeatSchema>;
export type BeatPlanResult = z.infer<typeof BeatPlanResultSchema>;

// =============================================================================
// Prompt 5: Consistency & Style Critic
// =============================================================================

export const CriticIssueSeveritySchema = z.enum(['critical', 'major', 'minor']);

export const CriticIssueCategorySchema = z.enum([
  'lore_conflict',
  'ooc',
  'info_leak',
  'power_creep',
  'transition_jump',
  'pov_drift',
  'ai_slop'
]);

export const CriticIssueSchema = z.object({
  severity: CriticIssueSeveritySchema,
  category: CriticIssueCategorySchema,
  quote: z.string().default(''),
  explanation: z.string().min(1),
  fix_instruction: z.string().min(1)
});

export const CriticDimensionScoresSchema = z.object({
  world_consistency: z.number().min(0).max(30),
  character_ooc_and_info_gap: z.number().min(0).max(25),
  pacing_and_transition: z.number().min(0).max(25),
  prose_style_and_pov: z.number().min(0).max(20)
});

export const CriticReportSchema = z.object({
  total_score: z.number().min(0).max(100),
  passed: z.boolean(),
  dimension_scores: CriticDimensionScoresSchema,
  issues: z.array(CriticIssueSchema).default([]),
  overall_repair_prompt: z.string().nullable().default(null)
});

export type CriticIssue = z.infer<typeof CriticIssueSchema>;
export type CriticDimensionScores = z.infer<typeof CriticDimensionScoresSchema>;
export type CriticReport = z.infer<typeof CriticReportSchema>;

const CRITIC_DIMENSION_KEY_SET = new Set([
  'world_consistency',
  'character_ooc_and_info_gap',
  'pacing_and_transition',
  'prose_style_and_pov'
]);

/**
 * Maps known `dimension_scores` keys emitted accidentally inside `issues[].category`
 * onto valid `CriticIssueCategorySchema` enum values. Unknown strings are left intact
 * so Zod validation still rejects genuinely invalid categories.
 */
export function normalizeCriticReportPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.issues)) {
    return raw;
  }

  let changed = false;
  const normalizedIssues = obj.issues.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }
    const issue = entry as Record<string, unknown>;
    if (typeof issue.category !== 'string') {
      return entry;
    }
    const key = issue.category.trim().toLowerCase();
    if (!CRITIC_DIMENSION_KEY_SET.has(key)) {
      return entry;
    }
    const contextText = `${typeof issue.explanation === 'string' ? issue.explanation : ''} ${
      typeof issue.fix_instruction === 'string' ? issue.fix_instruction : ''
    }`.toLowerCase();

    let mapped: z.infer<typeof CriticIssueCategorySchema>;
    if (key === 'world_consistency') {
      mapped = /境界|战力|越级|越界|power/.test(contextText)
        ? 'power_creep'
        : 'lore_conflict';
    } else if (key === 'character_ooc_and_info_gap') {
      mapped = /信息差|秘密|剧透|未获知|不知情|提前知|info/.test(contextText)
        ? 'info_leak'
        : 'ooc';
    } else if (key === 'pacing_and_transition') {
      mapped = 'transition_jump';
    } else {
      mapped = /视角|人称|全知|上帝视角|pov/.test(contextText)
        ? 'pov_drift'
        : 'ai_slop';
    }

    changed = true;
    return { ...issue, category: mapped };
  });

  return changed ? { ...obj, issues: normalizedIssues } : raw;
}

// =============================================================================
// Prompt 6: Post-Chapter State Extractor
// =============================================================================

export const RelationshipChangeOutputSchema = z.object({
  target_character_id: z.string().min(1),
  attitude_delta: z.number().min(-100).max(100),
  new_label: z.string().default(''),
  reason: z.string().default('')
});

export const AsymmetricBeliefOutputSchema = z.object({
  topic: z.string().min(1),
  belief_state: z.enum(['knows', 'unaware', 'false_belief']),
  note: z.string().default('')
});

export const UniqueItemTransferOutputSchema = z.object({
  item_name: z.string().min(1),
  action: z.enum(['acquire', 'lose', 'transfer']),
  description: z.string().default('')
});

export const CharacterDeltaOutputSchema = z.object({
  character_id: z.string().min(1),
  location: z.string().nullable().optional().default(null),
  power_realm: z.string().nullable().optional().default(null),
  physical_mental_status: z.string().nullable().optional().default(null),
  is_alive: z.boolean().nullable().optional().default(null),
  inventory_add: z.array(z.string().min(1)).default([]),
  inventory_remove: z.array(z.string().min(1)).default([]),
  relationship_changes: z.array(RelationshipChangeOutputSchema).default([]),
  newly_learned_secrets: z.array(z.string().min(1)).default([]),
  permanent_traits_add: z.array(z.string().min(1)).default([]),
  asymmetric_beliefs: z.array(AsymmetricBeliefOutputSchema).default([]),
  unique_item_transfers: z.array(UniqueItemTransferOutputSchema).default([])
});

export const ForeshadowingUpdateOutputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('plant'),
    title: z.string().min(1),
    description: z.string().min(1),
    importance: ForeshadowingImportanceSchema.default('sub_plot'),
    target_resolve_volume: z.number().int().min(1).nullable().optional().default(null),
    related_character_ids: z.array(z.string().min(1)).default([])
  }),
  z.object({
    action: z.literal('hint'),
    foreshadowing_id: z.string().min(1),
    note: z.string().default('')
  }),
  z.object({
    action: z.literal('resolve'),
    foreshadowing_id: z.string().min(1),
    note: z.string().default('')
  })
]);

export const TimelineEventOutputSchema = z.object({
  story_time_label: z.string().default('承接前章'),
  location: z.string().default(''),
  event_summary: z.string().min(1),
  participant_character_ids: z.array(z.string().min(1)).default([]),
  story_day_offset: z.number().int().nullable().optional().default(null),
  time_slot: z.string().nullable().optional().default(null)
});

export const NewLoreCandidateSchema = z.object({
  category: z.enum(['location', 'item', 'faction', 'rule', 'magic_tech', 'history']),
  title: z.string().min(1),
  keys: z.array(z.string().min(1)).default([]),
  content: z.string().min(1)
});

export const UpdateLoreCandidateSchema = z.object({
  target_lore_id: z.string().trim().min(1),
  title_hint: z.string().default(''),
  new_keys: z.array(z.string().min(1)).default([]),
  additional_content: z.string().trim().min(1),
  reason: z.string().default('')
});

export const NewCharacterDraftOutputSchema = z.object({
  temp_id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  aliases: z.array(z.string().min(1)).default([]),
  role_tier: RoleTierSchema.default('supporting'),
  description: z.string().trim().min(1),
  personality: z.string().default(''),
  speech_style: z.string().default(''),
  initial_location: z.string().default(''),
  initial_power_realm: z.string().default(''),
  physical_mental_status: z.string().default(''),
  inventory: z.array(z.string().min(1)).default([]),
  known_secrets: z.array(z.string().min(1)).default([]),
  is_alive: z.boolean().default(true),
  relationships: z.array(RelationshipChangeOutputSchema).default([])
});

export const StateExtractionSchema = z.object({
  chapter_summary_short: z.string().min(1),
  timeline_event: TimelineEventOutputSchema,
  new_characters: z.array(NewCharacterDraftOutputSchema).default([]),
  character_deltas: z.array(CharacterDeltaOutputSchema).default([]),
  foreshadowing_updates: z.array(ForeshadowingUpdateOutputSchema).default([]),
  new_lore_candidates: z.array(NewLoreCandidateSchema).default([]),
  update_lore_candidates: z.array(UpdateLoreCandidateSchema).default([])
});

export type CharacterDeltaOutput = z.infer<typeof CharacterDeltaOutputSchema>;
export type NewCharacterDraftOutput = z.infer<typeof NewCharacterDraftOutputSchema>;
export type ForeshadowingUpdateOutput = z.infer<typeof ForeshadowingUpdateOutputSchema>;
export type NewLoreCandidate = z.infer<typeof NewLoreCandidateSchema>;
export type UpdateLoreCandidate = z.infer<typeof UpdateLoreCandidateSchema>;
export type StateExtraction = z.infer<typeof StateExtractionSchema>;

// =============================================================================
// Prompt 8: Rolling Outline Replanner
// =============================================================================

export const ReplanOperationTypeSchema = z.enum(['update', 'insert_after', 'split', 'merge']);

export const ReplanChapterRevisionSchema = z.object({
  chapter_index: z.number().int().min(1),
  operation: ReplanOperationTypeSchema.default('update'),
  title: z.string().trim().min(1),
  outline_brief: z.string().trim().min(1),
  change_reason: z.string().trim().min(1),
  featured_character_names: z.array(z.string().min(1)).default([]),
  chapter_hook: z.string().default(''),
  foreshadowing_actions: z.array(ChapterForeshadowingActionSchema).default([]),
  secondary_title: z.string().trim().optional(),
  secondary_outline_brief: z.string().trim().optional(),
  secondary_chapter_hook: z.string().optional(),
  secondary_featured_character_names: z.array(z.string().min(1)).optional(),
  secondary_foreshadowing_actions: z.array(ChapterForeshadowingActionSchema).optional()
});

export const RollingReplanResultSchema = z.object({
  rationale: z.string().trim().min(1),
  revisions: z.array(ReplanChapterRevisionSchema).default([])
});

export type ReplanChapterRevision = z.infer<typeof ReplanChapterRevisionSchema>;
export type RollingReplanResult = z.infer<typeof RollingReplanResultSchema>;

// =============================================================================
// Streaming EventBus Payloads (Main -> Renderer)
// =============================================================================

export const PipelineStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('run_status'),
    runId: z.string(),
    bookId: z.string(),
    volumeId: z.string(),
    status: PipelineRunStatusSchema,
    currentChapterIndex: z.number().int().min(1),
    currentStage: PipelineStageSchema,
    spentUsd: z.number().nonnegative(),
    pauseReason: z.string().nullable(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('stage_change'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    stage: PipelineStageSchema,
    attempt: z.number().int().min(1),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('writer_reasoning'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    delta: z.string(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('writer_text'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    delta: z.string(),
    beatIndex: z.number().int().min(1).optional(),
    totalBeats: z.number().int().min(1).optional(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('writer_beat_reset'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    beatIndex: z.number().int().min(1),
    totalBeats: z.number().int().min(1).optional(),
    attempt: z.number().int().min(1),
    maxAttempts: z.number().int().min(1),
    reason: z.string(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('writer_style_warning'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    message: z.string(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('critic_result'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    attempt: z.number().int().min(1),
    passed: z.boolean(),
    totalScore: z.number().min(0).max(100),
    criticalCount: z.number().int().nonnegative(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('chapter_committed'),
    runId: z.string(),
    bookId: z.string(),
    chapterId: z.string(),
    chapterIndex: z.number().int().min(1),
    versionId: z.string(),
    wordCount: z.number().int().nonnegative(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('summary_generated'),
    runId: z.string(),
    bookId: z.string(),
    volumeId: z.string(),
    kind: z.enum(['arc_chunk', 'volume']),
    startChapter: z.number().int().min(1),
    endChapter: z.number().int().min(1),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('budget_update'),
    runId: z.string(),
    bookId: z.string(),
    volumeId: z.string(),
    spentUsd: z.number().nonnegative(),
    volumeSpentUsd: z.number().nonnegative(),
    budgetLimitUsd: z.number().nonnegative().nullable(),
    timestamp: z.number().int()
  }),
  z.object({
    type: z.literal('error'),
    runId: z.string(),
    bookId: z.string(),
    chapterIndex: z.number().int().min(1).optional(),
    stage: PipelineStageSchema.optional(),
    code: z.string(),
    message: z.string(),
    timestamp: z.number().int()
  })
]);

export type PipelineStreamEvent = z.infer<typeof PipelineStreamEventSchema>;

// =============================================================================
// IPC Request Validation Schemas
// =============================================================================

export const StyleProfileInputSchema = z.object({
  toneDescription: z.string().optional(),
  fewShotSamples: z.array(z.string()).max(3).optional(),
  bannedPhrases: z.array(z.string()).optional()
});

export const SetDefaultBooksDirInputSchema = z.object({
  dirPath: z.string().trim().min(1).max(1024)
});

export const SelectFolderInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const SelectBookFileInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const OpenExistingBookInputSchema = z.object({
  path: z.string().trim().min(1).max(1024)
});

export const RevealPathInputSchema = z.object({
  path: z.string().trim().min(1).max(1024)
});

export const WindowSetThemeInputSchema = z.object({
  theme: z.enum(['dark', 'light'])
});

export const CreateBookInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  parentDir: z.string().trim().min(1).max(1024).optional(),
  genrePreset: GenrePresetIdSchema.default('cn_xuanhuan'),
  povMode: PovModeSchema.default('third_limited'),
  targetTotalWords: z.number().int().min(1000).max(50_000_000).default(500_000),
  targetChapterWords: z.number().int().min(300).max(20_000).default(5500),
  styleProfile: StyleProfileInputSchema.optional()
});

export const OpenBookInputSchema = z.object({
  bookId: z.string().min(1)
});

export const UpdateBookInputSchema = z.object({
  bookId: z.string().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  genrePreset: GenrePresetIdSchema.optional(),
  povMode: PovModeSchema.optional(),
  targetTotalWords: z.number().int().min(1000).max(50_000_000).optional(),
  targetChapterWords: z.number().int().min(300).max(20_000).optional(),
  styleProfile: StyleProfileInputSchema.optional()
});

export const GenerateBlueprintInputSchema = z.object({
  bookId: z.string().min(1),
  userPremise: z.string().trim().min(5),
  estimatedVolumes: z.number().int().min(1).max(50).optional()
});

export const UpdateMasterOutlineInputSchema = z.object({
  bookId: z.string().min(1),
  worldRulesJson: z.string().optional(),
  masterOutlineJson: z.string().optional(),
  keepApproved: z.boolean().optional()
});

export const ApproveMasterOutlineInputSchema = z.object({
  bookId: z.string().min(1)
});

export const VolumePacingStyleSchema = z.enum(['balanced', 'accelerate', 'breathe']);

export const GenerateVolumeChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  chapterCount: z.number().int().min(1).max(100),
  startChapterIndex: z.number().int().min(1).optional(),
  transitionHook: z.string().optional(),
  pacingStyle: VolumePacingStyleSchema.optional(),
  batchFocus: z.string().trim().max(500).optional(),
  previewOnly: z.boolean().optional()
});

export const CommitVolumeChapterItemSchema = z.object({
  chapterIndex: z.number().int().min(1),
  title: z.string().trim().min(1).max(200),
  outlineBrief: z.string().trim().min(1).max(4000),
  chapterHook: z.string().max(1000).default(''),
  featuredCharacterNames: z.array(z.string().min(1)).default([]),
  foreshadowingActions: z.array(ChapterForeshadowingActionSchema).default([])
});

export const CommitVolumeChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  chapters: z.array(CommitVolumeChapterItemSchema).min(1).max(100),
  keepApproved: z.boolean().optional()
});

export const UpdateVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  title: z.string().trim().min(1).optional(),
  arcGoal: z.string().optional(),
  outlineJson: z.string().optional(),
  outlineStatus: z.enum(['draft', 'approved', 'completed']).optional(),
  budgetLimitUsd: z.number().nonnegative().nullable().optional()
});

export const ApproveVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1)
});

export const UpdateChapterOutlineInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  title: z.string().trim().min(1).optional(),
  outlineBrief: z.string().optional(),
  chapterHook: z.string().max(1000).optional(),
  featuredCharactersJson: z.string().max(10_000).optional(),
  foreshadowingActionsJson: z.string().max(20_000).optional(),
  beatsJson: z.string().optional()
});

export const ListChaptersByVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1)
});

export const ChapterIdInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1)
});

export const SaveHumanEditInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  contentMd: z.string(),
  source: z.enum(['human_edit', 'partial_regen']).optional(),
  modelUsed: z.string().trim().min(1).max(200).optional(),
  tokenUsage: TokenUsageSchema.optional()
});

export const CreateVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeIndex: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(120),
  arcGoal: z.string().default(''),
  transitionHook: z.string().optional(),
  budgetLimitUsd: z.number().nonnegative().nullable().optional()
});

export const CreateChapterInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  chapterIndex: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(160),
  outlineBrief: z.string().default('')
});

export const PartialRewriteModeSchema = z.enum([
  'polish',
  'expand',
  'tighten',
  'vivid',
  'rewrite'
]);

export const PartialRewriteInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  fullContentMd: z.string(),
  selectedText: z.string().min(1),
  selectionStart: z.number().int().min(0),
  selectionEnd: z.number().int().min(1),
  mode: PartialRewriteModeSchema.default('rewrite'),
  instruction: z.string().default('')
});

export const ReextractChapterStateInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1)
});

export const ExportPlatformPresetSchema = z.enum([
  'standard',
  'qidian',
  'fanqie',
  'jinjiang'
]);

export const ExportManuscriptInputSchema = z
  .object({
    bookId: z.string().min(1),
    format: z.enum(['md', 'txt', 'epub', 'docx', 'pdf', 'opml', 'bible_md']),
    volumeId: z.string().min(1).optional(),
    includeUnwrittenOutline: z.boolean().optional(),
    splitByVolume: z.boolean().optional(),
    splitByChapter: z.boolean().optional(),
    indentParagraphs: z.boolean().optional(),
    platformPreset: ExportPlatformPresetSchema.optional(),
    authorName: z.string().trim().max(80).optional(),
    coverImageBase64: z.string().max(14_000_000).optional(),
    coverImageMimeType: z.enum(['image/png', 'image/jpeg']).optional()
  })
  .superRefine((data, ctx) => {
    if (data.splitByVolume && data.splitByChapter) {
      ctx.addIssue({
        code: 'custom',
        message: '按卷拆包与按章拆包不能同时启用。'
      });
    }
    if (data.splitByChapter && data.format !== 'txt') {
      ctx.addIssue({
        code: 'custom',
        message: '按章拆分压缩包仅支持纯文本 TXT 格式。'
      });
    }
    if (data.format === 'bible_md' && (data.splitByVolume || data.splitByChapter)) {
      ctx.addIssue({
        code: 'custom',
        message: '全书设定圣经仅支持导出单个 Markdown 文件。'
      });
    }
  });

export const BookBackupListInputSchema = z.object({
  bookId: z.string().min(1)
});

export const BookCreateBackupInputSchema = z.object({
  bookId: z.string().min(1),
  reason: z.literal('manual').optional()
});

export const BookRestoreBackupInputSchema = z.object({
  bookId: z.string().min(1),
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(
      /^novel-\d{8}-\d{6}-\d{3}-(manual|pre_batch|quit|pre_restore)-[0-9a-f]{6}\.sqlite$/,
      '备份文件名格式非法'
    )
});

export const SearchAcrossChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  query: z.string().min(1).max(200),
  matchCase: z.boolean().optional(),
  includeTitles: z.boolean().optional(),
  includeOutlines: z.boolean().optional()
});

export const ReplaceAcrossChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  query: z.string().min(1).max(200),
  replaceWith: z.string().max(200),
  matchCase: z.boolean().optional(),
  includeTitles: z.boolean().optional(),
  includeOutlines: z.boolean().optional(),
  chapterIds: z.array(z.string().min(1)).min(1).max(500),
  expectedVersionIds: z.record(z.string(), z.string().nullable()).optional()
});

export const SaveEmbeddingBindingInputSchema = z.object({
  binding: ModelBindingSchema.nullable()
});

export const SwitchVersionInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  versionId: z.string().min(1)
});

export const RollbackChapterInputSchema = z.object({
  bookId: z.string().min(1),
  targetChapterIndex: z.number().int().min(1),
  resetChapters: z.boolean().optional(),
  deleteFutureVersions: z.boolean().optional()
});

export const ForceApproveChapterInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  runId: z.string().optional()
});

export const PipelineRuntimeOptionsSchema = z.object({
  passThreshold: z.number().min(0).max(100).optional(),
  maxCriticRetries: z.number().int().min(0).max(5).optional(),
  inputBudgetTokens: z.number().int().min(1000).max(200_000).optional(),
  segmentedThresholdWords: z.number().int().min(1000).max(30_000).optional(),
  wordToleranceRatio: z.number().min(0.05).max(1).optional(),
  autoExpandUnderLength: z.boolean().optional(),
  enforceMinWords: z.boolean().optional(),
  minChapterWords: z.number().int().min(100).max(30_000).optional(),
  interStageDelayMs: z.number().int().min(0).max(60_000).optional()
});

export const RunSingleChapterInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  startStage: PipelineStageSchema.optional(),
  humanFeedback: z.string().optional(),
  options: PipelineRuntimeOptionsSchema.optional()
});

export const StartPipelineInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  startChapterIndex: z.number().int().min(1),
  endChapterIndex: z.number().int().min(1),
  options: PipelineRuntimeOptionsSchema.optional()
});

export const PausePipelineInputSchema = z.object({
  bookId: z.string().min(1),
  runId: z.string().min(1)
});

export const ResumePipelineActionSchema = z.enum([
  'continue',
  'force_approve',
  'retry_critic',
  'retry_write'
]);

export const ResumePipelineInputSchema = z.object({
  bookId: z.string().min(1),
  runId: z.string().min(1),
  action: ResumePipelineActionSchema.optional(),
  humanFeedback: z.string().optional(),
  newBudgetLimitUsd: z.number().nonnegative().nullable().optional(),
  options: PipelineRuntimeOptionsSchema.optional()
});

export const PipelineRunLookupSchema = z.object({
  bookId: z.string().min(1),
  runId: z.string().min(1)
});

export const PipelineListRunsSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().optional()
});

export const UpsertCharacterInputSchema = z.object({
  bookId: z.string().min(1),
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1),
  aliasesJson: z.string().default('[]'),
  roleTier: RoleTierSchema.default('supporting'),
  coreCardV2Json: z.string().min(2),
  arcPlanJson: z.string().default('{}'),
  isActive: z.boolean().default(true),
  isDraft: z.boolean().optional(),
  sourceChapterIndex: z.number().int().min(0).nullable().optional()
});

export const PromoteCharacterDraftInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1)
});

export const DeleteCharacterDraftInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1)
});

export const CharacterIdInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1)
});

export const ImportV2JsonInputSchema = z.object({
  bookId: z.string().min(1),
  jsonText: z.string().min(2),
  characterId: z.string().optional(),
  roleTier: RoleTierSchema.optional()
});

export const ImportV2PngInputSchema = z.object({
  bookId: z.string().min(1),
  pngBase64: z.string().min(4),
  characterId: z.string().optional(),
  roleTier: RoleTierSchema.optional()
});

export const ExportV2InputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1),
  asOfChapterIndex: z.number().int().min(1).optional()
});

export const UpsertLoreInputSchema = z.object({
  bookId: z.string().min(1),
  id: z.string().min(1).optional(),
  category: LoreCategorySchema,
  title: z.string().trim().min(1),
  keysJson: z.string().default('[]'),
  secondaryKeysJson: z.string().default('[]'),
  content: z.string().min(1),
  constant: z.boolean().default(false),
  selective: z.boolean().default(true),
  insertionOrder: z.number().int().default(100),
  unlockedChapterIndex: z.number().int().min(0).default(0),
  enabled: z.boolean().default(true),
  ownerCharacterId: z.string().nullable().optional(),
  v2MetaJson: z.string().optional()
});

export const TestLoreMatchInputSchema = z.object({
  bookId: z.string().min(1),
  seedText: z.string(),
  currentChapterIndex: z.number().int().min(1)
});

export const ListLoreCandidatesInputSchema = z.object({
  bookId: z.string().min(1),
  status: LoreCandidateStatusSchema.optional()
});

export const ReviewLoreCandidateInputSchema = z.object({
  bookId: z.string().min(1),
  candidateId: z.string().min(1),
  action: z.enum(['approve', 'reject']),
  mergeIntoLoreId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  category: LoreCategorySchema.optional(),
  keysJson: z.string().optional(),
  secondaryKeysJson: z.string().optional(),
  appendKeysJson: z.string().optional(),
  content: z.string().trim().min(1).optional(),
  constant: z.boolean().optional(),
  selective: z.boolean().optional(),
  insertionOrder: z.number().int().optional(),
  unlockedChapterIndex: z.number().int().min(0).optional(),
  reviewNote: z.string().max(500).optional()
});

export const CheckLoreCandidateSimilaritiesInputSchema = z.object({
  bookId: z.string().min(1),
  threshold: z.number().min(0.3).max(0.99).optional()
});

export const AuditConsistencyInputSchema = z.object({
  bookId: z.string().min(1),
  overdueChapterThreshold: z.number().int().min(1).max(200).optional()
});

export const ImportSourceModeSchema = z.enum(['auto', 'chapters', 'outline']);

export const ImportTextFileInputSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  content: z.string().max(5_000_000)
});

export const SelectTextFilesInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const MAX_BOOK_IMPORT_TOTAL_BYTES = 5 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

function computeImportPayloadBytes(data: {
  files?: Array<{ content: string }>;
  rawText?: string;
}): number {
  let total = 0;
  if (data.rawText) {
    total += utf8Encoder.encode(data.rawText).byteLength;
  }
  if (data.files) {
    for (const file of data.files) {
      total += utf8Encoder.encode(file.content).byteLength;
    }
  }
  return total;
}

function refineImportTotalSize(
  data: { files?: Array<{ content: string }>; rawText?: string },
  ctx: z.RefinementCtx
): void {
  const totalBytes = computeImportPayloadBytes(data);
  if (totalBytes > MAX_BOOK_IMPORT_TOTAL_BYTES) {
    ctx.addIssue({
      code: 'custom',
      message: `导入文本总大小超过 5 MB 上限（当前 ${(totalBytes / (1024 * 1024)).toFixed(2)} MB），请分批或精简后再导入。`,
      path: ['files']
    });
  }
}

export const PreviewBookImportInputSchema = z
  .object({
    files: z.array(ImportTextFileInputSchema).max(50).optional(),
    rawText: z.string().max(5_000_000).optional(),
    mode: ImportSourceModeSchema.default('auto')
  })
  .superRefine(refineImportTotalSize);

export const ImportBookFromTextInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    parentDir: z.string().trim().min(1).max(1024).optional(),
    genrePreset: GenrePresetIdSchema.default('cn_xuanhuan'),
    povMode: PovModeSchema.default('third_limited'),
    targetTotalWords: z.number().int().min(1000).max(50_000_000).default(500_000),
    targetChapterWords: z.number().int().min(300).max(20_000).default(5500),
    files: z.array(ImportTextFileInputSchema).max(50).optional(),
    rawText: z.string().max(5_000_000).optional(),
    mode: ImportSourceModeSchema.default('auto'),
    upcomingChapterCount: z.number().int().min(0).max(30).default(5)
  })
  .superRefine(refineImportTotalSize);

// =============================================================================
// Prompt 9: Reverse Book Import Blueprint
// =============================================================================

export const ReverseImportCharacterSchema = z.object({
  name: z.string().trim().min(1),
  aliases: z.array(z.string().min(1)).default([]),
  role_tier: RoleTierSchema.default('supporting'),
  description: z.string().trim().min(1),
  personality: z.string().default(''),
  speech_style: z.string().default(''),
  initial_location: z.string().default(''),
  initial_power_realm: z.string().default(''),
  physical_mental_status: z.string().default(''),
  inventory: z.array(z.string().min(1)).default([]),
  known_secrets: z.array(z.string().min(1)).default([]),
  is_alive: z.boolean().default(true),
  arc_goal: z.string().default('')
});

export const ReverseImportLoreCandidateSchema = z.object({
  category: LoreCategorySchema,
  title: z.string().trim().min(1),
  keys: z.array(z.string().min(1)).default([]),
  content: z.string().trim().min(1),
  source_chapter_index: z.number().int().min(0).default(0)
});

export const ReverseImportChapterSummarySchema = z.object({
  chapter_index: z.number().int().min(1),
  summary_short: z.string().trim().min(1)
});

export const ReverseImportTimelineEventSchema = z.object({
  chapter_index: z.number().int().min(1),
  story_time_label: z.string().default('开篇'),
  location: z.string().default(''),
  event_summary: z.string().trim().min(1),
  participant_names: z.array(z.string().min(1)).default([])
});

export const ReverseImportForeshadowingSchema = z.object({
  title: z.string().trim().min(1),
  description: z.string().trim().min(1),
  importance: ForeshadowingImportanceSchema.default('sub_plot'),
  planted_chapter_index: z.number().int().min(1).default(1),
  target_resolve_volume: z.number().int().min(1).nullable().optional().default(null),
  related_character_names: z.array(z.string().min(1)).default([])
});

export const ReverseImportUpcomingChapterSchema = z.object({
  chapter_index: z.number().int().min(1),
  title: z.string().trim().min(1),
  outline_brief: z.string().trim().min(1),
  featured_character_names: z.array(z.string().min(1)).default([]),
  chapter_hook: z.string().default('')
});

export const ReverseBookImportResultSchema = z.object({
  world_rules: WorldRulesSchema,
  master_outline: MasterOutlineSchema,
  volume_title: z.string().trim().min(1).default('第一卷'),
  volume_arc_goal: z.string().default(''),
  characters: z.array(ReverseImportCharacterSchema).default([]),
  lore_candidates: z.array(ReverseImportLoreCandidateSchema).default([]),
  chapter_summaries: z.array(ReverseImportChapterSummarySchema).default([]),
  timeline_events: z.array(ReverseImportTimelineEventSchema).default([]),
  foreshadowing: z.array(ReverseImportForeshadowingSchema).default([]),
  upcoming_chapters: z.array(ReverseImportUpcomingChapterSchema).default([])
});

export type ReverseBookImportPayload = z.infer<typeof ReverseBookImportResultSchema>;
export type PreviewBookImportInput = z.infer<typeof PreviewBookImportInputSchema>;
export type ImportBookFromTextInput = z.infer<typeof ImportBookFromTextInputSchema>;

export const BatchReviewLoreCandidatesInputSchema = z.object({
  bookId: z.string().min(1),
  candidateIds: z.array(z.string().min(1)).min(1).max(200),
  action: z.enum(['approve', 'reject']),
  reviewNote: z.string().max(500).optional()
});

export const GenerateReplanInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  triggerChapterIndex: z.number().int().min(1).optional(),
  maxChapters: z.number().int().min(1).max(20).optional(),
  userInstruction: z.string().max(1000).optional()
});

export const ListReplanProposalsInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1).optional(),
  status: ReplanProposalStatusSchema.optional()
});

export const ResolveReplanDecisionSchema = z.object({
  chapterId: z.string().min(1),
  action: z.enum(['apply', 'reject']),
  title: z.string().trim().min(1).optional(),
  outlineBrief: z.string().trim().min(1).optional(),
  forceOverwrite: z.boolean().optional()
});

export const ResolveReplanProposalInputSchema = z.object({
  bookId: z.string().min(1),
  proposalId: z.string().min(1),
  decisions: z.array(ResolveReplanDecisionSchema).min(1).max(50)
});

export const UpsertForeshadowingInputSchema = z.object({
  bookId: z.string().min(1),
  id: z.string().min(1).optional(),
  title: z.string().trim().min(1),
  description: z.string().min(1),
  importance: ForeshadowingImportanceSchema.default('sub_plot'),
  plantedChapterIndex: z.number().int().min(1),
  targetResolveVolume: z.number().int().min(1).nullable().default(null),
  resolvedChapterIndex: z.number().int().min(1).nullable().default(null),
  status: ForeshadowingStatusSchema.default('open'),
  relatedCharacterIdsJson: z.string().default('[]'),
  lastReferencedChapter: z.number().int().min(1)
});

export const TimelineListInputSchema = z.object({
  bookId: z.string().min(1),
  maxChapterIndex: z.number().int().min(0).optional()
});

export const DeleteProviderInputSchema = z.object({
  providerId: z.string().min(1)
});

export const TestConnectionInputSchema = z.object({
  binding: ModelBindingSchema
});

export const ListModelsInputSchema = z.object({
  providerId: z.string().trim().min(1)
});

export const SavePricingInputSchema = z.object({
  providerType: ProviderTypeSchema,
  modelPattern: z.string().min(1),
  pricing: ModelPricingSchema
});

export const UsageFilterInputSchema = z.object({
  bookId: z.string().optional(),
  sinceMs: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).optional()
});

export const VectorIndexStatusInputSchema = z.object({
  bookId: z.string().min(1)
});

export const VectorIndexRebuildModeSchema = z.enum([
  'missing_or_stale',
  'all',
  'chapters'
]);

export const RebuildVectorIndexInputSchema = z.object({
  bookId: z.string().min(1),
  mode: VectorIndexRebuildModeSchema.default('missing_or_stale'),
  chapterIds: z.array(z.string().min(1)).max(500).optional()
});

export const CancelVectorIndexRebuildInputSchema = z.object({
  bookId: z.string().min(1)
});

export const StyleSampleTagSchema = z.enum([
  'general',
  'dialogue',
  'action',
  'psychology',
  'environment',
  'intrigue'
]);

export const UpsertStyleSampleInputSchema = z.object({
  bookId: z.string().min(1),
  id: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(80),
  sceneTag: StyleSampleTagSchema.default('general'),
  content: z.string().trim().min(10).max(4000),
  sourceChapterIndex: z.number().int().min(1).nullable().optional(),
  pinned: z.boolean().default(false),
  enabled: z.boolean().default(true)
});

export const DeleteStyleSampleInputSchema = z.object({
  bookId: z.string().min(1),
  sampleId: z.string().min(1)
});

export const VolumePacingInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  passThreshold: z.number().min(0).max(100).optional()
});

export const BetaReaderReportSchema = z.object({
  total_score: z.number().min(0).max(100),
  platform_taste: z.enum(['standard', 'qidian', 'fanqie', 'jinjiang']).default('standard'),
  is_golden_three: z.boolean().default(false),
  drop_off_risk: z.enum(['low', 'medium', 'high']).default('medium'),
  dimension_scores: z.object({
    opening_grip: z.number().min(0).max(25),
    anticipation_tension: z.number().min(0).max(25),
    payoff_density: z.number().min(0).max(25),
    hook_strength: z.number().min(0).max(25)
  }),
  reader_verdict: z.string().trim().min(1),
  suggestions: z.array(z.string().trim().min(1)).default([]),
  blocked: z.boolean().optional()
});

export const StyleAuditV2InputSchema = z.object({
  bookId: z.string().min(1),
  recentChaptersLimit: z.number().int().min(1).max(200).optional(),
  platformPreset: z.enum(['standard', 'qidian', 'fanqie', 'jinjiang']).optional()
});

export const AddBannedPhraseInputSchema = z.object({
  bookId: z.string().min(1),
  phrase: z.string().trim().min(2).max(40)
});

export const PromptTemplateKeySchema = z.enum([
  'architect_world_and_master_outline',
  'architect_volume_and_chapter_arcs',
  'chapter_beat_planner',
  'prose_scene_writer',
  'consistency_and_style_critic',
  'post_chapter_state_extractor',
  'beta_reader_review'
]);

export const PromptPresetIdSchema = z.enum([
  'baseline',
  'qidian_heavy',
  'fanqie_fast',
  'jinjiang_emotion'
]);

export const ListPromptTemplatesInputSchema = z
  .object({
    bookId: z.string().min(1).nullable().optional()
  })
  .optional();

export const SavePromptTemplateInputSchema = z.object({
  scope: z.enum(['global', 'book']),
  bookId: z.string().min(1).nullable().optional(),
  promptKey: PromptTemplateKeySchema,
  presetId: PromptPresetIdSchema.default('baseline'),
  systemTemplate: z.string().trim().min(10).max(40_000),
  userTemplate: z.string().trim().min(10).max(40_000),
  note: z.string().trim().max(300).optional()
});

export const ResetPromptTemplateInputSchema = z.object({
  scope: z.enum(['global', 'book']),
  bookId: z.string().min(1).nullable().optional(),
  promptKey: PromptTemplateKeySchema
});

export const ApplyPromptPresetInputSchema = z.object({
  scope: z.enum(['global', 'book']),
  bookId: z.string().min(1).nullable().optional(),
  presetId: PromptPresetIdSchema
});

export const ListPromptHistoryInputSchema = z.object({
  scope: z.enum(['global', 'book']),
  bookId: z.string().min(1).nullable().optional(),
  promptKey: PromptTemplateKeySchema
});

export const RollbackPromptTemplateInputSchema = z.object({
  scope: z.enum(['global', 'book']),
  bookId: z.string().min(1).nullable().optional(),
  promptKey: PromptTemplateKeySchema,
  historyId: z.string().min(1)
});

export const DeconstructNarrativeDnaInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  sourceTitle: z.string().trim().min(1).max(120),
  genreHint: z.string().trim().max(60).optional(),
  sourceText: z.string().min(60).max(5_000_000),
  useLlm: z.boolean().optional(),
  bookId: z.string().min(1).nullable().optional()
});

export const ImportStyleSkillPackJsonInputSchema = z.object({
  rawJson: z.string().min(2).max(2_000_000)
});

export const PackIdInputSchema = z.object({
  packId: z.string().min(1)
});

export const MountStyleSkillPackInputSchema = z.object({
  bookId: z.string().min(1),
  packId: z.string().min(1)
});

export const ListUniqueItemsInputSchema = z.object({
  bookId: z.string().min(1)
});

export const UpsertUniqueItemInputSchema = z.object({
  bookId: z.string().min(1),
  item: z.object({
    id: z.string().min(1),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(1000).default(''),
    isUnique: z.boolean().default(true),
    currentHolderId: z.string().min(1).nullable().default(null),
    holderHistoryJson: z.string().default('[]'),
    location: z.string().max(200).default(''),
    lastChapterIndex: z.number().int().nonnegative().default(0)
  })
});

export const DeleteUniqueItemInputSchema = z.object({
  bookId: z.string().min(1),
  itemId: z.string().min(1)
});

export const ImportCharacterV3JsonInputSchema = z.object({
  bookId: z.string().min(1),
  rawJson: z.string().min(2).max(5_000_000),
  unlockedChapterIndex: z.number().int().nonnegative().optional()
});

export const ExportCharacterV3JsonInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1),
  includeWorldBook: z.boolean().optional()
});

export const McpStartInputSchema = z
  .object({
    port: z.number().int().min(0).max(65535).optional()
  })
  .optional();

export const GenerateChapterSwipesInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  nodeType: z.enum(['golden_opening', 'volume_hook', 'critic_repair']),
  count: z.number().int().min(2).max(3).optional(),
  instruction: z.string().max(1000).optional()
});

export const AdoptChapterSwipeInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  contentMd: z.string().min(1).max(200_000),
  modelUsed: z.string().max(120).optional()
});

export const ExportGitMirrorInputSchema = z.object({
  bookId: z.string().min(1)
});

export const WorkshopChatSendInputSchema = z.object({
  bookId: z.string().min(1),
  mode: z.enum(['brainstorm', 'character_interview']),
  chapterIndex: z.number().int().min(0),
  characterId: z.string().min(1).nullable().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(20_000)
      })
    )
    .min(1)
    .max(40)
});

export const GhostCompleteProseInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  prefixText: z.string().min(1).max(20_000)
});

export const WorkshopCreateLoreCandidateInputSchema = z.object({
  bookId: z.string().min(1),
  chapterIndex: z.number().int().min(1),
  chapterId: z.string().min(1).nullable().optional(),
  title: z.string().trim().min(1).max(80),
  category: LoreCategorySchema.default('rule'),
  content: z.string().trim().min(1).max(2000)
});

export const SeriesUpsertInputSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(1000).optional(),
  sharedTimelineJson: z.string().max(200_000).optional()
});

export const SeriesIdInputSchema = z.object({
  seriesId: z.string().min(1)
});

export const SeriesLinkBookInputSchema = z.object({
  seriesId: z.string().min(1),
  bookId: z.string().min(1),
  readingOrder: z.number().int().min(1).optional(),
  roleLabel: z.string().trim().max(40).optional()
});

export const SeriesUnlinkBookInputSchema = z.object({
  seriesId: z.string().min(1),
  bookId: z.string().min(1)
});

export const SeriesSyncEntitiesInputSchema = z.object({
  sourceBookId: z.string().min(1),
  targetBookId: z.string().min(1),
  characterIds: z.array(z.string().min(1)).optional(),
  loreIds: z.array(z.string().min(1)).optional()
});

export const OptionalBookIdInputSchema = z
  .object({ bookId: z.string().min(1).optional() })
  .optional();

export const BatchJobExportInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  providerType: z.enum(['openai', 'gemini']).optional()
});

export const AnfSkillExportInputSchema = z.object({
  packId: z.string().min(1),
  bookId: z.string().min(1).optional()
});

export const AnfSkillImportInputSchema = z.object({
  base64: z.string().min(1).max(12_000_000),
  mergeBannedPhrases: z.boolean().optional()
});

export const WebDavSaveConfigInputSchema = z.object({
  endpointUrl: z.string().max(500),
  username: z.string().max(120),
  password: z.string().max(500).nullable().optional(),
  remoteDir: z.string().max(300),
  autoSyncEnabled: z.boolean()
});

export const WebDavUploadBookInputSchema = z.object({
  bookId: z.string().min(1)
});

export const ImageGenAssetInputSchema = z.object({
  kind: z.enum(['cover', 'portrait']),
  prompt: z.string().trim().min(1).max(1000),
  title: z.string().max(120).optional(),
  subtitle: z.string().max(160).optional(),
  providerId: z.string().min(1).optional(),
  model: z.string().min(1).max(120).optional()
});

export const UpdateCharacterRelationshipInputSchema = z.object({
  bookId: z.string().min(1),
  fromCharacterId: z.string().min(1),
  toCharacterId: z.string().min(1),
  asOfChapterIndex: z.number().int().min(0),
  label: z.string().trim().min(1).max(40),
  attitudeScore: z.number().int().min(-100).max(100)
});

export const ImportCharacterCharxInputSchema = z.object({
  bookId: z.string().min(1),
  base64: z.string().min(1).max(48_000_000),
  unlockedChapterIndex: z.number().int().min(0).optional()
});

export const ExportCharacterCharxInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1),
  includeWorldBook: z.boolean().optional()
});

export const SetCharacterAvatarInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1),
  pngBase64: z.string().min(1).max(14_000_000)
});

export const AsymmetricBeliefSchema = z.object({
  topic: z.string().trim().min(1).max(80),
  beliefState: z.enum(['knows', 'unaware', 'false_belief']),
  note: z.string().trim().max(300)
});

export const UpdateCharacterSnapshotMetaInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1),
  effectiveChapterIndex: z.number().int().min(0),
  permanentTraits: z.array(z.string().trim().min(1).max(80)).max(40),
  asymmetricBeliefs: z.array(AsymmetricBeliefSchema).max(40)
});

export const WorkshopCreateOutlineProposalInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  proposedOutlineBrief: z.string().trim().min(1).max(3000),
  changeReason: z.string().max(300).optional()
});

export const SwapChapterOrderInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  sourceChapterId: z.string().min(1),
  targetChapterId: z.string().min(1)
});

export const BatchImportResultJsonlInputSchema = z.object({
  bookId: z.string().min(1),
  rawJsonl: z.string().min(1).max(32_000_000),
  jobId: z.string().min(1).optional()
});

export const OffPeakScheduleRunInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1)
});

export const SelectArchivePathInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const ExportBookArchiveInputSchema = z.object({
  bookId: z.string().min(1),
  outputPath: z.string().trim().min(1).max(1024),
  includeBackups: z.boolean().default(true),
  includeCharacterCards: z.boolean().default(true)
});

export const ImportBookArchiveInputSchema = z.object({
  archivePath: z.string().trim().min(1).max(1024),
  parentDir: z.string().trim().min(1).max(1024).optional()
});

export {
  AgentRouteConfigSchema,
  ProviderConfigInputSchema
};

export type CreateBookInput = z.infer<typeof CreateBookInputSchema>;
export type UpdateBookInput = z.infer<typeof UpdateBookInputSchema>;
export type GenerateBlueprintInput = z.infer<typeof GenerateBlueprintInputSchema>;
export type UpdateMasterOutlineInput = z.infer<typeof UpdateMasterOutlineInputSchema>;
export type GenerateVolumeChaptersInput = z.infer<typeof GenerateVolumeChaptersInputSchema>;
export type UpdateVolumeInput = z.infer<typeof UpdateVolumeInputSchema>;
export type UpdateChapterOutlineInput = z.infer<typeof UpdateChapterOutlineInputSchema>;
export type SaveHumanEditInput = z.infer<typeof SaveHumanEditInputSchema>;
export type RollbackChapterInput = z.infer<typeof RollbackChapterInputSchema>;
export type PipelineRuntimeOptions = z.infer<typeof PipelineRuntimeOptionsSchema>;
export type RunSingleChapterInput = z.infer<typeof RunSingleChapterInputSchema>;
export type StartPipelineInput = z.infer<typeof StartPipelineInputSchema>;
export type ResumePipelineAction = z.infer<typeof ResumePipelineActionSchema>;
export type ResumePipelineInput = z.infer<typeof ResumePipelineInputSchema>;
export type UpsertCharacterInput = z.infer<typeof UpsertCharacterInputSchema>;
export type UpsertLoreInput = z.infer<typeof UpsertLoreInputSchema>;
export type ReviewLoreCandidateInput = z.infer<typeof ReviewLoreCandidateInputSchema>;
export type BatchReviewLoreCandidatesInput = z.infer<typeof BatchReviewLoreCandidatesInputSchema>;
export type GenerateReplanInput = z.infer<typeof GenerateReplanInputSchema>;
export type ResolveReplanProposalInput = z.infer<typeof ResolveReplanProposalInputSchema>;
export type UpsertForeshadowingInput = z.infer<typeof UpsertForeshadowingInputSchema>;
