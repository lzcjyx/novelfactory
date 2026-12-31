import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS } from '@shared/contracts/channels';
import type { NovelFactoryApi } from '@shared/types/domain';

const api: NovelFactoryApi = {
  // Diagnostics & local storage / shell
  healthPing: (payload) => ipcRenderer.invoke(IPC_CHANNELS.HEALTH_PING, payload),
  getAppInfo: () => ipcRenderer.invoke(IPC_CHANNELS.APP_INFO),
  getStorageInfo: () => ipcRenderer.invoke(IPC_CHANNELS.STORAGE_GET_INFO),
  setDefaultBooksDir: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.STORAGE_SET_DEFAULT_DIR, input),
  selectFolder: (input) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_FOLDER, input),
  selectBookFile: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_BOOK_FILE, input),
  selectTextFiles: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_TEXT_FILES, input),
  selectArchiveSavePath: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_ARCHIVE_SAVE, input),
  selectArchiveOpenPath: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_ARCHIVE_OPEN, input),
  revealPath: (input) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_REVEAL_PATH, input),
  setWindowTheme: (input) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_THEME, input),

  // Book workspace
  listBooks: () => ipcRenderer.invoke(IPC_CHANNELS.BOOK_LIST),
  createBook: (input) => ipcRenderer.invoke(IPC_CHANNELS.BOOK_CREATE, input),
  openBook: (input) => ipcRenderer.invoke(IPC_CHANNELS.BOOK_OPEN, input),
  openExistingBook: (input) => ipcRenderer.invoke(IPC_CHANNELS.BOOK_OPEN_EXISTING, input),
  previewBookImport: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_PREVIEW_IMPORT, input),
  importBookFromText: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_IMPORT_REVERSE, input),
  auditConsistency: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_AUDIT_CONSISTENCY, input),
  getBookState: (input) => ipcRenderer.invoke(IPC_CHANNELS.BOOK_GET_STATE, input),
  updateBook: (input) => ipcRenderer.invoke(IPC_CHANNELS.BOOK_UPDATE, input),
  exportManuscript: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_EXPORT_MANUSCRIPT, input),
  listBookBackups: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_LIST_BACKUPS, input),
  createBookBackup: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_CREATE_BACKUP, input),
  restoreBookBackup: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_RESTORE_BACKUP, input),
  exportBookArchive: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_EXPORT_ARCHIVE, input),
  importBookArchive: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_IMPORT_ARCHIVE, input),
  searchAcrossChapters: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_SEARCH_CHAPTERS, input),
  replaceAcrossChapters: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_REPLACE_CHAPTERS, input),
  getVectorIndexStatus: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_GET_VECTOR_INDEX_STATUS, input),
  rebuildVectorIndex: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_REBUILD_VECTOR_INDEX, input),
  cancelVectorIndexRebuild: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_CANCEL_VECTOR_INDEX_REBUILD, input),
  getVolumePacing: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_GET_VOLUME_PACING, input),
  auditStyleV2: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_AUDIT_STYLE_V2, input),
  addBannedPhrase: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_ADD_BANNED_PHRASE, input),
  preparePromptTrial: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROMPT_TRIAL_PREPARE, input),
  runPromptTrial: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROMPT_TRIAL_RUN, input),
  cancelPromptTrial: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROMPT_TRIAL_CANCEL, input),
  adoptPromptTrial: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROMPT_TRIAL_ADOPT, input),
  listPromptTemplates: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROMPT_LIST, input),
  savePromptTemplate: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROMPT_SAVE, input),
  resetPromptTemplate: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROMPT_RESET, input),
  applyPromptPreset: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROMPT_APPLY_PRESET, input),
  listPromptHistory: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROMPT_LIST_HISTORY, input),
  rollbackPromptTemplate: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROMPT_ROLLBACK, input),
  listStyleSkillPacks: () => ipcRenderer.invoke(IPC_CHANNELS.DNA_LIST_PACKS),
  deconstructNarrativeDna: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DNA_DECONSTRUCT, input),
  importStyleSkillPackJson: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DNA_IMPORT_PACK, input),
  exportStyleSkillPackJson: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DNA_EXPORT_PACK, input),
  mountStyleSkillPackToBook: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DNA_MOUNT_TO_BOOK, input),
  deleteStyleSkillPack: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DNA_DELETE_PACK, input),
  listUniqueItems: (input) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_LIST, input),
  upsertUniqueItem: (input) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_UPSERT, input),
  deleteUniqueItem: (input) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_DELETE, input),
  importCharacterV3Json: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_IMPORT_V3_JSON, input),
  exportCharacterV3Json: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_EXPORT_V3_JSON, input),
  getMcpServerStatus: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_STATUS),
  startMcpServer: (input) => ipcRenderer.invoke(IPC_CHANNELS.MCP_START, input),
  stopMcpServer: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_STOP),
  generateChapterSwipes: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_GENERATE_SWIPES, input),
  adoptChapterSwipe: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_ADOPT_SWIPE, input),
  exportGitMirror: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BOOK_EXPORT_GIT_MIRROR, input),
  localMirror: (input) => ipcRenderer.invoke(IPC_CHANNELS.BOOK_LOCAL_MIRROR, input),
  onLocalMirrorStatus: (listener) => {
    const wrapped = (_event: IpcRendererEvent, data: Parameters<typeof listener>[0]) => listener(data);
    ipcRenderer.on(IPC_CHANNELS.BOOK_LOCAL_MIRROR_STATUS, wrapped);
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.BOOK_LOCAL_MIRROR_STATUS, wrapped); };
  },
  workshopChatSend: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSHOP_CHAT_SEND, input),
  workshopCreateLoreCandidate: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSHOP_CREATE_LORE_CANDIDATE, input),
  listSeries: () => ipcRenderer.invoke(IPC_CHANNELS.SERIES_LIST),
  upsertSeries: (input) => ipcRenderer.invoke(IPC_CHANNELS.SERIES_UPSERT, input),
  deleteSeries: (input) => ipcRenderer.invoke(IPC_CHANNELS.SERIES_DELETE, input),
  linkBookToSeries: (input) => ipcRenderer.invoke(IPC_CHANNELS.SERIES_LINK_BOOK, input),
  unlinkBookFromSeries: (input) => ipcRenderer.invoke(IPC_CHANNELS.SERIES_UNLINK_BOOK, input),
  syncEntitiesBetweenBooks: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.SERIES_SYNC_ENTITIES, input),
  getOffPeakStatus: () => ipcRenderer.invoke(IPC_CHANNELS.OFFPEAK_GET_STATUS),
  listGeminiCaches: (input) => ipcRenderer.invoke(IPC_CHANNELS.GEMINI_CACHE_LIST, input),
  cleanupExpiredGeminiCaches: () => ipcRenderer.invoke(IPC_CHANNELS.GEMINI_CACHE_CLEANUP),
  listBatchJobs: (input) => ipcRenderer.invoke(IPC_CHANNELS.BATCH_JOB_LIST, input),
  exportVolumeBatchJsonl: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BATCH_JOB_EXPORT_JSONL, input),
  exportAnfSkillPack: (input) => ipcRenderer.invoke(IPC_CHANNELS.ANFSKILL_EXPORT, input),
  importAnfSkillPack: (input) => ipcRenderer.invoke(IPC_CHANNELS.ANFSKILL_IMPORT, input),
  getWebDavConfig: () => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_GET_CONFIG),
  saveWebDavConfig: (input) => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_SAVE_CONFIG, input),
  testWebDavConnection: () => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_TEST),
  uploadBookToWebDav: (input) => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_UPLOAD_BOOK, input),
  listWebDavRemoteFiles: () => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_LIST_FILES),
  downloadWebDavFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_DOWNLOAD_FILE, input),
  generateImageAsset: (input) => ipcRenderer.invoke(IPC_CHANNELS.IMAGE_GEN_ASSET, input),
  updateCharacterRelationship: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_SNAPSHOT_UPDATE_REL, input),
  importCharacterCharx: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_IMPORT_CHARX, input),
  exportCharacterCharx: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_EXPORT_CHARX, input),
  setCharacterAvatar: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_SET_AVATAR, input),
  updateCharacterSnapshotMeta: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_SNAPSHOT_UPDATE_META, input),
  getUpdateStatus: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_STATUS),
  checkForUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),
  installUpdateNow: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL),
  workshopCreateOutlineProposal: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSHOP_CREATE_OUTLINE_PROPOSAL, input),
  swapChapterOrder: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_SWAP_ORDER, input),
  importBatchResultJsonl: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BATCH_JOB_IMPORT_RESULT, input),
  getOffPeakSchedule: () => ipcRenderer.invoke(IPC_CHANNELS.OFFPEAK_GET_SCHEDULE),
  scheduleOffPeakRun: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.OFFPEAK_SCHEDULE_RUN, input),
  cancelOffPeakRun: () => ipcRenderer.invoke(IPC_CHANNELS.OFFPEAK_CANCEL_RUN),
  ghostCompleteProse: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.STUDIO_GHOST_COMPLETE, input),
  onVectorIndexProgress: (listener) => {
    const wrapped = (
      _event: IpcRendererEvent,
      data: Parameters<typeof listener>[0]
    ) => {
      listener(data);
    };
    ipcRenderer.on(IPC_CHANNELS.BOOK_VECTOR_INDEX_PROGRESS, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.BOOK_VECTOR_INDEX_PROGRESS, wrapped);
    };
  },

  // Architect & approval gates
  generateBlueprint: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_GENERATE_BLUEPRINT, input),
  updateMasterOutline: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_UPDATE_MASTER_OUTLINE, input),
  approveMasterOutline: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_APPROVE_MASTER_OUTLINE, input),
  createVolume: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_CREATE_VOLUME, input),
  generateVolumeChapters: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_GENERATE_VOLUME_CHAPTERS, input),
  commitVolumeChapters: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_COMMIT_VOLUME_CHAPTERS, input),
  updateVolume: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_UPDATE_VOLUME, input),
  approveVolume: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_APPROVE_VOLUME, input),
  createChapter: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_CREATE_CHAPTER, input),
  updateChapterOutline: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ARCHITECT_UPDATE_CHAPTER_OUTLINE, input),

  // Studio & chapter operations
  listChaptersByVolume: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_LIST_BY_VOLUME, input),
  getChapterDetail: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_GET_DETAIL, input),
  listChapterVersions: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_LIST_VERSIONS, input),
  saveHumanEdit: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_SAVE_HUMAN_EDIT, input),
  partialRewrite: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_PARTIAL_REWRITE, input),
  reextractChapterState: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_REEXTRACT_STATE, input),
  switchChapterVersion: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_SWITCH_VERSION, input),
  rollbackToChapter: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_ROLLBACK_TO, input),
  forceApproveChapter: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_FORCE_APPROVE, input),
  runSingleChapter: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHAPTER_RUN_SINGLE, input),

  // Codex, dual-layer character cards & ledgers
  listCharacters: (input) => ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_LIST, input),
  upsertCharacter: (input) => ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_UPSERT, input),
  promoteCharacterDraft: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_PROMOTE_DRAFT, input),
  deleteCharacterDraft: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_DELETE_DRAFT, input),
  getCharacterSnapshots: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_GET_SNAPSHOTS, input),
  importCharacterV2Json: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_IMPORT_V2_JSON, input),
  importCharacterV2Png: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_IMPORT_V2_PNG, input),
  exportCharacterV2Json: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_EXPORT_V2_JSON, input),
  exportCharacterV2Png: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CHARACTER_EXPORT_V2_PNG, input),
  listLoreEntries: (input) => ipcRenderer.invoke(IPC_CHANNELS.LORE_LIST, input),
  upsertLoreEntry: (input) => ipcRenderer.invoke(IPC_CHANNELS.LORE_UPSERT, input),
  testLoreMatch: (input) => ipcRenderer.invoke(IPC_CHANNELS.LORE_TEST_MATCH, input),
  listLoreCandidates: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.LORE_CANDIDATE_LIST, input),
  reviewLoreCandidate: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.LORE_CANDIDATE_REVIEW, input),
  batchReviewLoreCandidates: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.LORE_CANDIDATE_BATCH_REVIEW, input),
  checkLoreCandidateSimilarities: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.LORE_CANDIDATE_CHECK_SIMILARITY, input),
  generateReplanProposal: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAN_GENERATE, input),
  listReplanProposals: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAN_LIST, input),
  resolveReplanProposal: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REPLAN_RESOLVE, input),
  listForeshadowing: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.FORESHADOWING_LIST, input),
  upsertForeshadowing: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.FORESHADOWING_UPSERT, input),
  listTimelineEvents: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.TIMELINE_LIST, input),
  listStyleSamples: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.STYLE_SAMPLE_LIST, input),
  upsertStyleSample: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.STYLE_SAMPLE_UPSERT, input),
  deleteStyleSample: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.STYLE_SAMPLE_DELETE, input),

  // Batch pipeline runner
  startPipeline: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_START, input),
  pausePipeline: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_PAUSE, input),
  resumePipeline: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RESUME, input),
  getPipelineRun: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_GET_RUN, input),
  listPipelineRuns: (input) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_LIST_RUNS, input),
  onPipelineEvent: (listener) => {
    const wrapped = (_event: IpcRendererEvent, data: Record<string, unknown>) => {
      listener(data);
    };
    ipcRenderer.on(IPC_CHANNELS.PIPELINE_EVENT, wrapped);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.PIPELINE_EVENT, wrapped);
    };
  },

  // AI providers, routes, pricing & usage
  listProviders: () => ipcRenderer.invoke(IPC_CHANNELS.AI_LIST_PROVIDERS),
  saveProvider: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_SAVE_PROVIDER, input),
  deleteProvider: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_DELETE_PROVIDER, input),
  listRoutes: () => ipcRenderer.invoke(IPC_CHANNELS.AI_LIST_ROUTES),
  saveRoute: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_SAVE_ROUTE, input),
  getEmbeddingBinding: () => ipcRenderer.invoke(IPC_CHANNELS.AI_GET_EMBEDDING_BINDING),
  saveEmbeddingBinding: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.AI_SAVE_EMBEDDING_BINDING, input),
  getRerankerBinding: () => ipcRenderer.invoke(IPC_CHANNELS.AI_GET_RERANKER_BINDING),
  saveRerankerBinding: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.AI_SAVE_RERANKER_BINDING, input),
  getRuntimeSettings: () => ipcRenderer.invoke(IPC_CHANNELS.AI_GET_RUNTIME_SETTINGS),
  saveRuntimeSettings: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.AI_SAVE_RUNTIME_SETTINGS, input),
  testConnection: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_TEST_CONNECTION, input),
  listModels: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_LIST_MODELS, input),
  listPricing: () => ipcRenderer.invoke(IPC_CHANNELS.AI_LIST_PRICING),
  savePricing: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_SAVE_PRICING, input),
  getUsageSummary: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_GET_USAGE_SUMMARY, input),
  listUsageLogs: (input) => ipcRenderer.invoke(IPC_CHANNELS.AI_LIST_USAGE_LOGS, input)
};

contextBridge.exposeInMainWorld('novelFactory', api);
