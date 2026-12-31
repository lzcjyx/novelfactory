import { z } from 'zod';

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
  'foreshadowing',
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
  to_character_id: z.string().trim().nullable().optional(),
  evidence_quote: z.string().trim().optional(),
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
    blockReason: z.string().nullable().optional(),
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
