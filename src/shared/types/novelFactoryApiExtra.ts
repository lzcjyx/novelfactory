import type { LocalMirrorInput, LocalMirrorStatus } from '../contracts/localMirror';
import type {
  AdoptPromptTrial, PreparePromptTrial, PromptTrialPreview, PromptTrialRef, PromptTrialResult, RunPromptTrial
} from '../contracts/promptTrial';
import type {
  AgentRouteConfig,
  AsymmetricBelief,
  ChapterRecord,
  ChapterVersionRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ExportPlatformPreset,
  ForeshadowingImportance,
  ForeshadowingStatus,
  LoreCandidateRecord,
  LoreCategory,
  ModelBinding,
  ModelPricing,
  ProviderProfileMeta,
  ProviderType,
  ReplanProposalStatus,
  StyleSampleTag,
  StyleSkillPackRecord,
  UniqueItemRecord,
  UsageLogRecord,
  UsageSummary
} from './domainCore';
import type {
  ForeshadowingRecord,
  PipelineRunRecord,
  PromptLibraryEntryView,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  ReplanProposalRecord,
  StyleAuditV2Report,
  StyleSampleRecord,
  TimelineEventRecord,
  VolumePacingReport
} from './domainPipelineAndMemory';
import type {
  AiRuntimeSettings,
  AnfSkillPackImportResult,
  AppUpdateStatus,
  BatchImportResult,
  BatchJobRecord,
  ChapterSwipeCandidate,
  ConnectionTestSummary,
  EmbeddingBindingStatus,
  GeminiContextCacheRecord,
  ImageGenResult,
  ManuscriptExportResult,
  McpServerStatus,
  ModelListSummary,
  OffPeakScheduleStatus,
  OffPeakWindowStatus,
  RerankerBindingStatus,
  SeriesRecord,
  SeriesWithBooks,
  SwipeNodeType,
  WebDavConfigMeta,
  WebDavDownloadResult,
  WebDavSyncFileInfo,
  WorkshopChatMessage,
  WorkshopChatMode
} from './domainEcosystem';

export type NovelFactoryApiExtra = {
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
  localMirror: (input: LocalMirrorInput) => Promise<LocalMirrorStatus>;
  onLocalMirrorStatus: (listener: (status: LocalMirrorStatus) => void) => () => void;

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
  uploadBookToWebDav: (input: {
    bookId: string;
    format?: 'mirror' | 'anfbook';
  }) => Promise<{
    ok: boolean;
    remotePath: string;
    byteLength: number;
  }>;
  listWebDavRemoteFiles: () => Promise<WebDavSyncFileInfo[]>;
  downloadWebDavFile: (input: {
    fileName: string;
    importIfArchive?: boolean;
  }) => Promise<WebDavDownloadResult>;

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
  preparePromptTrial: (input: PreparePromptTrial) => Promise<PromptTrialPreview>;
  runPromptTrial: (input: RunPromptTrial) => Promise<PromptTrialResult>;
  cancelPromptTrial: (input: PromptTrialRef) => Promise<void>;
  adoptPromptTrial: (input: AdoptPromptTrial) => Promise<{ versionNo: number }>;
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
