import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  getBookBackupsDir,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import type { HybridRetriever } from '@main/infra/retrieval';
import type { BookWorkspaceState, StorageInfo } from '@shared/types/domain';
import type { CreateBookInput } from '@shared/contracts/pipeline';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { PipelineLockError, PipelineStateError } from '../pipelineErrors';
import {
  buildBookSlug,
  normalizePathForCompare,
  validateAndEnsureWritableDir,
  type BookWorkspaceManagerDeps,
  type OpenedBookContext
} from './types';

export interface LifecycleHost {
  deps: BookWorkspaceManagerDeps;
  clock: ClockPort;
  opened: Map<string, OpenedBookContext>;
  rebuildingBooks: Map<string, AbortController>;
  reextractingBooks: Set<string>;
  getDefaultBooksRootDir: () => string;
  registerContext: (
    bookId: string,
    dbPath: string,
    db: SqliteDatabase,
    repo: BookRepository
  ) => OpenedBookContext;
  refreshEmbeddingClient: (retriever: HybridRetriever, bookId: string) => void;
}

export function getStorageInfoImpl(
  deps: BookWorkspaceManagerDeps,
  defaultBooksRootDir: string
): StorageInfo {
  const userDataDir = resolve(deps.userDataDir ?? dirname(deps.booksRootDir));
  const globalDbPath = resolve(deps.globalDbPath ?? join(userDataDir, 'global.sqlite'));
  return {
    defaultBooksRootDir,
    userDataDir,
    globalDbPath
  };
}

export function isAllowedRevealPathImpl(
  deps: BookWorkspaceManagerDeps,
  info: StorageInfo,
  targetPath: string
): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    return false;
  }
  const normalized = normalizePathForCompare(trimmed);
  const allowed = new Set<string>([
    normalizePathForCompare(info.defaultBooksRootDir),
    normalizePathForCompare(deps.booksRootDir),
    normalizePathForCompare(info.userDataDir),
    normalizePathForCompare(info.globalDbPath)
  ]);
  for (const book of deps.globalRepo.listBooksIndex()) {
    if (book.dbPath) {
      allowed.add(normalizePathForCompare(book.dbPath));
      allowed.add(normalizePathForCompare(dirname(book.dbPath)));
      allowed.add(normalizePathForCompare(getBookBackupsDir(book.dbPath)));
    }
  }
  return allowed.has(normalized);
}

export function readWorkspaceStateImpl(ctx: OpenedBookContext): BookWorkspaceState {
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

export function syncBookIndexImpl(
  opened: Map<string, OpenedBookContext>,
  globalRepo: GlobalRepositoryPort,
  clock: ClockPort,
  bookId: string
): void {
  const ctx = opened.get(bookId);
  if (!ctx || !ctx.db.open) {
    return;
  }
  const book = ctx.repo.getBook(bookId);
  const index = globalRepo.listBooksIndex().find((entry) => entry.id === bookId);
  if (!book || !index) {
    return;
  }
  const totalWords = ctx.repo
    .listChaptersByBook(bookId)
    .reduce((acc, ch) => acc + ch.wordCount, 0);
  const now = clock.nowMs();
  globalRepo.upsertBookIndex({
    ...index,
    title: book.title,
    genrePreset: book.genrePreset,
    targetTotalWords: book.targetTotalWords,
    wordCount: totalWords,
    updatedAt: now
  });
}

export function createBookImpl(
  host: LifecycleHost,
  input: CreateBookInput
): BookWorkspaceState {
  const rootDir = input.parentDir
    ? validateAndEnsureWritableDir(input.parentDir)
    : validateAndEnsureWritableDir(host.getDefaultBooksRootDir());
  const bookId = randomUUID();
  const slug = buildBookSlug(input.title, bookId);
  const bookDir = join(rootDir, slug);
  mkdirSync(bookDir, { recursive: true });
  const dbPath = join(bookDir, 'novel.sqlite');

  const db = openSqliteDatabase(dbPath);
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  const repo = new BookRepository(db, host.clock);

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

  const now = host.clock.nowMs();
  host.deps.globalRepo.upsertBookIndex({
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

  const ctx = host.registerContext(book.id, dbPath, db, repo);
  return readWorkspaceStateImpl(ctx);
}

export function openExistingBookImpl(
  host: LifecycleHost,
  targetPath: string
): BookWorkspaceState {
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
    throw new PipelineStateError(
      `所选目录中未找到 novel.sqlite 项目文件：${resolvedTarget}`
    );
  }

  let probeDb: SqliteDatabase | null = null;
  let bookIdFromProbe: string;
  try {
    probeDb = openSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
    const booksTable = probeDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'books'")
      .get() as { name: string } | undefined;
    if (!booksTable) {
      throw new PipelineStateError(
        '所选 SQLite 文件不是有效的 AI小说工厂 项目（缺少 books 表）。'
      );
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

  const existingCtx = host.opened.get(bookIdFromProbe);
  if (
    existingCtx &&
    normalizePathForCompare(existingCtx.dbPath) !== normalizePathForCompare(dbPath)
  ) {
    if (
      existingCtx.pipelineRunner.isBookLocked(bookIdFromProbe) ||
      host.rebuildingBooks.has(bookIdFromProbe) ||
      host.reextractingBooks.has(bookIdFromProbe)
    ) {
      throw new PipelineLockError(
        `书籍${formatCornerQuotedTitle(bookIdFromProbe)}正在运行流水线或重建向量索引，请等待或暂停后再切换项目文件。`
      );
    }
    if (existingCtx.db.open) {
      existingCtx.db.close();
    }
    host.opened.delete(bookIdFromProbe);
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
    const repo = new BookRepository(db, host.clock);
    const book = repo.getBook(bookIdFromProbe);
    if (!book) {
      throw new PipelineStateError('无法从所选项目库读取书籍信息。');
    }
    const totalWords = repo
      .listChaptersByBook(book.id)
      .reduce((acc, ch) => acc + ch.wordCount, 0);
    const existingIndex = host.deps.globalRepo
      .listBooksIndex()
      .find((entry) => entry.id === book.id);
    const folderName = basename(dirname(dbPath));
    const slug =
      existingIndex?.slug ||
      (folderName && folderName !== '.' && folderName !== '/'
        ? folderName
        : buildBookSlug(book.title, book.id));
    const now = host.clock.nowMs();
    host.deps.globalRepo.upsertBookIndex({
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
        : host.registerContext(book.id, dbPath, db, repo);
    if (ctx === existingCtx) {
      host.refreshEmbeddingClient(ctx.retriever, ctx.bookId);
    }
  } catch (error) {
    if (!existingCtx || existingCtx.db !== db) {
      if (db.open) {
        db.close();
      }
    }
    throw error;
  }

  return readWorkspaceStateImpl(ctx);
}

export function createVolumeImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    volumeIndex?: number;
    title: string;
    arcGoal?: string;
    transitionHook?: string;
    budgetLimitUsd?: number | null;
  }
) {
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

export function createChapterImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    volumeId: string;
    chapterIndex?: number;
    title: string;
    outlineBrief?: string;
  }
) {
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

export function swapChapterOrderImpl(
  ctx: OpenedBookContext,
  clock: ClockPort,
  input: {
    bookId: string;
    volumeId: string;
    sourceChapterId: string;
    targetChapterId: string;
  }
): { ok: true } {
  if (input.sourceChapterId === input.targetChapterId) {
    return { ok: true };
  }
  ctx.repo.transaction(() => {
    const a = ctx.repo.getChapter(input.sourceChapterId);
    const b = ctx.repo.getChapter(input.targetChapterId);
    if (!a || !b) {
      throw new PipelineStateError('待调整顺序的章节不存在。');
    }
    if (
      a.volumeId !== input.volumeId ||
      b.volumeId !== input.volumeId ||
      a.volumeId !== b.volumeId
    ) {
      throw new PipelineStateError('Story Canvas 仅支持同卷内拖拽重排章号。');
    }
    const idxA = a.chapterIndex;
    const idxB = b.chapterIndex;
    const sentinel = -Math.max(999_999, Math.abs(idxA) + Math.abs(idxB) + 100);
    const now = clock.nowMs();
    const stmt = ctx.db.prepare(
      'UPDATE chapters SET chapter_index = ?, updated_at = ? WHERE id = ?'
    );
    stmt.run(sentinel, now, a.id);
    stmt.run(idxA, now, b.id);
    stmt.run(idxB, now, a.id);
  });
  return { ok: true };
}
