import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import {
  buildImportPreview,
  parseManuscriptImportSource
} from '@main/domain/import';
import { LoreMatcher } from '@main/domain/memory/loreMatcher';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { normalizeLoreTitleKey } from '@main/domain/pipeline';
import { StateExtractor } from '@main/domain/pipeline/stateExtractor';
import { buildReverseImportPrompt } from '@main/domain/prompts';
import {
  buildReplacementPlan,
  searchChapters
} from '@main/domain/search';
import {
  auditBookConsistency,
  buildDraftCharaCardV2Object
} from '@main/domain/state';
import { RollbackService } from '@main/domain/state/rollbackService';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  DEFAULT_MAX_BOOK_BACKUPS,
  createSqliteBackup,
  getBookBackupsDir,
  listSqliteBackups,
  openSqliteDatabase,
  resolveSafeBackupPath,
  runSqliteMigrations,
  validateNovelBackupFile,
  type SqliteDatabase
} from '@main/infra/db';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  charaCardV2ToInternal,
  exportBookManuscript,
  exportCharacterV2ToPng,
  importCharaCardV2PngToBook,
  internalToCharaCardV2,
  parseCharaCardV2Json
} from '@main/infra/formats';
import {
  chunkTextForMemory,
  createModelRouterEmbeddingClient,
  HybridRetriever,
  segmentChineseForFts
} from '@main/infra/retrieval';
import type {
  BookBackupReason,
  BookBackupRecord,
  BookBackupsListResult,
  BookIndexRecord,
  BookWorkspaceState,
  ConsistencyAuditReport,
  CrossChapterReplaceResult,
  CrossChapterSearchResult,
  EmbeddingBindingStatus,
  ImportPreviewResult,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreEntryRecord,
  LoreSimilarityCheckResult,
  LoreTestMatchResult,
  ManuscriptExportResult,
  MemoryChunkRecord,
  ModelBinding,
  PipelineRunRecord,
  ReextractChapterStateResult,
  ReplanProposalStatus,
  RestoreBookBackupResult,
  ReverseBookImportResult,
  StorageInfo,
  VectorIndexRebuildMode,
  VectorIndexRebuildProgressEvent,
  VectorIndexRebuildResult,
  VectorIndexStatus
} from '@shared/types/domain';
import {
  AI_RUNTIME_SETTINGS_KEY,
  resolveAiRuntimeSettings,
  supportsEmbeddings
} from '@shared/contracts/ai';
import {
  ReverseBookImportResultSchema,
  type BatchReviewLoreCandidatesInput,
  type CreateBookInput,
  type GenerateReplanInput,
  type ImportBookFromTextInput,
  type PipelineStreamEvent,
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

export interface OpenedBookContext {
  bookId: string;
  dbPath: string;
  db: SqliteDatabase;
  repo: BookRepository;
  retriever: HybridRetriever;
  gateService: BookGateService;
  pipelineRunner: PipelineRunner;
}

export const BOOKS_ROOT_DIR_SETTINGS_KEY = 'books_root_dir';

export interface BookWorkspaceManagerDeps {
  booksRootDir: string;
  userDataDir?: string;
  globalDbPath?: string;
  globalRepo: GlobalRepositoryPort;
  modelRouter: ModelRouter;
  clock?: ClockPort;
  onPipelineEvent?: (event: PipelineStreamEvent) => void;
  onVectorIndexProgress?: (event: VectorIndexRebuildProgressEvent) => void;
}

function normalizePathForCompare(target: string): string {
  const normalized = resolve(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function validateAndEnsureWritableDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new PipelineStateError('保存路径不能为空或包含非法字符。');
  }
  if (!isAbsolute(trimmed)) {
    throw new PipelineStateError(`保存路径必须是绝对路径：${trimmed}`);
  }
  const resolved = resolve(trimmed);
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new PipelineStateError(`所选路径不是有效文件夹：${resolved}`);
  }
  mkdirSync(resolved, { recursive: true });
  const stat = statSync(resolved);
  if (!stat.isDirectory()) {
    throw new PipelineStateError(`所选路径不是有效文件夹：${resolved}`);
  }
  accessSync(resolved, constants.W_OK);
  return resolved;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function buildBookSlug(title: string, bookId: string): string {
  const sanitized = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const shortId = bookId.replace(/-/g, '').slice(0, 8);
  return `${sanitized || 'book'}-${shortId}`;
}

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

  constructor(private readonly deps: BookWorkspaceManagerDeps) {
    this.clock = deps.clock ?? { nowMs: () => Date.now() };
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
    const existing = ctx.repo.getLoreCandidate(input.candidateId);
    if (!existing) {
      throw new PipelineStateError(
        `Lore candidate "${input.candidateId}" not found.`
      );
    }
    if (existing.status !== 'pending') {
      throw new PipelineStateError(
        `词条候选${formatCornerQuotedTitle(existing.title)}已审核（当前状态：${existing.status}）。`
      );
    }

    if (input.action === 'reject') {
      const rejected = ctx.repo.upsertLoreCandidate({
        id: existing.id,
        kind: existing.kind ?? 'new',
        targetLoreId: existing.targetLoreId ?? null,
        appendKeysJson: existing.appendKeysJson ?? '[]',
        similarityScore: existing.similarityScore ?? null,
        similarLoreId: existing.similarLoreId ?? null,
        similarLoreTitle: existing.similarLoreTitle ?? null,
        similarityModel: existing.similarityModel ?? null,
        category: existing.category,
        title: existing.title,
        keysJson: existing.keysJson,
        secondaryKeysJson: existing.secondaryKeysJson,
        content: existing.content,
        sourceChapterId: existing.sourceChapterId,
        sourceChapterIndex: existing.sourceChapterIndex,
        status: 'rejected',
        resolvedLoreId: null,
        reviewNote: input.reviewNote?.trim() ?? existing.reviewNote
      });
      return { candidate: rejected, loreEntry: null };
    }

    const parseKeysSafe = (raw: string): string[] => {
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
          throw new PipelineStateError('关键词字段必须为 JSON 字符串数组。');
        }
        return Array.from(
          new Set(
            parsed
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean)
          )
        );
      } catch (err) {
        if (err instanceof PipelineStateError) {
          throw err;
        }
        throw new PipelineStateError('关键词 JSON 格式无效。');
      }
    };

    if (existing.kind === 'update' && !existing.targetLoreId && !input.mergeIntoLoreId) {
      throw new PipelineStateError(
        '目标正式词条不存在或已被删除，无法执行增补；请驳回该提案或手动新建词条。'
      );
    }

    const mergeTargetLoreId =
      existing.kind === 'update'
        ? existing.targetLoreId ?? input.mergeIntoLoreId ?? null
        : input.mergeIntoLoreId ?? null;

    if (mergeTargetLoreId) {
      const targetBefore = ctx.repo
        .listLoreEntries()
        .find((entry) => entry.id === mergeTargetLoreId);
      if (!targetBefore) {
        throw new PipelineStateError(
          '目标正式词条不存在或已被删除，无法执行增补；请驳回该提案或改用新建入库。'
        );
      }
      const additionContent = (input.content ?? existing.content).trim();
      if (!additionContent) {
        throw new PipelineStateError('增补内容不能为空。');
      }
      const extraKeysRaw =
        input.appendKeysJson !== undefined
          ? input.appendKeysJson
          : existing.kind === 'update'
            ? existing.appendKeysJson ?? '[]'
            : input.keysJson ?? existing.keysJson;
      const incomingExtraKeys = parseKeysSafe(extraKeysRaw);
      const existingTargetKeys = parseKeysSafe(targetBefore.keysJson);
      const mergedKeys = Array.from(
        new Set([
          ...existingTargetKeys,
          ...incomingExtraKeys.filter(
            (k) => !existingTargetKeys.some((ek) => ek.toLowerCase() === k.toLowerCase())
          )
        ])
      );
      const existingNorm = targetBefore.content.replace(/\s+/g, '');
      const addNorm = additionContent.replace(/\s+/g, '');
      const nextContent =
        addNorm && existingNorm.includes(addNorm)
          ? targetBefore.content
          : `${targetBefore.content.trimEnd()}\n\n【补充·${
              existing.sourceChapterIndex > 0
                ? `第${existing.sourceChapterIndex}章`
                : '人工审核'
            }】\n${additionContent}`;

      let nextMetaObj: Record<string, unknown> = {};
      try {
        const parsedMeta = JSON.parse(targetBefore.v2MetaJson || '{}');
        if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
          nextMetaObj = parsedMeta as Record<string, unknown>;
        }
      } catch {
        nextMetaObj = {};
      }
      const prevHistory = Array.isArray(nextMetaObj.appendHistory)
        ? nextMetaObj.appendHistory.slice(-19)
        : [];
      nextMetaObj.appendHistory = [
        ...prevHistory,
        {
          candidateId: existing.id,
          sourceChapterIndex: existing.sourceChapterIndex,
          at: this.clock.nowMs()
        }
      ];

      const chunks = await ctx.retriever.prepareTextChunks({
        sourceType: 'lore',
        sourceId: targetBefore.id,
        chapterIndex: targetBefore.unlockedChapterIndex,
        text: `${targetBefore.title}\n${nextContent}`,
        extraTerms: [
          targetBefore.title,
          ...mergedKeys,
          ...parseKeysSafe(targetBefore.secondaryKeysJson)
        ],
        bestEffortEmbedding: true
      });

      return ctx.repo.transaction(() => {
        const latestCand = ctx.repo.getLoreCandidate(existing.id);
        if (!latestCand || latestCand.status !== 'pending') {
          throw new PipelineStateError(
            `词条候选${formatCornerQuotedTitle(existing.title)}状态已变更，请刷新后重试。`
          );
        }
        const latestTarget = ctx.repo
          .listLoreEntries()
          .find((entry) => entry.id === mergeTargetLoreId);
        if (!latestTarget) {
          throw new PipelineStateError('目标正式词条不存在或已被删除，无法执行增补。');
        }
        const latestTargetKeys = parseKeysSafe(latestTarget.keysJson);
        const finalMergedKeys = Array.from(
          new Set([
            ...latestTargetKeys,
            ...incomingExtraKeys.filter(
              (k) => !latestTargetKeys.some((ek) => ek.toLowerCase() === k.toLowerCase())
            )
          ])
        );
        const finalContent =
          addNorm && latestTarget.content.replace(/\s+/g, '').includes(addNorm)
            ? latestTarget.content
            : `${latestTarget.content.trimEnd()}\n\n【补充·${
                existing.sourceChapterIndex > 0
                  ? `第${existing.sourceChapterIndex}章`
                  : '人工审核'
              }】\n${additionContent}`;
        const updatedLore = ctx.repo.upsertLoreEntry({
          ...latestTarget,
          keysJson: JSON.stringify(finalMergedKeys),
          content: finalContent,
          tokenEstimate: estimateTokenCount(finalContent),
          v2MetaJson: JSON.stringify(nextMetaObj)
        });
        if (chunks.length > 0 && updatedLore.enabled) {
          ctx.repo.deleteMemoryChunksBySource('lore', updatedLore.id);
          for (const chunk of chunks) {
            ctx.repo.upsertMemoryChunk(chunk);
          }
        }
        const mergedNoteBase = input.reviewNote?.trim() ?? existing.reviewNote;
        const mergeSuffix =
          existing.kind !== 'update'
            ? `已并入${formatCornerQuotedTitle(updatedLore.title)}`
            : '';
        const finalReviewNote =
          mergeSuffix && !mergedNoteBase.includes(mergeSuffix)
            ? mergedNoteBase
              ? `${mergedNoteBase} · ${mergeSuffix}`
              : mergeSuffix
            : mergedNoteBase;
        const candidate = ctx.repo.upsertLoreCandidate({
          id: existing.id,
          kind: existing.kind ?? 'new',
          targetLoreId: existing.targetLoreId ?? updatedLore.id,
          appendKeysJson: JSON.stringify(incomingExtraKeys),
          similarityScore: existing.similarityScore ?? null,
          similarLoreId: existing.similarLoreId ?? null,
          similarLoreTitle: existing.similarLoreTitle ?? null,
          similarityModel: existing.similarityModel ?? null,
          category: existing.kind === 'update' ? updatedLore.category : existing.category,
          title: existing.kind === 'update' ? updatedLore.title : existing.title,
          keysJson: existing.keysJson,
          secondaryKeysJson: existing.secondaryKeysJson,
          content: additionContent,
          sourceChapterId: existing.sourceChapterId,
          sourceChapterIndex: existing.sourceChapterIndex,
          status: 'approved',
          resolvedLoreId: updatedLore.id,
          reviewNote: finalReviewNote
        });
        return { candidate, loreEntry: updatedLore };
      });
    }

    const finalTitle = (input.title ?? existing.title).trim();
    const finalCategory = input.category ?? existing.category;
    const finalKeysJson = input.keysJson ?? existing.keysJson;
    const finalSecondaryKeysJson =
      input.secondaryKeysJson ?? existing.secondaryKeysJson;
    const finalContent = (input.content ?? existing.content).trim();
    if (!finalTitle) {
      throw new PipelineStateError('词条标题不能为空。');
    }
    if (!finalContent) {
      throw new PipelineStateError('词条内容不能为空。');
    }
    const finalConstant = input.constant ?? false;
    const finalSelective = input.selective ?? true;
    const finalInsertionOrder = input.insertionOrder ?? 100;
    const finalUnlockedChapterIndex =
      input.unlockedChapterIndex ?? existing.sourceChapterIndex;

    const primaryKeys = parseKeysSafe(finalKeysJson);
    const secondaryKeys = parseKeysSafe(finalSecondaryKeysJson);
    const normalizedTitleKey = normalizeLoreTitleKey(finalTitle);
    const isDuplicateTitle = (existingTitle: string): boolean => {
      if (normalizedTitleKey) {
        return normalizeLoreTitleKey(existingTitle) === normalizedTitleKey;
      }
      return existingTitle.trim().toLowerCase() === finalTitle.toLowerCase();
    };

    const hasDupBeforeAsync = ctx.repo
      .listLoreEntries()
      .some((entry) => isDuplicateTitle(entry.title));
    if (hasDupBeforeAsync) {
      throw new PipelineStateError(
        `正式世界书中已存在同名词条${formatCornerQuotedTitle(finalTitle)}，请修改标题后再批准或驳回该候选。`
      );
    }

    const loreId = randomUUID();
    const chunks = await ctx.retriever.prepareTextChunks({
      sourceType: 'lore',
      sourceId: loreId,
      chapterIndex: finalUnlockedChapterIndex,
      text: `${finalTitle}\n${finalContent}`,
      extraTerms: [finalTitle, ...primaryKeys, ...secondaryKeys],
      bestEffortEmbedding: true
    });

    return ctx.repo.transaction(() => {
      const latest = ctx.repo.getLoreCandidate(existing.id);
      if (!latest || latest.status !== 'pending') {
        throw new PipelineStateError(
          `词条候选${formatCornerQuotedTitle(existing.title)}状态已变更，请刷新后重试。`
        );
      }
      const hasDup = ctx.repo
        .listLoreEntries()
        .some((entry) => isDuplicateTitle(entry.title));
      if (hasDup) {
        throw new PipelineStateError(
          `正式世界书中已存在同名词条${formatCornerQuotedTitle(finalTitle)}，请修改标题后再批准或驳回该候选。`
        );
      }

      const loreEntry = ctx.repo.upsertLoreEntry({
        id: loreId,
        category: finalCategory,
        title: finalTitle,
        keysJson: JSON.stringify(primaryKeys.length > 0 ? primaryKeys : [finalTitle]),
        secondaryKeysJson: JSON.stringify(secondaryKeys),
        content: finalContent,
        constant: finalConstant,
        selective: finalSelective,
        insertionOrder: finalInsertionOrder,
        tokenEstimate: estimateTokenCount(finalContent),
        unlockedChapterIndex: finalUnlockedChapterIndex,
        enabled: true,
        ownerCharacterId: null,
        v2MetaJson: JSON.stringify({
          source: 'lore_candidate',
          sourceChapterIndex: existing.sourceChapterIndex
        })
      });

      if (chunks.length > 0) {
        ctx.repo.deleteMemoryChunksBySource('lore', loreEntry.id);
        for (const chunk of chunks) {
          ctx.repo.upsertMemoryChunk(chunk);
        }
      }

      const candidate = ctx.repo.upsertLoreCandidate({
        id: existing.id,
        kind: existing.kind ?? 'new',
        targetLoreId: existing.targetLoreId ?? null,
        appendKeysJson: existing.appendKeysJson ?? '[]',
        similarityScore: existing.similarityScore ?? null,
        similarLoreId: existing.similarLoreId ?? null,
        similarLoreTitle: existing.similarLoreTitle ?? null,
        similarityModel: existing.similarityModel ?? null,
        category: finalCategory,
        title: finalTitle,
        keysJson: loreEntry.keysJson,
        secondaryKeysJson: loreEntry.secondaryKeysJson,
        content: finalContent,
        sourceChapterId: existing.sourceChapterId,
        sourceChapterIndex: existing.sourceChapterIndex,
        status: 'approved',
        resolvedLoreId: loreEntry.id,
        reviewNote: input.reviewNote?.trim() ?? existing.reviewNote
      });

      return { candidate, loreEntry };
    });
  }

  async checkLoreCandidateSimilarities(input: {
    bookId: string;
    threshold?: number;
  }): Promise<LoreSimilarityCheckResult> {
    const ctx = this.ensureOpened(input.bookId);
    if (!ctx.retriever.hasEmbeddingClient()) {
      return {
        mode: 'fts_fallback',
        checkedCount: 0,
        flaggedCount: 0,
        notice: '当前未启用 Embedding（Mode B），已跳过语义相似度去重检测；审核主流程不受影响。',
        candidates: ctx.repo.listLoreCandidates()
      };
    }

    const pendingNew = ctx.repo
      .listLoreCandidates('pending')
      .filter((c) => (c.kind ?? 'new') === 'new');

    if (pendingNew.length === 0) {
      return {
        mode: 'hybrid',
        checkedCount: 0,
        flaggedCount: 0,
        notice: '当前没有待审核的新增候选词条。',
        candidates: ctx.repo.listLoreCandidates()
      };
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

    const simResult = await ctx.retriever.checkSimilarFormalLore(
      pendingNew.map((c) => ({
        title: c.title,
        content: c.content,
        keys: parseKeysSafe(c.keysJson)
      })),
      {
        threshold: input.threshold,
        embedMissingFormalLore: true
      }
    );

    if (simResult.degraded) {
      const enabledLoreIds = new Set(
        ctx.repo.listLoreEntries().filter((e) => e.enabled).map((e) => e.id)
      );
      const retainedFlags = pendingNew.filter(
        (c) =>
          c.similarityScore !== null &&
          c.similarityScore !== undefined &&
          c.similarLoreId &&
          enabledLoreIds.has(c.similarLoreId)
      ).length;
      return {
        mode: 'hybrid',
        degraded: true,
        checkedCount: 0,
        flaggedCount: retainedFlags,
        notice: `Embedding 语义查重调用失败，已安全降级并保留原有查重标记${simResult.reason ? `（${simResult.reason}）` : ''}；审核主流程不受影响。`,
        candidates: ctx.repo.listLoreCandidates()
      };
    }

    let flaggedCount = 0;
    ctx.repo.transaction(() => {
      for (let i = 0; i < pendingNew.length; i += 1) {
        const cand = pendingNew[i]!;
        const latest = ctx.repo.getLoreCandidate(cand.id);
        if (!latest || latest.status !== 'pending' || (latest.kind ?? 'new') !== 'new') {
          continue;
        }
        const match = simResult.matches[i] ?? null;
        if (match) {
          flaggedCount += 1;
        }
        ctx.repo.upsertLoreCandidate({
          ...latest,
          similarityScore: match ? match.score : null,
          similarLoreId: match ? match.loreId : null,
          similarLoreTitle: match ? match.title : null,
          similarityModel: match ? match.model : null
        });
      }
    });

    return {
      mode: 'hybrid',
      degraded: false,
      checkedCount: pendingNew.length,
      flaggedCount,
      notice:
        flaggedCount > 0
          ? `已完成语义查重，发现 ${flaggedCount} 条候选疑似与正式词条重复。`
          : `已完成语义查重（检测 ${pendingNew.length} 条），未发现高相似度重复词条。`,
      candidates: ctx.repo.listLoreCandidates()
    };
  }

  async batchReviewLoreCandidates(input: BatchReviewLoreCandidatesInput): Promise<{
    reviewedCount: number;
    createdLoreCount: number;
    skipped: Array<{ candidateId: string; reason: string }>;
  }> {
    const ctx = this.ensureOpened(input.bookId);
    const uniqueIds = Array.from(new Set(input.candidateIds));
    let reviewedCount = 0;
    let createdLoreCount = 0;
    const skipped: Array<{ candidateId: string; reason: string }> = [];

    for (const candidateId of uniqueIds) {
      try {
        if (input.action === 'approve') {
          const existing = ctx.repo.getLoreCandidate(candidateId);
          if (
            existing &&
            existing.status === 'pending' &&
            (existing.kind ?? 'new') === 'new' &&
            existing.similarityScore !== null &&
            existing.similarityScore !== undefined &&
            existing.similarLoreId &&
            existing.similarLoreTitle
          ) {
            const targetStillActive = ctx.repo
              .listLoreEntries()
              .some((e) => e.id === existing.similarLoreId && e.enabled);
            if (targetStillActive) {
              skipped.push({
                candidateId,
                reason: `疑似与${formatCornerQuotedTitle(existing.similarLoreTitle)}重复（${Math.round(existing.similarityScore * 100)}%），请单独审核或转为增补。`
              });
              continue;
            }
          }
        }
        const res = await this.reviewLoreCandidate({
          bookId: input.bookId,
          candidateId,
          action: input.action,
          reviewNote: input.reviewNote
        });
        reviewedCount += 1;
        if (res.loreEntry && (res.candidate.kind ?? 'new') === 'new') {
          createdLoreCount += 1;
        }
      } catch (err) {
        skipped.push({
          candidateId,
          reason: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return { reviewedCount, createdLoreCount, skipped };
  }

  auditConsistency(input: {
    bookId: string;
    overdueChapterThreshold?: number;
  }): ConsistencyAuditReport {
    const ctx = this.ensureOpened(input.bookId);
    const characters = ctx.repo.listCharacters();
    const snapshots = characters.flatMap((c) => ctx.repo.listCharacterSnapshots(c.id));
    return auditBookConsistency({
      volumes: ctx.repo.listVolumes(input.bookId),
      chapters: ctx.repo.listChaptersByBook(input.bookId),
      characters,
      snapshots,
      loreEntries: ctx.repo.listLoreEntries(),
      foreshadowing: ctx.repo.listForeshadowing(),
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
    const parsed = parseManuscriptImportSource({
      files: input.files,
      rawText: input.rawText,
      mode: input.mode
    });
    const rootDir = input.parentDir
      ? validateAndEnsureWritableDir(input.parentDir)
      : validateAndEnsureWritableDir(this.getDefaultBooksRootDir());

    const importedChapterCount = parsed.chapters.length;
    const nextChapterIndex = importedChapterCount + 1;
    const upcomingTargetCount = input.upcomingChapterCount;

    const prompt = buildReverseImportPrompt({
      bookTitle: input.title,
      genrePreset: input.genrePreset,
      povMode: input.povMode,
      targetTotalWords: input.targetTotalWords,
      targetChapterWords: input.targetChapterWords,
      detectedMode: parsed.detectedMode,
      importedChapterCount,
      nextChapterIndex,
      upcomingChapterCount: upcomingTargetCount,
      sourceContent: parsed.analysisText
    });

    // Strictly run LLM reverse extraction BEFORE creating any folder/SQLite file on disk
    // so failed extraction never leaves orphan directories or pollutes existing books.
    const extractRes = await this.deps.modelRouter.generateStructuredJsonForRole(
      'architect',
      {
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        schema: ReverseBookImportResultSchema,
        schemaName: 'reverse_book_import_blueprint',
        schemaDescription:
          'Reverse-extracted world rules, draft characters, pending lore candidates, timeline events, foreshadowing, and upcoming chapter outlines.',
        metadata: {
          agentRole: 'architect'
        }
      }
    );

    const payload = extractRes.data;
    const bookId = randomUUID();
    const slug = buildBookSlug(input.title, bookId);
    const bookDir = join(rootDir, slug);
    const dbPath = join(bookDir, 'novel.sqlite');

    let db: SqliteDatabase | null = null;
    let dirCreated = false;
    let committedToIndex = false;

    try {
      dirCreated = !existsSync(bookDir);
      mkdirSync(bookDir, { recursive: true });
      db = openSqliteDatabase(dbPath);
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db, this.clock);
      const retriever = new HybridRetriever(repo);
      this.refreshEmbeddingClient(retriever, bookId);

      const summaryByChapterIndex = new Map<number, string>();
      for (const s of payload.chapter_summaries) {
        if (!summaryByChapterIndex.has(s.chapter_index)) {
          summaryByChapterIndex.set(s.chapter_index, s.summary_short.trim());
        }
      }

      const entityTerms = payload.characters.flatMap((c) => [
        c.name.trim(),
        ...c.aliases.map((a) => a.trim())
      ]).filter(Boolean);

      // Prepare retrieval chunks asynchronously before the atomic commit transaction.
      const preparedChapterIds = parsed.chapters.map(() => randomUUID());
      const chunksToInsert: MemoryChunkRecord[] = [];
      for (let i = 0; i < parsed.chapters.length; i += 1) {
        const ch = parsed.chapters[i]!;
        const chId = preparedChapterIds[i]!;
        const proseChunks = await retriever.prepareTextChunks({
          sourceType: 'chapter_prose',
          sourceId: chId,
          chapterIndex: ch.chapterIndex,
          text: ch.contentMd,
          extraTerms: entityTerms,
          bestEffortEmbedding: true
        });
        chunksToInsert.push(...proseChunks);
        const summaryText = summaryByChapterIndex.get(ch.chapterIndex);
        if (summaryText) {
          const sumChunks = await retriever.prepareTextChunks({
            sourceType: 'chapter_summary',
            sourceId: chId,
            chapterIndex: ch.chapterIndex,
            text: summaryText,
            extraTerms: entityTerms,
            bestEffortEmbedding: true
          });
          chunksToInsert.push(...sumChunks);
        }
      }

      const counts = repo.transaction(() => {
        repo.createBook({
          id: bookId,
          title: input.title,
          genrePreset: input.genrePreset,
          povMode: input.povMode,
          targetTotalWords: input.targetTotalWords,
          targetChapterWords: input.targetChapterWords,
          worldRulesJson: JSON.stringify(payload.world_rules),
          masterOutlineJson: JSON.stringify(payload.master_outline),
          masterOutlineStatus: 'draft',
          styleProfileJson: JSON.stringify({})
        });

        const firstPlanVol = payload.master_outline.volumes[0];
        const plannedUpcoming = payload.upcoming_chapters.slice(
          0,
          Math.max(0, upcomingTargetCount)
        );
        const volumeOutlinePayload = {
          ...(firstPlanVol ?? {}),
          chapters: plannedUpcoming.map((item, i) => ({
            chapter_index: nextChapterIndex + i,
            title: item.title,
            outline_brief: item.outline_brief,
            featured_character_names: item.featured_character_names,
            chapter_hook: item.chapter_hook,
            foreshadowing_actions: []
          }))
        };
        const volumeId = randomUUID();
        repo.createVolume({
          id: volumeId,
          bookId,
          volumeIndex: 1,
          title: payload.volume_title.trim() || firstPlanVol?.title || '第一卷',
          arcGoal: payload.volume_arc_goal.trim() || firstPlanVol?.arc_goal || '',
          outlineJson: JSON.stringify(volumeOutlinePayload),
          outlineStatus: 'draft',
          summaryText: '',
          budgetLimitUsd: null
        });

        // 1. Imported canonical chapters (marked finalized so continuation & audit work immediately)
        const chapterIdByIndex = new Map<number, string>();
        let importedWordsTotal = 0;
        for (let i = 0; i < parsed.chapters.length; i += 1) {
          const ch = parsed.chapters[i]!;
          const chId = preparedChapterIds[i]!;
          const versionId = randomUUID();
          const summaryShort = summaryByChapterIndex.get(ch.chapterIndex) ?? '';
          repo.createChapter({
            id: chId,
            volumeId,
            chapterIndex: ch.chapterIndex,
            title: ch.title,
            outlineBrief: summaryShort || `导入自 ${ch.sourceFileName}`,
            beatsJson: '[]',
            activeVersionId: null,
            status: 'finalized',
            summaryShort,
            wordCount: ch.wordCount
          });
          repo.createChapterVersion({
            id: versionId,
            chapterId: chId,
            source: 'human_edit',
            contentMd: ch.contentMd,
            contextManifestJson: '{}',
            criticReportJson: null,
            modelUsed: 'imported',
            tokenUsageJson: JSON.stringify({
              promptTokens: 0,
              completionTokens: 0,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: 0
            })
          });
          repo.setActiveChapterVersion(chId, versionId);
          chapterIdByIndex.set(ch.chapterIndex, chId);
          importedWordsTotal += ch.wordCount;
        }

        // 2. Subsequent planned unwritten chapters (strictly after last imported chapter)
        let upcomingChapterCount = 0;
        for (let i = 0; i < plannedUpcoming.length; i += 1) {
          const item = plannedUpcoming[i]!;
          const assignedIndex = nextChapterIndex + i;
          repo.createChapter({
            id: randomUUID(),
            volumeId,
            chapterIndex: assignedIndex,
            title: item.title,
            outlineBrief: item.outline_brief,
            beatsJson: '[]',
            activeVersionId: null,
            status: 'planned',
            summaryShort: '',
            wordCount: 0
          });
          upcomingChapterCount += 1;
        }

        // 3. Characters saved strictly as draft cards for human review
        const charIdByName = new Map<string, string>();
        let draftCharacterCount = 0;
        const snapshotEffectiveIndex = importedChapterCount;
        for (const ch of payload.characters) {
          const nameKey = ch.name.trim().toLowerCase();
          if (!nameKey || charIdByName.has(nameKey)) {
            continue;
          }
          const charId = randomUUID();
          const cleanAliases = Array.from(
            new Set(
              ch.aliases
                .map((a) => a.trim())
                .filter((a) => a && a.toLowerCase() !== nameKey)
            )
          );
          const v2Card = buildDraftCharaCardV2Object({
            name: ch.name.trim(),
            aliases: cleanAliases,
            roleTier: ch.role_tier,
            description: ch.description,
            personality: ch.personality,
            speechStyle: ch.speech_style,
            arcGoal: ch.arc_goal,
            sourceChapterIndex: snapshotEffectiveIndex,
            autoExtracted: true
          });
          repo.upsertCharacter({
            id: charId,
            name: ch.name.trim(),
            aliasesJson: JSON.stringify(cleanAliases),
            roleTier: ch.role_tier,
            coreCardV2Json: JSON.stringify(v2Card),
            avatarPng: null,
            arcPlanJson: JSON.stringify({
              importedReverse: true,
              arcGoal: ch.arc_goal
            }),
            isActive: true,
            isDraft: true,
            sourceChapterIndex: snapshotEffectiveIndex
          });
          charIdByName.set(nameKey, charId);
          for (const alias of cleanAliases) {
            const aliasKey = alias.toLowerCase();
            if (!charIdByName.has(aliasKey)) {
              charIdByName.set(aliasKey, charId);
            }
          }
          repo.upsertCharacterSnapshot({
            id: randomUUID(),
            characterId: charId,
            effectiveChapterIndex: snapshotEffectiveIndex,
            location: ch.initial_location.trim(),
            powerRealm: ch.initial_power_realm.trim(),
            physicalMentalStatus: ch.physical_mental_status.trim(),
            inventoryJson: JSON.stringify(
              ch.inventory.map((i) => i.trim()).filter(Boolean)
            ),
            relationshipsJson: '[]',
            knownSecretsJson: JSON.stringify(
              ch.known_secrets.map((s) => s.trim()).filter(Boolean)
            ),
            isAlive: ch.is_alive,
            sourceChapterId:
              snapshotEffectiveIndex > 0
                ? chapterIdByIndex.get(snapshotEffectiveIndex) ?? null
                : null
          });
          draftCharacterCount += 1;
        }

        // 4. Lore items queued strictly into lore_candidates (pending human review)
        const seenLoreKeys = new Set<string>();
        let loreCandidateCount = 0;
        for (const item of payload.lore_candidates) {
          const normKey = normalizeLoreTitleKey(item.title);
          if (!normKey || seenLoreKeys.has(normKey)) {
            continue;
          }
          seenLoreKeys.add(normKey);
          const boundedChapter =
            importedChapterCount > 0
              ? Math.max(0, Math.min(importedChapterCount, item.source_chapter_index))
              : 0;
          const cleanKeys = Array.from(
            new Set(
              (item.keys.length > 0 ? item.keys : [item.title])
                .map((k) => k.trim())
                .filter(Boolean)
            )
          );
          repo.upsertLoreCandidate({
            id: randomUUID(),
            kind: 'new',
            targetLoreId: null,
            appendKeysJson: '[]',
            similarityScore: null,
            similarLoreId: null,
            similarLoreTitle: null,
            similarityModel: null,
            category: item.category,
            title: item.title.trim(),
            keysJson: JSON.stringify(cleanKeys),
            secondaryKeysJson: '[]',
            content: item.content.trim(),
            sourceChapterId:
              boundedChapter > 0 ? chapterIdByIndex.get(boundedChapter) ?? null : null,
            sourceChapterIndex: boundedChapter,
            status: 'pending',
            resolvedLoreId: null,
            reviewNote: '逆向建书导入，待人工审核入库'
          });
          loreCandidateCount += 1;
        }

        // 5. Timeline events
        let timelineEventCount = 0;
        for (const evt of payload.timeline_events) {
          const participants = Array.from(
            new Set(
              evt.participant_names
                .map((name) => charIdByName.get(name.trim().toLowerCase()))
                .filter((id): id is string => Boolean(id))
            )
          );
          const boundedEvtChapter =
            importedChapterCount > 0
              ? Math.max(1, Math.min(importedChapterCount, evt.chapter_index))
              : Math.max(1, evt.chapter_index);
          repo.createTimelineEvent({
            id: randomUUID(),
            chapterIndex: boundedEvtChapter,
            storyTimeLabel: evt.story_time_label.trim() || '开篇',
            location: evt.location.trim(),
            eventSummary: evt.event_summary.trim(),
            participantsJson: JSON.stringify(participants)
          });
          timelineEventCount += 1;
        }

        // 6. Foreshadowing
        let foreshadowingCount = 0;
        for (const item of payload.foreshadowing) {
          const relatedIds = Array.from(
            new Set(
              item.related_character_names
                .map((name) => charIdByName.get(name.trim().toLowerCase()))
                .filter((id): id is string => Boolean(id))
            )
          );
          const planted =
            importedChapterCount > 0
              ? Math.max(1, Math.min(importedChapterCount, item.planted_chapter_index))
              : Math.max(1, item.planted_chapter_index);
          repo.upsertForeshadowing({
            id: randomUUID(),
            title: item.title.trim(),
            description: item.description.trim(),
            importance: item.importance,
            plantedChapterIndex: planted,
            targetResolveVolume: item.target_resolve_volume ?? null,
            resolvedChapterIndex: null,
            status: 'open',
            relatedCharacterIdsJson: JSON.stringify(relatedIds),
            lastReferencedChapter: planted
          });
          foreshadowingCount += 1;
        }

        // 7. Retrieval memory chunks for imported chapters
        for (const chunk of chunksToInsert) {
          repo.upsertMemoryChunk(chunk);
        }

        return {
          importedWordsTotal,
          draftCharacterCount,
          loreCandidateCount,
          timelineEventCount,
          foreshadowingCount,
          upcomingChapterCount
        };
      });

      const now = this.clock.nowMs();
      this.deps.globalRepo.upsertBookIndex({
        id: bookId,
        title: input.title,
        slug,
        dbPath,
        genrePreset: input.genrePreset,
        targetTotalWords: input.targetTotalWords,
        wordCount: counts.importedWordsTotal,
        lastOpenedAt: now,
        createdAt: now,
        updatedAt: now
      });

      const ctx = this.registerContext(bookId, dbPath, db, repo);
      const workspace = this.readWorkspaceState(ctx);
      committedToIndex = true;
      return {
        workspace,
        detectedMode: parsed.detectedMode,
        importedChapterCount,
        draftCharacterCount: counts.draftCharacterCount,
        loreCandidateCount: counts.loreCandidateCount,
        timelineEventCount: counts.timelineEventCount,
        foreshadowingCount: counts.foreshadowingCount,
        upcomingChapterCount: counts.upcomingChapterCount,
        truncatedForAnalysis: parsed.truncatedForAnalysis,
        warnings: parsed.warnings,
        costUsd: extractRes.costUsd
      };
    } catch (error) {
      if (!committedToIndex) {
        this.opened.delete(bookId);
        try {
          this.deps.globalRepo.deleteBookIndex(bookId);
        } catch {
          // ignore cleanup failure
        }
        if (db?.open) {
          db.close();
        }
        if (dirCreated) {
          try {
            rmSync(bookDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup failure
          }
        }
      }
      throw error;
    }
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
    format: 'md' | 'txt' | 'epub' | 'bible_md';
    volumeId?: string;
    includeUnwrittenOutline?: boolean;
    splitByVolume?: boolean;
    splitByChapter?: boolean;
    indentParagraphs?: boolean;
    authorName?: string;
    coverImageBase64?: string;
    coverImageMimeType?: 'image/png' | 'image/jpeg';
  }): ManuscriptExportResult {
    const ctx = this.ensureOpened(input.bookId);
    return exportBookManuscript(ctx.repo, input);
  }

  listBookBackups(bookId: string): BookBackupsListResult {
    const ctx = this.ensureOpened(bookId);
    return {
      backupsDir: getBookBackupsDir(ctx.dbPath),
      maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
      backups: listSqliteBackups(ctx.dbPath)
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

  async createBookBackup(
    bookId: string,
    reason: BookBackupReason = 'manual',
    options: { maxKeep?: number } = {}
  ): Promise<{ backup: BookBackupRecord; backups: BookBackupRecord[]; maxKeep: number }> {
    const ctx = this.ensureOpened(bookId);
    if (this.restoringBooks.has(bookId)) {
      throw new PipelineLockError('当前书库正在执行备份恢复，请稍后再创建备份。');
    }
    const maxKeep = options.maxKeep ?? DEFAULT_MAX_BOOK_BACKUPS;
    this.backingUpBooks.set(bookId, (this.backingUpBooks.get(bookId) ?? 0) + 1);
    try {
      const backup = await createSqliteBackup(ctx.db, ctx.dbPath, reason, {
        maxKeep,
        nowMs: this.clock.nowMs()
      });
      return {
        backup,
        backups: listSqliteBackups(ctx.dbPath),
        maxKeep
      };
    } finally {
      const next = (this.backingUpBooks.get(bookId) ?? 1) - 1;
      if (next <= 0) {
        this.backingUpBooks.delete(bookId);
      } else {
        this.backingUpBooks.set(bookId, next);
      }
    }
  }

  async backupAllOpened(reason: BookBackupReason = 'quit'): Promise<void> {
    const contexts = [...this.opened.values()];
    await Promise.allSettled(
      contexts.map(async (ctx) => {
        if (!ctx.db.open || this.restoringBooks.has(ctx.bookId)) {
          return;
        }
        try {
          await createSqliteBackup(ctx.db, ctx.dbPath, reason, {
            maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
            nowMs: this.clock.nowMs()
          });
        } catch (err) {
          console.error(`[backup] failed for book ${ctx.bookId} (${reason}):`, err);
        }
      })
    );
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
        await createSqliteBackup(ctx.db, ctx.dbPath, 'pre_batch', {
          maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
          nowMs: this.clock.nowMs()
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
    const { bookId, fileName } = input;
    const ctx = this.ensureOpened(bookId);
    if (
      ctx.pipelineRunner.isBookLocked(bookId) ||
      this.startingBatchBooks.has(bookId) ||
      this.restoringBooks.has(bookId) ||
      this.rebuildingBooks.has(bookId) ||
      this.reextractingBooks.has(bookId) ||
      (this.backingUpBooks.get(bookId) ?? 0) > 0
    ) {
      throw new PipelineLockError(
        '当前有运行中的流水线、备份或恢复任务，请先暂停并等待完成后再恢复备份。'
      );
    }

    this.restoringBooks.add(bookId);
    const dbPath = ctx.dbPath;
    const stagePath = `${dbPath}.restore-stage.sqlite`;
    const swapPaths = [
      { orig: dbPath, bak: `${dbPath}.bak-swap` },
      { orig: `${dbPath}-wal`, bak: `${dbPath}-wal.bak-swap` },
      { orig: `${dbPath}-shm`, bak: `${dbPath}-shm.bak-swap` }
    ];
    let safetyBackup: BookBackupRecord | null = null;
    const renamedPairs: Array<{ orig: string; bak: string }> = [];
    let stageMovedToDb = false;

    try {
      const backupPath = resolveSafeBackupPath(dbPath, fileName);
      validateNovelBackupFile(backupPath, bookId);

      // Copy the selected backup out BEFORE taking pre_restore backup, so rolling pruning
      // can never delete the source backup if the user restores the oldest slot (#5).
      copyFileSync(backupPath, stagePath);

      if (ctx.db.open) {
        safetyBackup = await createSqliteBackup(ctx.db, dbPath, 'pre_restore', {
          maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
          nowMs: this.clock.nowMs()
        });
        ctx.db.close();
      }
      this.opened.delete(bookId);

      // Remove stale .bak-swap files if any exist from a prior crash.
      for (const pair of swapPaths) {
        if (existsSync(pair.bak)) {
          unlinkSync(pair.bak);
        }
      }

      for (const pair of swapPaths) {
        if (existsSync(pair.orig)) {
          renameSync(pair.orig, pair.bak);
          renamedPairs.push(pair);
        }
      }

      renameSync(stagePath, dbPath);
      stageMovedToDb = true;

      const restoredDb = openSqliteDatabase(dbPath, { fileMustExist: true });
      let newCtx: OpenedBookContext;
      try {
        runSqliteMigrations(restoredDb, BOOK_MIGRATIONS);
        const repo = new BookRepository(restoredDb, this.clock);
        newCtx = this.registerContext(bookId, dbPath, restoredDb, repo);
        const workspace = this.readWorkspaceState(newCtx);

        // Success: clean up safety swap files and update index.
        for (const pair of swapPaths) {
          if (existsSync(pair.bak)) {
            try {
              unlinkSync(pair.bak);
            } catch {
              // ignore cleanup failure
            }
          }
        }
        this.syncBookIndex(bookId);
        return {
          workspace,
          restoredFrom: basename(backupPath),
          safetyBackup,
          backups: listSqliteBackups(dbPath)
        };
      } catch (reopenErr) {
        if (restoredDb.open) {
          restoredDb.close();
        }
        this.opened.delete(bookId);
        throw reopenErr;
      }
    } catch (error) {
      if (stageMovedToDb && existsSync(dbPath)) {
        try {
          unlinkSync(dbPath);
        } catch {
          // ignore
        }
      }
      for (const pair of [...renamedPairs].reverse()) {
        if (existsSync(pair.bak)) {
          if (existsSync(pair.orig)) {
            try {
              unlinkSync(pair.orig);
            } catch {
              // ignore
            }
          }
          try {
            renameSync(pair.bak, pair.orig);
          } catch {
            // ignore
          }
        }
      }
      // Always attempt to reopen original DB if it was closed before the error.
      if (!this.opened.has(bookId) && existsSync(dbPath)) {
        try {
          const origDb = openSqliteDatabase(dbPath, { fileMustExist: true });
          runSqliteMigrations(origDb, BOOK_MIGRATIONS);
          const origRepo = new BookRepository(origDb, this.clock);
          this.registerContext(bookId, dbPath, origDb, origRepo);
        } catch {
          // caller will see original error
        }
      }
      throw error;
    } finally {
      if (existsSync(stagePath)) {
        try {
          unlinkSync(stagePath);
        } catch {
          // ignore cleanup failure
        }
      }
      this.restoringBooks.delete(bookId);
    }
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

  refreshAllEmbeddingClients(): void {
    for (const ctx of this.opened.values()) {
      if (ctx.db.open) {
        this.refreshEmbeddingClient(ctx.retriever, ctx.bookId);
      }
    }
  }

  closeAll(): void {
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
    const gateService = new BookGateService(this.deps.modelRouter);
    const pipelineRunner = new PipelineRunner({
      llm: this.deps.modelRouter,
      gateService,
      retriever,
      chunkBuilder: retriever,
      loreSimilarity: retriever,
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
      pipelineRunner
    };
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
      pipelineRuns: ctx.repo.listPipelineRuns()
    };
  }
}
