import type {
  ChapterForeshadowingAction,
  ChapterRecord,
  ChapterStatus,
  ModelBinding,
  RetrievalMode,
  StyleSkillPackRecord,
  TokenUsage
} from './domainCore';
import type {
  BetaReaderSettings,
  BookWorkspaceState,
  ExportPreflightWarning
} from './domainPipelineAndMemory';

export interface RerankerBindingStatus {
  binding: ModelBinding | null;
  enabled: boolean;
  providerName: string | null;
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
  enableExplicitGeminiCache?: boolean;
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

export interface WebDavDownloadResult {
  ok: boolean;
  fileName: string;
  savedPath: string;
  byteLength: number;
  importedBookId?: string;
  importedTitle?: string;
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
  plantPausedChapters: number[];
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
