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

export type RetrievalMode = 'hybrid' | 'fts_fallback';

export type ContextPriorityTier = 'P0' | 'P1' | 'P2' | 'P3';

export type StyleSampleTag =
  | 'general'
  | 'dialogue'
  | 'action'
  | 'psychology'
  | 'environment'
  | 'intrigue';

export type ExportPlatformPreset = 'standard' | 'qidian' | 'fanqie' | 'jinjiang';

export type ImportSourceMode = 'auto' | 'chapters' | 'outline';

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
