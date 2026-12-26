/**
 * Zero-dependency IPC channel constants shared across main, preload, and renderer.
 */
export const IPC_CHANNELS = {
  // Diagnostics
  HEALTH_PING: 'health:ping',
  APP_INFO: 'app:info',
  STORAGE_GET_INFO: 'storage:getInfo',
  STORAGE_SET_DEFAULT_DIR: 'storage:setDefaultDir',
  DIALOG_SELECT_FOLDER: 'dialog:selectFolder',
  DIALOG_SELECT_BOOK_FILE: 'dialog:selectBookFile',
  DIALOG_SELECT_TEXT_FILES: 'dialog:selectTextFiles',
  SHELL_REVEAL_PATH: 'shell:revealPath',
  WINDOW_SET_THEME: 'window:setTheme',

  // Book workspace
  BOOK_LIST: 'book:list',
  BOOK_CREATE: 'book:create',
  BOOK_OPEN: 'book:open',
  BOOK_OPEN_EXISTING: 'book:openExisting',
  BOOK_PREVIEW_IMPORT: 'book:previewImport',
  BOOK_IMPORT_REVERSE: 'book:importReverse',
  BOOK_AUDIT_CONSISTENCY: 'book:auditConsistency',
  BOOK_GET_STATE: 'book:getState',
  BOOK_UPDATE: 'book:update',
  BOOK_EXPORT_MANUSCRIPT: 'book:exportManuscript',

  // Architect & approval gates
  ARCHITECT_GENERATE_BLUEPRINT: 'architect:generateBlueprint',
  ARCHITECT_UPDATE_MASTER_OUTLINE: 'architect:updateMasterOutline',
  ARCHITECT_APPROVE_MASTER_OUTLINE: 'architect:approveMasterOutline',
  ARCHITECT_CREATE_VOLUME: 'architect:createVolume',
  ARCHITECT_GENERATE_VOLUME_CHAPTERS: 'architect:generateVolumeChapters',
  ARCHITECT_UPDATE_VOLUME: 'architect:updateVolume',
  ARCHITECT_APPROVE_VOLUME: 'architect:approveVolume',
  ARCHITECT_CREATE_CHAPTER: 'architect:createChapter',
  ARCHITECT_UPDATE_CHAPTER_OUTLINE: 'architect:updateChapterOutline',

  // Studio & chapter operations
  CHAPTER_LIST_BY_VOLUME: 'chapter:listByVolume',
  CHAPTER_GET_DETAIL: 'chapter:getDetail',
  CHAPTER_LIST_VERSIONS: 'chapter:listVersions',
  CHAPTER_SAVE_HUMAN_EDIT: 'chapter:saveHumanEdit',
  CHAPTER_SWITCH_VERSION: 'chapter:switchVersion',
  CHAPTER_ROLLBACK_TO: 'chapter:rollbackTo',
  CHAPTER_FORCE_APPROVE: 'chapter:forceApprove',
  CHAPTER_RUN_SINGLE: 'chapter:runSingle',
  CHAPTER_PARTIAL_REWRITE: 'chapter:partialRewrite',

  // Codex, dual-layer character cards & ledgers
  CHARACTER_LIST: 'character:list',
  CHARACTER_UPSERT: 'character:upsert',
  CHARACTER_PROMOTE_DRAFT: 'character:promoteDraft',
  CHARACTER_DELETE_DRAFT: 'character:deleteDraft',
  CHARACTER_GET_SNAPSHOTS: 'character:getSnapshots',
  CHARACTER_IMPORT_V2_JSON: 'character:importV2Json',
  CHARACTER_IMPORT_V2_PNG: 'character:importV2Png',
  CHARACTER_EXPORT_V2_JSON: 'character:exportV2Json',
  CHARACTER_EXPORT_V2_PNG: 'character:exportV2Png',
  LORE_LIST: 'lore:list',
  LORE_UPSERT: 'lore:upsert',
  LORE_TEST_MATCH: 'lore:testMatch',
  LORE_CANDIDATE_LIST: 'lore:listCandidates',
  LORE_CANDIDATE_REVIEW: 'lore:reviewCandidate',
  LORE_CANDIDATE_BATCH_REVIEW: 'lore:batchReviewCandidates',
  LORE_CANDIDATE_CHECK_SIMILARITY: 'lore:checkCandidateSimilarities',
  REPLAN_GENERATE: 'replan:generate',
  REPLAN_LIST: 'replan:list',
  REPLAN_RESOLVE: 'replan:resolve',
  FORESHADOWING_LIST: 'foreshadowing:list',
  FORESHADOWING_UPSERT: 'foreshadowing:upsert',
  TIMELINE_LIST: 'timeline:list',

  // Batch pipeline runner
  PIPELINE_START: 'pipeline:start',
  PIPELINE_PAUSE: 'pipeline:pause',
  PIPELINE_RESUME: 'pipeline:resume',
  PIPELINE_GET_RUN: 'pipeline:getRun',
  PIPELINE_LIST_RUNS: 'pipeline:listRuns',
  PIPELINE_EVENT: 'pipeline:event',

  // AI providers, routes, pricing & usage
  AI_LIST_PROVIDERS: 'ai:listProviders',
  AI_SAVE_PROVIDER: 'ai:saveProvider',
  AI_DELETE_PROVIDER: 'ai:deleteProvider',
  AI_LIST_ROUTES: 'ai:listRoutes',
  AI_SAVE_ROUTE: 'ai:saveRoute',
  AI_GET_EMBEDDING_BINDING: 'ai:getEmbeddingBinding',
  AI_SAVE_EMBEDDING_BINDING: 'ai:saveEmbeddingBinding',
  AI_GET_RUNTIME_SETTINGS: 'ai:getRuntimeSettings',
  AI_SAVE_RUNTIME_SETTINGS: 'ai:saveRuntimeSettings',
  AI_TEST_CONNECTION: 'ai:testConnection',
  AI_LIST_MODELS: 'ai:listModels',
  AI_LIST_PRICING: 'ai:listPricing',
  AI_SAVE_PRICING: 'ai:savePricing',
  AI_GET_USAGE_SUMMARY: 'ai:getUsageSummary',
  AI_LIST_USAGE_LOGS: 'ai:listUsageLogs'
} as const;
