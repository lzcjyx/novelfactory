import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { ClockPort } from '@main/domain/ports';
import { buildImportPreview, parseManuscriptImportSource } from '@main/domain/import';
import { LoreMatcher } from '@main/domain/memory/loreMatcher';
import { evaluateDeepSeekOffPeakWindow } from '@main/domain/pipeline/offPeakScheduler';
import { RollbackService } from '@main/domain/state/rollbackService';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  DEFAULT_MAX_BOOK_BACKUPS,
  cleanupStaleBackupTempFiles,
  getBookBackupsDir,
  listSqliteBackups,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { exportBookManuscript, exportGitMirrorArchive } from '@main/infra/formats';
import { buildPrintableBookHtmlForExport } from '@main/infra/formats/manuscriptExporter';
import { GeminiCacheManager } from '@main/infra/ai/geminiCacheManager';
import { LocalMcpServer } from '@main/infra/mcp/localMcpServer';
import { HybridRetriever } from '@main/infra/retrieval';
import { AI_RUNTIME_SETTINGS_KEY, resolveAiRuntimeSettings } from '@shared/contracts/ai';
import type {
  BookBackupReason, BookBackupRecord, BookBackupsListResult, BookIndexRecord,
  BookWorkspaceState, ChapterSwipeCandidate, ChapterVersionRecord, CharacterRecord,
  ConsistencyAuditReport, CrossChapterReplaceResult, CrossChapterSearchResult,
  EmbeddingBindingStatus, ExportBookArchiveResult, ExportPlatformPreset,
  ImportBookArchiveResult, ImportPreviewResult, LoreCandidateRecord, LoreCandidateStatus,
  LoreEntryRecord, LoreSimilarityCheckResult, LoreTestMatchResult, ManuscriptExportResult,
  McpServerStatus, ModelBinding, PipelineRunRecord, PromptLibraryEntryView,
  PromptPresetId, PromptTemplateHistoryRecord, PromptTemplateKey, PromptTemplateRecord,
  ReextractChapterStateResult, ReplanProposalStatus, RerankerBindingStatus,
  RestoreBookBackupResult, ReverseBookImportResult, StorageInfo, StyleAuditV2Report,
  StyleSampleRecord, StyleSampleTag, StyleSkillPackRecord, SwipeNodeType, UniqueItemRecord,
  VectorIndexRebuildMode, VectorIndexRebuildResult, VectorIndexStatus, VolumePacingReport
} from '@shared/types/domain';
import type {
  BatchReviewLoreCandidatesInput, CreateBookInput, GenerateReplanInput,
  ImportBookFromTextInput, PreviewBookImportInput, ResolveReplanProposalInput,
  ReviewLoreCandidateInput, StartPipelineInput, UpsertCharacterInput,
  UpsertForeshadowingInput, UpsertLoreInput
} from '@shared/contracts/pipeline';
import { BookGateService } from './bookGateService';
import { PipelineRunner } from './pipelineRunner';
import { PipelineLockError, PipelineStateError } from './pipelineErrors';
import {
  backupAllOpenedImpl, createBookBackupImpl, exportBookArchiveImpl,
  importBookArchiveImpl, isContextDirty, restoreBookBackupImpl,
  type ArchiveBackupCallbacks
} from './workspace/archiveBackupService';
import {
  batchReviewLoreCandidatesImpl, checkLoreCandidateSimilaritiesImpl, reviewLoreCandidateImpl
} from './workspace/loreReviewService';
import { importBookFromTextImpl } from './workspace/reverseImportService';
import {
  addBannedPhraseImpl, applyPromptPresetImpl, auditStyleV2Impl, createPromptResolverImpl,
  listPromptHistoryImpl, listPromptTemplatesImpl, resetPromptTemplateImpl,
  rollbackPromptTemplateImpl, savePromptTemplateImpl
} from './workspace/promptAndStyleService';
import {
  deconstructNarrativeDnaImpl, deleteStyleSkillPackImpl, exportStyleSkillPackJsonImpl,
  importStyleSkillPackJsonImpl, listStyleSkillPacksImpl, mountStyleSkillPackToBookImpl
} from './workspace/narrativeDnaService';
import { adoptChapterSwipeImpl, generateChapterSwipesImpl } from './workspace/swipesService';
import {
  ghostCompleteProseImpl, workshopChatImpl, workshopCreateLoreCandidateImpl,
  workshopCreateOutlineProposalImpl
} from './workspace/workshopChatService';
import {
  deleteSeriesImpl, linkBookToSeriesImpl, listSeriesImpl,
  syncEntitiesBetweenBooksImpl, unlinkBookFromSeriesImpl, upsertSeriesImpl
} from './workspace/seriesService';
import { exportVolumeBatchJsonlImpl, importBatchResultJsonlImpl } from './workspace/batchJobService';
import { OffPeakAutoRunner } from './workspace/offPeakAutoRunner';
import { LocalMirrorService } from './workspace/localMirrorService';
import { PromptTrialService } from './workspace/promptTrialService';
import { exportAnfSkillPackImpl, importAnfSkillPackImpl } from './workspace/anfSkillPackService';
import {
  WebDavAutoSyncScheduler, downloadBytesFromWebDavImpl, getWebDavConfigImpl, listWebDavRemoteFilesImpl,
  sanitizeWebDavFileName, saveWebDavConfigImpl, testWebDavConnectionImpl, uploadBytesToWebDavImpl
} from './workspace/webdavSyncService';
import { generateImageAssetImpl } from './workspace/imageGenService';
import {
  createBookImpl, createChapterImpl, createVolumeImpl, getStorageInfoImpl,
  isAllowedRevealPathImpl, openExistingBookImpl, readWorkspaceStateImpl,
  swapChapterOrderImpl, syncBookIndexImpl, type LifecycleHost
} from './workspace/bookLifecycleService';
import {
  deleteCharacterDraftImpl, exportCharacterCharxImpl, exportCharacterV2JsonImpl,
  exportCharacterV2PngImpl, exportCharacterV3JsonImpl, importCharacterCharxImpl,
  importCharacterV2JsonImpl, importCharacterV2PngImpl, importCharacterV3JsonImpl,
  promoteCharacterDraftImpl, setCharacterAvatarImpl, updateCharacterRelationshipImpl,
  updateCharacterSnapshotMetaImpl, upsertCharacterImpl
} from './workspace/characterOpsService';
import {
  auditConsistencyImpl, getVolumePacingImpl, testLoreMatchImpl,
  upsertLoreEntryImpl, upsertStyleSampleImpl
} from './workspace/loreAndAuditService';
import {
  getEmbeddingBindingStatusImpl, getRerankerBindingStatusImpl, getVectorIndexStatusImpl,
  rebuildVectorIndexImpl, reextractChapterStateImpl, refreshEmbeddingClientImpl,
  refreshRerankerClientImpl, replaceAcrossChaptersImpl, saveEmbeddingBindingImpl,
  saveRerankerBindingImpl, searchAcrossChaptersImpl, type SearchVectorHost
} from './workspace/searchAndVectorService';
import {
  getDbTotalChanges, validateAndEnsureWritableDir,
  type BookWorkspaceManagerDeps, type OpenedBookContext
} from './workspace/types';

export type { BookWorkspaceManagerDeps, OpenedBookContext };

export const BOOKS_ROOT_DIR_SETTINGS_KEY = 'books_root_dir';

export class BookWorkspaceManager {
  private readonly opened = new Map<string, OpenedBookContext>();
  private readonly restoringBooks = new Set<string>();
  private readonly startingBatchBooks = new Set<string>();
  private readonly backingUpBooks = new Map<string, number>();
  private readonly rebuildingBooks = new Map<string, AbortController>();
  private readonly reextractingBooks = new Set<string>();
  private readonly clock: ClockPort;
  private readonly loreMatcher = new LoreMatcher();
  private readonly rollbackService = new RollbackService();
  private readonly mcpServer: LocalMcpServer;
  private readonly offPeakAutoRunner: OffPeakAutoRunner;
  private readonly webdavAutoSync: WebDavAutoSyncScheduler;
  readonly localMirror: LocalMirrorService;
  readonly promptTrials: PromptTrialService;

  constructor(private readonly deps: BookWorkspaceManagerDeps) {
    this.localMirror = new LocalMirrorService(deps.globalRepo, deps.onLocalMirrorStatus);
    this.promptTrials = new PromptTrialService(deps.globalRepo, deps.modelRouter);
    this.clock = deps.clock ?? { nowMs: () => Date.now() };
    this.mcpServer = new LocalMcpServer({
      getBookId: () => {
        const keys = [...this.opened.keys()];
        return keys.length > 0 ? keys[keys.length - 1]! : null;
      },
      getRepo: (bookId) => this.opened.get(bookId)?.repo ?? null,
      getRetriever: (bookId) => this.opened.get(bookId)?.retriever ?? null,
      getVersion: () => this.deps.appVersion ?? '0.9.0'
    });
    this.offPeakAutoRunner = new OffPeakAutoRunner((bookId, volumeId) => {
      const ctx = this.opened.get(bookId);
      if (!ctx) return;
      const pending = ctx.repo
        .listChaptersByVolume(volumeId)
        .filter((c) => c.status === 'planned')
        .sort((a, b) => a.chapterIndex - b.chapterIndex);
      if (pending.length === 0) return;
      void this.startPipelineWithBackup({
        bookId,
        volumeId,
        startChapterIndex: pending[0]!.chapterIndex,
        endChapterIndex: pending[pending.length - 1]!.chapterIndex
      }).catch(() => {
        // Non-fatal background trigger; UI shows pipeline status on next refresh
      });
    }, this.clock);
    this.webdavAutoSync = new WebDavAutoSyncScheduler(
      (bookId) => this.uploadBookToWebDav(bookId),
      () => {
        const cfg = this.getWebDavConfig();
        return cfg.autoSyncEnabled && Boolean(cfg.endpointUrl) && Boolean(this.deps.secretVault);
      },
      2500
    );
  }

  private getLifecycleHost(): LifecycleHost {
    return {
      deps: this.deps,
      clock: this.clock,
      opened: this.opened,
      rebuildingBooks: this.rebuildingBooks,
      reextractingBooks: this.reextractingBooks,
      getDefaultBooksRootDir: () => this.getDefaultBooksRootDir(),
      registerContext: (bookId, dbPath, db, repo) =>
        this.registerContext(bookId, dbPath, db, repo),
      refreshEmbeddingClient: (retriever, bookId) =>
        refreshEmbeddingClientImpl(this.deps, retriever, bookId)
    };
  }

  private getSearchVectorHost(): SearchVectorHost {
    return {
      deps: this.deps,
      clock: this.clock,
      startingBatchBooks: this.startingBatchBooks,
      restoringBooks: this.restoringBooks,
      rebuildingBooks: this.rebuildingBooks,
      reextractingBooks: this.reextractingBooks,
      syncBookIndex: (bookId) => this.syncBookIndex(bookId),
      refreshAllEmbeddingClients: () => this.refreshAllEmbeddingClients()
    };
  }

  private getArchiveCallbacks(): ArchiveBackupCallbacks {
    return {
      globalRepo: this.deps.globalRepo,
      clock: this.clock,
      appVersion: this.deps.appVersion ?? '0.8.0',
      opened: this.opened,
      locks: {
        restoringBooks: this.restoringBooks,
        startingBatchBooks: this.startingBatchBooks,
        backingUpBooks: this.backingUpBooks,
        rebuildingBooks: this.rebuildingBooks,
        reextractingBooks: this.reextractingBooks
      },
      getDefaultBooksRootDir: () => this.getDefaultBooksRootDir(),
      ensureOpened: (bookId) => this.ensureOpened(bookId),
      registerContext: (bookId, dbPath, db, repo) =>
        this.registerContext(bookId, dbPath, db, repo),
      readWorkspaceState: (ctx) => readWorkspaceStateImpl(ctx),
      syncBookIndex: (bookId) => this.syncBookIndex(bookId)
    };
  }

  getDefaultBooksRootDir(): string {
    const saved = this.deps.globalRepo.getSetting<string>(BOOKS_ROOT_DIR_SETTINGS_KEY);
    if (typeof saved === 'string' && saved.trim() && isAbsolute(saved.trim()) && !saved.includes('\0')) {
      return resolve(saved.trim());
    }
    return resolve(this.deps.booksRootDir);
  }
  setDefaultBooksRootDir(dirPath: string): StorageInfo {
    this.deps.globalRepo.setSetting(BOOKS_ROOT_DIR_SETTINGS_KEY, validateAndEnsureWritableDir(dirPath));
    return this.getStorageInfo();
  }
  getStorageInfo(): StorageInfo {
    return getStorageInfoImpl(this.deps, this.getDefaultBooksRootDir());
  }
  isAllowedRevealPath(targetPath: string): boolean {
    return isAllowedRevealPathImpl(this.deps, this.getStorageInfo(), targetPath);
  }
  listBooks(): BookIndexRecord[] {
    return this.deps.globalRepo.listBooksIndex();
  }
  createBook(input: CreateBookInput): BookWorkspaceState {
    return createBookImpl(this.getLifecycleHost(), input);
  }
  openBook(bookId: string): BookWorkspaceState {
    const ctx = this.ensureOpened(bookId);
    const existing = this.deps.globalRepo.listBooksIndex().find((e) => e.id === bookId);
    if (existing) {
      const now = this.clock.nowMs();
      this.deps.globalRepo.upsertBookIndex({ ...existing, lastOpenedAt: now, updatedAt: now });
    }
    return readWorkspaceStateImpl(ctx);
  }
  openExistingBook(targetPath: string): BookWorkspaceState {
    return openExistingBookImpl(this.getLifecycleHost(), targetPath);
  }
  ensureOpened(bookId: string): OpenedBookContext {
    const cached = this.opened.get(bookId);
    if (cached && cached.db.open) {
      refreshEmbeddingClientImpl(this.deps, cached.retriever, cached.bookId);
      return cached;
    }
    const index = this.deps.globalRepo.listBooksIndex().find((entry) => entry.id === bookId);
    if (!index) {
      throw new PipelineStateError(`Book "${bookId}" not found in global index.`);
    }
    const db = openSqliteDatabase(index.dbPath);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    return this.registerContext(bookId, index.dbPath, db, new BookRepository(db, this.clock));
  }
  getBookState(bookId: string): BookWorkspaceState {
    return readWorkspaceStateImpl(this.ensureOpened(bookId));
  }
  syncBookIndex(bookId: string): void {
    syncBookIndexImpl(this.opened, this.deps.globalRepo, this.clock, bookId);
    // Includes committed manual edits, version changes, rollback and chapter_committed.
    this.localMirror.notify(bookId);
  }

  // Characters & cards (CCv2 / CCv3 / CharX / avatar / traits & beliefs)
  upsertCharacter(input: UpsertCharacterInput) {
    return upsertCharacterImpl(this.ensureOpened(input.bookId), input);
  }
  promoteCharacterDraft(input: { bookId: string; characterId: string }) {
    return promoteCharacterDraftImpl(this.ensureOpened(input.bookId), input);
  }
  deleteCharacterDraft(input: { bookId: string; characterId: string }): { ok: true; deletedCharacterId: string } {
    return deleteCharacterDraftImpl(this.ensureOpened(input.bookId), input);
  }
  importCharacterV2Json(input: { bookId: string; jsonText: string; characterId?: string; roleTier?: UpsertCharacterInput['roleTier'] }) {
    return importCharacterV2JsonImpl(this.ensureOpened(input.bookId), input);
  }
  importCharacterV2Png(input: { bookId: string; pngBase64: string; characterId?: string; roleTier?: UpsertCharacterInput['roleTier'] }) {
    return importCharacterV2PngImpl(this.ensureOpened(input.bookId), input);
  }
  exportCharacterV2Json(input: { bookId: string; characterId: string; asOfChapterIndex?: number }): { jsonText: string } {
    return exportCharacterV2JsonImpl(this.ensureOpened(input.bookId), input);
  }
  exportCharacterV2Png(input: { bookId: string; characterId: string; asOfChapterIndex?: number }): { pngBase64: string } {
    return exportCharacterV2PngImpl(this.ensureOpened(input.bookId), input);
  }
  importCharacterV3Json(input: { bookId: string; rawJson: string; unlockedChapterIndex?: number }): { character: CharacterRecord; importedLoreCount: number } {
    return importCharacterV3JsonImpl(this.ensureOpened(input.bookId), input);
  }
  exportCharacterV3Json(input: { bookId: string; characterId: string; includeWorldBook?: boolean }): { json: string; suggestedFileName: string } {
    return exportCharacterV3JsonImpl(this.ensureOpened(input.bookId), input);
  }
  updateCharacterRelationship(input: { bookId: string; fromCharacterId: string; toCharacterId: string; asOfChapterIndex: number; label: string; attitudeScore: number }) {
    return updateCharacterRelationshipImpl(this.ensureOpened(input.bookId), input);
  }
  importCharacterCharx(input: { bookId: string; base64: string; unlockedChapterIndex?: number }) {
    return importCharacterCharxImpl(this.ensureOpened(input.bookId), input);
  }
  exportCharacterCharx(input: { bookId: string; characterId: string; includeWorldBook?: boolean }) {
    return exportCharacterCharxImpl(this.ensureOpened(input.bookId), input);
  }
  setCharacterAvatar(input: { bookId: string; characterId: string; pngBase64: string }) {
    return setCharacterAvatarImpl(this.ensureOpened(input.bookId), input);
  }
  updateCharacterSnapshotMeta(input: {
    bookId: string; characterId: string; effectiveChapterIndex: number; permanentTraits: string[];
    asymmetricBeliefs: Array<{ topic: string; beliefState: 'knows' | 'unaware' | 'false_belief'; note: string }>;
  }) {
    return updateCharacterSnapshotMetaImpl(this.ensureOpened(input.bookId), input);
  }

  // Lore, audit, reverse import, replan, foreshadowing, rollback & structure
  async upsertLoreEntry(input: UpsertLoreInput) {
    return upsertLoreEntryImpl(this.ensureOpened(input.bookId), input);
  }
  testLoreMatch(input: { bookId: string; seedText: string; currentChapterIndex: number }): LoreTestMatchResult {
    return testLoreMatchImpl(this.ensureOpened(input.bookId), this.loreMatcher, input);
  }
  listLoreCandidates(input: { bookId: string; status?: LoreCandidateStatus }): LoreCandidateRecord[] {
    return this.ensureOpened(input.bookId).repo.listLoreCandidates(input.status);
  }
  async reviewLoreCandidate(input: ReviewLoreCandidateInput): Promise<{ candidate: LoreCandidateRecord; loreEntry: LoreEntryRecord | null }> {
    return reviewLoreCandidateImpl(this.ensureOpened(input.bookId), this.clock, input);
  }
  async checkLoreCandidateSimilarities(input: { bookId: string; threshold?: number }): Promise<LoreSimilarityCheckResult> {
    return checkLoreCandidateSimilaritiesImpl(this.ensureOpened(input.bookId), input.threshold);
  }
  async batchReviewLoreCandidates(input: BatchReviewLoreCandidatesInput): Promise<{
    reviewedCount: number; createdLoreCount: number; skipped: Array<{ candidateId: string; reason: string }>;
  }> {
    return batchReviewLoreCandidatesImpl(this.ensureOpened(input.bookId), this.clock, input);
  }
  auditConsistency(input: { bookId: string; overdueChapterThreshold?: number }): ConsistencyAuditReport {
    return auditConsistencyImpl(this.ensureOpened(input.bookId), this.clock, input);
  }
  previewBookImport(input: PreviewBookImportInput): ImportPreviewResult {
    return buildImportPreview(parseManuscriptImportSource(input));
  }
  async importBookFromText(input: ImportBookFromTextInput): Promise<ReverseBookImportResult> {
    return importBookFromTextImpl(
      {
        globalRepo: this.deps.globalRepo,
        modelRouter: this.deps.modelRouter,
        clock: this.clock,
        getDefaultBooksRootDir: () => this.getDefaultBooksRootDir(),
        refreshEmbeddingClient: (retriever, bookId) =>
          refreshEmbeddingClientImpl(this.deps, retriever, bookId),
        registerContext: (bookId, dbPath, db, repo) =>
          this.registerContext(bookId, dbPath, db, repo),
        removeOpenedContext: (bookId) => { this.opened.delete(bookId); },
        readWorkspaceState: (ctx) => readWorkspaceStateImpl(ctx)
      },
      input
    );
  }
  async generateReplanProposal(input: GenerateReplanInput) {
    const ctx = this.ensureOpened(input.bookId);
    return ctx.gateService.generateReplanProposal(ctx.repo, input);
  }
  listReplanProposals(input: { bookId: string; volumeId?: string; status?: ReplanProposalStatus }) {
    return this.ensureOpened(input.bookId).repo.listReplanProposals({ volumeId: input.volumeId, status: input.status });
  }
  resolveReplanProposal(input: ResolveReplanProposalInput) {
    const ctx = this.ensureOpened(input.bookId);
    if (input.decisions.some((d) => d.action === 'apply') && ctx.pipelineRunner.isBookLocked(input.bookId)) {
      throw new PipelineLockError('当前有运行中的流水线任务，请先暂停或等待完成后再应用滚动重规划细纲修订。');
    }
    return ctx.gateService.resolveReplanProposal(ctx.repo, input.bookId, input.proposalId, input.decisions);
  }
  upsertForeshadowing(input: UpsertForeshadowingInput) {
    return this.ensureOpened(input.bookId).repo.upsertForeshadowing({
      id: input.id ?? randomUUID(),
      title: input.title,
      description: input.description,
      importance: input.importance,
      plantedChapterIndex: input.plantedChapterIndex,
      targetResolveVolume: input.targetResolveVolume,
      resolvedChapterIndex: input.resolvedChapterIndex,
      status: input.status,
      relatedCharacterIdsJson: input.relatedCharacterIdsJson,
      lastReferencedChapter: input.lastReferencedChapter
    });
  }
  rollbackToChapter(input: { bookId: string; targetChapterIndex: number; resetChapters?: boolean; deleteFutureVersions?: boolean }) {
    const ctx = this.ensureOpened(input.bookId);
    if (ctx.pipelineRunner.isBookLocked(input.bookId)) {
      throw new PipelineLockError(`书籍 "${input.bookId}" 当前有运行中的流水线任务，禁止在运行期间执行回滚。`);
    }
    const result = this.rollbackService.rollbackToChapter(ctx.repo, input.targetChapterIndex, {
      resetChapters: input.resetChapters,
      deleteFutureVersions: input.deleteFutureVersions
    });
    this.syncBookIndex(input.bookId);
    return result.report;
  }
  createVolume(input: { bookId: string; volumeIndex?: number; title: string; arcGoal?: string; transitionHook?: string; budgetLimitUsd?: number | null }) {
    return createVolumeImpl(this.ensureOpened(input.bookId), input);
  }
  createChapter(input: { bookId: string; volumeId: string; chapterIndex?: number; title: string; outlineBrief?: string }) {
    return createChapterImpl(this.ensureOpened(input.bookId), input);
  }
  swapChapterOrder(input: { bookId: string; volumeId: string; sourceChapterId: string; targetChapterId: string }): { ok: true } {
    return swapChapterOrderImpl(this.ensureOpened(input.bookId), this.clock, input);
  }
  exportManuscript(input: {
    bookId: string; format: 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'opml' | 'bible_md';
    volumeId?: string; includeUnwrittenOutline?: boolean; splitByVolume?: boolean;
    splitByChapter?: boolean; indentParagraphs?: boolean; platformPreset?: ExportPlatformPreset;
    authorName?: string; coverImageBase64?: string; coverImageMimeType?: 'image/png' | 'image/jpeg';
  }): ManuscriptExportResult {
    return exportBookManuscript(this.ensureOpened(input.bookId).repo, input);
  }
  buildPrintableHtml(input: { bookId: string; volumeId?: string; includeUnwrittenOutline?: boolean; authorName?: string }) {
    return buildPrintableBookHtmlForExport(this.ensureOpened(input.bookId).repo, input);
  }
  listStyleSamples(bookId: string): StyleSampleRecord[] {
    return this.ensureOpened(bookId).repo.listStyleSamples();
  }
  upsertStyleSample(input: {
    bookId: string; id?: string; title: string; sceneTag: StyleSampleTag;
    content: string; sourceChapterIndex?: number | null; pinned?: boolean; enabled?: boolean;
  }): StyleSampleRecord {
    return upsertStyleSampleImpl(this.ensureOpened(input.bookId), input);
  }
  deleteStyleSample(input: { bookId: string; sampleId: string }): { ok: true; deletedSampleId: string } {
    this.ensureOpened(input.bookId).repo.deleteStyleSample(input.sampleId);
    return { ok: true, deletedSampleId: input.sampleId };
  }
  getVolumePacing(input: { bookId: string; volumeId: string; passThreshold?: number }): VolumePacingReport {
    return getVolumePacingImpl(this.ensureOpened(input.bookId), input);
  }

  // Backups, archive & pipeline batch
  listBookBackups(bookId: string): BookBackupsListResult {
    const ctx = this.ensureOpened(bookId);
    return { backupsDir: getBookBackupsDir(ctx.dbPath), maxKeep: DEFAULT_MAX_BOOK_BACKUPS, backups: listSqliteBackups(ctx.dbPath) };
  }
  hasOpenedBooks(): boolean {
    for (const ctx of this.opened.values()) if (ctx.db.open) return true;
    return false;
  }
  hasDirtyOpenedBooks(): boolean {
    for (const ctx of this.opened.values()) if (isContextDirty(ctx)) return true;
    return false;
  }
  async createBookBackup(bookId: string, reason: BookBackupReason = 'manual', options: { maxKeep?: number } = {}): Promise<{ backup: BookBackupRecord; backups: BookBackupRecord[]; maxKeep: number }> {
    return createBookBackupImpl(this.getArchiveCallbacks(), bookId, reason, options);
  }
  async backupAllOpened(reason: BookBackupReason = 'quit', options: { onlyDirty?: boolean } = {}): Promise<void> {
    return backupAllOpenedImpl(this.getArchiveCallbacks(), reason, options);
  }
  async exportBookArchive(input: { bookId: string; outputPath: string; includeBackups?: boolean; includeCharacterCards?: boolean }): Promise<ExportBookArchiveResult> {
    return exportBookArchiveImpl(this.getArchiveCallbacks(), input);
  }
  importBookArchive(input: { archivePath: string; parentDir?: string }): ImportBookArchiveResult {
    return importBookArchiveImpl(this.getArchiveCallbacks(), input);
  }
  abortActiveRuns(): void {
    for (const ctx of this.opened.values()) ctx.pipelineRunner.abortActiveRuns();
  }
  async startPipelineWithBackup(input: StartPipelineInput): Promise<PipelineRunRecord> {
    const ctx = this.ensureOpened(input.bookId);
    if (this.restoringBooks.has(input.bookId)) throw new PipelineLockError('当前书库正在执行备份恢复，请稍后再启动批跑。');
    if (this.rebuildingBooks.has(input.bookId)) throw new PipelineLockError('当前书库正在重建向量索引，请等待或取消后再启动批跑。');
    if (this.reextractingBooks.has(input.bookId)) throw new PipelineLockError('当前书库正在重抽章节状态，请等待完成后再启动批跑。');
    if (ctx.pipelineRunner.isBookLocked(input.bookId) || this.startingBatchBooks.has(input.bookId)) {
      throw new PipelineLockError(`书籍${formatCornerQuotedTitle(input.bookId)}当前已有运行中的流水线任务，请勿重复启动。`);
    }
    this.startingBatchBooks.add(input.bookId);
    try {
      ctx.gateService.assertVolumeReadyForBatch(ctx.repo, input.bookId, input.volumeId);
      if (input.startChapterIndex <= input.endChapterIndex) {
        await createBookBackupImpl(this.getArchiveCallbacks(), input.bookId, 'pre_batch', { maxKeep: DEFAULT_MAX_BOOK_BACKUPS });
      }
      return await ctx.pipelineRunner.startVolumeRun({
        repo: ctx.repo, bookId: input.bookId, volumeId: input.volumeId,
        startChapterIndex: input.startChapterIndex, endChapterIndex: input.endChapterIndex, options: input.options
      });
    } finally {
      this.startingBatchBooks.delete(input.bookId);
    }
  }
  async restoreBookBackup(input: { bookId: string; fileName: string }): Promise<RestoreBookBackupResult> {
    return restoreBookBackupImpl(this.getArchiveCallbacks(), input);
  }

  // Search, vector index, re-extract & bindings
  searchAcrossChapters(input: { bookId: string; query: string; matchCase?: boolean; includeTitles?: boolean; includeOutlines?: boolean }): CrossChapterSearchResult {
    return searchAcrossChaptersImpl(this.ensureOpened(input.bookId), input);
  }
  replaceAcrossChapters(input: {
    bookId: string; query: string; replaceWith: string; matchCase?: boolean; includeTitles?: boolean;
    includeOutlines?: boolean; chapterIds: string[]; expectedVersionIds?: Record<string, string | null>;
  }): CrossChapterReplaceResult {
    return replaceAcrossChaptersImpl(this.getSearchVectorHost(), this.ensureOpened(input.bookId), input);
  }
  getVectorIndexStatus(bookId: string): VectorIndexStatus {
    return getVectorIndexStatusImpl(this.getSearchVectorHost(), this.ensureOpened(bookId), bookId);
  }
  async rebuildVectorIndex(input: { bookId: string; mode?: VectorIndexRebuildMode; chapterIds?: string[] }): Promise<VectorIndexRebuildResult> {
    return rebuildVectorIndexImpl(this.getSearchVectorHost(), this.ensureOpened(input.bookId), input);
  }
  cancelVectorIndexRebuild(bookId: string): { ok: true; cancelled: boolean } {
    const controller = this.rebuildingBooks.get(bookId);
    if (!controller) return { ok: true, cancelled: false };
    controller.abort();
    return { ok: true, cancelled: true };
  }
  async reextractChapterState(input: { bookId: string; chapterId: string }): Promise<ReextractChapterStateResult> {
    return reextractChapterStateImpl(this.getSearchVectorHost(), this.ensureOpened(input.bookId), input);
  }
  getEmbeddingBindingStatus(): EmbeddingBindingStatus {
    return getEmbeddingBindingStatusImpl(this.deps);
  }
  saveEmbeddingBinding(binding: ModelBinding | null): EmbeddingBindingStatus {
    return saveEmbeddingBindingImpl(this.getSearchVectorHost(), binding);
  }
  getRerankerBindingStatus(): RerankerBindingStatus {
    return getRerankerBindingStatusImpl(this.deps);
  }
  saveRerankerBinding(binding: ModelBinding | null): RerankerBindingStatus {
    return saveRerankerBindingImpl(this.getSearchVectorHost(), binding);
  }
  refreshAllEmbeddingClients(): void {
    for (const ctx of this.opened.values()) {
      if (ctx.db.open) {
        refreshEmbeddingClientImpl(this.deps, ctx.retriever, ctx.bookId);
        refreshRerankerClientImpl(this.deps, ctx.retriever);
      }
    }
  }

  // Style audit, prompt library, DNA skill packs & unique items
  async auditStyleV2(input: { bookId: string; recentChaptersLimit?: number; platformPreset?: ExportPlatformPreset }): Promise<StyleAuditV2Report> {
    return auditStyleV2Impl({
      ctx: this.ensureOpened(input.bookId), bookId: input.bookId, globalRepo: this.deps.globalRepo,
      modelRouter: this.deps.modelRouter, clock: this.clock,
      recentChaptersLimit: input.recentChaptersLimit, platformPreset: input.platformPreset
    });
  }
  addBannedPhrase(bookId: string, phrase: string): { bannedPhrases: string[] } {
    return addBannedPhraseImpl(this.ensureOpened(bookId), bookId, phrase);
  }
  listPromptTemplates(bookId?: string | null): PromptLibraryEntryView[] {
    return listPromptTemplatesImpl(this.deps.globalRepo, bookId ? this.ensureOpened(bookId) : null);
  }
  savePromptTemplate(input: { scope: 'global' | 'book'; bookId?: string | null; promptKey: PromptTemplateKey; presetId: PromptPresetId; systemTemplate: string; userTemplate: string; note?: string }): PromptTemplateRecord {
    return savePromptTemplateImpl({ globalRepo: this.deps.globalRepo, ctx: input.bookId ? this.ensureOpened(input.bookId) : null, ...input });
  }
  resetPromptTemplate(input: { scope: 'global' | 'book'; bookId?: string | null; promptKey: PromptTemplateKey }): { ok: true } {
    return resetPromptTemplateImpl({ globalRepo: this.deps.globalRepo, ctx: input.bookId ? this.ensureOpened(input.bookId) : null, ...input });
  }
  applyPromptPreset(input: { scope: 'global' | 'book'; bookId?: string | null; presetId: PromptPresetId }): { appliedCount: number } {
    return applyPromptPresetImpl({ globalRepo: this.deps.globalRepo, ctx: input.bookId ? this.ensureOpened(input.bookId) : null, ...input });
  }
  listPromptHistory(input: { scope: 'global' | 'book'; bookId?: string | null; promptKey: PromptTemplateKey }): PromptTemplateHistoryRecord[] {
    return listPromptHistoryImpl({ globalRepo: this.deps.globalRepo, ctx: input.bookId ? this.ensureOpened(input.bookId) : null, ...input });
  }
  rollbackPromptTemplate(input: { scope: 'global' | 'book'; bookId?: string | null; promptKey: PromptTemplateKey; historyId: string }): PromptTemplateRecord {
    return rollbackPromptTemplateImpl({ globalRepo: this.deps.globalRepo, ctx: input.bookId ? this.ensureOpened(input.bookId) : null, ...input });
  }
  listStyleSkillPacks(): StyleSkillPackRecord[] { return listStyleSkillPacksImpl(this.deps.globalRepo); }
  async deconstructNarrativeDna(input: { name: string; sourceTitle: string; genreHint?: string; sourceText: string; useLlm?: boolean; bookId?: string | null }): Promise<StyleSkillPackRecord> {
    return deconstructNarrativeDnaImpl({ globalRepo: this.deps.globalRepo, modelRouter: this.deps.modelRouter, clock: this.clock, ...input });
  }
  importStyleSkillPackJson(rawJson: string): StyleSkillPackRecord { return importStyleSkillPackJsonImpl(this.deps.globalRepo, rawJson); }
  exportStyleSkillPackJson(packId: string): { json: string; suggestedFileName: string } { return exportStyleSkillPackJsonImpl(this.deps.globalRepo, packId); }
  mountStyleSkillPackToBook(input: { bookId: string; packId: string }): { addedSamples: number; mergedBannedPhrases: number } {
    return mountStyleSkillPackToBookImpl({ globalRepo: this.deps.globalRepo, ctx: this.ensureOpened(input.bookId), ...input });
  }
  deleteStyleSkillPack(packId: string): { ok: true } { return deleteStyleSkillPackImpl(this.deps.globalRepo, packId); }
  listUniqueItems(bookId: string): UniqueItemRecord[] { return this.ensureOpened(bookId).repo.listUniqueItems(); }
  upsertUniqueItem(bookId: string, item: Omit<UniqueItemRecord, 'updatedAt'>): UniqueItemRecord { return this.ensureOpened(bookId).repo.upsertUniqueItem(item); }
  deleteUniqueItem(bookId: string, itemId: string): { ok: true } { this.ensureOpened(bookId).repo.deleteUniqueItem(itemId); return { ok: true }; }

  // MCP, Swipes, Git mirror, Workshop, Series, Off-peak, Cache, Batch, .anfskill, WebDAV & ImageGen
  getMcpServerStatus(): McpServerStatus { return this.mcpServer.getStatus(); }
  async startMcpServer(port = 0): Promise<McpServerStatus> { return this.mcpServer.start(port); }
  async stopMcpServer(): Promise<McpServerStatus> { return this.mcpServer.stop(); }
  async generateChapterSwipes(input: { bookId: string; chapterId: string; nodeType: SwipeNodeType; count?: number; instruction?: string }): Promise<ChapterSwipeCandidate[]> {
    return generateChapterSwipesImpl({ ctx: this.ensureOpened(input.bookId), modelRouter: this.deps.modelRouter, ...input });
  }
  adoptChapterSwipe(input: { bookId: string; chapterId: string; contentMd: string; modelUsed?: string }): ChapterVersionRecord {
    return adoptChapterSwipeImpl({ ctx: this.ensureOpened(input.bookId), ...input });
  }
  exportGitMirror(bookId: string): ManuscriptExportResult { return exportGitMirrorArchive(this.ensureOpened(bookId).repo, bookId); }
  async workshopChatSend(input: {
    bookId: string; mode: 'brainstorm' | 'character_interview'; chapterIndex: number;
    characterId?: string | null; messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<{ reply: string; modelUsed: string; costUsd: number }> {
    return workshopChatImpl({ ctx: this.ensureOpened(input.bookId), modelRouter: this.deps.modelRouter, ...input });
  }
  async ghostCompleteProse(input: { bookId: string; chapterId: string; prefixText: string }): Promise<{ completion: string; modelUsed: string; costUsd: number }> {
    return ghostCompleteProseImpl({ ctx: this.ensureOpened(input.bookId), modelRouter: this.deps.modelRouter, ...input });
  }
  workshopCreateLoreCandidate(input: {
    bookId: string; chapterIndex: number; chapterId?: string | null; title: string;
    category?: 'faction' | 'location' | 'magic_tech' | 'item' | 'history' | 'rule'; content: string;
  }) {
    return workshopCreateLoreCandidateImpl({ ctx: this.ensureOpened(input.bookId), ...input });
  }
  workshopCreateOutlineProposal(input: { bookId: string; chapterId: string; proposedOutlineBrief: string; changeReason?: string }) {
    return workshopCreateOutlineProposalImpl({ ctx: this.ensureOpened(input.bookId), ...input });
  }
  listSeries() { return listSeriesImpl(this.deps.globalRepo); }
  upsertSeries(input: { id?: string; name: string; description?: string; sharedTimelineJson?: string }) { return upsertSeriesImpl(this.deps.globalRepo, input); }
  deleteSeries(seriesId: string) { return deleteSeriesImpl(this.deps.globalRepo, seriesId); }
  linkBookToSeries(input: { seriesId: string; bookId: string; readingOrder?: number; roleLabel?: string }) { return linkBookToSeriesImpl(this.deps.globalRepo, input); }
  unlinkBookFromSeries(seriesId: string, bookId: string) { return unlinkBookFromSeriesImpl(this.deps.globalRepo, seriesId, bookId); }
  syncEntitiesBetweenBooks(input: { sourceBookId: string; targetBookId: string; characterIds?: string[]; loreIds?: string[] }) {
    const result = syncEntitiesBetweenBooksImpl({ sourceCtx: this.ensureOpened(input.sourceBookId), targetCtx: this.ensureOpened(input.targetBookId), characterIds: input.characterIds, loreIds: input.loreIds });
    this.localMirror.notify(input.targetBookId);
    return result;
  }
  getOffPeakStatus() { return evaluateDeepSeekOffPeakWindow(this.clock.nowMs()); }
  getOffPeakSchedule() { return this.offPeakAutoRunner.getStatus(); }
  scheduleOffPeakRun(input: { bookId: string; volumeId: string }) { this.ensureOpened(input.bookId); return this.offPeakAutoRunner.schedule(input.bookId, input.volumeId); }
  cancelOffPeakRun() { return this.offPeakAutoRunner.cancel(); }
  listGeminiCaches(bookId?: string) { return new GeminiCacheManager(this.deps.globalRepo, this.clock).listAll(bookId); }
  cleanupExpiredGeminiCaches() { return new GeminiCacheManager(this.deps.globalRepo, this.clock).cleanupExpired(); }
  listBatchJobs(bookId?: string) { return this.deps.globalRepo.listBatchJobs?.(bookId) ?? []; }
  exportVolumeBatchJsonl(input: { bookId: string; volumeId: string; providerType?: 'openai' | 'gemini' }) {
    return exportVolumeBatchJsonlImpl({ ctx: this.ensureOpened(input.bookId), globalRepo: this.deps.globalRepo, ...input });
  }
  importBatchResultJsonl(input: { bookId: string; rawJsonl: string; jobId?: string }) {
    return importBatchResultJsonlImpl({ ctx: this.ensureOpened(input.bookId), globalRepo: this.deps.globalRepo, ...input });
  }
  exportAnfSkillPack(input: { packId: string; bookId?: string }) { return exportAnfSkillPackImpl({ globalRepo: this.deps.globalRepo, packId: input.packId }); }
  importAnfSkillPack(input: { base64: string; mergeBannedPhrases?: boolean }) { return importAnfSkillPackImpl({ globalRepo: this.deps.globalRepo, ...input }); }
  private requireSecretVault() {
    if (!this.deps.secretVault) throw new PipelineStateError('当前运行环境未初始化加密保险箱（SecretVault）。');
    return this.deps.secretVault;
  }
  getWebDavConfig() { return getWebDavConfigImpl(this.deps.globalRepo); }
  saveWebDavConfig(input: { endpointUrl: string; username: string; password?: string | null; remoteDir: string; autoSyncEnabled: boolean }) {
    return saveWebDavConfigImpl({ globalRepo: this.deps.globalRepo, vault: this.requireSecretVault(), ...input });
  }
  testWebDavConnection() { return testWebDavConnectionImpl({ globalRepo: this.deps.globalRepo, vault: this.requireSecretVault() }); }
  async uploadBookToWebDav(bookId: string, format: 'mirror' | 'anfbook' = 'mirror') {
    if (format === 'anfbook') {
      const book = this.ensureOpened(bookId).repo.getBook(bookId);
      const safeTitle = (book?.title || bookId).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48);
      const stamp = new Date(this.clock.nowMs()).toISOString().replace(/[:.]/g, '-');
      const fileName = `${safeTitle}-${stamp}.anfbook`;
      const tempPath = join(tmpdir(), `nf-webdav-up-${randomUUID()}.anfbook`);
      try {
        await this.exportBookArchive({
          bookId,
          outputPath: tempPath,
          includeBackups: false,
          includeCharacterCards: true
        });
        const content = readFileSync(tempPath);
        return await uploadBytesToWebDavImpl({
          globalRepo: this.deps.globalRepo,
          vault: this.requireSecretVault(),
          fileName,
          content
        });
      } finally {
        rmSync(tempPath, { force: true });
      }
    }
    const mirror = exportGitMirrorArchive(this.ensureOpened(bookId).repo, bookId);
    return uploadBytesToWebDavImpl({
      globalRepo: this.deps.globalRepo,
      vault: this.requireSecretVault(),
      fileName: mirror.fileName,
      content: Buffer.from(mirror.contentBase64, 'base64')
    });
  }
  listWebDavRemoteFiles() { return listWebDavRemoteFilesImpl({ globalRepo: this.deps.globalRepo, vault: this.requireSecretVault() }); }
  async downloadWebDavFile(input: { fileName: string; importIfArchive?: boolean }) {
    const safeName = sanitizeWebDavFileName(input.fileName);
    const downloaded = await downloadBytesFromWebDavImpl({
      globalRepo: this.deps.globalRepo,
      vault: this.requireSecretVault(),
      fileName: safeName
    });
    const downloadsDir = join(this.getDefaultBooksRootDir(), 'webdav-downloads');
    mkdirSync(downloadsDir, { recursive: true });
    const savedPath = join(downloadsDir, downloaded.fileName);
    writeFileSync(savedPath, downloaded.content);
    if (input.importIfArchive && downloaded.fileName.toLowerCase().endsWith('.anfbook')) {
      const imported = this.importBookArchive({ archivePath: savedPath });
      return {
        ok: true,
        fileName: downloaded.fileName,
        savedPath,
        byteLength: downloaded.byteLength,
        importedBookId: imported.workspace.book.id,
        importedTitle: imported.workspace.book.title
      };
    }
    return {
      ok: true,
      fileName: downloaded.fileName,
      savedPath,
      byteLength: downloaded.byteLength
    };
  }
  notifyWebDavBookChanged(bookId: string): boolean { return this.webdavAutoSync.notifyBookChanged(bookId); }
  generateImageAsset(input: { kind: 'cover' | 'portrait'; prompt: string; title?: string; subtitle?: string; providerId?: string; model?: string }) {
    return generateImageAssetImpl({ globalRepo: this.deps.globalRepo, ...input });
  }

  closeAll(): void {
    this.promptTrials.dispose();
    this.localMirror.dispose();
    this.offPeakAutoRunner.dispose();
    this.webdavAutoSync.dispose();
    void this.mcpServer.stop();
    for (const controller of this.rebuildingBooks.values()) controller.abort();
    this.rebuildingBooks.clear();
    for (const ctx of this.opened.values()) {
      ctx.pipelineRunner.abortActiveRuns();
      if (ctx.db.open) ctx.db.close();
    }
    this.opened.clear();
  }

  private registerContext(bookId: string, dbPath: string, db: SqliteDatabase, repo: BookRepository): OpenedBookContext {
    const retriever = new HybridRetriever(repo);
    refreshEmbeddingClientImpl(this.deps, retriever, bookId);
    refreshRerankerClientImpl(this.deps, retriever);
    const gateService = new BookGateService(this.deps.modelRouter);
    const promptResolver = createPromptResolverImpl(this.deps.globalRepo, repo);
    const pipelineRunner = new PipelineRunner({
      llm: this.deps.modelRouter,
      globalRepo: this.deps.globalRepo,
      gateService,
      retriever,
      chunkBuilder: retriever,
      loreSimilarity: retriever,
      promptResolver,
      getBetaReaderSettings: () => resolveAiRuntimeSettings(this.deps.globalRepo.getSetting(AI_RUNTIME_SETTINGS_KEY)).betaReader,
      getWriterModelId: () => this.deps.globalRepo.getAgentRoute('writer')?.primary.model,
      getExplicitGeminiCacheConfig: () => {
        const enabled = Boolean(resolveAiRuntimeSettings(this.deps.globalRepo.getSetting(AI_RUNTIME_SETTINGS_KEY)).enableExplicitGeminiCache);
        const primary = this.deps.globalRepo.getAgentRoute('writer')?.primary;
        let provider = null;
        if (enabled && primary) {
          try { provider = this.deps.globalRepo.getDecryptedProvider(primary.providerId); } catch { provider = null; }
        }
        return { enabled, provider, model: primary?.model };
      },
      clock: this.clock,
      getInterStageDelayMs: () => resolveAiRuntimeSettings(this.deps.globalRepo.getSetting(AI_RUNTIME_SETTINGS_KEY)).interStageDelayMs,
      onEvent: (event) => {
        if (event.type === 'chapter_committed') this.syncBookIndex(bookId);
        this.deps.onPipelineEvent?.(event);
      },
      secretsToRedact: () => {
        try {
          return this.deps.globalRepo.listProviders().map((meta) => {
            try { return this.deps.globalRepo.getDecryptedProvider(meta.id)?.apiKey; } catch { return null; }
          });
        } catch {
          return [];
        }
      }
    });
    const ctx: OpenedBookContext = {
      bookId, dbPath, db, repo, retriever, gateService, pipelineRunner,
      lastBackedUpTotalChanges: getDbTotalChanges(db)
    };
    cleanupStaleBackupTempFiles(getBookBackupsDir(dbPath), this.clock.nowMs());
    this.opened.set(bookId, ctx);
    this.localMirror.onOpen(ctx);
    return ctx;
  }
}
