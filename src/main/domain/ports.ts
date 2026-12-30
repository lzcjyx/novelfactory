import type { z } from 'zod';
import type {
  AgentRole,
  AgentRouteConfig,
  ArcChunkSummaryRecord,
  BatchJobRecord,
  BookIndexRecord,
  BookRecord,
  ChapterRecord,
  ChapterStatus,
  ChapterVersionRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ForeshadowingRecord,
  GeminiContextCacheRecord,
  LoreActivationState,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreEntryRecord,
  MemoryChunkRecord,
  MemoryChunkSourceType,
  ModelBinding,
  ModelPricing,
  PipelineRunRecord,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  ProviderModelInfo,
  ProviderProfileMeta,
  ProviderType,
  ReplanProposalRecord,
  ReplanProposalStatus,
  RetrievalMode,
  RollbackReport,
  SamplingOptions,
  SeriesBookLink,
  SeriesRecord,
  SeriesWithBooks,
  StyleSampleRecord,
  StyleSkillPackRecord,
  ThinkingOptions,
  TimelineEventRecord,
  TokenUsage,
  UniqueItemRecord,
  UsageLogRecord,
  UsageSummary,
  VolumeRecord
} from '@shared/types/domain';

export interface RuntimeInfoPort {
  getVersions(): {
    electronVersion: string;
    nodeVersion: string;
    platform: string;
  };
  getAppMeta(): {
    name: string;
    version: string;
    isPackaged: boolean;
  };
}

export interface ClockPort {
  nowMs(): number;
}

export interface SecretVaultPort {
  isEncryptionAvailable(): boolean;
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
  encryptAsync?(plaintext: string): Promise<string>;
  decryptAsync?(ciphertext: string): Promise<{ plaintext: string; reEncryptedCiphertext: string | null }>;
  evictCachedCiphertext?(ciphertext: string): void;
  clearCache?(): void;
}

export interface ProviderRuntimeConfig {
  id: string;
  name: string;
  providerType: ProviderType;
  baseUrl: string | null;
  apiKey: string | null;
  timeoutMs: number;
  extraHeaders: Record<string, string>;
  isEnabled: boolean;
}

export interface SaveProviderInput {
  id: string;
  name: string;
  providerType: ProviderType;
  baseUrl?: string | null;
  /**
   * Plaintext API key to encrypt at rest.
   * Pass undefined to preserve existing encrypted key; pass null to clear it.
   */
  apiKey?: string | null;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
  isEnabled?: boolean;
}

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmBaseRequest {
  systemPrompt?: string;
  userPrompt?: string;
  messages?: LlmChatMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  thinking?: ThinkingOptions;
  enableCacheControl?: boolean;
  cachedContentName?: string;
  samplingOptions?: SamplingOptions;
  abortSignal?: AbortSignal;
  metadata?: {
    bookId?: string;
    chapterId?: string;
    pipelineRunId?: string;
    agentRole?: AgentRole;
  };
}

export interface LlmTextResponse {
  text: string;
  reasoningText?: string;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  finishReason?: string;
}

export type LlmStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'usage'; usage: TokenUsage; costUsd: number }
  | { type: 'done'; result: LlmTextResponse };

export interface LlmStructuredJsonRequest<T> extends LlmBaseRequest {
  schema: z.ZodType<T>;
  /**
   * Optional explicit Gemini OpenAPI/Type schema object (e.g., built with `@google/genai` `Type`).
   * If omitted, GeminiAdapter derives JSON Schema automatically from `schema`.
   */
  geminiSchema?: unknown;
  schemaName?: string;
  schemaDescription?: string;
  /**
   * Optional narrow normalizer invoked only when initial strict Zod validation fails.
   */
  normalize?: (parsed: unknown) => unknown;
}

export interface LlmStructuredJsonResponse<T> {
  data: T;
  rawText: string;
  repaired: boolean;
  reasoningText?: string;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  finishReason?: string;
}

export interface LlmEmbedRequest {
  texts: string[];
  taskType?: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY' | 'SEMANTIC_SIMILARITY';
  outputDimensionality?: number;
  abortSignal?: AbortSignal;
  metadata?: {
    bookId?: string;
    chapterId?: string;
    pipelineRunId?: string;
  };
}

export interface LlmEmbedResponse {
  vectors: Float32Array[];
  dimensions: number;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
}

export interface AiProviderAdapterPort {
  supports(providerType: ProviderType): boolean;
  generateText(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmBaseRequest
  ): Promise<LlmTextResponse>;
  generateStream(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmBaseRequest
  ): AsyncIterable<LlmStreamEvent>;
  generateStructuredJson<T>(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmStructuredJsonRequest<T>
  ): Promise<LlmStructuredJsonResponse<T>>;
  embedContent(
    provider: ProviderRuntimeConfig,
    binding: ModelBinding,
    request: LlmEmbedRequest
  ): Promise<LlmEmbedResponse>;
  listModels?(
    provider: ProviderRuntimeConfig,
    abortSignal?: AbortSignal
  ): Promise<ProviderModelInfo[]>;
}

export interface UsageRecordInput {
  bookId?: string | null;
  chapterId?: string | null;
  pipelineRunId?: string | null;
  agentRole: AgentRole | 'embedding' | 'connection_test';
  providerId: string;
  model: string;
  usage: TokenUsage;
  costUsd: number;
  durationMs: number;
  success: boolean;
  errorCode?: string | null;
}

export interface UsageRecorderPort {
  recordUsage(input: UsageRecordInput): void;
}

export interface PricingLookupPort {
  getPricing(providerType: ProviderType, model: string): ModelPricing;
}

export interface GlobalRepositoryPort extends UsageRecorderPort, PricingLookupPort {
  transaction<T>(fn: () => T): T;
  getSetting<T = unknown>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
  listSettings(): Record<string, unknown>;

  saveProvider(input: SaveProviderInput): ProviderProfileMeta;
  saveProviderAsync?(input: SaveProviderInput): Promise<ProviderProfileMeta>;
  warmSecretVaultAsync?(): Promise<{ warmed: number; rotated: number }>;
  listProviders(): ProviderProfileMeta[];
  getProviderMeta(id: string): ProviderProfileMeta | null;
  getDecryptedProvider(id: string): ProviderRuntimeConfig | null;
  deleteProvider(id: string): void;

  upsertAgentRoute(route: AgentRouteConfig): void;
  getAgentRoute(role: AgentRole): AgentRouteConfig | null;
  listAgentRoutes(): AgentRouteConfig[];

  upsertPricing(
    providerType: ProviderType,
    modelPattern: string,
    pricing: ModelPricing
  ): void;
  listPricing(): Array<{
    providerType: ProviderType;
    modelPattern: string;
    pricing: ModelPricing;
  }>;

  upsertBookIndex(entry: BookIndexRecord): void;
  listBooksIndex(): BookIndexRecord[];
  deleteBookIndex(bookId: string): void;

  listUsageLogs(limit?: number): UsageLogRecord[];
  getUsageSummary(filter?: { bookId?: string; sinceMs?: number }): UsageSummary;

  listPromptTemplates?(): PromptTemplateRecord[];
  getPromptTemplate?(promptKey: PromptTemplateKey): PromptTemplateRecord | null;
  savePromptTemplate?(input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord;
  deletePromptTemplate?(promptKey: PromptTemplateKey): number;
  listPromptTemplateHistory?(
    promptKey: PromptTemplateKey
  ): PromptTemplateHistoryRecord[];
  getPromptTemplateHistoryById?(
    historyId: string
  ): PromptTemplateHistoryRecord | null;

  listStyleSkillPacks?(): StyleSkillPackRecord[];
  getStyleSkillPack?(packId: string): StyleSkillPackRecord | null;
  saveStyleSkillPack?(
    input: Omit<StyleSkillPackRecord, 'createdAt' | 'updatedAt'>
  ): StyleSkillPackRecord;
  deleteStyleSkillPack?(packId: string): number;

  listSeries?(): SeriesWithBooks[];
  upsertSeries?(input: {
    id: string;
    name: string;
    description: string;
    sharedTimelineJson: string;
  }): SeriesRecord;
  deleteSeries?(seriesId: string): number;
  linkBookToSeries?(link: Omit<SeriesBookLink, 'addedAt'>): void;
  unlinkBookFromSeries?(seriesId: string, bookId: string): number;

  listGeminiCaches?(bookId?: string): GeminiContextCacheRecord[];
  upsertGeminiCache?(record: Omit<GeminiContextCacheRecord, 'createdAt'>): GeminiContextCacheRecord;
  deleteExpiredGeminiCaches?(nowMs: number): number;
  deleteGeminiCacheByName?(name: string): number;

  listBatchJobs?(bookId?: string): BatchJobRecord[];
  upsertBatchJob?(record: Omit<BatchJobRecord, 'createdAt' | 'updatedAt'>): BatchJobRecord;
}

export interface BookRepositoryPort {
  transaction<T>(fn: () => T): T;
  createBook(input: Omit<BookRecord, 'createdAt' | 'updatedAt'>): BookRecord;
  getBook(bookId: string): BookRecord | null;
  updateBook(
    bookId: string,
    patch: Partial<Omit<BookRecord, 'id' | 'createdAt'>>
  ): BookRecord;

  createVolume(volume: VolumeRecord): VolumeRecord;
  getVolume(volumeId: string): VolumeRecord | null;
  listVolumes(bookId: string): VolumeRecord[];
  updateVolume(
    volumeId: string,
    patch: Partial<Omit<VolumeRecord, 'id' | 'bookId' | 'volumeIndex'>>
  ): VolumeRecord;

  createChapter(
    chapter: Omit<ChapterRecord, 'createdAt' | 'updatedAt'>
  ): ChapterRecord;
  getChapter(chapterId: string): ChapterRecord | null;
  getChapterByIndex(chapterIndex: number): ChapterRecord | null;
  listChaptersByVolume(volumeId: string): ChapterRecord[];
  listChaptersByBook(bookId: string): ChapterRecord[];
  listChaptersBefore(chapterIndex: number, limit?: number): ChapterRecord[];
  updateChapter(
    chapterId: string,
    patch: Partial<
      Pick<
        ChapterRecord,
        | 'title'
        | 'outlineBrief'
        | 'chapterHook'
        | 'featuredCharactersJson'
        | 'foreshadowingActionsJson'
        | 'beatsJson'
        | 'activeVersionId'
        | 'status'
        | 'summaryShort'
        | 'wordCount'
      >
    >
  ): ChapterRecord;
  updateChapterStatus(chapterId: string, status: ChapterStatus): void;
  deleteChapter?(chapterId: string): number;
  shiftChapterIndicesAfter?(
    bookId: string,
    afterChapterIndex: number,
    delta: number
  ): Array<{ id: string; volumeId: string; oldIndex: number; newIndex: number }>;
  setActiveChapterVersion(chapterId: string, versionId: string): void;

  createChapterVersion(
    version: Omit<ChapterVersionRecord, 'versionNo' | 'createdAt'> & {
      versionNo?: number;
    }
  ): ChapterVersionRecord;
  updateChapterVersionCriticReport(
    versionId: string,
    criticReportJson: string
  ): void;
  getChapterVersion(versionId: string): ChapterVersionRecord | null;
  listChapterVersions(chapterId: string): ChapterVersionRecord[];

  upsertCharacter(
    character: Omit<CharacterRecord, 'createdAt' | 'updatedAt'>
  ): CharacterRecord;
  getCharacter(characterId: string): CharacterRecord | null;
  listCharacters(): CharacterRecord[];
  deleteCharacter(characterId: string): number;

  upsertCharacterSnapshot(
    snapshot: Omit<CharacterSnapshotRecord, 'createdAt'>
  ): CharacterSnapshotRecord;
  getLatestSnapshotBeforeChapter(
    characterId: string,
    chapterIndex: number
  ): CharacterSnapshotRecord | null;
  listCharacterSnapshots(characterId: string): CharacterSnapshotRecord[];
  listLatestSnapshotsBeforeChapter(
    chapterIndex: number
  ): CharacterSnapshotRecord[];
  deleteCharacterSnapshotsByChapter(
    chapterIndex: number,
    sourceChapterId?: string
  ): number;

  upsertLoreEntry(entry: LoreEntryRecord): LoreEntryRecord;
  listLoreEntries(): LoreEntryRecord[];
  listLoreEntriesByCharacter(characterId: string): LoreEntryRecord[];
  deleteLoreEntriesByCharacter(characterId: string): number;

  upsertLoreCandidate(
    candidate: Omit<LoreCandidateRecord, 'createdAt' | 'updatedAt'>
  ): LoreCandidateRecord;
  getLoreCandidate(candidateId: string): LoreCandidateRecord | null;
  listLoreCandidates(status?: LoreCandidateStatus): LoreCandidateRecord[];
  deletePendingLoreCandidatesByChapter(
    chapterIndex: number,
    sourceChapterId?: string
  ): number;

  upsertReplanProposal(
    proposal: Omit<ReplanProposalRecord, 'createdAt' | 'updatedAt'>
  ): ReplanProposalRecord;
  getReplanProposal(proposalId: string): ReplanProposalRecord | null;
  listReplanProposals(filter?: {
    volumeId?: string;
    status?: ReplanProposalStatus;
  }): ReplanProposalRecord[];

  upsertForeshadowing(entry: ForeshadowingRecord): ForeshadowingRecord;
  listForeshadowing(): ForeshadowingRecord[];

  createTimelineEvent(event: TimelineEventRecord): TimelineEventRecord;
  listTimelineEvents(maxChapterIndex?: number): TimelineEventRecord[];
  deleteTimelineEventsByChapter(chapterIndex: number): number;

  createArcChunkSummary(
    summary: Omit<ArcChunkSummaryRecord, 'createdAt'>
  ): ArcChunkSummaryRecord;
  listArcChunkSummaries(volumeId: string): ArcChunkSummaryRecord[];
  listAllArcChunkSummaries(): ArcChunkSummaryRecord[];

  upsertMemoryChunk(chunk: MemoryChunkRecord): MemoryChunkRecord;
  getMemoryChunk(chunkId: string): MemoryChunkRecord | null;
  getMemoryChunksByIds(ids: string[]): MemoryChunkRecord[];
  listMemoryChunks(filter?: {
    maxChapterIndex?: number;
    minChapterIndex?: number;
    sourceTypes?: MemoryChunkSourceType[];
  }): MemoryChunkRecord[];
  deleteMemoryChunksBySource(
    sourceType: MemoryChunkSourceType,
    sourceId: string
  ): number;
  searchMemoryChunksFts(
    ftsQuery: string,
    limit?: number,
    filter?: {
      maxChapterIndex?: number;
      minChapterIndex?: number;
      excludeChapterIndices?: number[];
      excludeLoreIds?: string[];
      sourceTypes?: MemoryChunkSourceType[];
    }
  ): Array<{
    chunkId: string;
    rank: number;
  }>;

  rollbackToChapter(
    chapterIndex: number,
    options?: {
      resetChapters?: boolean;
      deleteFutureVersions?: boolean;
    }
  ): RollbackReport;

  upsertPipelineRun(
    run: Omit<PipelineRunRecord, 'createdAt' | 'updatedAt'>
  ): PipelineRunRecord;
  getPipelineRun(runId: string): PipelineRunRecord | null;
  listPipelineRuns(volumeId?: string): PipelineRunRecord[];

  listStyleSamples?(): StyleSampleRecord[];
  upsertStyleSample?(
    sample: Omit<StyleSampleRecord, 'createdAt' | 'updatedAt'>
  ): StyleSampleRecord;
  deleteStyleSample?(sampleId: string): number;

  listPromptOverrides?(): PromptTemplateRecord[];
  getPromptOverride?(promptKey: PromptTemplateKey): PromptTemplateRecord | null;
  savePromptOverride?(input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord;
  deletePromptOverride?(promptKey: PromptTemplateKey): number;
  listPromptOverrideHistory?(
    promptKey: PromptTemplateKey
  ): PromptTemplateHistoryRecord[];
  getPromptOverrideHistoryById?(
    historyId: string
  ): PromptTemplateHistoryRecord | null;

  listUniqueItems?(): UniqueItemRecord[];
  upsertUniqueItem?(
    item: Omit<UniqueItemRecord, 'updatedAt'>
  ): UniqueItemRecord;
  deleteUniqueItem?(itemId: string): number;

  getLoreActivationStateMap?(): Record<string, LoreActivationState>;
  saveLoreActivationStateMap?(state: Readonly<Record<string, LoreActivationState>>): void;
}

export interface LlmClientPort {
  generateTextForRole(
    role: AgentRole,
    request: LlmBaseRequest
  ): Promise<LlmTextResponse>;
  generateStructuredJsonForRole<T>(
    role: AgentRole,
    request: LlmStructuredJsonRequest<T>
  ): Promise<LlmStructuredJsonResponse<T>>;
  generateStreamForRole(
    role: AgentRole,
    request: LlmBaseRequest
  ): AsyncIterable<LlmStreamEvent>;
}

export interface MemoryChunkPrepareInput {
  sourceType: MemoryChunkSourceType;
  sourceId: string;
  chapterIndex: number;
  text: string;
  extraTerms?: readonly string[];
  maxChunkChars?: number;
  overlapChars?: number;
  bestEffortEmbedding?: boolean;
  abortSignal?: AbortSignal;
}

export interface MemoryChunkBuilderPort {
  prepareTextChunks(input: MemoryChunkPrepareInput): Promise<MemoryChunkRecord[]>;
}

export interface EmbeddingClientPort {
  readonly model: string;
  embed(
    texts: string[],
    taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY',
    abortSignal?: AbortSignal
  ): Promise<Float32Array[]>;
}

export interface RerankResultItem {
  index: number;
  relevanceScore: number;
}

export interface RerankerClientPort {
  readonly model: string;
  rerank(
    query: string,
    documents: string[],
    topN: number,
    abortSignal?: AbortSignal
  ): Promise<RerankResultItem[]>;
}

export interface PromptTemplateResolverPort {
  resolve(promptKey: PromptTemplateKey): {
    systemTemplate: string;
    userTemplate: string;
    presetId: PromptPresetId;
    scope: 'builtin' | 'global' | 'book';
  } | null;
}

export interface MemoryRetrievalQuery {
  queryText: string;
  currentChapterIndex: number;
  excludeChapterIndices?: number[];
  excludeLoreIds?: string[];
  entityTerms?: string[];
  foreshadowingHints?: Array<{
    id: string;
    title: string;
    plantedChapterIndex: number;
    lastReferencedChapter: number;
    relatedEntityTerms?: string[];
    keywords?: string[];
  }>;
  topK?: number;
  abortSignal?: AbortSignal;
}

export interface MemoryRetrievalHit {
  chunk: MemoryChunkRecord;
  score: number;
  reasons: string[];
  ftsRank?: number;
  cosineSimilarity?: number;
}

export interface MemoryRetrievalResult {
  mode: RetrievalMode;
  notice?: string;
  hits: MemoryRetrievalHit[];
}

export interface MemoryRetrieverPort {
  retrieve(query: MemoryRetrievalQuery): Promise<MemoryRetrievalResult>;
}

export interface LoreSimilarityMatch {
  loreId: string;
  title: string;
  score: number;
  model: string;
}

export interface LoreSimilarityPort {
  findSimilarFormalLore(
    candidates: ReadonlyArray<{
      title: string;
      content: string;
      keys?: readonly string[];
    }>,
    options?: {
      threshold?: number;
      embedMissingFormalLore?: boolean;
      abortSignal?: AbortSignal;
    }
  ): Promise<Array<LoreSimilarityMatch | null>>;
}
