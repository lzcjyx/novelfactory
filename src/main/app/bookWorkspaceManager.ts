import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import { LoreMatcher } from '@main/domain/memory/loreMatcher';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { RollbackService } from '@main/domain/state/rollbackService';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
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
  createModelRouterEmbeddingClient,
  HybridRetriever
} from '@main/infra/retrieval/hybridRetriever';
import type {
  BookIndexRecord,
  BookWorkspaceState,
  EmbeddingBindingStatus,
  LoreTestMatchResult,
  ManuscriptExportResult,
  ModelBinding,
  StorageInfo
} from '@shared/types/domain';
import {
  AI_RUNTIME_SETTINGS_KEY,
  resolveAiRuntimeSettings,
  supportsEmbeddings
} from '@shared/contracts/ai';
import type {
  CreateBookInput,
  PipelineStreamEvent,
  UpsertCharacterInput,
  UpsertForeshadowingInput,
  UpsertLoreInput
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
      if (existingCtx.pipelineRunner.isBookLocked(bookIdFromProbe)) {
        throw new PipelineLockError(
          `书籍「${bookIdFromProbe}」正在运行流水线，请等待或暂停后再切换项目文件。`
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
        this.refreshEmbeddingClient(ctx.retriever);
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
      this.refreshEmbeddingClient(cached.retriever);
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
      isActive: input.isActive
    });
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
    format: 'md' | 'txt' | 'epub';
    volumeId?: string;
    includeUnwrittenOutline?: boolean;
    splitByVolume?: boolean;
    authorName?: string;
    coverImageBase64?: string;
    coverImageMimeType?: 'image/png' | 'image/jpeg';
  }): ManuscriptExportResult {
    const ctx = this.ensureOpened(input.bookId);
    return exportBookManuscript(ctx.repo, input);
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
        this.refreshEmbeddingClient(ctx.retriever);
      }
    }
  }

  closeAll(): void {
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
    this.refreshEmbeddingClient(retriever);
    const gateService = new BookGateService(this.deps.modelRouter);
    const pipelineRunner = new PipelineRunner({
      llm: this.deps.modelRouter,
      gateService,
      retriever,
      chunkBuilder: retriever,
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

  private refreshEmbeddingClient(retriever: HybridRetriever): void {
    const embeddingBinding =
      this.deps.globalRepo.getSetting<ModelBinding | null>('embedding_binding');
    if (embeddingBinding?.providerId && embeddingBinding?.model) {
      const provider = this.deps.globalRepo.getProviderMeta(
        embeddingBinding.providerId
      );
      if (provider?.isEnabled && supportsEmbeddings(provider.providerType)) {
        retriever.setEmbeddingClient(
          createModelRouterEmbeddingClient(this.deps.modelRouter, embeddingBinding)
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
      foreshadowing: ctx.repo.listForeshadowing(),
      timelineEvents: ctx.repo.listTimelineEvents(),
      arcChunkSummaries: ctx.repo.listAllArcChunkSummaries(),
      pipelineRuns: ctx.repo.listPipelineRuns()
    };
  }
}
