export type GenrePresetId =
  | 'cn_xuanhuan'
  | 'cn_urban'
  | 'scifi'
  | 'mystery'
  | 'cn_romance';

export type PovMode = 'third_limited' | 'first_person' | 'third_omniscient';

export type ApprovalStatus = 'draft' | 'approved' | 'completed';

export type ChapterStatus =
  | 'planned'
  | 'generating'
  | 'critic_paused'
  | 'approved'
  | 'finalized';

export type PipelineStage =
  | 'beat'
  | 'assemble'
  | 'write'
  | 'critic'
  | 'extract';

export type PipelineRunStatus =
  | 'running'
  | 'paused_critic'
  | 'paused_budget'
  | 'paused_user'
  | 'failed'
  | 'completed';

export type AgentRole =
  | 'architect'
  | 'planner'
  | 'writer'
  | 'critic'
  | 'extractor';

export type RoleTier = 'protagonist' | 'major' | 'supporting' | 'antagonist';

export type ChapterVersionSource =
  | 'ai_initial'
  | 'critic_rewrite'
  | 'human_edit'
  | 'partial_regen';

export type LoreCategory =
  | 'faction'
  | 'location'
  | 'magic_tech'
  | 'item'
  | 'history'
  | 'rule';

export type LoreCandidateStatus = 'pending' | 'approved' | 'rejected';

export type LoreCandidateKind = 'new' | 'update';

export type ReplanProposalStatus = 'pending' | 'partial' | 'applied' | 'rejected';

export type ReplanItemDecision = 'pending' | 'applied' | 'rejected';

export type ForeshadowingImportance = 'main_arc' | 'sub_plot' | 'flavor';

export type ForeshadowingStatus = 'open' | 'hinted' | 'resolved' | 'abandoned';

export type MemoryChunkSourceType = 'chapter_prose' | 'chapter_summary' | 'lore';

export type ProviderType =
  | 'gemini'
  | 'deepseek'
  | 'openai'
  | 'openrouter'
  | 'siliconflow'
  | 'ollama'
  | 'openai_compatible';

export type ThinkingLevelOption =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh';

export interface ThinkingOptions {
  enabled?: boolean;
  level?: ThinkingLevelOption;
  budgetTokens?: number;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cachedInputPerMillionUsd?: number;
}

export interface ProviderProfileMeta {
  id: string;
  name: string;
  providerType: ProviderType;
  baseUrl: string | null;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  timeoutMs: number;
  extraHeaders: Record<string, string>;
  isEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SamplingOptions {
  repeatPenalty?: number;
  minP?: number;
  logitBias?: Record<string, number>;
}

export interface ModelBinding {
  providerId: string;
  model: string;
  temperature?: number;
  maxOutputTokens?: number;
  thinking?: ThinkingOptions;
  cacheControl?: boolean;
  samplingOptions?: SamplingOptions;
}

export interface AgentRouteConfig {
  role: AgentRole;
  primary: ModelBinding;
  fallback?: ModelBinding;
}

export interface BookIndexRecord {
  id: string;
  title: string;
  slug: string;
  dbPath: string;
  genrePreset: GenrePresetId;
  targetTotalWords: number;
  wordCount: number;
  lastOpenedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type UsageRoleKey = AgentRole | 'embedding' | 'connection_test';

export interface UsageRoleBreakdown {
  role: UsageRoleKey;
  totalCalls: number;
  failedCalls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  cacheHitRate: number | null;
}

export interface UsageSummary {
  totalCalls: number;
  failedCalls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  cacheHitRate: number | null;
  byRole: UsageRoleBreakdown[];
}

export interface UsageLogRecord {
  id: string;
  bookId: string | null;
  chapterId: string | null;
  pipelineRunId: string | null;
  agentRole: UsageRoleKey;
  providerId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  durationMs: number;
  success: boolean;
  errorCode: string | null;
  createdAt: number;
}

export interface BookRecord {
  id: string;
  title: string;
  genrePreset: GenrePresetId;
  povMode: PovMode;
  targetTotalWords: number;
  targetChapterWords: number;
  worldRulesJson: string;
  masterOutlineJson: string;
  masterOutlineStatus: 'draft' | 'approved';
  styleProfileJson: string;
  createdAt: number;
  updatedAt: number;
}

export interface VolumeRecord {
  id: string;
  bookId: string;
  volumeIndex: number;
  title: string;
  arcGoal: string;
  outlineJson: string;
  outlineStatus: ApprovalStatus;
  summaryText: string;
  budgetLimitUsd: number | null;
}

export interface ChapterForeshadowingAction {
  action: 'plant' | 'hint' | 'resolve';
  title: string;
  note?: string;
}

export interface ChapterRecord {
  id: string;
  volumeId: string;
  chapterIndex: number;
  title: string;
  outlineBrief: string;
  chapterHook?: string;
  featuredCharactersJson?: string;
  foreshadowingActionsJson?: string;
  beatsJson: string;
  activeVersionId: string | null;
  status: ChapterStatus;
  summaryShort: string;
  wordCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChapterVersionRecord {
  id: string;
  chapterId: string;
  versionNo: number;
  source: ChapterVersionSource;
  contentMd: string;
  contextManifestJson: string;
  criticReportJson: string | null;
  modelUsed: string;
  tokenUsageJson: string;
  createdAt: number;
}

export interface CharacterRecord {
  id: string;
  name: string;
  aliasesJson: string;
  roleTier: RoleTier;
  coreCardV2Json: string;
  avatarPng: Uint8Array | null;
  arcPlanJson: string;
  isActive: boolean;
  isDraft?: boolean;
  sourceChapterIndex?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AsymmetricBelief {
  topic: string;
  beliefState: 'knows' | 'unaware' | 'false_belief';
  note: string;
}

export interface UniqueItemRecord {
  id: string;
  name: string;
  description: string;
  isUnique: boolean;
  currentHolderId: string | null;
  holderHistoryJson: string;
  location: string;
  lastChapterIndex: number;
  updatedAt: number;
}

export interface NarrativeDnaFingerprint {
  chunkCount: number;
  totalChars: number;
  avgSentenceLength: number;
  sentenceLengthStdDev: number;
  p50SentenceLength: number;
  p90SentenceLength: number;
  dialogueRatio: number;
  avgParagraphLength: number;
  longParagraphRatio: number;
  exclamationRatePer1k: number;
  questionRatePer1k: number;
  openingHookScore: number;
  chapterEndHookRate: number;
}

export interface NarrativeDnaSkillPack {
  schemaVersion: 1;
  id: string;
  name: string;
  sourceTitle: string;
  genreHint: string;
  createdAt: number;
  fingerprint: NarrativeDnaFingerprint;
  conflictSkeleton: string[];
  hookPatterns: string[];
  suggestedBannedPhrases: string[];
  topMotifs: Array<{ phrase: string; count: number; chunkCoverage: number }>;
  samples: Array<{
    title: string;
    sceneTag: StyleSampleTag;
    content: string;
  }>;
}

export interface StyleSkillPackRecord {
  id: string;
  name: string;
  sourceTitle: string;
  genreHint: string;
  packJson: string;
  createdAt: number;
  updatedAt: number;
}

export interface LoreTimingMeta {
  sticky?: number;
  cooldown?: number;
  delay?: number;
  inclusionGroup?: string;
  priority?: number;
  groupWeight?: number;
  preventRecursion?: boolean;
  excludeRecursion?: boolean;
  ignoreNegation?: boolean;
  caseSensitive?: boolean;
}

export interface LoreActivationState {
  lastActivatedChapter: number;
  stickyUntilChapter?: number;
  cooldownUntilChapter?: number;
}

export interface CharacterSnapshotRecord {
  id: string;
  characterId: string;
  effectiveChapterIndex: number;
  location: string;
  powerRealm: string;
  physicalMentalStatus: string;
  inventoryJson: string;
  relationshipsJson: string;
  knownSecretsJson: string;
  permanentTraitsJson?: string;
  asymmetricBeliefsJson?: string;
  isAlive: boolean;
  sourceChapterId: string | null;
  createdAt: number;
}

export interface LoreEntryRecord {
  id: string;
  category: LoreCategory;
  title: string;
  keysJson: string;
  secondaryKeysJson: string;
  content: string;
  constant: boolean;
  selective: boolean;
  insertionOrder: number;
  tokenEstimate: number;
  unlockedChapterIndex: number;
  enabled: boolean;
  ownerCharacterId?: string | null;
  v2MetaJson?: string;
}

export interface LoreCandidateRecord {
  id: string;
  kind?: LoreCandidateKind;
  targetLoreId?: string | null;
  appendKeysJson?: string;
  similarityScore?: number | null;
  similarLoreId?: string | null;
  similarLoreTitle?: string | null;
  similarityModel?: string | null;
  category: LoreCategory;
  title: string;
  keysJson: string;
  secondaryKeysJson: string;
  content: string;
  sourceChapterId: string | null;
  sourceChapterIndex: number;
  status: LoreCandidateStatus;
  resolvedLoreId: string | null;
  reviewNote: string;
  createdAt: number;
  updatedAt: number;
}

export interface LoreSimilarityCheckResult {
  mode: RetrievalMode;
  checkedCount: number;
  flaggedCount: number;
  degraded?: boolean;
  notice?: string;
  candidates: LoreCandidateRecord[];
}

export type ConsistencyIssueKind =
  | 'overdue_main_foreshadowing'
  | 'dead_character_in_future_outline'
  | 'missing_voice_sample'
  | 'dead_lore_entry'
  | 'unique_item_multi_holder'
  | 'power_realm_regression'
  | 'location_teleport'
  | 'timeline_regression'
  | 'pov_drift_trend'
  | 'deus_ex_machina_foreshadowing'
  | 'permanent_trait_contradiction';

export type ConsistencyIssueSeverity = 'critical' | 'warning' | 'info';

export interface ConsistencyAuditIssue {
  id: string;
  kind: ConsistencyIssueKind;
  severity: ConsistencyIssueSeverity;
  title: string;
  description: string;
  suggestion: string;
  chapterIndex?: number;
  chapterId?: string;
  volumeId?: string;
  entityType: 'foreshadowing' | 'character' | 'lore' | 'chapter' | 'item' | 'timeline';
  entityId: string;
  excerpt?: string;
}

export interface ConsistencyAuditSummary {
  totalIssues: number;
  criticalCount: number;
  warningCount: number;
  infoCount: number;
  overdueMainForeshadowingCount: number;
  deadCharacterInOutlineCount: number;
  missingVoiceSampleCount: number;
  deadLoreEntryCount: number;
  uniqueItemMultiHolderCount?: number;
  powerRealmRegressionCount?: number;
  locationTeleportCount?: number;
  timelineRegressionCount?: number;
  povDriftTrendCount?: number;
  deusExMachinaForeshadowingCount?: number;
  permanentTraitContradictionCount?: number;
}

export interface ConsistencyAuditReport {
  checkedAt: number;
  latestChapterIndex: number;
  currentVolumeIndex: number;
  scannedChapters: number;
  scannedCharacters: number;
  scannedLoreEntries: number;
  scannedForeshadowing: number;
  summary: ConsistencyAuditSummary;
  issues: ConsistencyAuditIssue[];
}

export type ImportSourceMode = 'auto' | 'chapters' | 'outline';

export interface ImportTextFileInput {
  fileName: string;
  content: string;
}

export interface SelectedTextFile {
  fileName: string;
  content: string;
  byteLength: number;
}

export interface ParsedImportChapter {
  chapterIndex: number;
  title: string;
  contentMd: string;
  wordCount: number;
  sourceFileName: string;
}

export interface ImportPreviewResult {
  detectedMode: 'chapters' | 'outline';
  chapters: Array<{
    chapterIndex: number;
    title: string;
    wordCount: number;
    sourceFileName: string;
    excerpt: string;
  }>;
  outlineWordCount: number;
  totalWordCount: number;
  truncatedForAnalysis: boolean;
  warnings: string[];
}

export interface ReverseBookImportResult {
  workspace: BookWorkspaceState;
  detectedMode: 'chapters' | 'outline';
  importedChapterCount: number;
  draftCharacterCount: number;
  loreCandidateCount: number;
  timelineEventCount: number;
  foreshadowingCount: number;
  upcomingChapterCount: number;
  truncatedForAnalysis: boolean;
  warnings: string[];
  costUsd: number;
}

export interface ReplanProposalForeshadowingAction {
  action: 'plant' | 'hint' | 'resolve';
  title: string;
  note: string;
}

export type VolumePacingStyle = 'balanced' | 'accelerate' | 'breathe';

export type ReplanOperationType = 'update' | 'insert_after' | 'split' | 'merge';

export interface ReplanProposalItem {
  chapterId: string;
  chapterIndex: number;
  operation?: ReplanOperationType;
  originalTitle: string;
  proposedTitle: string;
  originalOutlineBrief: string;
  proposedOutlineBrief: string;
  changeReason: string;
  featuredCharacterNames: string[];
  chapterHook: string;
  foreshadowingActions: ReplanProposalForeshadowingAction[];
  secondaryTitle?: string;
  secondaryOutlineBrief?: string;
  secondaryChapterHook?: string;
  secondaryFeaturedCharacterNames?: string[];
  secondaryForeshadowingActions?: ReplanProposalForeshadowingAction[];
  mergedChapterId?: string;
  secondaryOriginalTitle?: string;
  secondaryOriginalOutlineBrief?: string;
  insertedChapterId?: string;
  decision: ReplanItemDecision;
}

export interface ReplanProposalRecord {
  id: string;
  volumeId: string;
  triggerChapterIndex: number;
  startChapterIndex: number;
  endChapterIndex: number;
  rationale: string;
  itemsJson: string;
  status: ReplanProposalStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ForeshadowingRecord {
  id: string;
  title: string;
  description: string;
  importance: ForeshadowingImportance;
  plantedChapterIndex: number;
  targetResolveVolume: number | null;
  resolvedChapterIndex: number | null;
  status: ForeshadowingStatus;
  relatedCharacterIdsJson: string;
  lastReferencedChapter: number;
}

export interface TimelineEventRecord {
  id: string;
  chapterIndex: number;
  storyTimeLabel: string;
  location: string;
  eventSummary: string;
  participantsJson: string;
  storyDayOffset?: number | null;
  timeSlot?: string | null;
}

export interface ArcChunkSummaryRecord {
  id: string;
  volumeId: string;
  startChapter: number;
  endChapter: number;
  summaryText: string;
  createdAt: number;
}

export interface MemoryChunkRecord {
  id: string;
  sourceType: MemoryChunkSourceType;
  sourceId: string;
  chapterIndex: number;
  chunkText: string;
  segmentedTokens: string;
  embeddingModel: string | null;
  embeddingDim: number | null;
  embeddingBlob: Uint8Array | null;
}

export interface PipelineRunRecord {
  id: string;
  volumeId: string;
  startChapterIndex: number;
  endChapterIndex: number;
  currentChapterIndex: number;
  currentStage: PipelineStage;
  status: PipelineRunStatus;
  pauseReason: string | null;
  retryCount: number;
  spentUsd: number;
  createdAt: number;
  updatedAt: number;
}

export interface CharacterRelationship {
  targetId: string;
  attitudeScore: number;
  label: string;
  note: string;
}

export interface CharacterDynamicState {
  id: string;
  characterId: string;
  effectiveChapterIndex: number;
  location: string;
  powerRealm: string;
  physicalMentalStatus: string;
  inventory: string[];
  relationships: CharacterRelationship[];
  knownSecrets: string[];
  permanentTraits?: string[];
  asymmetricBeliefs?: AsymmetricBelief[];
  isAlive: boolean;
  sourceChapterId: string | null;
  createdAt: number;
}

export interface RelationshipDeltaInput {
  targetCharacterId: string;
  attitudeDelta: number;
  newLabel: string;
  reason: string;
}

export interface ChapterCharacterDelta {
  characterId: string;
  location?: string | null;
  powerRealm?: string | null;
  physicalMentalStatus?: string | null;
  isAlive?: boolean | null;
  inventoryAdd?: string[];
  inventoryRemove?: string[];
  relationshipChanges?: RelationshipDeltaInput[];
  newlyLearnedSecrets?: string[];
  permanentTraitsAdd?: string[];
  asymmetricBeliefs?: AsymmetricBelief[];
  uniqueItemTransfers?: Array<{
    itemName: string;
    action: 'acquire' | 'lose' | 'transfer';
    description?: string;
  }>;
}

export interface RollbackReport {
  targetChapterIndex: number;
  deletedSnapshots: number;
  deletedTimelineEvents: number;
  deletedForeshadowing: number;
  reopenedForeshadowing: number;
  clampedForeshadowingReferences: number;
  deletedMemoryChunks: number;
  deletedArcSummaries: number;
  resetChapters: number;
  deletedChapterVersions: number;
  resetVolumes: number;
  deletedDraftCharacters?: number;
  deletedLoreCandidates?: number;
  deletedReplanProposals?: number;
}

export type RetrievalMode = 'hybrid' | 'fts_fallback';

export type ContextPriorityTier = 'P0' | 'P1' | 'P2' | 'P3';

export interface ContextManifestItem {
  id: string;
  tier: ContextPriorityTier;
  sourceType:
    | 'style_and_rules'
    | 'chapter_mission'
    | 'prev_chapter_tail'
    | 'character_snapshot'
    | 'volume_goal'
    | 'foreshadowing'
    | 'lore_constant'
    | 'lore_triggered'
    | 'summary_recent_chapter'
    | 'summary_arc_chunk'
    | 'summary_volume'
    | 'rag_chunk';
  label: string;
  tokenCount: number;
  reason: string;
  metadata?: Record<string, unknown>;
}

export interface ContextManifestDroppedItem {
  id: string;
  tier: ContextPriorityTier;
  sourceType: ContextManifestItem['sourceType'];
  label: string;
  tokenCount: number;
  dropReason: 'budget_exceeded' | 'deduplicated' | 'spoiler_locked';
}

export interface ContextManifest {
  chapterIndex: number;
  totalBudgetTokens: number;
  totalUsedTokens: number;
  retrievalMode: RetrievalMode;
  retrievalNotice?: string;
  tierUsage: {
    p0: number;
    p1: number;
    p2: number;
    p3: number;
  };
  includedCharacterSnapshots: Array<{
    characterId: string;
    name: string;
    effectiveChapterIndex: number;
    tokenCount: number;
  }>;
  triggeredLoreEntries: Array<{
    loreId: string;
    title: string;
    depth: number;
    matchedKeys: string[];
    constant: boolean;
    tokenCount: number;
  }>;
  rollingSummaries: {
    recentChapters: number[];
    arcChunks: Array<{ startChapter: number; endChapter: number }>;
    volumeSummaries: number[];
  };
  ragChunks: Array<{
    chunkId: string;
    chapterIndex: number;
    sourceType: MemoryChunkSourceType;
    score: number;
    tokenCount: number;
  }>;
  foreshadowingIds: string[];
  items: ContextManifestItem[];
  droppedItems: ContextManifestDroppedItem[];
}

export interface StyleGuardReport {
  passed: boolean;
  wordCount: number;
  bannedPhraseHits: Array<{
    phrase: string;
    count: number;
    positions: number[];
  }>;
  povIssues: Array<{
    kind: 'first_person_leak' | 'second_person_leak' | 'omniscient_mind_read';
    excerpt: string;
    position: number;
    message: string;
  }>;
  repetitionIssues: Array<{
    kind:
      | 'consecutive_paragraph_openers'
      | 'repeated_sentence_endings'
      | 'repeated_phrase';
    token: string;
    count: number;
    message: string;
  }>;
  wordCountDeviation?: {
    targetWords: number;
    actualWords: number;
    ratioDelta: number;
    withinTolerance: boolean;
  };
  warnings: string[];
}

export type StyleSampleTag =
  | 'general'
  | 'dialogue'
  | 'action'
  | 'psychology'
  | 'environment'
  | 'intrigue';

export interface StyleSampleRecord {
  id: string;
  title: string;
  sceneTag: StyleSampleTag;
  content: string;
  sourceChapterIndex: number | null;
  pinned: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface VolumePacingPoint {
  chapterId: string;
  chapterIndex: number;
  title: string;
  status: ChapterStatus;
  wordCount: number;
  wordRatio: number;
  criticScore: number | null;
  criticPassed: boolean | null;
  betaReaderScore?: number | null;
  betaReaderDropOffRisk?: 'low' | 'medium' | 'high' | null;
  dimensions: {
    world: number;
    character: number;
    pacing: number;
    style: number;
  } | null;
  foreshadowingPlanted: number;
  foreshadowingResolved: number;
  isWordDip: boolean;
  isScoreDip: boolean;
}

export interface VolumePacingReport {
  volumeId: string;
  targetChapterWords: number;
  totalWrittenChapters: number;
  totalWords: number;
  avgWords: number;
  avgCriticScore: number | null;
  avgBetaReaderScore?: number | null;
  minCriticScore: number | null;
  maxCriticScore: number | null;
  overdueForeshadowingCount: number;
  longestUnresolvedGap: number;
  points: VolumePacingPoint[];
}

export type PromptTemplateKey =
  | 'architect_world_and_master_outline'
  | 'architect_volume_and_chapter_arcs'
  | 'chapter_beat_planner'
  | 'prose_scene_writer'
  | 'consistency_and_style_critic'
  | 'post_chapter_state_extractor'
  | 'beta_reader_review';

export type PromptPresetId =
  | 'baseline'
  | 'qidian_heavy'
  | 'fanqie_fast'
  | 'jinjiang_emotion';

export interface PromptTemplateRecord {
  promptKey: PromptTemplateKey;
  scope: 'builtin' | 'global' | 'book';
  presetId: PromptPresetId;
  systemTemplate: string;
  userTemplate: string;
  versionNo: number;
  note: string;
  updatedAt: number;
}

export interface PromptTemplateHistoryRecord {
  id: string;
  promptKey: PromptTemplateKey;
  scope: 'global' | 'book';
  presetId: PromptPresetId;
  versionNo: number;
  systemTemplate: string;
  userTemplate: string;
  note: string;
  createdAt: number;
}

export interface PromptLibraryEntryView {
  promptKey: PromptTemplateKey;
  title: string;
  role: AgentRole | 'beta_reader';
  description: string;
  variables: string[];
  stableSystemVariables: string[];
  active: PromptTemplateRecord;
  builtin: PromptTemplateRecord;
  hasGlobalOverride: boolean;
  hasBookOverride: boolean;
}

export interface CrossChapterMotifHit {
  phrase: string;
  chapterCount: number;
  totalCount: number;
  sampleChapterIndices: number[];
  alreadyBanned: boolean;
  suggestedBan: boolean;
}

export interface CharacterVoiceMetric {
  characterId: string;
  name: string;
  dialogueLineCount: number;
  avgSentenceChars: number;
  exclamationRate: number;
  questionRate: number;
  topParticles: string[];
}

export interface StyleFingerprintReport {
  analyzedChapterCount: number;
  totalProseChars: number;
  sentenceCount: number;
  avgSentenceLength: number;
  sentenceLengthStdDev: number;
  shortSentenceRatio: number;
  longSentenceRatio: number;
  dialogueRatio: number;
  longParagraphCount: number;
  longParagraphRatio: number;
  longParagraphThresholdChars: number;
  platformPreset: ExportPlatformPreset;
  voiceMetrics: CharacterVoiceMetric[];
  voiceUniformityWarning: string | null;
}

export interface StyleAuditV2Report {
  checkedAt: number;
  bookId: string;
  platformPreset: ExportPlatformPreset;
  scannedChapters: number[];
  motifs: CrossChapterMotifHit[];
  fingerprint: StyleFingerprintReport;
  styleDriftSimilarity: number | null;
  warnings: string[];
}

export interface BetaReaderDimensionScores {
  opening_grip: number;
  anticipation_tension: number;
  payoff_density: number;
  hook_strength: number;
}

export interface BetaReaderReport {
  total_score: number;
  platform_taste: ExportPlatformPreset;
  is_golden_three: boolean;
  drop_off_risk: 'low' | 'medium' | 'high';
  dimension_scores: BetaReaderDimensionScores;
  reader_verdict: string;
  suggestions: string[];
  blocked?: boolean;
}

export interface BetaReaderSettings {
  enabled: boolean;
  platformTaste: ExportPlatformPreset;
  blockingThreshold: number | null;
  role: 'extractor' | 'planner' | 'critic';
}

export interface RerankerBindingStatus {
  binding: ModelBinding | null;
  enabled: boolean;
  providerName: string | null;
}

export type ExportPlatformPreset = 'standard' | 'qidian' | 'fanqie' | 'jinjiang';

export interface ExportPreflightWarning {
  chapterIndex: number;
  chapterTitle: string;
  kind: 'markdown_leftover' | 'placeholder' | 'ai_meta' | 'long_paragraph' | 'blank_lines';
  message: string;
}

export interface BookWorkspaceState {
  book: BookRecord;
  volumes: VolumeRecord[];
  chapters: ChapterRecord[];
  characters: CharacterRecord[];
  loreEntries: LoreEntryRecord[];
  loreCandidates: LoreCandidateRecord[];
  foreshadowing: ForeshadowingRecord[];
  timelineEvents: TimelineEventRecord[];
  arcChunkSummaries: ArcChunkSummaryRecord[];
  replanProposals: ReplanProposalRecord[];
  pipelineRuns: PipelineRunRecord[];
  styleSamples: StyleSampleRecord[];
}

export interface LoreTestMatchResult {
  constantEntries: Array<{
    loreId: string;
    title: string;
    depth: number;
    matchedKeys: string[];
    tokenCount: number;
  }>;
  dynamicEntries: Array<{
    loreId: string;
    title: string;
    depth: number;
    matchedKeys: string[];
    tokenCount: number;
  }>;
  spoilerLockedIds: string[];
  matchedCharacters: Array<{
    characterId: string;
    name: string;
    matchedTerms: string[];
  }>;
}

export interface ConnectionTestSummary {
  ok: boolean;
  providerId: string;
  model: string;
  latencyMs: number;
  replyPreview?: string;
  errorMessage?: string;
  errorCode?: string;
}

export interface ProviderModelInfo {
  id: string;
  displayName?: string;
  ownedBy?: string;
  isEmbedding?: boolean;
}

export interface ModelListSummary {
  ok: boolean;
  providerId: string;
  models: ProviderModelInfo[];
  latencyMs: number;
  errorMessage?: string;
  errorCode?: string;
}

export interface EmbeddingBindingStatus {
  binding: ModelBinding | null;
  effectiveMode: RetrievalMode;
  notice: string;
}

export interface AiRuntimeSettings {
  sessionLimitCooldownMs: number;
  interStageDelayMs: number;
  betaReader?: BetaReaderSettings;
}

export interface McpServerStatus {
  running: boolean;
  endpoint: string | null;
  token: string | null;
  requestCount: number;
  tools: string[];
  lastError: string | null;
}

export type SwipeNodeType = 'golden_opening' | 'volume_hook' | 'critic_repair';

export type WorkshopChatMode = 'brainstorm' | 'character_interview';

export interface WorkshopChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChapterSwipeCandidate {
  id: string;
  label: string;
  contentMd: string;
  wordCount: number;
  modelUsed: string;
  costUsd: number;
}

export interface SeriesRecord {
  id: string;
  name: string;
  description: string;
  sharedTimelineJson: string;
  createdAt: number;
  updatedAt: number;
}

export interface SeriesBookLink {
  seriesId: string;
  bookId: string;
  readingOrder: number;
  roleLabel: string;
  addedAt: number;
}

export interface SeriesWithBooks extends SeriesRecord {
  books: SeriesBookLink[];
}

export interface GeminiContextCacheRecord {
  name: string;
  providerId: string;
  model: string;
  bookId: string;
  tokenCount: number;
  expiresAt: number;
  createdAt: number;
}

export interface BatchJobRecord {
  id: string;
  bookId: string;
  volumeId: string;
  providerType: 'openai' | 'gemini';
  status: 'exported' | 'submitted' | 'completed' | 'failed';
  jsonlPath: string;
  chapterCount: number;
  estimatedCostUsd: number;
  createdAt: number;
  updatedAt: number;
}

export interface OffPeakWindowStatus {
  isOffPeak: boolean;
  windowLabel: string;
  minutesUntilNextChange: number;
  nextTransitionIso: string;
  recommendation: string;
}

export interface WebDavConfigMeta {
  endpointUrl: string;
  username: string;
  hasPassword: boolean;
  remoteDir: string;
  autoSyncEnabled: boolean;
}

export interface WebDavSyncFileInfo {
  name: string;
  href: string;
  sizeBytes: number;
  lastModified: string;
}

export interface AnfSkillPackImportResult {
  pack: StyleSkillPackRecord;
  mergedBannedPhrases: number;
  importedPromptCount: number;
}

export interface ImageGenResult {
  mimeType: 'image/png' | 'image/svg+xml';
  base64: string;
  usedFallback: boolean;
  modelUsed: string;
  note: string;
}

export interface AppUpdateStatus {
  state: 'dev_disabled' | 'idle' | 'checking' | 'available' | 'up_to_date' | 'downloaded' | 'error';
  currentVersion: string;
  availableVersion: string | null;
  message: string;
  releaseNotes?: string | null;
  releaseUrl?: string | null;
  checksumHint?: string | null;
}

export interface OffPeakScheduleStatus {
  status: 'idle' | 'waiting' | 'triggered' | 'cancelled';
  bookId: string | null;
  volumeId: string | null;
  nextStartIso: string | null;
  delayMs: number;
  message: string;
}

export interface BatchImportResult {
  importedCount: number;
  skippedCount: number;
  errors: string[];
  updatedChapterIds: string[];
}

export interface ManuscriptExportResult {
  fileName: string;
  mimeType: string;
  contentBase64: string;
  byteLength: number;
  chapterCount: number;
  totalWords: number;
  format: 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'opml' | 'bible_md';
  volumeCount?: number;
  fileCount?: number;
  isArchive?: boolean;
  archiveEntries?: string[];
  bibleStats?: {
    characterCount: number;
    loreCount: number;
    foreshadowingCount: number;
    timelineCount: number;
  };
  preflightWarnings?: ExportPreflightWarning[];
}

export type BookBackupReason = 'manual' | 'pre_batch' | 'quit' | 'pre_restore';

export interface BookBackupRecord {
  fileName: string;
  filePath: string;
  reason: BookBackupReason;
  sizeBytes: number;
  createdAt: number;
}

export interface BookBackupsListResult {
  backupsDir: string;
  maxKeep: number;
  backups: BookBackupRecord[];
}

export interface RestoreBookBackupResult {
  workspace: BookWorkspaceState;
  restoredFrom: string;
  safetyBackup: BookBackupRecord | null;
  backups: BookBackupRecord[];
}

export interface AnfbookManifestFile {
  path: string;
  sha256: string;
  byteLength: number;
}

export interface AnfbookManifest {
  format: 'ai-novel-factory-archive';
  schemaVersion: 1;
  appVersion: string;
  exportedAt: number;
  bookId: string;
  title: string;
  genrePreset: string;
  chapterCount: number;
  wordCount: number;
  includedBackups: boolean;
  includedCharacterCards: boolean;
  files: AnfbookManifestFile[];
}

export interface ExportBookArchiveResult {
  filePath: string;
  byteLength: number;
  manifest: AnfbookManifest;
}

export interface ImportBookArchiveResult {
  workspace: BookWorkspaceState;
  manifest: AnfbookManifest;
  restoredBackupsCount: number;
  restoredCharacterCardsCount: number;
}

export type SearchMatchField = 'prose' | 'title' | 'outline';

export interface CrossChapterMatchSnippet {
  field: SearchMatchField;
  index: number;
  matchLength: number;
  before: string;
  matchText: string;
  after: string;
}

export interface CrossChapterSearchHit {
  chapterId: string;
  volumeId: string;
  volumeIndex: number;
  volumeTitle: string;
  chapterIndex: number;
  chapterTitle: string;
  status: ChapterStatus;
  activeVersionId: string | null;
  wordCount: number;
  proseMatches: number;
  titleMatches: number;
  outlineMatches: number;
  totalMatches: number;
  snippets: CrossChapterMatchSnippet[];
  truncatedSnippets: number;
}

export interface CrossChapterSearchResult {
  query: string;
  matchCase: boolean;
  includeTitles: boolean;
  includeOutlines: boolean;
  totalChaptersMatched: number;
  totalMatches: number;
  hits: CrossChapterSearchHit[];
}

export interface CrossChapterReplaceResult {
  query: string;
  replaceWith: string;
  chaptersUpdated: number;
  proseChaptersUpdated: number;
  metadataChaptersUpdated: number;
  totalReplacements: number;
  updatedChapterIds: string[];
  newVersionIds: Record<string, string>;
  vectorReindexNeededChapterIds?: string[];
  skippedChapters: Array<{ chapterId: string; chapterIndex: number; reason: string }>;
}

export type VectorIndexRebuildMode = 'missing_or_stale' | 'all' | 'chapters';

export interface VectorIndexStatus {
  bookId: string;
  effectiveMode: 'hybrid' | 'fts_fallback';
  boundModel: string | null;
  boundProviderName: string | null;
  totalChunks: number;
  indexedChunks: number;
  missingChunks: number;
  staleModelChunks: number;
  pendingChapterIds: string[];
  isRebuilding: boolean;
}

export interface VectorIndexRebuildProgressEvent {
  bookId: string;
  jobId: string;
  status: 'running' | 'completed' | 'cancelled' | 'degraded' | 'failed';
  mode: VectorIndexRebuildMode;
  totalChunks: number;
  processedChunks: number;
  updatedChunks: number;
  failedBatches: number;
  message?: string;
  timestamp: number;
}

export interface VectorIndexRebuildResult {
  bookId: string;
  jobId: string;
  status: 'completed' | 'cancelled' | 'degraded';
  mode: VectorIndexRebuildMode;
  totalChunks: number;
  processedChunks: number;
  updatedChunks: number;
  failedBatches: number;
  message: string;
}

export type PartialRewriteMode =
  | 'polish'
  | 'expand'
  | 'tighten'
  | 'vivid'
  | 'rewrite';

export interface PartialRewriteResult {
  rewrittenText: string;
  modelUsed: string;
  usage: TokenUsage;
  costUsd: number;
}

export interface ReextractChapterStateResult {
  chapter: ChapterRecord;
  updatedSnapshotCount: number;
  createdDraftCharacterCount: number;
  plantedForeshadowingCount: number;
  updatedForeshadowingCount: number;
  createdLoreCandidateCount: number;
  createdLoreUpdateCandidateCount: number;
  indexedChunkCount: number;
  skippedReferences: string[];
  costUsd: number;
  usage: TokenUsage;
}

export interface StorageInfo {
  defaultBooksRootDir: string;
  userDataDir: string;
  globalDbPath: string;
}

export interface PreviewVolumeChapterDraft {
  chapterIndex: number;
  title: string;
  outlineBrief: string;
  chapterHook: string;
  featuredCharacterNames: string[];
  foreshadowingActions: ChapterForeshadowingAction[];
  mode: 'new' | 'overwrite';
  existingChapterId?: string;
}

export type NovelFactoryApi = {
  healthPing: (payload: { clientTime: number }) => Promise<{
    ok: true;
    serverTime: number;
    electronVersion: string;
    nodeVersion: string;
    platform: string;
  }>;
  getAppInfo: () => Promise<{
    name: string;
    version: string;
    isPackaged: boolean;
  }>;
  getStorageInfo: () => Promise<StorageInfo>;
  setDefaultBooksDir: (input: { dirPath: string }) => Promise<StorageInfo>;
  selectFolder: (input?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectBookFile: (input?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectTextFiles: (input?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; files: SelectedTextFile[] }>;
  selectArchiveSavePath: (input?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectArchiveOpenPath: (input?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  revealPath: (input: { path: string }) => Promise<{ ok: true }>;
  setWindowTheme: (input: { theme: 'dark' | 'light' }) => Promise<{ ok: true }>;

  // Book workspace
  listBooks: () => Promise<BookIndexRecord[]>;
  createBook: (input: {
    title: string;
    parentDir?: string;
    genrePreset?: GenrePresetId;
    povMode?: PovMode;
    targetTotalWords?: number;
    targetChapterWords?: number;
    styleProfile?: {
      toneDescription?: string;
      fewShotSamples?: string[];
      bannedPhrases?: string[];
    };
  }) => Promise<BookWorkspaceState>;
  openBook: (input: { bookId: string }) => Promise<BookWorkspaceState>;
  openExistingBook: (input: { path: string }) => Promise<BookWorkspaceState>;
  previewBookImport: (input: {
    files?: ImportTextFileInput[];
    rawText?: string;
    mode?: ImportSourceMode;
  }) => Promise<ImportPreviewResult>;
  importBookFromText: (input: {
    title: string;
    parentDir?: string;
    genrePreset?: GenrePresetId;
    povMode?: PovMode;
    targetTotalWords?: number;
    targetChapterWords?: number;
    files?: ImportTextFileInput[];
    rawText?: string;
    mode?: ImportSourceMode;
    upcomingChapterCount?: number;
  }) => Promise<ReverseBookImportResult>;
  auditConsistency: (input: {
    bookId: string;
    overdueChapterThreshold?: number;
  }) => Promise<ConsistencyAuditReport>;
  getBookState: (input: { bookId: string }) => Promise<BookWorkspaceState>;
  updateBook: (input: {
    bookId: string;
    title?: string;
    genrePreset?: GenrePresetId;
    povMode?: PovMode;
    targetTotalWords?: number;
    targetChapterWords?: number;
    styleProfile?: {
      toneDescription?: string;
      fewShotSamples?: string[];
      bannedPhrases?: string[];
    };
  }) => Promise<BookRecord>;
  exportManuscript: (input: {
    bookId: string;
    format: 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'opml' | 'bible_md';
    volumeId?: string;
    includeUnwrittenOutline?: boolean;
    splitByVolume?: boolean;
    splitByChapter?: boolean;
    indentParagraphs?: boolean;
    platformPreset?: ExportPlatformPreset;
    authorName?: string;
    coverImageBase64?: string;
    coverImageMimeType?: 'image/png' | 'image/jpeg';
  }) => Promise<ManuscriptExportResult>;
  listBookBackups: (input: { bookId: string }) => Promise<BookBackupsListResult>;
  createBookBackup: (input: {
    bookId: string;
    reason?: 'manual';
  }) => Promise<{ backup: BookBackupRecord; backups: BookBackupRecord[]; maxKeep: number }>;
  restoreBookBackup: (input: {
    bookId: string;
    fileName: string;
  }) => Promise<RestoreBookBackupResult>;
  exportBookArchive: (input: {
    bookId: string;
    outputPath: string;
    includeBackups?: boolean;
    includeCharacterCards?: boolean;
  }) => Promise<ExportBookArchiveResult>;
  importBookArchive: (input: {
    archivePath: string;
    parentDir?: string;
  }) => Promise<ImportBookArchiveResult>;
  searchAcrossChapters: (input: {
    bookId: string;
    query: string;
    matchCase?: boolean;
    includeTitles?: boolean;
    includeOutlines?: boolean;
  }) => Promise<CrossChapterSearchResult>;
  replaceAcrossChapters: (input: {
    bookId: string;
    query: string;
    replaceWith: string;
    matchCase?: boolean;
    includeTitles?: boolean;
    includeOutlines?: boolean;
    chapterIds: string[];
    expectedVersionIds?: Record<string, string | null>;
  }) => Promise<CrossChapterReplaceResult>;
  getVectorIndexStatus: (input: { bookId: string }) => Promise<VectorIndexStatus>;
  rebuildVectorIndex: (input: {
    bookId: string;
    mode?: VectorIndexRebuildMode;
    chapterIds?: string[];
  }) => Promise<VectorIndexRebuildResult>;
  cancelVectorIndexRebuild: (input: {
    bookId: string;
  }) => Promise<{ ok: true; cancelled: boolean }>;
  onVectorIndexProgress: (
    listener: (event: VectorIndexRebuildProgressEvent) => void
  ) => () => void;

  // Architect & approval gates
  generateBlueprint: (input: {
    bookId: string;
    userPremise: string;
    estimatedVolumes?: number;
  }) => Promise<BookWorkspaceState>;
  updateMasterOutline: (input: {
    bookId: string;
    worldRulesJson?: string;
    masterOutlineJson?: string;
    keepApproved?: boolean;
  }) => Promise<BookRecord>;
  approveMasterOutline: (input: { bookId: string }) => Promise<BookRecord>;
  createVolume: (input: {
    bookId: string;
    volumeIndex?: number;
    title: string;
    arcGoal?: string;
    transitionHook?: string;
    budgetLimitUsd?: number | null;
  }) => Promise<VolumeRecord>;
  generateVolumeChapters: (input: {
    bookId: string;
    volumeId: string;
    chapterCount: number;
    startChapterIndex?: number;
    transitionHook?: string;
    pacingStyle?: VolumePacingStyle;
    batchFocus?: string;
    previewOnly?: boolean;
  }) => Promise<{
    volume: VolumeRecord;
    chapters: ChapterRecord[];
    previewChapters?: PreviewVolumeChapterDraft[];
  }>;
  commitVolumeChapters: (input: {
    bookId: string;
    volumeId: string;
    chapters: Array<{
      chapterIndex: number;
      title: string;
      outlineBrief: string;
      chapterHook?: string;
      featuredCharacterNames?: string[];
      foreshadowingActions?: ChapterForeshadowingAction[];
    }>;
    keepApproved?: boolean;
  }) => Promise<{ volume: VolumeRecord; chapters: ChapterRecord[] }>;
  updateVolume: (input: {
    bookId: string;
    volumeId: string;
    title?: string;
    arcGoal?: string;
    outlineJson?: string;
    outlineStatus?: ApprovalStatus;
    budgetLimitUsd?: number | null;
  }) => Promise<VolumeRecord>;
  approveVolume: (input: {
    bookId: string;
    volumeId: string;
  }) => Promise<VolumeRecord>;
  createChapter: (input: {
    bookId: string;
    volumeId: string;
    chapterIndex?: number;
    title: string;
    outlineBrief?: string;
  }) => Promise<ChapterRecord>;
  updateChapterOutline: (input: {
    bookId: string;
    chapterId: string;
    title?: string;
    outlineBrief?: string;
    chapterHook?: string;
    featuredCharactersJson?: string;
    foreshadowingActionsJson?: string;
    beatsJson?: string;
  }) => Promise<ChapterRecord>;

  // Studio & chapter operations
  listChaptersByVolume: (input: {
    bookId: string;
    volumeId: string;
  }) => Promise<ChapterRecord[]>;
  getChapterDetail: (input: {
    bookId: string;
    chapterId: string;
  }) => Promise<{
    chapter: ChapterRecord;
    activeVersion: ChapterVersionRecord | null;
    versions: ChapterVersionRecord[];
  }>;
  listChapterVersions: (input: {
    bookId: string;
    chapterId: string;
  }) => Promise<ChapterVersionRecord[]>;
  saveHumanEdit: (input: {
    bookId: string;
    chapterId: string;
    contentMd: string;
    source?: 'human_edit' | 'partial_regen';
    modelUsed?: string;
    tokenUsage?: TokenUsage;
  }) => Promise<{ chapter: ChapterRecord; version: ChapterVersionRecord }>;
  partialRewrite: (input: {
    bookId: string;
    chapterId: string;
    fullContentMd: string;
    selectedText: string;
    selectionStart: number;
    selectionEnd: number;
    mode?: PartialRewriteMode;
    instruction?: string;
  }) => Promise<PartialRewriteResult>;
  reextractChapterState: (input: {
    bookId: string;
    chapterId: string;
  }) => Promise<ReextractChapterStateResult>;
  switchChapterVersion: (input: {
    bookId: string;
    chapterId: string;
    versionId: string;
  }) => Promise<ChapterRecord>;
  rollbackToChapter: (input: {
    bookId: string;
    targetChapterIndex: number;
    resetChapters?: boolean;
    deleteFutureVersions?: boolean;
  }) => Promise<RollbackReport>;
  forceApproveChapter: (input: {
    bookId: string;
    chapterId: string;
    runId?: string;
  }) => Promise<{ chapter: ChapterRecord; run: PipelineRunRecord | null }>;
  runSingleChapter: (input: {
    bookId: string;
    chapterId: string;
    startStage?: PipelineStage;
    humanFeedback?: string;
    options?: {
      passThreshold?: number;
      maxCriticRetries?: number;
      inputBudgetTokens?: number;
      segmentedThresholdWords?: number;
      wordToleranceRatio?: number;
      autoExpandUnderLength?: boolean;
      enforceMinWords?: boolean;
      minChapterWords?: number;
      interStageDelayMs?: number;
    };
  }) => Promise<{
    runId: string;
    status: 'finalized' | 'paused_critic' | 'paused_budget' | 'paused_user';
    chapter: ChapterRecord;
    version: ChapterVersionRecord | null;
    pauseReason: string | null;
    spentUsd: number;
  }>;

  // Codex, dual-layer character cards & ledgers
  listCharacters: (input: { bookId: string }) => Promise<CharacterRecord[]>;
  upsertCharacter: (input: {
    bookId: string;
    id?: string;
    name: string;
    aliasesJson?: string;
    roleTier?: RoleTier;
    coreCardV2Json: string;
    arcPlanJson?: string;
    isActive?: boolean;
    isDraft?: boolean;
    sourceChapterIndex?: number | null;
  }) => Promise<CharacterRecord>;
  promoteCharacterDraft: (input: {
    bookId: string;
    characterId: string;
  }) => Promise<CharacterRecord>;
  deleteCharacterDraft: (input: {
    bookId: string;
    characterId: string;
  }) => Promise<{ ok: true; deletedCharacterId: string }>;
  getCharacterSnapshots: (input: {
    bookId: string;
    characterId: string;
  }) => Promise<CharacterSnapshotRecord[]>;
  importCharacterV2Json: (input: {
    bookId: string;
    jsonText: string;
    characterId?: string;
    roleTier?: RoleTier;
  }) => Promise<{
    character: CharacterRecord;
    importedLoreCount: number;
  }>;
  importCharacterV2Png: (input: {
    bookId: string;
    pngBase64: string;
    characterId?: string;
    roleTier?: RoleTier;
  }) => Promise<{
    character: CharacterRecord;
    importedLoreCount: number;
  }>;
  exportCharacterV2Json: (input: {
    bookId: string;
    characterId: string;
    asOfChapterIndex?: number;
  }) => Promise<{ jsonText: string }>;
  exportCharacterV2Png: (input: {
    bookId: string;
    characterId: string;
    asOfChapterIndex?: number;
  }) => Promise<{ pngBase64: string }>;
  listLoreEntries: (input: { bookId: string }) => Promise<LoreEntryRecord[]>;
  upsertLoreEntry: (input: {
    bookId: string;
    id?: string;
    category: LoreCategory;
    title: string;
    keysJson?: string;
    secondaryKeysJson?: string;
    content: string;
    constant?: boolean;
    selective?: boolean;
    insertionOrder?: number;
    unlockedChapterIndex?: number;
    enabled?: boolean;
    ownerCharacterId?: string | null;
    v2MetaJson?: string;
  }) => Promise<LoreEntryRecord>;
  testLoreMatch: (input: {
    bookId: string;
    seedText: string;
    currentChapterIndex: number;
  }) => Promise<LoreTestMatchResult>;
  listLoreCandidates: (input: {
    bookId: string;
    status?: LoreCandidateStatus;
  }) => Promise<LoreCandidateRecord[]>;
  reviewLoreCandidate: (input: {
    bookId: string;
    candidateId: string;
    action: 'approve' | 'reject';
    mergeIntoLoreId?: string;
    title?: string;
    category?: LoreCategory;
    keysJson?: string;
    secondaryKeysJson?: string;
    appendKeysJson?: string;
    content?: string;
    constant?: boolean;
    selective?: boolean;
    insertionOrder?: number;
    unlockedChapterIndex?: number;
    reviewNote?: string;
  }) => Promise<{
    candidate: LoreCandidateRecord;
    loreEntry: LoreEntryRecord | null;
  }>;
  checkLoreCandidateSimilarities: (input: {
    bookId: string;
    threshold?: number;
  }) => Promise<LoreSimilarityCheckResult>;
  batchReviewLoreCandidates: (input: {
    bookId: string;
    candidateIds: string[];
    action: 'approve' | 'reject';
    reviewNote?: string;
  }) => Promise<{
    reviewedCount: number;
    createdLoreCount: number;
    skipped: Array<{ candidateId: string; reason: string }>;
  }>;
  generateReplanProposal: (input: {
    bookId: string;
    volumeId: string;
    triggerChapterIndex?: number;
    maxChapters?: number;
    userInstruction?: string;
  }) => Promise<{
    proposal: ReplanProposalRecord | null;
    rationale: string;
    skippedChapterIndices: number[];
    costUsd: number;
  }>;
  listReplanProposals: (input: {
    bookId: string;
    volumeId?: string;
    status?: ReplanProposalStatus;
  }) => Promise<ReplanProposalRecord[]>;
  resolveReplanProposal: (input: {
    bookId: string;
    proposalId: string;
    decisions: Array<{
      chapterId: string;
      action: 'apply' | 'reject';
      title?: string;
      outlineBrief?: string;
      forceOverwrite?: boolean;
    }>;
  }) => Promise<{
    proposal: ReplanProposalRecord;
    updatedChapters: ChapterRecord[];
  }>;
  listForeshadowing: (input: { bookId: string }) => Promise<ForeshadowingRecord[]>;
  upsertForeshadowing: (input: {
    bookId: string;
    id?: string;
    title: string;
    description: string;
    importance?: ForeshadowingImportance;
    plantedChapterIndex: number;
    targetResolveVolume: number | null;
    resolvedChapterIndex: number | null;
    status?: ForeshadowingStatus;
    relatedCharacterIdsJson?: string;
    lastReferencedChapter: number;
  }) => Promise<ForeshadowingRecord>;
  listTimelineEvents: (input: {
    bookId: string;
    maxChapterIndex?: number;
  }) => Promise<TimelineEventRecord[]>;
  listStyleSamples: (input: { bookId: string }) => Promise<StyleSampleRecord[]>;
  upsertStyleSample: (input: {
    bookId: string;
    id?: string;
    title: string;
    sceneTag: StyleSampleTag;
    content: string;
    sourceChapterIndex?: number | null;
    pinned?: boolean;
    enabled?: boolean;
  }) => Promise<StyleSampleRecord>;
  deleteStyleSample: (input: {
    bookId: string;
    sampleId: string;
  }) => Promise<{ ok: true; deletedSampleId: string }>;

  // Narrative DNA skill packs
  listStyleSkillPacks: () => Promise<StyleSkillPackRecord[]>;
  deconstructNarrativeDna: (input: {
    name: string;
    sourceTitle: string;
    genreHint?: string;
    sourceText: string;
    useLlm?: boolean;
    bookId?: string | null;
  }) => Promise<StyleSkillPackRecord>;
  importStyleSkillPackJson: (input: {
    rawJson: string;
  }) => Promise<StyleSkillPackRecord>;
  exportStyleSkillPackJson: (input: {
    packId: string;
  }) => Promise<{ json: string; suggestedFileName: string }>;
  mountStyleSkillPackToBook: (input: {
    bookId: string;
    packId: string;
  }) => Promise<{ addedSamples: number; mergedBannedPhrases: number }>;
  deleteStyleSkillPack: (input: {
    packId: string;
  }) => Promise<{ ok: true }>;

  // Unique items ledger
  listUniqueItems: (input: { bookId: string }) => Promise<UniqueItemRecord[]>;
  upsertUniqueItem: (input: {
    bookId: string;
    item: Omit<UniqueItemRecord, 'updatedAt'>;
  }) => Promise<UniqueItemRecord>;
  deleteUniqueItem: (input: {
    bookId: string;
    itemId: string;
  }) => Promise<{ ok: true }>;

  // SillyTavern CCv3 character card export/import
  importCharacterV3Json: (input: {
    bookId: string;
    rawJson: string;
    unlockedChapterIndex?: number;
  }) => Promise<{ character: CharacterRecord; importedLoreCount: number }>;
  exportCharacterV3Json: (input: {
    bookId: string;
    characterId: string;
    includeWorldBook?: boolean;
  }) => Promise<{ json: string; suggestedFileName: string }>;

  // Built-in local MCP Server
  getMcpServerStatus: () => Promise<McpServerStatus>;
  startMcpServer: (input?: { port?: number }) => Promise<McpServerStatus>;
  stopMcpServer: () => Promise<McpServerStatus>;

  // Critical-node multi-candidate Swipes
  generateChapterSwipes: (input: {
    bookId: string;
    chapterId: string;
    nodeType: SwipeNodeType;
    count?: number;
    instruction?: string;
  }) => Promise<ChapterSwipeCandidate[]>;
  adoptChapterSwipe: (input: {
    bookId: string;
    chapterId: string;
    contentMd: string;
    modelUsed?: string;
  }) => Promise<ChapterVersionRecord>;

  // Git-friendly plain-text mirror archive
  exportGitMirror: (input: { bookId: string }) => Promise<ManuscriptExportResult>;

  // V6 P1: Workshop Chat & CodeMirror Ghost Text completion
  workshopChatSend: (input: {
    bookId: string;
    mode: WorkshopChatMode;
    chapterIndex: number;
    characterId?: string | null;
    messages: WorkshopChatMessage[];
  }) => Promise<{ reply: string; modelUsed: string; costUsd: number }>;
  workshopCreateLoreCandidate: (input: {
    bookId: string;
    chapterIndex: number;
    chapterId?: string | null;
    title: string;
    category?: LoreCategory;
    content: string;
  }) => Promise<LoreCandidateRecord>;

  // V6 P2: Series shared universe
  listSeries: () => Promise<SeriesWithBooks[]>;
  upsertSeries: (input: {
    id?: string;
    name: string;
    description?: string;
    sharedTimelineJson?: string;
  }) => Promise<SeriesRecord>;
  deleteSeries: (input: { seriesId: string }) => Promise<{ ok: true }>;
  linkBookToSeries: (input: {
    seriesId: string;
    bookId: string;
    readingOrder?: number;
    roleLabel?: string;
  }) => Promise<{ ok: true }>;
  unlinkBookFromSeries: (input: {
    seriesId: string;
    bookId: string;
  }) => Promise<{ ok: true }>;
  syncEntitiesBetweenBooks: (input: {
    sourceBookId: string;
    targetBookId: string;
    characterIds?: string[];
    loreIds?: string[];
  }) => Promise<{ syncedCharacters: number; syncedLore: number; skippedDuplicates: number }>;

  // V6 P2: Off-peak scheduler, Gemini cache registry & Batch JSONL jobs
  getOffPeakStatus: () => Promise<OffPeakWindowStatus>;
  listGeminiCaches: (input?: { bookId?: string }) => Promise<GeminiContextCacheRecord[]>;
  cleanupExpiredGeminiCaches: () => Promise<{ removedCount: number }>;
  listBatchJobs: (input?: { bookId?: string }) => Promise<BatchJobRecord[]>;
  exportVolumeBatchJsonl: (input: {
    bookId: string;
    volumeId: string;
    providerType?: 'openai' | 'gemini';
  }) => Promise<BatchJobRecord>;

  // V6 P2: .anfskill ZIP pack
  exportAnfSkillPack: (input: {
    packId: string;
    bookId?: string;
  }) => Promise<{ fileName: string; base64: string; byteLength: number }>;
  importAnfSkillPack: (input: {
    base64: string;
    mergeBannedPhrases?: boolean;
  }) => Promise<AnfSkillPackImportResult>;

  // V6 P2: WebDAV encrypted sync
  getWebDavConfig: () => Promise<WebDavConfigMeta>;
  saveWebDavConfig: (input: {
    endpointUrl: string;
    username: string;
    password?: string | null;
    remoteDir: string;
    autoSyncEnabled: boolean;
  }) => Promise<WebDavConfigMeta>;
  testWebDavConnection: () => Promise<{ ok: boolean; status: number; message: string }>;
  uploadBookToWebDav: (input: { bookId: string }) => Promise<{
    ok: boolean;
    remotePath: string;
    byteLength: number;
  }>;
  listWebDavRemoteFiles: () => Promise<WebDavSyncFileInfo[]>;

  // V6 P2: AI Cover / Portrait image generation
  generateImageAsset: (input: {
    kind: 'cover' | 'portrait';
    prompt: string;
    title?: string;
    subtitle?: string;
    providerId?: string;
    model?: string;
  }) => Promise<ImageGenResult>;
  updateCharacterRelationship: (input: {
    bookId: string;
    fromCharacterId: string;
    toCharacterId: string;
    asOfChapterIndex: number;
    label: string;
    attitudeScore: number;
  }) => Promise<CharacterSnapshotRecord>;

  // V7 P0 Batch 1: CharX UI, Character avatar PNG & traits/beliefs snapshot CRUD
  importCharacterCharx: (input: {
    bookId: string;
    base64: string;
    unlockedChapterIndex?: number;
  }) => Promise<{ character: CharacterRecord; importedLoreCount: number; hasAvatar: boolean }>;
  exportCharacterCharx: (input: {
    bookId: string;
    characterId: string;
    includeWorldBook?: boolean;
  }) => Promise<{ base64: string; suggestedFileName: string; byteLength: number }>;
  setCharacterAvatar: (input: {
    bookId: string;
    characterId: string;
    pngBase64: string;
  }) => Promise<CharacterRecord>;
  updateCharacterSnapshotMeta: (input: {
    bookId: string;
    characterId: string;
    effectiveChapterIndex: number;
    permanentTraits: string[];
    asymmetricBeliefs: AsymmetricBelief[];
  }) => Promise<CharacterSnapshotRecord>;

  // V6 P3: Windows auto-updater (electron-updater)
  getUpdateStatus: () => Promise<AppUpdateStatus>;
  checkForUpdates: () => Promise<AppUpdateStatus>;
  installUpdateNow: () => Promise<{ ok: boolean; message: string }>;

  // V7 P1: Workshop outline proposal, Story Canvas reorder, Batch JSONL import & Off-Peak auto-run
  workshopCreateOutlineProposal: (input: {
    bookId: string;
    chapterId: string;
    proposedOutlineBrief: string;
    changeReason?: string;
  }) => Promise<ReplanProposalRecord>;
  swapChapterOrder: (input: {
    bookId: string;
    volumeId: string;
    sourceChapterId: string;
    targetChapterId: string;
  }) => Promise<{ ok: true }>;
  importBatchResultJsonl: (input: {
    bookId: string;
    rawJsonl: string;
    jobId?: string;
  }) => Promise<BatchImportResult>;
  getOffPeakSchedule: () => Promise<OffPeakScheduleStatus>;
  scheduleOffPeakRun: (input: {
    bookId: string;
    volumeId: string;
  }) => Promise<OffPeakScheduleStatus>;
  cancelOffPeakRun: () => Promise<OffPeakScheduleStatus>;
  ghostCompleteProse: (input: {
    bookId: string;
    chapterId: string;
    prefixText: string;
  }) => Promise<{ completion: string; modelUsed: string; costUsd: number }>;
  getVolumePacing: (input: {
    bookId: string;
    volumeId: string;
    passThreshold?: number;
  }) => Promise<VolumePacingReport>;
  auditStyleV2: (input: {
    bookId: string;
    recentChaptersLimit?: number;
    platformPreset?: ExportPlatformPreset;
  }) => Promise<StyleAuditV2Report>;
  addBannedPhrase: (input: {
    bookId: string;
    phrase: string;
  }) => Promise<{ bannedPhrases: string[] }>;

  // Prompt Library
  listPromptTemplates: (input?: {
    bookId?: string | null;
  }) => Promise<PromptLibraryEntryView[]>;
  savePromptTemplate: (input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }) => Promise<PromptTemplateRecord>;
  resetPromptTemplate: (input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
  }) => Promise<{ ok: true }>;
  applyPromptPreset: (input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    presetId: PromptPresetId;
  }) => Promise<{ appliedCount: number }>;
  listPromptHistory: (input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
  }) => Promise<PromptTemplateHistoryRecord[]>;
  rollbackPromptTemplate: (input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
    historyId: string;
  }) => Promise<PromptTemplateRecord>;

  // Batch pipeline runner
  startPipeline: (input: {
    bookId: string;
    volumeId: string;
    startChapterIndex: number;
    endChapterIndex: number;
    options?: {
      passThreshold?: number;
      maxCriticRetries?: number;
      inputBudgetTokens?: number;
      segmentedThresholdWords?: number;
      wordToleranceRatio?: number;
      autoExpandUnderLength?: boolean;
      enforceMinWords?: boolean;
      minChapterWords?: number;
      interStageDelayMs?: number;
    };
  }) => Promise<PipelineRunRecord>;
  pausePipeline: (input: {
    bookId: string;
    runId: string;
  }) => Promise<PipelineRunRecord>;
  resumePipeline: (input: {
    bookId: string;
    runId: string;
    action?: 'continue' | 'force_approve' | 'retry_critic' | 'retry_write';
    humanFeedback?: string;
    newBudgetLimitUsd?: number | null;
    options?: {
      passThreshold?: number;
      maxCriticRetries?: number;
      inputBudgetTokens?: number;
      segmentedThresholdWords?: number;
      wordToleranceRatio?: number;
      autoExpandUnderLength?: boolean;
      enforceMinWords?: boolean;
      minChapterWords?: number;
      interStageDelayMs?: number;
    };
  }) => Promise<PipelineRunRecord>;
  getPipelineRun: (input: {
    bookId: string;
    runId: string;
  }) => Promise<PipelineRunRecord | null>;
  listPipelineRuns: (input: {
    bookId: string;
    volumeId?: string;
  }) => Promise<PipelineRunRecord[]>;
  onPipelineEvent: (listener: (event: Record<string, unknown>) => void) => () => void;

  // AI providers, routes, pricing & usage
  listProviders: () => Promise<ProviderProfileMeta[]>;
  saveProvider: (input: {
    id: string;
    name: string;
    providerType: ProviderType;
    baseUrl?: string | null;
    apiKey?: string | null;
    timeoutMs?: number;
    extraHeaders?: Record<string, string>;
    isEnabled?: boolean;
  }) => Promise<ProviderProfileMeta>;
  deleteProvider: (input: { providerId: string }) => Promise<{ ok: true }>;
  listRoutes: () => Promise<AgentRouteConfig[]>;
  saveRoute: (input: AgentRouteConfig) => Promise<AgentRouteConfig>;
  getEmbeddingBinding: () => Promise<EmbeddingBindingStatus>;
  saveEmbeddingBinding: (input: {
    binding: ModelBinding | null;
  }) => Promise<EmbeddingBindingStatus>;
  getRerankerBinding: () => Promise<RerankerBindingStatus>;
  saveRerankerBinding: (input: {
    binding: ModelBinding | null;
  }) => Promise<RerankerBindingStatus>;
  getRuntimeSettings: () => Promise<AiRuntimeSettings>;
  saveRuntimeSettings: (input: AiRuntimeSettings) => Promise<AiRuntimeSettings>;
  testConnection: (input: {
    binding: ModelBinding;
  }) => Promise<ConnectionTestSummary>;
  listModels: (input: {
    providerId: string;
  }) => Promise<ModelListSummary>;
  listPricing: () => Promise<
    Array<{
      providerType: ProviderType;
      modelPattern: string;
      pricing: ModelPricing;
    }>
  >;
  savePricing: (input: {
    providerType: ProviderType;
    modelPattern: string;
    pricing: ModelPricing;
  }) => Promise<{ ok: true }>;
  getUsageSummary: (input?: {
    bookId?: string;
    sinceMs?: number;
  }) => Promise<UsageSummary>;
  listUsageLogs: (input?: { limit?: number }) => Promise<UsageLogRecord[]>;
};
