import type {
  ApprovalStatus,
  BookIndexRecord,
  BookRecord,
  ChapterForeshadowingAction,
  ChapterRecord,
  ChapterVersionRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ExportPlatformPreset,
  GenrePresetId,
  ImportSourceMode,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreCategory,
  LoreEntryRecord,
  LoreSimilarityCheckResult,
  PipelineStage,
  PovMode,
  RoleTier,
  TokenUsage,
  VolumeRecord
} from './domainCore';
import type {
  BookWorkspaceState,
  ConsistencyAuditReport,
  ImportPreviewResult,
  ImportTextFileInput,
  PipelineRunRecord,
  ReverseBookImportResult,
  RollbackReport,
  SelectedTextFile,
  VolumePacingStyle
} from './domainPipelineAndMemory';
import type {
  BookBackupRecord,
  BookBackupsListResult,
  CrossChapterReplaceResult,
  CrossChapterSearchResult,
  ExportBookArchiveResult,
  ImportBookArchiveResult,
  ManuscriptExportResult,
  LoreTestMatchResult,
  PartialRewriteMode,
  PartialRewriteResult,
  PreviewVolumeChapterDraft,
  ReextractChapterStateResult,
  RestoreBookBackupResult,
  StorageInfo,
  VectorIndexRebuildMode,
  VectorIndexRebuildProgressEvent,
  VectorIndexRebuildResult,
  VectorIndexStatus
} from './domainEcosystem';

export type NovelFactoryApiCore = {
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
};
