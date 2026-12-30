import type {
  AgentRole,
  AsymmetricBelief,
  BookRecord,
  ChapterRecord,
  ChapterStatus,
  CharacterRecord,
  ContextPriorityTier,
  ExportPlatformPreset,
  ForeshadowingImportance,
  ForeshadowingStatus,
  LoreCandidateRecord,
  LoreEntryRecord,
  MemoryChunkSourceType,
  PipelineRunStatus,
  PipelineStage,
  ReplanItemDecision,
  ReplanProposalStatus,
  RetrievalMode,
  StyleSampleTag,
  VolumeRecord
} from './domainCore';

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
  tokenModelFamily?: string;
  tokenBaselineUsedTokens?: number;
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
