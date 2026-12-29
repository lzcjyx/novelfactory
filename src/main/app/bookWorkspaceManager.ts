import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  statSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ClockPort } from '@main/domain/ports';
import {
  buildImportPreview,
  parseManuscriptImportSource
} from '@main/domain/import';
import { LoreMatcher } from '@main/domain/memory/loreMatcher';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { StateExtractor } from '@main/domain/pipeline/stateExtractor';
import {
  buildReplacementPlan,
  searchChapters
} from '@main/domain/search';
import {
  analyzeVolumePacing,
  auditBookConsistency
} from '@main/domain/state';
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
import {
  charaCardV2ToInternal,
  exportBookManuscript,
  exportCharacterToCharx,
  exportCharacterV2ToPng,
  importCharaCardV2PngToBook,
  importCharxToBook,
  internalToCharaCardV2,
  parseCharaCardV2Json
} from '@main/infra/formats';
import {
  chunkTextForMemory,
  createModelRouterEmbeddingClient,
  HybridRetriever,
  OpenAICompatRerankerClient,
  segmentChineseForFts
} from '@main/infra/retrieval';
import type {
  BookBackupReason,
  BookBackupRecord,
  BookBackupsListResult,
  BookIndexRecord,
  BookWorkspaceState,
  ChapterSwipeCandidate,
  ChapterVersionRecord,
  CharacterRecord,
  ConsistencyAuditReport,
  CrossChapterReplaceResult,
  CrossChapterSearchResult,
  EmbeddingBindingStatus,
  ExportBookArchiveResult,
  ExportPlatformPreset,
  ImportBookArchiveResult,
  ImportPreviewResult,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreEntryRecord,
  LoreSimilarityCheckResult,
  LoreTestMatchResult,
  ManuscriptExportResult,
  McpServerStatus,
  ModelBinding,
  PipelineRunRecord,
  PromptLibraryEntryView,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  ReextractChapterStateResult,
  ReplanProposalStatus,
  RerankerBindingStatus,
  RestoreBookBackupResult,
  ReverseBookImportResult,
  StorageInfo,
  StyleAuditV2Report,
  StyleSampleRecord,
  StyleSampleTag,
  StyleSkillPackRecord,
  SwipeNodeType,
  UniqueItemRecord,
  VectorIndexRebuildMode,
  VectorIndexRebuildResult,
  VectorIndexStatus,
  VolumePacingReport
} from '@shared/types/domain';
import {
  AI_RUNTIME_SETTINGS_KEY,
  resolveAiRuntimeSettings,
  supportsEmbeddings
} from '@shared/contracts/ai';
import {
  type BatchReviewLoreCandidatesInput,
  type CreateBookInput,
  type GenerateReplanInput,
  type ImportBookFromTextInput,
  type PreviewBookImportInput,
  type ResolveReplanProposalInput,
  type ReviewLoreCandidateInput,
  type StartPipelineInput,
  type UpsertCharacterInput,
  type UpsertForeshadowingInput,
  type UpsertLoreInput
} from '@shared/contracts/pipeline';
import { BookGateService } from './bookGateService';
import { PipelineRunner } from './pipelineRunner';
import { PipelineLockError, PipelineStateError } from './pipelineErrors';
import {
  backupAllOpenedImpl,
  createBookBackupImpl,
  exportBookArchiveImpl,
  importBookArchiveImpl,
  isContextDirty,
  restoreBookBackupImpl,
  type ArchiveBackupCallbacks
} from './workspace/archiveBackupService';
import {
  batchReviewLoreCandidatesImpl,
  checkLoreCandidateSimilaritiesImpl,
  reviewLoreCandidateImpl
} from './workspace/loreReviewService';
import { importBookFromTextImpl } from './workspace/reverseImportService';
import {
  addBannedPhraseImpl,
  applyPromptPresetImpl,
  auditStyleV2Impl,
  createPromptResolverImpl,
  listPromptHistoryImpl,
  listPromptTemplatesImpl,
  resetPromptTemplateImpl,
  rollbackPromptTemplateImpl,
  savePromptTemplateImpl
} from './workspace/promptAndStyleService';
import {
  deconstructNarrativeDnaImpl,
  deleteStyleSkillPackImpl,
  exportStyleSkillPackJsonImpl,
  importStyleSkillPackJsonImpl,
  listStyleSkillPacksImpl,
  mountStyleSkillPackToBookImpl
} from './workspace/narrativeDnaService';
import {
  exportGitMirrorArchive,
  importCharaCardV3ToBook,
  internalToCharaCardV3
} from '@main/infra/formats';
import { LocalMcpServer } from '@main/infra/mcp/localMcpServer';
import {
  adoptChapterSwipeImpl,
  generateChapterSwipesImpl
} from './workspace/swipesService';
import {
  ghostCompleteProseImpl,
  workshopChatImpl,
  workshopCreateLoreCandidateImpl,
  workshopCreateOutlineProposalImpl
} from './workspace/workshopChatService';
import {
  deleteSeriesImpl,
  linkBookToSeriesImpl,
  listSeriesImpl,
  syncEntitiesBetweenBooksImpl,
  unlinkBookFromSeriesImpl,
  upsertSeriesImpl
} from './workspace/seriesService';
import {
  exportVolumeBatchJsonlImpl,
  importBatchResultJsonlImpl
} from './workspace/batchJobService';
import { OffPeakAutoRunner } from './workspace/offPeakAutoRunner';
import {
  exportAnfSkillPackImpl,
  importAnfSkillPackImpl
} from './workspace/anfSkillPackService';
import {
  WebDavAutoSyncScheduler,
  getWebDavConfigImpl,
  listWebDavRemoteFilesImpl,
  saveWebDavConfigImpl,
  testWebDavConnectionImpl,
  uploadBytesToWebDavImpl
} from './workspace/webdavSyncService';
import { generateImageAssetImpl } from './workspace/imageGenService';
import { evaluateDeepSeekOffPeakWindow } from '@main/domain/pipeline/offPeakScheduler';
import { GeminiCacheManager } from '@main/infra/ai/geminiCacheManager';
import { buildPrintableBookHtmlForExport } from '@main/infra/formats/manuscriptExporter';
import {
  buildBookSlug,
  getDbTotalChanges,
  normalizePathForCompare,
  parseStringArray,
  validateAndEnsureWritableDir,
  type BookWorkspaceManagerDeps,
  type OpenedBookContext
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

  constructor(private readonly deps: BookWorkspaceManagerDeps) {
    this.clock = deps.clock ?? { nowMs: () => Date.now() };
    this.mcpServer = new LocalMcpServer({
      getBookId: () => {
        const keys = [...this.opened.keys()];
        return keys.length > 0 ? keys[keys.length - 1]! : null;
      },
      getRepo: (bookId) => this.opened.get(bookId)?.repo ?? null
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

  getDefaultBooksRootDir(): string {
    const saved = this.deps.globalRepo.getSetting<string>(BOOKS_ROOT_DIR_SETTINGS_KEY);
    if (typeof saved === 'string' && saved.trim() && isAbsolute(saved.trim()) && !saved.includes('\0')) {
      return resolve(saved.trim());
    }
    return resolve(this.deps.booksRootDir);
  }

  setDefaultBooksRootDir(dirPath: string): StorageInfo {
    const resolved = validateAndEnsureWritableDir(dirPath);
    this.deps.globalRepo.setSetting(BOOKS_ROOT_DIR_SETTINGS_KEY, resolved);
    return this.getStorageInfo();
  }

  getStorageInfo(): StorageInfo {
    const defaultBooksRootDir = this.getDefaultBooksRootDir();
    const userDataDir = resolve(this.deps.userDataDir ?? dirname(this.deps.booksRootDir));
    const globalDbPath = resolve(this.deps.globalDbPath ?? join(userDataDir, 'global.sqlite'));
    return {
      defaultBooksRootDir,
      userDataDir,
      globalDbPath
    };
  }

  isAllowedRevealPath(targetPath: string): boolean {
    const trimmed = targetPath.trim();
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
      return false;
    }
    const normalized = normalizePathForCompare(trimmed);
    const info = this.getStorageInfo();
    const allowed = new Set<string>([
      normalizePathForCompare(info.defaultBooksRootDir),
      normalizePathForCompare(this.deps.booksRootDir),
      normalizePathForCompare(info.userDataDir),
      normalizePathForCompare(info.globalDbPath)
    ]);
    for (const book of this.deps.globalRepo.listBooksIndex()) {
      if (book.dbPath) {
        allowed.add(normalizePathForCompare(book.dbPath));
        allowed.add(normalizePathForCompare(dirname(book.dbPath)));
        allowed.add(normalizePathForCompare(getBookBackupsDir(book.dbPath)));
      }
    }
    return allowed.has(normalized);
  }

  listBooks(): BookIndexRecord[] {
    return this.deps.globalRepo.listBooksIndex();
  }

  createBook(input: CreateBookInput): BookWorkspaceState {
    const rootDir = input.parentDir
      ? validateAndEnsureWritableDir(input.parentDir)
      : validateAndEnsureWritableDir(this.getDefaultBooksRootDir());
    const bookId = randomUUID();
    const slug = buildBookSlug(input.title, bookId);
    const bookDir = join(rootDir, slug);
    mkdirSync(bookDir, { recursive: true });
    const dbPath = join(bookDir, 'novel.sqlite');

    const db = openSqliteDatabase(dbPath);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db, this.clock);

    const book = repo.createBook({
      id: bookId,
      title: input.title,
      genrePreset: input.genrePreset,
      povMode: input.povMode,
      targetTotalWords: input.targetTotalWords,
      targetChapterWords: input.targetChapterWords,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'draft',
      styleProfileJson: JSON.stringify(input.styleProfile ?? {})
    });

    const now = this.clock.nowMs();
    this.deps.globalRepo.upsertBookIndex({
      id: book.id,
      title: book.title,
      slug,
      dbPath,
      genrePreset: book.genrePreset,
      targetTotalWords: book.targetTotalWords,
      wordCount: 0,
      lastOpenedAt: now,
      createdAt: now,
      updatedAt: now
    });

    const ctx = this.registerContext(book.id, dbPath, db, repo);
    return this.readWorkspaceState(ctx);
  }

  openBook(bookId: string): BookWorkspaceState {
    const ctx = this.ensureOpened(bookId);
    const existingIndex = this.deps.globalRepo
      .listBooksIndex()
      .find((entry) => entry.id === bookId);
    if (existingIndex) {
      const now = this.clock.nowMs();
      this.deps.globalRepo.upsertBookIndex({
        ...existingIndex,
        lastOpenedAt: now,
        updatedAt: now
      });
    }
    return this.readWorkspaceState(ctx);
  }

  /**
   * Opens and registers an existing `novel.sqlite` project (or folder containing `novel.sqlite`)
   * from any absolute path on disk. Validates schema read-only first so foreign SQLite files
   * (such as `global.sqlite`) are rejected without modification.
   */
  openExistingBook(targetPath: string): BookWorkspaceState {
    const trimmed = targetPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new PipelineStateError('项目路径不能为空或包含非法字符。');
    }
    if (!isAbsolute(trimmed)) {
      throw new PipelineStateError(`项目路径必须是绝对路径：${trimmed}`);
    }
    const resolvedTarget = resolve(trimmed);
    if (!existsSync(resolvedTarget)) {
      throw new PipelineStateError(`所选路径不存在：${resolvedTarget}`);
    }
    const stat = statSync(resolvedTarget);
    const dbPath = stat.isDirectory()
      ? join(resolvedTarget, 'novel.sqlite')
      : resolvedTarget;
    if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
      throw new PipelineStateError(`所选目录中未找到 novel.sqlite 项目文件：${resolvedTarget}`);
    }

    // Inspect schema read-only first to avoid creating WAL files or mutating unrelated DBs.
    let probeDb: SqliteDatabase | null = null;
    let bookIdFromProbe: string;
    try {
      probeDb = openSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
      const booksTable = probeDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'books'")
        .get() as { name: string } | undefined;
      if (!booksTable) {
        throw new PipelineStateError('所选 SQLite 文件不是有效的 AI小说工厂 项目（缺少 books 表）。');
      }
      const cols = probeDb
        .prepare('PRAGMA table_info(books)')
        .all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      for (const required of ['id', 'title', 'genre_preset', 'target_total_words']) {
        if (!colNames.has(required)) {
          throw new PipelineStateError('所选 SQLite 文件缺少必需的书籍字段，无法导入。');
        }
      }
      const rows = probeDb
        .prepare('SELECT id FROM books LIMIT 2')
        .all() as Array<{ id: string }>;
      if (rows.length !== 1 || !rows[0]?.id) {
        throw new PipelineStateError('所选项目库中书籍记录异常（期望恰好 1 条记录）。');
      }
      bookIdFromProbe = rows[0].id;
    } catch (error) {
      if (error instanceof PipelineStateError) {
        throw error;
      }
      throw new PipelineStateError(
        `无法读取所选项目文件（可能已损坏或并非 SQLite 数据库）：${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      if (probeDb?.open) {
        probeDb.close();
      }
    }

    const existingCtx = this.opened.get(bookIdFromProbe);
    if (
      existingCtx &&
      normalizePathForCompare(existingCtx.dbPath) !== normalizePathForCompare(dbPath)
    ) {
      if (
        existingCtx.pipelineRunner.isBookLocked(bookIdFromProbe) ||
        this.rebuildingBooks.has(bookIdFromProbe) ||
        this.reextractingBooks.has(bookIdFromProbe)
      ) {
        throw new PipelineLockError(
          `书籍${formatCornerQuotedTitle(bookIdFromProbe)}正在运行流水线或重建向量索引，请等待或暂停后再切换项目文件。`
        );
      }
      if (existingCtx.db.open) {
        existingCtx.db.close();
      }
      this.opened.delete(bookIdFromProbe);
    }

    const db =
      existingCtx &&
      existingCtx.db.open &&
      normalizePathForCompare(existingCtx.dbPath) === normalizePathForCompare(dbPath)
        ? existingCtx.db
        : openSqliteDatabase(dbPath, { fileMustExist: true });

    let ctx: OpenedBookContext;
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db, this.clock);
      const book = repo.getBook(bookIdFromProbe);
      if (!book) {
        throw new PipelineStateError('无法从所选项目库读取书籍信息。');
      }
      const totalWords = repo
        .listChaptersByBook(book.id)
        .reduce((acc, ch) => acc + ch.wordCount, 0);
      const existingIndex = this.deps.globalRepo
        .listBooksIndex()
        .find((entry) => entry.id === book.id);
      const folderName = basename(dirname(dbPath));
      const slug =
        existingIndex?.slug ||
        (folderName && folderName !== '.' && folderName !== '/'
          ? folderName
          : buildBookSlug(book.title, book.id));
      const now = this.clock.nowMs();
      this.deps.globalRepo.upsertBookIndex({
        id: book.id,
        title: book.title,
        slug,
        dbPath,
        genrePreset: book.genrePreset,
        targetTotalWords: book.targetTotalWords,
        wordCount: totalWords,
        lastOpenedAt: now,
        createdAt: existingIndex?.createdAt ?? book.createdAt,
        updatedAt: now
      });

      ctx =
        existingCtx &&
        existingCtx.db === db &&
        normalizePathForCompare(existingCtx.dbPath) === normalizePathForCompare(dbPath)
          ? existingCtx
          : this.registerContext(book.id, dbPath, db, repo);
      if (ctx === existingCtx) {
        this.refreshEmbeddingClient(ctx.retriever, ctx.bookId);
      }
    } catch (error) {
      if (!existingCtx || existingCtx.db !== db) {
        if (db.open) {
          db.close();
        }
      }
      throw error;
    }

    return this.readWorkspaceState(ctx);
  }

  ensureOpened(bookId: string): OpenedBookContext {
    const cached = this.opened.get(bookId);
    if (cached && cached.db.open) {
      this.refreshEmbeddingClient(cached.retriever, cached.bookId);
      return cached;
    }

    const index = this.deps.globalRepo
      .listBooksIndex()
      .find((entry) => entry.id === bookId);
    if (!index) {
      throw new PipelineStateError(`Book "${bookId}" not found in global index.`);
    }

    const db = openSqliteDatabase(index.dbPath);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db, this.clock);
    return this.registerContext(bookId, index.dbPath, db, repo);
  }

  getBookState(bookId: string): BookWorkspaceState {
    return this.readWorkspaceState(this.ensureOpened(bookId));
  }

  syncBookIndex(bookId: string): void {
    const ctx = this.opened.get(bookId);
    if (!ctx || !ctx.db.open) {
      return;
    }
    const book = ctx.repo.getBook(bookId);
    const index = this.deps.globalRepo
      .listBooksIndex()
      .find((entry) => entry.id === bookId);
    if (!book || !index) {
      return;
    }
    const totalWords = ctx.repo
      .listChaptersByBook(bookId)
      .reduce((acc, ch) => acc + ch.wordCount, 0);
    const now = this.clock.nowMs();
    this.deps.globalRepo.upsertBookIndex({
      ...index,
      title: book.title,
      genrePreset: book.genrePreset,
      targetTotalWords: book.targetTotalWords,
      wordCount: totalWords,
      updatedAt: now
    });
  }

  upsertCharacter(input: UpsertCharacterInput) {
    const ctx = this.ensureOpened(input.bookId);
    const id = input.id ?? randomUUID();
    const existing = input.id ? ctx.repo.getCharacter(input.id) : null;
    return ctx.repo.upsertCharacter({
      id,
      name: input.name,
      aliasesJson: input.aliasesJson,
      roleTier: input.roleTier,
      coreCardV2Json: input.coreCardV2Json,
      avatarPng: existing?.avatarPng ?? null,
      arcPlanJson: input.arcPlanJson,
      isActive: input.isActive,
      isDraft: input.isDraft ?? existing?.isDraft ?? false,
      sourceChapterIndex:
        input.sourceChapterIndex !== undefined
          ? input.sourceChapterIndex
          : existing?.sourceChapterIndex ?? null
    });
  }

  promoteCharacterDraft(input: { bookId: string; characterId: string }) {
    const ctx = this.ensureOpened(input.bookId);
    const existing = ctx.repo.getCharacter(input.characterId);
    if (!existing) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    let nextCoreCardJson = existing.coreCardV2Json;
    try {
      const parsed = JSON.parse(existing.coreCardV2Json) as {
        data?: {
          tags?: unknown;
          extensions?: { novelFactory?: Record<string, unknown> };
        };
      };
      if (parsed && typeof parsed === 'object' && parsed.data) {
        if (Array.isArray(parsed.data.tags)) {
          parsed.data.tags = parsed.data.tags.filter((t) => t !== 'auto_draft');
        }
        if (parsed.data.extensions?.novelFactory) {
          parsed.data.extensions.novelFactory.isDraft = false;
        }
        nextCoreCardJson = JSON.stringify(parsed);
      }
    } catch {
      // keep existing JSON as-is
    }
    return ctx.repo.upsertCharacter({
      id: existing.id,
      name: existing.name,
      aliasesJson: existing.aliasesJson,
      roleTier: existing.roleTier,
      coreCardV2Json: nextCoreCardJson,
      avatarPng: existing.avatarPng,
      arcPlanJson: existing.arcPlanJson,
      isActive: true,
      isDraft: false,
      sourceChapterIndex: existing.sourceChapterIndex ?? null
    });
  }

  deleteCharacterDraft(input: {
    bookId: string;
    characterId: string;
  }): { ok: true; deletedCharacterId: string } {
    const ctx = this.ensureOpened(input.bookId);
    if (ctx.pipelineRunner.isBookLocked(input.bookId)) {
      throw new PipelineLockError(
        '当前有运行中的流水线任务，请先暂停或等待完成后再删除草稿角色卡。'
      );
    }
    const existing = ctx.repo.getCharacter(input.characterId);
    if (!existing) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    if (!existing.isDraft) {
      throw new PipelineStateError(
        `角色${formatCornerQuotedTitle(existing.name)}已是正式角色卡，仅允许直接删除自动提取的草稿卡。`
      );
    }
    ctx.repo.transaction(() => {
      const ownedLore = ctx.repo.listLoreEntriesByCharacter(existing.id);
      for (const lore of ownedLore) {
        ctx.repo.deleteMemoryChunksBySource('lore', lore.id);
      }
      ctx.repo.deleteCharacter(existing.id);
    });
    return { ok: true, deletedCharacterId: existing.id };
  }

  importCharacterV2Json(input: {
    bookId: string;
    jsonText: string;
    characterId?: string;
    roleTier?: UpsertCharacterInput['roleTier'];
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const card = parseCharaCardV2Json(JSON.parse(input.jsonText));
    const mapped = charaCardV2ToInternal(card, {
      characterId: input.characterId,
      roleTier: input.roleTier
    });
    return ctx.repo.transaction(() => {
      const existing = input.characterId
        ? ctx.repo.getCharacter(input.characterId)
        : null;
      const character = ctx.repo.upsertCharacter({
        ...mapped.character,
        avatarPng: existing?.avatarPng ?? mapped.character.avatarPng
      });
      ctx.repo.deleteLoreEntriesByCharacter(character.id);
      const savedLore = mapped.privateLoreEntries.map((entry) =>
        ctx.repo.upsertLoreEntry(entry)
      );
      if (mapped.initialSnapshot) {
        ctx.repo.upsertCharacterSnapshot(mapped.initialSnapshot);
      }
      return { character, importedLoreCount: savedLore.length };
    });
  }

  importCharacterV2Png(input: {
    bookId: string;
    pngBase64: string;
    characterId?: string;
    roleTier?: UpsertCharacterInput['roleTier'];
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const bytes = Buffer.from(input.pngBase64, 'base64');
    const imported = importCharaCardV2PngToBook(ctx.repo, bytes, {
      characterId: input.characterId,
      roleTier: input.roleTier
    });
    return {
      character: imported.character,
      importedLoreCount: imported.privateLoreEntries.length
    };
  }

  exportCharacterV2Json(input: {
    bookId: string;
    characterId: string;
    asOfChapterIndex?: number;
  }): { jsonText: string } {
    const ctx = this.ensureOpened(input.bookId);
    const character = ctx.repo.getCharacter(input.characterId);
    if (!character) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    const privateLoreEntries = ctx.repo.listLoreEntriesByCharacter(input.characterId);
    const snap =
      input.asOfChapterIndex !== undefined
        ? ctx.repo.getLatestSnapshotBeforeChapter(
            input.characterId,
            input.asOfChapterIndex
          )
        : null;
    const card = internalToCharaCardV2({
      character,
      privateLoreEntries,
      ...(snap && input.asOfChapterIndex !== undefined
        ? {
            snapshotOverlay: {
              chapterIndex: input.asOfChapterIndex,
              snapshot: snap,
              appendToScenario: true
            }
          }
        : {})
    });
    return { jsonText: JSON.stringify(card, null, 2) };
  }

  exportCharacterV2Png(input: {
    bookId: string;
    characterId: string;
    asOfChapterIndex?: number;
  }): { pngBase64: string } {
    const ctx = this.ensureOpened(input.bookId);
    const exported = exportCharacterV2ToPng(ctx.repo, input.characterId, {
      chapterIndex: input.asOfChapterIndex,
      includeDynamicSnapshot: input.asOfChapterIndex !== undefined,
      appendToScenario: true
    });
    return { pngBase64: Buffer.from(exported.pngBytes).toString('base64') };
  }

  async upsertLoreEntry(input: UpsertLoreInput) {
    const ctx = this.ensureOpened(input.bookId);
    const saved = ctx.repo.upsertLoreEntry({
      id: input.id ?? randomUUID(),
      category: input.category,
      title: input.title,
      keysJson: input.keysJson,
      secondaryKeysJson: input.secondaryKeysJson,
      content: input.content,
      constant: input.constant,
      selective: input.selective,
      insertionOrder: input.insertionOrder,
      tokenEstimate: estimateTokenCount(input.content),
      unlockedChapterIndex: input.unlockedChapterIndex,
      enabled: input.enabled,
      ownerCharacterId: input.ownerCharacterId ?? null,
      v2MetaJson: input.v2MetaJson ?? '{}'
    });

    if (!saved.enabled) {
      ctx.repo.deleteMemoryChunksBySource('lore', saved.id);
      return saved;
    }

    const parseKeysSafe = (raw: string): string[] => {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed)
          ? parsed.filter((item): item is string => typeof item === 'string')
          : [];
      } catch {
        return [];
      }
    };
    const extraTerms = [
      saved.title,
      ...parseKeysSafe(saved.keysJson),
      ...parseKeysSafe(saved.secondaryKeysJson)
    ];

    await ctx.retriever.indexTextChunks({
      sourceType: 'lore',
      sourceId: saved.id,
      chapterIndex: saved.unlockedChapterIndex,
      text: `${saved.title}\n${saved.content}`,
      extraTerms,
      bestEffortEmbedding: true
    });
    return saved;
  }

  testLoreMatch(input: {
    bookId: string;
    seedText: string;
    currentChapterIndex: number;
  }): LoreTestMatchResult {
    const ctx = this.ensureOpened(input.bookId);
    const result = this.loreMatcher.scan({
      entries: ctx.repo.listLoreEntries(),
      seedText: input.seedText,
      currentChapterIndex: input.currentChapterIndex,
      characters: ctx.repo.listCharacters(),
      maxRecursionDepth: 2
    });
    return {
      constantEntries: result.constantEntries.map((item) => ({
        loreId: item.entry.id,
        title: item.entry.title,
        depth: item.depth,
        matchedKeys: item.matchedKeys,
        tokenCount: item.tokenCount
      })),
      dynamicEntries: result.dynamicEntries.map((item) => ({
        loreId: item.entry.id,
        title: item.entry.title,
        depth: item.depth,
        matchedKeys: item.matchedKeys,
        tokenCount: item.tokenCount
      })),
      spoilerLockedIds: result.spoilerLockedIds,
      matchedCharacters: result.matchedCharacters.map((m) => ({
        characterId: m.character.id,
        name: m.character.name,
        matchedTerms: m.matchedTerms
      }))
    };
  }

  listLoreCandidates(input: {
    bookId: string;
    status?: LoreCandidateStatus;
  }): LoreCandidateRecord[] {
    const ctx = this.ensureOpened(input.bookId);
    return ctx.repo.listLoreCandidates(input.status);
  }

  async reviewLoreCandidate(input: ReviewLoreCandidateInput): Promise<{
    candidate: LoreCandidateRecord;
    loreEntry: LoreEntryRecord | null;
  }> {
    const ctx = this.ensureOpened(input.bookId);
    return reviewLoreCandidateImpl(ctx, this.clock, input);
  }

  async checkLoreCandidateSimilarities(input: {
    bookId: string;
    threshold?: number;
  }): Promise<LoreSimilarityCheckResult> {
    const ctx = this.ensureOpened(input.bookId);
    return checkLoreCandidateSimilaritiesImpl(ctx, input.threshold);
  }

  async batchReviewLoreCandidates(input: BatchReviewLoreCandidatesInput): Promise<{
    reviewedCount: number;
    createdLoreCount: number;
    skipped: Array<{ candidateId: string; reason: string }>;
  }> {
    const ctx = this.ensureOpened(input.bookId);
    return batchReviewLoreCandidatesImpl(ctx, this.clock, input);
  }

  auditConsistency(input: {
    bookId: string;
    overdueChapterThreshold?: number;
  }): ConsistencyAuditReport {
    const ctx = this.ensureOpened(input.bookId);
    const book = ctx.repo.getBook(input.bookId);
    const chapters = ctx.repo.listChaptersByBook(input.bookId);
    const characters = ctx.repo.listCharacters();
    const snapshots = characters.flatMap((c) => ctx.repo.listCharacterSnapshots(c.id));
    const chapterTexts: Record<string, string> = {};
    for (const ch of chapters) {
      if (!ch.activeVersionId) continue;
      const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
      if (ver?.contentMd) {
        chapterTexts[String(ch.chapterIndex)] = ver.contentMd;
      }
    }
    return auditBookConsistency({
      volumes: ctx.repo.listVolumes(input.bookId),
      chapters,
      characters,
      snapshots,
      loreEntries: ctx.repo.listLoreEntries(),
      foreshadowing: ctx.repo.listForeshadowing(),
      uniqueItems: ctx.repo.listUniqueItems?.() ?? [],
      timelineEvents: ctx.repo.listTimelineEvents(),
      chapterTexts,
      povMode: book?.povMode,
      overdueChapterThreshold: input.overdueChapterThreshold,
      nowMs: this.clock.nowMs()
    });
  }

  previewBookImport(input: PreviewBookImportInput): ImportPreviewResult {
    const parsed = parseManuscriptImportSource(input);
    return buildImportPreview(parsed);
  }

  async importBookFromText(
    input: ImportBookFromTextInput
  ): Promise<ReverseBookImportResult> {
    return importBookFromTextImpl(
      {
        globalRepo: this.deps.globalRepo,
        modelRouter: this.deps.modelRouter,
        clock: this.clock,
        getDefaultBooksRootDir: () => this.getDefaultBooksRootDir(),
        refreshEmbeddingClient: (retriever, bookId) =>
          this.refreshEmbeddingClient(retriever, bookId),
        registerContext: (bookId, dbPath, db, repo) =>
          this.registerContext(bookId, dbPath, db, repo),
        removeOpenedContext: (bookId) => {
          this.opened.delete(bookId);
        },
        readWorkspaceState: (ctx) => this.readWorkspaceState(ctx)
      },
      input
    );
  }

  async generateReplanProposal(input: GenerateReplanInput) {
    const ctx = this.ensureOpened(input.bookId);
    return ctx.gateService.generateReplanProposal(ctx.repo, {
      bookId: input.bookId,
      volumeId: input.volumeId,
      triggerChapterIndex: input.triggerChapterIndex,
      maxChapters: input.maxChapters,
      userInstruction: input.userInstruction
    });
  }

  listReplanProposals(input: {
    bookId: string;
    volumeId?: string;
    status?: ReplanProposalStatus;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    return ctx.repo.listReplanProposals({
      volumeId: input.volumeId,
      status: input.status
    });
  }

  resolveReplanProposal(input: ResolveReplanProposalInput) {
    const ctx = this.ensureOpened(input.bookId);
    const hasApply = input.decisions.some((d) => d.action === 'apply');
    if (hasApply && ctx.pipelineRunner.isBookLocked(input.bookId)) {
      throw new PipelineLockError(
        '当前有运行中的流水线任务，请先暂停或等待完成后再应用滚动重规划细纲修订。'
      );
    }
    return ctx.gateService.resolveReplanProposal(
      ctx.repo,
      input.bookId,
      input.proposalId,
      input.decisions
    );
  }

  upsertForeshadowing(input: UpsertForeshadowingInput) {
    const ctx = this.ensureOpened(input.bookId);
    return ctx.repo.upsertForeshadowing({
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

  rollbackToChapter(input: {
    bookId: string;
    targetChapterIndex: number;
    resetChapters?: boolean;
    deleteFutureVersions?: boolean;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    if (ctx.pipelineRunner.isBookLocked(input.bookId)) {
      throw new PipelineLockError(
        `书籍 "${input.bookId}" 当前有运行中的流水线任务，禁止在运行期间执行回滚。`
      );
    }
    const result = this.rollbackService.rollbackToChapter(
      ctx.repo,
      input.targetChapterIndex,
      {
        resetChapters: input.resetChapters,
        deleteFutureVersions: input.deleteFutureVersions
      }
    );
    this.syncBookIndex(input.bookId);
    return result.report;
  }

  createVolume(input: {
    bookId: string;
    volumeIndex?: number;
    title: string;
    arcGoal?: string;
    transitionHook?: string;
    budgetLimitUsd?: number | null;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const existing = ctx.repo.listVolumes(input.bookId);
    const volumeIndex =
      input.volumeIndex ??
      (existing.length > 0 ? Math.max(...existing.map((v) => v.volumeIndex)) + 1 : 1);
    return ctx.repo.createVolume({
      id: randomUUID(),
      bookId: input.bookId,
      volumeIndex,
      title: input.title,
      arcGoal: input.arcGoal ?? '',
      outlineJson: JSON.stringify({
        transition_hook: input.transitionHook ?? ''
      }),
      outlineStatus: 'draft',
      summaryText: '',
      budgetLimitUsd: input.budgetLimitUsd ?? null
    });
  }

  createChapter(input: {
    bookId: string;
    volumeId: string;
    chapterIndex?: number;
    title: string;
    outlineBrief?: string;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const volume = ctx.repo.getVolume(input.volumeId);
    if (!volume || volume.bookId !== input.bookId) {
      throw new PipelineStateError(
        `Volume "${input.volumeId}" not found in book "${input.bookId}".`
      );
    }
    const allChapters = ctx.repo.listChaptersByBook(input.bookId);
    const chapterIndex =
      input.chapterIndex ??
      (allChapters.length > 0
        ? Math.max(...allChapters.map((c) => c.chapterIndex)) + 1
        : 1);
    return ctx.repo.createChapter({
      id: randomUUID(),
      volumeId: input.volumeId,
      chapterIndex,
      title: input.title,
      outlineBrief: input.outlineBrief ?? '',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'planned',
      summaryShort: '',
      wordCount: 0
    });
  }

  exportManuscript(input: {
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
  }): ManuscriptExportResult {
    const ctx = this.ensureOpened(input.bookId);
    return exportBookManuscript(ctx.repo, input);
  }

  buildPrintableHtml(input: {
    bookId: string;
    volumeId?: string;
    includeUnwrittenOutline?: boolean;
    authorName?: string;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    return buildPrintableBookHtmlForExport(ctx.repo, input);
  }

  listStyleSamples(bookId: string): StyleSampleRecord[] {
    const ctx = this.ensureOpened(bookId);
    return ctx.repo.listStyleSamples();
  }

  upsertStyleSample(input: {
    bookId: string;
    id?: string;
    title: string;
    sceneTag: StyleSampleTag;
    content: string;
    sourceChapterIndex?: number | null;
    pinned?: boolean;
    enabled?: boolean;
  }): StyleSampleRecord {
    const ctx = this.ensureOpened(input.bookId);
    return ctx.repo.upsertStyleSample({
      id: input.id ?? randomUUID(),
      title: input.title.trim(),
      sceneTag: input.sceneTag,
      content: input.content.trim(),
      sourceChapterIndex: input.sourceChapterIndex ?? null,
      pinned: Boolean(input.pinned),
      enabled: input.enabled ?? true
    });
  }

  deleteStyleSample(input: {
    bookId: string;
    sampleId: string;
  }): { ok: true; deletedSampleId: string } {
    const ctx = this.ensureOpened(input.bookId);
    ctx.repo.deleteStyleSample(input.sampleId);
    return { ok: true, deletedSampleId: input.sampleId };
  }

  getVolumePacing(input: {
    bookId: string;
    volumeId: string;
    passThreshold?: number;
  }): VolumePacingReport {
    const ctx = this.ensureOpened(input.bookId);
    const book = ctx.repo.getBook(input.bookId);
    const volume = ctx.repo.getVolume(input.volumeId);
    if (!book || !volume || volume.bookId !== input.bookId) {
      throw new PipelineStateError('未找到目标书籍或卷记录。');
    }
    const chapters = ctx.repo.listChaptersByVolume(volume.id);
    const versionsById = new Map<string, ChapterVersionRecord>();
    for (const ch of chapters) {
      if (ch.activeVersionId) {
        const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
        if (ver) {
          versionsById.set(ver.id, ver);
        }
      }
    }
    const foreshadowing = ctx.repo.listForeshadowing();
    return analyzeVolumePacing({
      volumeId: volume.id,
      targetChapterWords: book.targetChapterWords,
      chapters,
      versionsById,
      foreshadowing,
      passThreshold: input.passThreshold
    });
  }

  listBookBackups(bookId: string): BookBackupsListResult {
    const ctx = this.ensureOpened(bookId);
    return {
      backupsDir: getBookBackupsDir(ctx.dbPath),
      maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
      backups: listSqliteBackups(ctx.dbPath)
    };
  }

  private getArchiveCallbacks(): ArchiveBackupCallbacks {
    return {
      globalRepo: this.deps.globalRepo,
      clock: this.clock,
      appVersion: this.deps.appVersion ?? '0.7.0',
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
      readWorkspaceState: (ctx) => this.readWorkspaceState(ctx),
      syncBookIndex: (bookId) => this.syncBookIndex(bookId)
    };
  }

  hasOpenedBooks(): boolean {
    for (const ctx of this.opened.values()) {
      if (ctx.db.open) {
        return true;
      }
    }
    return false;
  }

  hasDirtyOpenedBooks(): boolean {
    for (const ctx of this.opened.values()) {
      if (isContextDirty(ctx)) {
        return true;
      }
    }
    return false;
  }

  async createBookBackup(
    bookId: string,
    reason: BookBackupReason = 'manual',
    options: { maxKeep?: number } = {}
  ): Promise<{ backup: BookBackupRecord; backups: BookBackupRecord[]; maxKeep: number }> {
    return createBookBackupImpl(this.getArchiveCallbacks(), bookId, reason, options);
  }

  async backupAllOpened(
    reason: BookBackupReason = 'quit',
    options: { onlyDirty?: boolean } = {}
  ): Promise<void> {
    return backupAllOpenedImpl(this.getArchiveCallbacks(), reason, options);
  }

  async exportBookArchive(input: {
    bookId: string;
    outputPath: string;
    includeBackups?: boolean;
    includeCharacterCards?: boolean;
  }): Promise<ExportBookArchiveResult> {
    return exportBookArchiveImpl(this.getArchiveCallbacks(), input);
  }

  importBookArchive(input: {
    archivePath: string;
    parentDir?: string;
  }): ImportBookArchiveResult {
    return importBookArchiveImpl(this.getArchiveCallbacks(), input);
  }

  abortActiveRuns(): void {
    for (const ctx of this.opened.values()) {
      ctx.pipelineRunner.abortActiveRuns();
    }
  }

  async startPipelineWithBackup(input: StartPipelineInput): Promise<PipelineRunRecord> {
    const ctx = this.ensureOpened(input.bookId);
    if (this.restoringBooks.has(input.bookId)) {
      throw new PipelineLockError('当前书库正在执行备份恢复，请稍后再启动批跑。');
    }
    if (this.rebuildingBooks.has(input.bookId)) {
      throw new PipelineLockError('当前书库正在重建向量索引，请等待或取消后再启动批跑。');
    }
    if (this.reextractingBooks.has(input.bookId)) {
      throw new PipelineLockError('当前书库正在重抽章节状态，请等待完成后再启动批跑。');
    }
    if (
      ctx.pipelineRunner.isBookLocked(input.bookId) ||
      this.startingBatchBooks.has(input.bookId)
    ) {
      throw new PipelineLockError(
        `书籍${formatCornerQuotedTitle(input.bookId)}当前已有运行中的流水线任务，请勿重复启动。`
      );
    }
    this.startingBatchBooks.add(input.bookId);
    try {
      // Check readiness before creating a backup so rejected runs do not churn rolling backups.
      ctx.gateService.assertVolumeReadyForBatch(ctx.repo, input.bookId, input.volumeId);
      if (input.startChapterIndex <= input.endChapterIndex) {
        await createBookBackupImpl(this.getArchiveCallbacks(), input.bookId, 'pre_batch', {
          maxKeep: DEFAULT_MAX_BOOK_BACKUPS
        });
      }
      return await ctx.pipelineRunner.startVolumeRun({
        repo: ctx.repo,
        bookId: input.bookId,
        volumeId: input.volumeId,
        startChapterIndex: input.startChapterIndex,
        endChapterIndex: input.endChapterIndex,
        options: input.options
      });
    } finally {
      this.startingBatchBooks.delete(input.bookId);
    }
  }

  async restoreBookBackup(input: {
    bookId: string;
    fileName: string;
  }): Promise<RestoreBookBackupResult> {
    return restoreBookBackupImpl(this.getArchiveCallbacks(), input);
  }

  searchAcrossChapters(input: {
    bookId: string;
    query: string;
    matchCase?: boolean;
    includeTitles?: boolean;
    includeOutlines?: boolean;
  }): CrossChapterSearchResult {
    const ctx = this.ensureOpened(input.bookId);
    const volumes = ctx.repo.listVolumes(input.bookId);
    const chapters = ctx.repo.listChaptersByBook(input.bookId);
    const activeContentByVersionId = new Map<string, string>();
    for (const ch of chapters) {
      if (ch.activeVersionId) {
        const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
        if (ver) {
          activeContentByVersionId.set(ch.activeVersionId, ver.contentMd);
        }
      }
    }
    return searchChapters({
      volumes,
      chapters,
      activeContentByVersionId,
      query: input.query,
      matchCase: input.matchCase,
      includeTitles: input.includeTitles,
      includeOutlines: input.includeOutlines
    });
  }

  replaceAcrossChapters(input: {
    bookId: string;
    query: string;
    replaceWith: string;
    matchCase?: boolean;
    includeTitles?: boolean;
    includeOutlines?: boolean;
    chapterIds: string[];
    expectedVersionIds?: Record<string, string | null>;
  }): CrossChapterReplaceResult {
    const ctx = this.ensureOpened(input.bookId);
    if (
      ctx.pipelineRunner.isBookLocked(input.bookId) ||
      this.startingBatchBooks.has(input.bookId) ||
      this.restoringBooks.has(input.bookId) ||
      this.rebuildingBooks.has(input.bookId) ||
      this.reextractingBooks.has(input.bookId)
    ) {
      throw new PipelineLockError(
        '当前有运行中的流水线任务，请先暂停或等待完成后再执行跨章批量替换。'
      );
    }

    const result = ctx.repo.transaction(() => {
      const chapters = ctx.repo.listChaptersByBook(input.bookId);
      const activeContentByVersionId = new Map<string, string>();
      for (const ch of chapters) {
        if (ch.activeVersionId) {
          const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
          if (ver) {
            activeContentByVersionId.set(ch.activeVersionId, ver.contentMd);
          }
        }
      }

      const plan = buildReplacementPlan({
        chapters,
        activeContentByVersionId,
        query: input.query,
        replaceWith: input.replaceWith,
        matchCase: input.matchCase,
        includeTitles: input.includeTitles,
        includeOutlines: input.includeOutlines,
        selectedChapterIds: input.chapterIds,
        expectedVersionIds: input.expectedVersionIds
      });

      const entityTermSet = new Set<string>();
      if (input.replaceWith.trim()) {
        entityTermSet.add(input.replaceWith.trim());
      }
      for (const char of ctx.repo.listCharacters()) {
        if (char.name.trim()) entityTermSet.add(char.name.trim());
        for (const alias of parseStringArray(char.aliasesJson)) {
          if (alias.trim()) entityTermSet.add(alias.trim());
        }
      }
      for (const lore of ctx.repo.listLoreEntries()) {
        if (lore.title.trim()) entityTermSet.add(lore.title.trim());
        for (const key of parseStringArray(lore.keysJson)) {
          if (key.trim()) entityTermSet.add(key.trim());
        }
      }
      const extraTerms = entityTermSet.size > 0 ? [...entityTermSet] : undefined;

      const updatedChapterIds: string[] = [];
      const newVersionIds: Record<string, string> = {};
      let proseChaptersUpdated = 0;
      let metadataChaptersUpdated = 0;

      for (const item of plan.updates) {
        const ch = item.chapter;
        if (item.titleChanged || item.outlineChanged) {
          ctx.repo.updateChapter(ch.id, {
            ...(item.titleChanged ? { title: item.nextTitle } : {}),
            ...(item.outlineChanged ? { outlineBrief: item.nextOutlineBrief } : {})
          });
          metadataChaptersUpdated += 1;
        }

        if (item.proseChanged && item.nextProse !== null) {
          const priorVersion = ch.activeVersionId
            ? ctx.repo.getChapterVersion(ch.activeVersionId)
            : null;
          const version = ctx.repo.createChapterVersion({
            id: randomUUID(),
            chapterId: ch.id,
            source: 'human_edit',
            contentMd: item.nextProse,
            contextManifestJson: priorVersion?.contextManifestJson ?? '{}',
            criticReportJson: null,
            modelUsed: 'batch_replace',
            tokenUsageJson: JSON.stringify({
              promptTokens: 0,
              completionTokens: 0,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: 0
            })
          });
          ctx.repo.setActiveChapterVersion(ch.id, version.id);
          newVersionIds[ch.id] = version.id;
          proseChaptersUpdated += 1;

          // Keep FTS5 prose chunks synchronized atomically without network calls.
          ctx.repo.deleteMemoryChunksBySource('chapter_prose', ch.id);
          const pieces = chunkTextForMemory(item.nextProse);
          pieces.forEach((piece, idx) => {
            const segmented = segmentChineseForFts(piece, {
              includeBigrams: true,
              extraTerms
            });
            ctx.repo.upsertMemoryChunk({
              id: `chapter_prose:${ch.id}:${idx}`,
              sourceType: 'chapter_prose',
              sourceId: ch.id,
              chapterIndex: ch.chapterIndex,
              chunkText: piece,
              segmentedTokens: segmented || piece,
              embeddingModel: null,
              embeddingDim: null,
              embeddingBlob: null
            });
          });
        }

        updatedChapterIds.push(ch.id);
      }

      return {
        query: plan.query,
        replaceWith: plan.replaceWith,
        chaptersUpdated: updatedChapterIds.length,
        proseChaptersUpdated,
        metadataChaptersUpdated,
        totalReplacements: plan.totalReplacements,
        updatedChapterIds,
        newVersionIds,
        skippedChapters: plan.skipped
      };
    });

    if (result.chaptersUpdated > 0) {
      this.syncBookIndex(input.bookId);
    }
    const embeddingStatus = this.getEmbeddingBindingStatus();
    if (embeddingStatus.effectiveMode === 'hybrid' && result.proseChaptersUpdated > 0) {
      return {
        ...result,
        vectorReindexNeededChapterIds: Object.keys(result.newVersionIds)
      };
    }
    return result;
  }

  getVectorIndexStatus(bookId: string): VectorIndexStatus {
    const ctx = this.ensureOpened(bookId);
    const embeddingStatus = this.getEmbeddingBindingStatus();
    const providerMeta = embeddingStatus.binding?.providerId
      ? this.deps.globalRepo.getProviderMeta(embeddingStatus.binding.providerId)
      : null;
    return ctx.retriever.inspectVectorIndexStatus(
      bookId,
      embeddingStatus.effectiveMode,
      providerMeta?.name ?? null,
      this.rebuildingBooks.has(bookId)
    );
  }

  async rebuildVectorIndex(input: {
    bookId: string;
    mode?: VectorIndexRebuildMode;
    chapterIds?: string[];
  }): Promise<VectorIndexRebuildResult> {
    const { bookId } = input;
    const mode: VectorIndexRebuildMode = input.mode ?? 'missing_or_stale';
    const ctx = this.ensureOpened(bookId);

    if (
      ctx.pipelineRunner.isBookLocked(bookId) ||
      this.startingBatchBooks.has(bookId) ||
      this.restoringBooks.has(bookId) ||
      this.rebuildingBooks.has(bookId) ||
      this.reextractingBooks.has(bookId)
    ) {
      throw new PipelineLockError(
        '当前书库有运行中的流水线、备份恢复、状态重抽或向量重建任务，请等待完成后重试。'
      );
    }

    const embeddingStatus = this.getEmbeddingBindingStatus();
    if (embeddingStatus.effectiveMode !== 'hybrid') {
      throw new PipelineStateError(
        '当前未启用有效的 Embedding 模型（处于 Mode B FTS5 模式），请先在「工厂与设置」绑定可用向量模型。'
      );
    }

    const jobId = randomUUID();
    const controller = new AbortController();
    this.rebuildingBooks.set(bookId, controller);
    try {
      const res = await ctx.retriever.rebuildVectorIndex({
        mode,
        chapterIds: input.chapterIds,
        abortSignal: controller.signal,
        onProgress: (progress) => {
          this.deps.onVectorIndexProgress?.({
            bookId,
            jobId,
            mode,
            ...progress,
            timestamp: this.clock.nowMs()
          });
        }
      });
      return {
        bookId,
        jobId,
        mode,
        ...res
      };
    } catch (error) {
      this.deps.onVectorIndexProgress?.({
        bookId,
        jobId,
        mode,
        status: 'failed',
        totalChunks: 0,
        processedChunks: 0,
        updatedChunks: 0,
        failedBatches: 1,
        message: error instanceof Error ? error.message : String(error),
        timestamp: this.clock.nowMs()
      });
      throw error;
    } finally {
      if (this.rebuildingBooks.get(bookId) === controller) {
        this.rebuildingBooks.delete(bookId);
      }
    }
  }

  cancelVectorIndexRebuild(bookId: string): { ok: true; cancelled: boolean } {
    const controller = this.rebuildingBooks.get(bookId);
    if (!controller) {
      return { ok: true, cancelled: false };
    }
    controller.abort();
    return { ok: true, cancelled: true };
  }

  /**
   * Re-runs StateExtractor against a chapter's currently saved active version.
   * Preserves all approved formal lore entries and existing pending review notes,
   * and skips volume-summary rewriting so manual edits never overwrite curated volume summaries.
   */
  async reextractChapterState(input: {
    bookId: string;
    chapterId: string;
  }): Promise<ReextractChapterStateResult> {
    const { bookId, chapterId } = input;
    const ctx = this.ensureOpened(bookId);
    if (
      ctx.pipelineRunner.isBookLocked(bookId) ||
      this.startingBatchBooks.has(bookId) ||
      this.restoringBooks.has(bookId) ||
      this.rebuildingBooks.has(bookId) ||
      this.reextractingBooks.has(bookId)
    ) {
      throw new PipelineLockError(
        '当前书库有运行中的流水线、备份恢复、状态重抽或向量重建任务，请等待完成后重试。'
      );
    }

    const book = ctx.repo.getBook(bookId);
    const chapter = ctx.repo.getChapter(chapterId);
    if (!book || !chapter) {
      throw new PipelineStateError('未找到目标书籍或章节。');
    }
    const volume = ctx.repo.getVolume(chapter.volumeId);
    if (!volume) {
      throw new PipelineStateError('未找到目标章节所属卷记录。');
    }
    if (!chapter.activeVersionId) {
      throw new PipelineStateError('该章节尚无已保存正文，请先写作并保存后再重抽状态。');
    }
    const activeVersion = ctx.repo.getChapterVersion(chapter.activeVersionId);
    if (!activeVersion || !activeVersion.contentMd.trim()) {
      throw new PipelineStateError('该章节当前正文为空，无法抽取状态。');
    }

    this.reextractingBooks.add(bookId);
    try {
      const extractor = new StateExtractor(this.deps.modelRouter, {
        chunkBuilder: ctx.retriever,
        loreSimilarity: ctx.retriever
      });
      const res = await extractor.extractAndCommit({
        repo: ctx.repo,
        book,
        volume,
        chapter,
        versionId: activeVersion.id,
        finalProse: activeVersion.contentMd,
        enableVolumeSummary: false
      });
      this.syncBookIndex(bookId);
      return {
        chapter: res.chapter,
        updatedSnapshotCount: res.updatedSnapshotCount,
        createdDraftCharacterCount: res.createdDraftCharacterCount,
        plantedForeshadowingCount: res.plantedForeshadowingCount,
        updatedForeshadowingCount: res.updatedForeshadowingCount,
        createdLoreCandidateCount: res.createdLoreCandidateCount,
        createdLoreUpdateCandidateCount: res.createdLoreUpdateCandidateCount ?? 0,
        indexedChunkCount: res.indexedChunkCount,
        skippedReferences: res.skippedReferences,
        costUsd: res.costUsd,
        usage: res.usage
      };
    } finally {
      this.reextractingBooks.delete(bookId);
    }
  }

  getEmbeddingBindingStatus(): EmbeddingBindingStatus {
    const binding =
      this.deps.globalRepo.getSetting<ModelBinding | null>('embedding_binding');
    if (!binding?.providerId || !binding?.model) {
      return {
        binding: null,
        effectiveMode: 'fts_fallback',
        notice: '未配置 Embedding 模型，当前自动启用 Mode B 本地增强检索（FTS5 + 实体共现 + 伏笔加权）。'
      };
    }
    const provider = this.deps.globalRepo.getProviderMeta(binding.providerId);
    if (!provider) {
      return {
        binding,
        effectiveMode: 'fts_fallback',
        notice: `绑定的供应商 "${binding.providerId}" 不存在，已自动降级为 Mode B（FTS5 检索）。`
      };
    }
    if (!provider.isEnabled) {
      return {
        binding,
        effectiveMode: 'fts_fallback',
        notice: `绑定的供应商 "${provider.name}" 已禁用，已自动降级为 Mode B（FTS5 检索）。`
      };
    }
    if (!supportsEmbeddings(provider.providerType)) {
      return {
        binding,
        effectiveMode: 'fts_fallback',
        notice: `供应商 "${provider.name}"（${provider.providerType}）不支持 Embedding 接口，已自动降级为 Mode B（FTS5 检索）。`
      };
    }
    return {
      binding,
      effectiveMode: 'hybrid',
      notice: `已启用 Mode A 混合检索：${provider.name} / ${binding.model} + 本地 FTS5 RRF 融合。`
    };
  }

  saveEmbeddingBinding(binding: ModelBinding | null): EmbeddingBindingStatus {
    if (binding !== null) {
      const provider = this.deps.globalRepo.getProviderMeta(binding.providerId);
      if (!provider) {
        throw new PipelineStateError(
          `Embedding provider "${binding.providerId}" does not exist.`
        );
      }
      if (!supportsEmbeddings(provider.providerType)) {
        throw new PipelineStateError(
          `供应商 "${provider.name}"（${provider.providerType}）不支持 Embedding 接口，请选择 SiliconFlow / OpenAI / Gemini / Ollama 或其他兼容供应商，或清除绑定以使用 Mode B。`
        );
      }
    }
    this.deps.globalRepo.setSetting('embedding_binding', binding);
    this.refreshAllEmbeddingClients();
    return this.getEmbeddingBindingStatus();
  }

  getRerankerBindingStatus(): RerankerBindingStatus {
    const binding =
      this.deps.globalRepo.getSetting<ModelBinding | null>('reranker_binding');
    if (!binding?.providerId || !binding?.model) {
      return { binding: null, enabled: false, providerName: null };
    }
    const provider = this.deps.globalRepo.getProviderMeta(binding.providerId);
    if (!provider || !provider.isEnabled) {
      return { binding, enabled: false, providerName: provider?.name ?? null };
    }
    return { binding, enabled: true, providerName: provider.name };
  }

  saveRerankerBinding(binding: ModelBinding | null): RerankerBindingStatus {
    if (binding !== null) {
      const provider = this.deps.globalRepo.getProviderMeta(binding.providerId);
      if (!provider) {
        throw new PipelineStateError(
          `Reranker provider "${binding.providerId}" does not exist.`
        );
      }
      if (!binding.model.trim()) {
        throw new PipelineStateError('请填写 Reranker 模型 ID。');
      }
    }
    this.deps.globalRepo.setSetting('reranker_binding', binding);
    this.refreshAllEmbeddingClients();
    return this.getRerankerBindingStatus();
  }

  async auditStyleV2(input: {
    bookId: string;
    recentChaptersLimit?: number;
    platformPreset?: ExportPlatformPreset;
  }): Promise<StyleAuditV2Report> {
    const ctx = this.ensureOpened(input.bookId);
    return auditStyleV2Impl({
      ctx,
      bookId: input.bookId,
      globalRepo: this.deps.globalRepo,
      modelRouter: this.deps.modelRouter,
      clock: this.clock,
      recentChaptersLimit: input.recentChaptersLimit,
      platformPreset: input.platformPreset
    });
  }

  addBannedPhrase(bookId: string, phrase: string): { bannedPhrases: string[] } {
    const ctx = this.ensureOpened(bookId);
    return addBannedPhraseImpl(ctx, bookId, phrase);
  }

  listPromptTemplates(bookId?: string | null): PromptLibraryEntryView[] {
    const ctx = bookId ? this.ensureOpened(bookId) : null;
    return listPromptTemplatesImpl(this.deps.globalRepo, ctx);
  }

  savePromptTemplate(input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord {
    const ctx = input.bookId ? this.ensureOpened(input.bookId) : null;
    return savePromptTemplateImpl({
      globalRepo: this.deps.globalRepo,
      ctx,
      scope: input.scope,
      promptKey: input.promptKey,
      presetId: input.presetId,
      systemTemplate: input.systemTemplate,
      userTemplate: input.userTemplate,
      note: input.note
    });
  }

  resetPromptTemplate(input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
  }): { ok: true } {
    const ctx = input.bookId ? this.ensureOpened(input.bookId) : null;
    return resetPromptTemplateImpl({
      globalRepo: this.deps.globalRepo,
      ctx,
      scope: input.scope,
      promptKey: input.promptKey
    });
  }

  applyPromptPreset(input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    presetId: PromptPresetId;
  }): { appliedCount: number } {
    const ctx = input.bookId ? this.ensureOpened(input.bookId) : null;
    return applyPromptPresetImpl({
      globalRepo: this.deps.globalRepo,
      ctx,
      scope: input.scope,
      presetId: input.presetId
    });
  }

  listPromptHistory(input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
  }): PromptTemplateHistoryRecord[] {
    const ctx = input.bookId ? this.ensureOpened(input.bookId) : null;
    return listPromptHistoryImpl({
      globalRepo: this.deps.globalRepo,
      ctx,
      scope: input.scope,
      promptKey: input.promptKey
    });
  }

  rollbackPromptTemplate(input: {
    scope: 'global' | 'book';
    bookId?: string | null;
    promptKey: PromptTemplateKey;
    historyId: string;
  }): PromptTemplateRecord {
    const ctx = input.bookId ? this.ensureOpened(input.bookId) : null;
    return rollbackPromptTemplateImpl({
      globalRepo: this.deps.globalRepo,
      ctx,
      scope: input.scope,
      promptKey: input.promptKey,
      historyId: input.historyId
    });
  }

  listStyleSkillPacks(): StyleSkillPackRecord[] {
    return listStyleSkillPacksImpl(this.deps.globalRepo);
  }

  async deconstructNarrativeDna(input: {
    name: string;
    sourceTitle: string;
    genreHint?: string;
    sourceText: string;
    useLlm?: boolean;
    bookId?: string | null;
  }): Promise<StyleSkillPackRecord> {
    return deconstructNarrativeDnaImpl({
      globalRepo: this.deps.globalRepo,
      modelRouter: this.deps.modelRouter,
      clock: this.clock,
      name: input.name,
      sourceTitle: input.sourceTitle,
      genreHint: input.genreHint,
      sourceText: input.sourceText,
      useLlm: input.useLlm,
      bookId: input.bookId
    });
  }

  importStyleSkillPackJson(rawJson: string): StyleSkillPackRecord {
    return importStyleSkillPackJsonImpl(this.deps.globalRepo, rawJson);
  }

  exportStyleSkillPackJson(packId: string): { json: string; suggestedFileName: string } {
    return exportStyleSkillPackJsonImpl(this.deps.globalRepo, packId);
  }

  mountStyleSkillPackToBook(input: {
    bookId: string;
    packId: string;
  }): { addedSamples: number; mergedBannedPhrases: number } {
    const ctx = this.ensureOpened(input.bookId);
    return mountStyleSkillPackToBookImpl({
      globalRepo: this.deps.globalRepo,
      ctx,
      bookId: input.bookId,
      packId: input.packId
    });
  }

  deleteStyleSkillPack(packId: string): { ok: true } {
    return deleteStyleSkillPackImpl(this.deps.globalRepo, packId);
  }

  listUniqueItems(bookId: string): UniqueItemRecord[] {
    const ctx = this.ensureOpened(bookId);
    return ctx.repo.listUniqueItems();
  }

  upsertUniqueItem(
    bookId: string,
    item: Omit<UniqueItemRecord, 'updatedAt'>
  ): UniqueItemRecord {
    const ctx = this.ensureOpened(bookId);
    return ctx.repo.upsertUniqueItem(item);
  }

  deleteUniqueItem(bookId: string, itemId: string): { ok: true } {
    const ctx = this.ensureOpened(bookId);
    ctx.repo.deleteUniqueItem(itemId);
    return { ok: true };
  }

  importCharacterV3Json(input: {
    bookId: string;
    rawJson: string;
    unlockedChapterIndex?: number;
  }): { character: CharacterRecord; importedLoreCount: number } {
    const ctx = this.ensureOpened(input.bookId);
    return importCharaCardV3ToBook(ctx.repo, input.rawJson, {
      unlockedChapterIndex: input.unlockedChapterIndex
    });
  }

  exportCharacterV3Json(input: {
    bookId: string;
    characterId: string;
    includeWorldBook?: boolean;
  }): { json: string; suggestedFileName: string } {
    const ctx = this.ensureOpened(input.bookId);
    const character = ctx.repo.getCharacter(input.characterId);
    if (!character) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    const loreEntries = ctx.repo.listLoreEntriesByCharacter(character.id);
    const card = internalToCharaCardV3({
      character,
      loreEntries,
      includeWorldBook: input.includeWorldBook ?? true
    });
    const safeName = character.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 32) || 'character';
    return {
      json: JSON.stringify(card, null, 2),
      suggestedFileName: `${safeName}.ccv3.json`
    };
  }

  getMcpServerStatus(): McpServerStatus {
    return this.mcpServer.getStatus();
  }

  async startMcpServer(port = 0): Promise<McpServerStatus> {
    return this.mcpServer.start(port);
  }

  async stopMcpServer(): Promise<McpServerStatus> {
    return this.mcpServer.stop();
  }

  async generateChapterSwipes(input: {
    bookId: string;
    chapterId: string;
    nodeType: SwipeNodeType;
    count?: number;
    instruction?: string;
  }): Promise<ChapterSwipeCandidate[]> {
    const ctx = this.ensureOpened(input.bookId);
    return generateChapterSwipesImpl({
      ctx,
      modelRouter: this.deps.modelRouter,
      bookId: input.bookId,
      chapterId: input.chapterId,
      nodeType: input.nodeType,
      count: input.count,
      instruction: input.instruction
    });
  }

  adoptChapterSwipe(input: {
    bookId: string;
    chapterId: string;
    contentMd: string;
    modelUsed?: string;
  }): ChapterVersionRecord {
    const ctx = this.ensureOpened(input.bookId);
    return adoptChapterSwipeImpl({
      ctx,
      chapterId: input.chapterId,
      contentMd: input.contentMd,
      modelUsed: input.modelUsed
    });
  }

  exportGitMirror(bookId: string): ManuscriptExportResult {
    const ctx = this.ensureOpened(bookId);
    return exportGitMirrorArchive(ctx.repo, bookId);
  }

  async workshopChatSend(input: {
    bookId: string;
    mode: 'brainstorm' | 'character_interview';
    chapterIndex: number;
    characterId?: string | null;
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<{ reply: string; modelUsed: string; costUsd: number }> {
    const ctx = this.ensureOpened(input.bookId);
    return workshopChatImpl({
      ctx,
      modelRouter: this.deps.modelRouter,
      bookId: input.bookId,
      mode: input.mode,
      chapterIndex: input.chapterIndex,
      characterId: input.characterId,
      messages: input.messages
    });
  }

  async ghostCompleteProse(input: {
    bookId: string;
    chapterId: string;
    prefixText: string;
  }): Promise<{ completion: string; modelUsed: string; costUsd: number }> {
    const ctx = this.ensureOpened(input.bookId);
    return ghostCompleteProseImpl({
      ctx,
      modelRouter: this.deps.modelRouter,
      bookId: input.bookId,
      chapterId: input.chapterId,
      prefixText: input.prefixText
    });
  }

  workshopCreateLoreCandidate(input: {
    bookId: string;
    chapterIndex: number;
    chapterId?: string | null;
    title: string;
    category?: 'faction' | 'location' | 'magic_tech' | 'item' | 'history' | 'rule';
    content: string;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    return workshopCreateLoreCandidateImpl({
      ctx,
      bookId: input.bookId,
      chapterIndex: input.chapterIndex,
      chapterId: input.chapterId,
      title: input.title,
      category: input.category,
      content: input.content
    });
  }

  // V6 P2: Series shared universe
  listSeries() {
    return listSeriesImpl(this.deps.globalRepo);
  }

  upsertSeries(input: {
    id?: string;
    name: string;
    description?: string;
    sharedTimelineJson?: string;
  }) {
    return upsertSeriesImpl(this.deps.globalRepo, input);
  }

  deleteSeries(seriesId: string) {
    return deleteSeriesImpl(this.deps.globalRepo, seriesId);
  }

  linkBookToSeries(input: {
    seriesId: string;
    bookId: string;
    readingOrder?: number;
    roleLabel?: string;
  }) {
    return linkBookToSeriesImpl(this.deps.globalRepo, input);
  }

  unlinkBookFromSeries(seriesId: string, bookId: string) {
    return unlinkBookFromSeriesImpl(this.deps.globalRepo, seriesId, bookId);
  }

  syncEntitiesBetweenBooks(input: {
    sourceBookId: string;
    targetBookId: string;
    characterIds?: string[];
    loreIds?: string[];
  }) {
    const sourceCtx = this.ensureOpened(input.sourceBookId);
    const targetCtx = this.ensureOpened(input.targetBookId);
    return syncEntitiesBetweenBooksImpl({
      sourceCtx,
      targetCtx,
      characterIds: input.characterIds,
      loreIds: input.loreIds
    });
  }

  // V6 P2: Off-peak scheduler, Gemini cache registry & Batch JSONL jobs
  getOffPeakStatus() {
    return evaluateDeepSeekOffPeakWindow(this.clock.nowMs());
  }

  listGeminiCaches(bookId?: string) {
    const mgr = new GeminiCacheManager(this.deps.globalRepo, this.clock);
    return mgr.listAll(bookId);
  }

  cleanupExpiredGeminiCaches() {
    const mgr = new GeminiCacheManager(this.deps.globalRepo, this.clock);
    return mgr.cleanupExpired();
  }

  listBatchJobs(bookId?: string) {
    return this.deps.globalRepo.listBatchJobs?.(bookId) ?? [];
  }

  exportVolumeBatchJsonl(input: {
    bookId: string;
    volumeId: string;
    providerType?: 'openai' | 'gemini';
  }) {
    const ctx = this.ensureOpened(input.bookId);
    return exportVolumeBatchJsonlImpl({
      ctx,
      globalRepo: this.deps.globalRepo,
      bookId: input.bookId,
      volumeId: input.volumeId,
      providerType: input.providerType
    });
  }

  // V6 P2: .anfskill ZIP pack
  exportAnfSkillPack(input: { packId: string; bookId?: string }) {
    return exportAnfSkillPackImpl({
      globalRepo: this.deps.globalRepo,
      packId: input.packId
    });
  }

  importAnfSkillPack(input: { base64: string; mergeBannedPhrases?: boolean }) {
    return importAnfSkillPackImpl({
      globalRepo: this.deps.globalRepo,
      base64: input.base64,
      mergeBannedPhrases: input.mergeBannedPhrases
    });
  }

  // V6 P2: WebDAV encrypted sync
  private requireSecretVault() {
    if (!this.deps.secretVault) {
      throw new PipelineStateError('当前运行环境未初始化加密保险箱（SecretVault）。');
    }
    return this.deps.secretVault;
  }

  getWebDavConfig() {
    return getWebDavConfigImpl(this.deps.globalRepo);
  }

  saveWebDavConfig(input: {
    endpointUrl: string;
    username: string;
    password?: string | null;
    remoteDir: string;
    autoSyncEnabled: boolean;
  }) {
    return saveWebDavConfigImpl({
      globalRepo: this.deps.globalRepo,
      vault: this.requireSecretVault(),
      ...input
    });
  }

  testWebDavConnection() {
    return testWebDavConnectionImpl({
      globalRepo: this.deps.globalRepo,
      vault: this.requireSecretVault()
    });
  }

  async uploadBookToWebDav(bookId: string) {
    const ctx = this.ensureOpened(bookId);
    const mirror = exportGitMirrorArchive(ctx.repo, bookId);
    return uploadBytesToWebDavImpl({
      globalRepo: this.deps.globalRepo,
      vault: this.requireSecretVault(),
      fileName: mirror.fileName,
      content: Buffer.from(mirror.contentBase64, 'base64')
    });
  }

  listWebDavRemoteFiles() {
    return listWebDavRemoteFilesImpl({
      globalRepo: this.deps.globalRepo,
      vault: this.requireSecretVault()
    });
  }

  // V6 P2: AI cover / portrait image generation
  generateImageAsset(input: {
    kind: 'cover' | 'portrait';
    prompt: string;
    title?: string;
    subtitle?: string;
    providerId?: string;
    model?: string;
  }) {
    return generateImageAssetImpl({
      globalRepo: this.deps.globalRepo,
      ...input
    });
  }

  updateCharacterRelationship(input: {
    bookId: string;
    fromCharacterId: string;
    toCharacterId: string;
    asOfChapterIndex: number;
    label: string;
    attitudeScore: number;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const char = ctx.repo.getCharacter(input.fromCharacterId);
    if (!char) {
      throw new PipelineStateError(`Character "${input.fromCharacterId}" not found.`);
    }
    const existing = ctx.repo
      .listCharacterSnapshots(input.fromCharacterId)
      .filter((s) => s.effectiveChapterIndex <= Math.max(0, input.asOfChapterIndex))
      .sort((a, b) => b.effectiveChapterIndex - a.effectiveChapterIndex)[0];
    let rels: Array<{ targetId: string; targetName?: string; attitudeScore: number; label: string }> = [];
    if (existing) {
      try {
        rels = JSON.parse(existing.relationshipsJson);
        if (!Array.isArray(rels)) rels = [];
      } catch {
        rels = [];
      }
    }
    const targetChar = ctx.repo.getCharacter(input.toCharacterId);
    const idx = rels.findIndex((r) => r.targetId === input.toCharacterId);
    const updatedItem = {
      targetId: input.toCharacterId,
      ...(targetChar ? { targetName: targetChar.name } : {}),
      attitudeScore: input.attitudeScore,
      label: input.label
    };
    if (idx >= 0) {
      rels[idx] = { ...rels[idx], ...updatedItem };
    } else {
      rels.push(updatedItem);
    }
    return ctx.repo.upsertCharacterSnapshot({
      id: existing?.id ?? `snap-${randomUUID().slice(0, 12)}`,
      characterId: input.fromCharacterId,
      effectiveChapterIndex: existing?.effectiveChapterIndex ?? Math.max(0, input.asOfChapterIndex),
      location: existing?.location ?? '',
      powerRealm: existing?.powerRealm ?? '',
      physicalMentalStatus: existing?.physicalMentalStatus ?? '',
      inventoryJson: existing?.inventoryJson ?? '[]',
      relationshipsJson: JSON.stringify(rels),
      knownSecretsJson: existing?.knownSecretsJson ?? '[]',
      asymmetricBeliefsJson: existing?.asymmetricBeliefsJson ?? '[]',
      permanentTraitsJson: existing?.permanentTraitsJson ?? '[]',
      isAlive: existing?.isAlive ?? true,
      sourceChapterId: existing?.sourceChapterId ?? null
    });
  }

  importCharacterCharx(input: {
    bookId: string;
    base64: string;
    unlockedChapterIndex?: number;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const bytes = Buffer.from(input.base64, 'base64');
    return importCharxToBook(ctx.repo, bytes, {
      unlockedChapterIndex: input.unlockedChapterIndex
    });
  }

  exportCharacterCharx(input: {
    bookId: string;
    characterId: string;
    includeWorldBook?: boolean;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const character = ctx.repo.getCharacter(input.characterId);
    if (!character) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    const loreEntries = ctx.repo.listLoreEntriesByCharacter(character.id);
    const out = exportCharacterToCharx({
      character,
      loreEntries,
      includeWorldBook: input.includeWorldBook ?? true
    });
    return {
      base64: out.buffer.toString('base64'),
      suggestedFileName: out.suggestedFileName,
      byteLength: out.buffer.byteLength
    };
  }

  setCharacterAvatar(input: {
    bookId: string;
    characterId: string;
    pngBase64: string;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const existing = ctx.repo.getCharacter(input.characterId);
    if (!existing) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    const buf = Buffer.from(input.pngBase64, 'base64');
    const isPng =
      buf.byteLength >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a;
    if (!isPng) {
      throw new PipelineStateError('头像必须是有效的 PNG 图片字节流。');
    }
    return ctx.repo.upsertCharacter({
      ...existing,
      avatarPng: new Uint8Array(buf)
    });
  }

  updateCharacterSnapshotMeta(input: {
    bookId: string;
    characterId: string;
    effectiveChapterIndex: number;
    permanentTraits: string[];
    asymmetricBeliefs: Array<{
      topic: string;
      beliefState: 'knows' | 'unaware' | 'false_belief';
      note: string;
    }>;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    const existingChar = ctx.repo.getCharacter(input.characterId);
    if (!existingChar) {
      throw new PipelineStateError(`Character "${input.characterId}" not found.`);
    }
    const chIdx = Math.max(0, input.effectiveChapterIndex);
    const allSnaps = ctx.repo.listCharacterSnapshots(input.characterId);
    const exact = allSnaps.find((s) => s.effectiveChapterIndex === chIdx);
    const fallback = allSnaps
      .filter((s) => s.effectiveChapterIndex <= chIdx)
      .sort((a, b) => b.effectiveChapterIndex - a.effectiveChapterIndex)[0];
    const base = exact ?? fallback;
    return ctx.repo.upsertCharacterSnapshot({
      id: exact?.id ?? `snap-${randomUUID().slice(0, 12)}`,
      characterId: input.characterId,
      effectiveChapterIndex: chIdx,
      location: base?.location ?? '',
      powerRealm: base?.powerRealm ?? '',
      physicalMentalStatus: base?.physicalMentalStatus ?? '',
      inventoryJson: base?.inventoryJson ?? '[]',
      relationshipsJson: base?.relationshipsJson ?? '[]',
      knownSecretsJson: base?.knownSecretsJson ?? '[]',
      permanentTraitsJson: JSON.stringify(input.permanentTraits),
      asymmetricBeliefsJson: JSON.stringify(input.asymmetricBeliefs),
      isAlive: base?.isAlive ?? true,
      sourceChapterId: exact?.sourceChapterId ?? null
    });
  }

  refreshAllEmbeddingClients(): void {
    for (const ctx of this.opened.values()) {
      if (ctx.db.open) {
        this.refreshEmbeddingClient(ctx.retriever, ctx.bookId);
        this.refreshRerankerClient(ctx.retriever);
      }
    }
  }

  // V7 P1: Workshop outline proposal, Story Canvas reorder, Batch JSONL import, WebDAV auto-sync & Off-Peak auto-runner
  workshopCreateOutlineProposal(input: {
    bookId: string;
    chapterId: string;
    proposedOutlineBrief: string;
    changeReason?: string;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    return workshopCreateOutlineProposalImpl({
      ctx,
      bookId: input.bookId,
      chapterId: input.chapterId,
      proposedOutlineBrief: input.proposedOutlineBrief,
      changeReason: input.changeReason
    });
  }

  swapChapterOrder(input: {
    bookId: string;
    volumeId: string;
    sourceChapterId: string;
    targetChapterId: string;
  }): { ok: true } {
    const ctx = this.ensureOpened(input.bookId);
    if (input.sourceChapterId === input.targetChapterId) {
      return { ok: true };
    }
    ctx.repo.transaction(() => {
      const a = ctx.repo.getChapter(input.sourceChapterId);
      const b = ctx.repo.getChapter(input.targetChapterId);
      if (!a || !b) {
        throw new PipelineStateError('待调整顺序的章节不存在。');
      }
      if (a.volumeId !== input.volumeId || b.volumeId !== input.volumeId || a.volumeId !== b.volumeId) {
        throw new PipelineStateError('Story Canvas 仅支持同卷内拖拽重排章号。');
      }
      const idxA = a.chapterIndex;
      const idxB = b.chapterIndex;
      const sentinel = -Math.max(999_999, Math.abs(idxA) + Math.abs(idxB) + 100);
      const now = this.clock.nowMs();
      const stmt = ctx.db.prepare('UPDATE chapters SET chapter_index = ?, updated_at = ? WHERE id = ?');
      stmt.run(sentinel, now, a.id);
      stmt.run(idxA, now, b.id);
      stmt.run(idxB, now, a.id);
    });
    return { ok: true };
  }

  importBatchResultJsonl(input: {
    bookId: string;
    rawJsonl: string;
    jobId?: string;
  }) {
    const ctx = this.ensureOpened(input.bookId);
    return importBatchResultJsonlImpl({
      ctx,
      globalRepo: this.deps.globalRepo,
      bookId: input.bookId,
      rawJsonl: input.rawJsonl,
      jobId: input.jobId
    });
  }

  getOffPeakSchedule() {
    return this.offPeakAutoRunner.getStatus();
  }

  scheduleOffPeakRun(input: { bookId: string; volumeId: string }) {
    this.ensureOpened(input.bookId);
    return this.offPeakAutoRunner.schedule(input.bookId, input.volumeId);
  }

  cancelOffPeakRun() {
    return this.offPeakAutoRunner.cancel();
  }

  notifyWebDavBookChanged(bookId: string): boolean {
    return this.webdavAutoSync.notifyBookChanged(bookId);
  }

  closeAll(): void {
    this.offPeakAutoRunner.dispose();
    this.webdavAutoSync.dispose();
    void this.mcpServer.stop();
    for (const controller of this.rebuildingBooks.values()) {
      controller.abort();
    }
    this.rebuildingBooks.clear();
    for (const ctx of this.opened.values()) {
      ctx.pipelineRunner.abortActiveRuns();
      if (ctx.db.open) {
        ctx.db.close();
      }
    }
    this.opened.clear();
  }

  private registerContext(
    bookId: string,
    dbPath: string,
    db: SqliteDatabase,
    repo: BookRepository
  ): OpenedBookContext {
    const retriever = new HybridRetriever(repo);
    this.refreshEmbeddingClient(retriever, bookId);
    this.refreshRerankerClient(retriever);
    const gateService = new BookGateService(this.deps.modelRouter);
    const promptResolver = createPromptResolverImpl(this.deps.globalRepo, repo);
    const pipelineRunner = new PipelineRunner({
      llm: this.deps.modelRouter,
      gateService,
      retriever,
      chunkBuilder: retriever,
      loreSimilarity: retriever,
      promptResolver,
      getBetaReaderSettings: () =>
        resolveAiRuntimeSettings(
          this.deps.globalRepo.getSetting(AI_RUNTIME_SETTINGS_KEY)
        ).betaReader,
      clock: this.clock,
      getInterStageDelayMs: () =>
        resolveAiRuntimeSettings(
          this.deps.globalRepo.getSetting(AI_RUNTIME_SETTINGS_KEY)
        ).interStageDelayMs,
      onEvent: (event) => {
        if (event.type === 'chapter_committed') {
          this.syncBookIndex(bookId);
        }
        this.deps.onPipelineEvent?.(event);
      },
      secretsToRedact: () => {
        try {
          return this.deps.globalRepo
            .listProviders()
            .map((meta) => {
              try {
                return this.deps.globalRepo.getDecryptedProvider(meta.id)?.apiKey;
              } catch {
                return null;
              }
            });
        } catch {
          return [];
        }
      }
    });

    const ctx: OpenedBookContext = {
      bookId,
      dbPath,
      db,
      repo,
      retriever,
      gateService,
      pipelineRunner,
      lastBackedUpTotalChanges: getDbTotalChanges(db)
    };
    cleanupStaleBackupTempFiles(getBookBackupsDir(dbPath), this.clock.nowMs());
    this.opened.set(bookId, ctx);
    return ctx;
  }

  private refreshEmbeddingClient(
    retriever: HybridRetriever,
    bookId: string
  ): void {
    const embeddingBinding =
      this.deps.globalRepo.getSetting<ModelBinding | null>('embedding_binding');
    if (embeddingBinding?.providerId && embeddingBinding?.model) {
      const provider = this.deps.globalRepo.getProviderMeta(
        embeddingBinding.providerId
      );
      if (provider?.isEnabled && supportsEmbeddings(provider.providerType)) {
        retriever.setEmbeddingClient(
          createModelRouterEmbeddingClient(
            this.deps.modelRouter,
            embeddingBinding,
            { bookId }
          )
        );
        return;
      }
    }
    retriever.setEmbeddingClient(null);
  }

  private refreshRerankerClient(retriever: HybridRetriever): void {
    const rerankerBinding =
      this.deps.globalRepo.getSetting<ModelBinding | null>('reranker_binding');
    if (rerankerBinding?.providerId && rerankerBinding?.model) {
      try {
        const provider = this.deps.globalRepo.getDecryptedProvider(
          rerankerBinding.providerId
        );
        if (provider?.isEnabled) {
          retriever.setRerankerClient(
            new OpenAICompatRerankerClient(provider, rerankerBinding)
          );
          return;
        }
      } catch {
        // Ignore undecryptable credentials so book opening never crashes.
      }
    }
    retriever.setRerankerClient(null);
  }

  private readWorkspaceState(ctx: OpenedBookContext): BookWorkspaceState {
    const book = ctx.repo.getBook(ctx.bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${ctx.bookId}" missing from its SQLite DB.`);
    }
    return {
      book,
      volumes: ctx.repo.listVolumes(ctx.bookId),
      chapters: ctx.repo.listChaptersByBook(ctx.bookId),
      characters: ctx.repo.listCharacters(),
      loreEntries: ctx.repo.listLoreEntries(),
      loreCandidates: ctx.repo.listLoreCandidates(),
      foreshadowing: ctx.repo.listForeshadowing(),
      timelineEvents: ctx.repo.listTimelineEvents(),
      arcChunkSummaries: ctx.repo.listAllArcChunkSummaries(),
      replanProposals: ctx.repo.listReplanProposals(),
      pipelineRuns: ctx.repo.listPipelineRuns(),
      styleSamples: ctx.repo.listStyleSamples()
    };
  }
}
