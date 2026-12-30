import { z } from 'zod';
import {
  ModelBindingSchema,
  ModelPricingSchema,
  ProviderTypeSchema
} from './ai';
import {
  ForeshadowingImportanceSchema,
  ForeshadowingStatusSchema,
  LoreCategorySchema,
  MasterOutlineSchema,
  ReplanProposalStatusSchema,
  RoleTierSchema,
  WorldRulesSchema
} from './pipelineSchemas';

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
  bookId: z.string().min(1),
  format: z.enum(['mirror', 'anfbook']).optional()
});

export const WebDavDownloadFileInputSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  importIfArchive: z.boolean().optional()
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
  parentDir: z.string().trim().max(1024).optional()
});

export type BatchReviewLoreCandidatesInput = z.infer<typeof BatchReviewLoreCandidatesInputSchema>;
export type GenerateReplanInput = z.infer<typeof GenerateReplanInputSchema>;
export type ResolveReplanProposalInput = z.infer<typeof ResolveReplanProposalInputSchema>;
export type UpsertForeshadowingInput = z.infer<typeof UpsertForeshadowingInputSchema>;
