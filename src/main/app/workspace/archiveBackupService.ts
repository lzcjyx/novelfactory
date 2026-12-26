import { copyFileSync, existsSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  DEFAULT_MAX_BOOK_BACKUPS,
  createSqliteBackup,
  listSqliteBackups,
  openSqliteDatabase,
  resolveSafeBackupPath,
  runSqliteMigrations,
  validateNovelBackupFile,
  type SqliteDatabase
} from '@main/infra/db';
import {
  buildAnfbookArchive,
  extractAndValidateAnfbookArchive
} from '@main/infra/formats';
import type {
  BookBackupReason,
  BookBackupRecord,
  BookWorkspaceState,
  ExportBookArchiveResult,
  ImportBookArchiveResult,
  RestoreBookBackupResult
} from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { PipelineLockError, PipelineStateError } from '../pipelineErrors';
import {
  buildBookSlug,
  getDbTotalChanges,
  validateAndEnsureWritableDir,
  type OpenedBookContext
} from './types';

export interface ArchiveBackupLocks {
  restoringBooks: Set<string>;
  startingBatchBooks: Set<string>;
  backingUpBooks: Map<string, number>;
  rebuildingBooks: Map<string, AbortController>;
  reextractingBooks: Set<string>;
}

export interface ArchiveBackupCallbacks {
  globalRepo: GlobalRepositoryPort;
  clock: ClockPort;
  appVersion: string;
  opened: Map<string, OpenedBookContext>;
  locks: ArchiveBackupLocks;
  getDefaultBooksRootDir: () => string;
  ensureOpened: (bookId: string) => OpenedBookContext;
  registerContext: (
    bookId: string,
    dbPath: string,
    db: SqliteDatabase,
    repo: BookRepository
  ) => OpenedBookContext;
  readWorkspaceState: (ctx: OpenedBookContext) => BookWorkspaceState;
  syncBookIndex: (bookId: string) => void;
}

export function markContextClean(ctx: OpenedBookContext): void {
  ctx.lastBackedUpTotalChanges = getDbTotalChanges(ctx.db);
}

export function isContextDirty(ctx: OpenedBookContext): boolean {
  if (!ctx.db.open) {
    return false;
  }
  return getDbTotalChanges(ctx.db) > ctx.lastBackedUpTotalChanges;
}

export async function createBookBackupImpl(
  cb: ArchiveBackupCallbacks,
  bookId: string,
  reason: BookBackupReason = 'manual',
  options: { maxKeep?: number } = {}
): Promise<{ backup: BookBackupRecord; backups: BookBackupRecord[]; maxKeep: number }> {
  const ctx = cb.ensureOpened(bookId);
  if (cb.locks.restoringBooks.has(bookId)) {
    throw new PipelineLockError('当前书库正在执行备份恢复，请稍后再创建备份。');
  }
  const maxKeep = options.maxKeep ?? DEFAULT_MAX_BOOK_BACKUPS;
  cb.locks.backingUpBooks.set(bookId, (cb.locks.backingUpBooks.get(bookId) ?? 0) + 1);
  try {
    const backup = await createSqliteBackup(ctx.db, ctx.dbPath, reason, {
      maxKeep,
      nowMs: cb.clock.nowMs()
    });
    markContextClean(ctx);
    return {
      backup,
      backups: listSqliteBackups(ctx.dbPath),
      maxKeep
    };
  } finally {
    const next = (cb.locks.backingUpBooks.get(bookId) ?? 1) - 1;
    if (next <= 0) {
      cb.locks.backingUpBooks.delete(bookId);
    } else {
      cb.locks.backingUpBooks.set(bookId, next);
    }
  }
}

export async function backupAllOpenedImpl(
  cb: ArchiveBackupCallbacks,
  reason: BookBackupReason = 'quit',
  options: { onlyDirty?: boolean } = {}
): Promise<void> {
  const contexts = [...cb.opened.values()];
  await Promise.allSettled(
    contexts.map(async (ctx) => {
      if (!ctx.db.open || cb.locks.restoringBooks.has(ctx.bookId)) {
        return;
      }
      if (options.onlyDirty && !isContextDirty(ctx)) {
        return;
      }
      try {
        await createSqliteBackup(ctx.db, ctx.dbPath, reason, {
          maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
          nowMs: cb.clock.nowMs()
        });
        markContextClean(ctx);
      } catch (err) {
        console.error(`[backup] failed for book ${ctx.bookId} (${reason}):`, err);
      }
    })
  );
}

export async function restoreBookBackupImpl(
  cb: ArchiveBackupCallbacks,
  input: { bookId: string; fileName: string }
): Promise<RestoreBookBackupResult> {
  const { bookId, fileName } = input;
  const ctx = cb.ensureOpened(bookId);
  if (
    ctx.pipelineRunner.isBookLocked(bookId) ||
    cb.locks.startingBatchBooks.has(bookId) ||
    cb.locks.restoringBooks.has(bookId) ||
    cb.locks.rebuildingBooks.has(bookId) ||
    cb.locks.reextractingBooks.has(bookId) ||
    (cb.locks.backingUpBooks.get(bookId) ?? 0) > 0
  ) {
    throw new PipelineLockError(
      '当前有运行中的流水线、备份或恢复任务，请先暂停并等待完成后再恢复备份。'
    );
  }

  cb.locks.restoringBooks.add(bookId);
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

    copyFileSync(backupPath, stagePath);

    if (ctx.db.open) {
      safetyBackup = await createSqliteBackup(ctx.db, dbPath, 'pre_restore', {
        maxKeep: DEFAULT_MAX_BOOK_BACKUPS,
        nowMs: cb.clock.nowMs()
      });
      ctx.db.close();
    }
    cb.opened.delete(bookId);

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
      const repo = new BookRepository(restoredDb, cb.clock);
      newCtx = cb.registerContext(bookId, dbPath, restoredDb, repo);
      const workspace = cb.readWorkspaceState(newCtx);

      for (const pair of swapPaths) {
        if (existsSync(pair.bak)) {
          try {
            unlinkSync(pair.bak);
          } catch {
            // ignore cleanup failure
          }
        }
      }
      cb.syncBookIndex(bookId);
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
      cb.opened.delete(bookId);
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
    if (!cb.opened.has(bookId) && existsSync(dbPath)) {
      try {
        const origDb = openSqliteDatabase(dbPath, { fileMustExist: true });
        runSqliteMigrations(origDb, BOOK_MIGRATIONS);
        const origRepo = new BookRepository(origDb, cb.clock);
        cb.registerContext(bookId, dbPath, origDb, origRepo);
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
    cb.locks.restoringBooks.delete(bookId);
  }
}

export async function exportBookArchiveImpl(
  cb: ArchiveBackupCallbacks,
  input: {
    bookId: string;
    outputPath: string;
    includeBackups?: boolean;
    includeCharacterCards?: boolean;
  }
): Promise<ExportBookArchiveResult> {
  const ctx = cb.ensureOpened(input.bookId);
  if (cb.locks.restoringBooks.has(input.bookId)) {
    throw new PipelineLockError('当前书库正在执行备份恢复，请稍后再导出归档。');
  }
  cb.locks.backingUpBooks.set(
    input.bookId,
    (cb.locks.backingUpBooks.get(input.bookId) ?? 0) + 1
  );
  try {
    return await buildAnfbookArchive({
      db: ctx.db,
      dbPath: ctx.dbPath,
      repo: ctx.repo,
      bookId: input.bookId,
      outputPath: input.outputPath,
      appVersion: cb.appVersion,
      includeBackups: input.includeBackups ?? true,
      includeCharacterCards: input.includeCharacterCards ?? true,
      nowMs: cb.clock.nowMs()
    });
  } finally {
    const next = (cb.locks.backingUpBooks.get(input.bookId) ?? 1) - 1;
    if (next <= 0) {
      cb.locks.backingUpBooks.delete(input.bookId);
    } else {
      cb.locks.backingUpBooks.set(input.bookId, next);
    }
  }
}

export function importBookArchiveImpl(
  cb: ArchiveBackupCallbacks,
  input: { archivePath: string; parentDir?: string }
): ImportBookArchiveResult {
  const rootDir = input.parentDir
    ? validateAndEnsureWritableDir(input.parentDir)
    : validateAndEnsureWritableDir(cb.getDefaultBooksRootDir());

  // Extract into a unique folder name to guarantee we never overwrite an existing project.
  const folderHint = `import-${cb.clock.nowMs()}-${Math.random().toString(16).slice(2, 8)}`;
  const initialTargetDir = join(rootDir, folderHint);

  const extracted = extractAndValidateAnfbookArchive({
    archivePath: input.archivePath,
    targetBookDir: initialTargetDir
  });

  let finalDir = initialTargetDir;
  let finalDbPath = extracted.dbPath;
  let db: SqliteDatabase | null = null;
  let registered = false;

  try {
    const existingIndex = cb.globalRepo
      .listBooksIndex()
      .find((entry) => entry.id === extracted.manifest.bookId);
    if (existingIndex && existsSync(existingIndex.dbPath)) {
      throw new PipelineStateError(
        `书库中已存在同 ID 书籍${formatCornerQuotedTitle(existingIndex.title)}（路径：${existingIndex.dbPath}），为避免冲突已拒绝导入。`
      );
    }

    const desiredSlug = buildBookSlug(extracted.manifest.title, extracted.manifest.bookId);
    const desiredDir = join(rootDir, desiredSlug);
    if (!existsSync(desiredDir)) {
      renameSync(initialTargetDir, desiredDir);
      finalDir = desiredDir;
      finalDbPath = join(desiredDir, 'novel.sqlite');
    }

    db = openSqliteDatabase(finalDbPath, { fileMustExist: true });
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db, cb.clock);
    const book = repo.getBook(extracted.manifest.bookId);
    if (!book) {
      throw new PipelineStateError('归档书库中未找到对应的书籍主记录。');
    }
    const wordCount = repo
      .listChaptersByBook(book.id)
      .reduce((sum, ch) => sum + ch.wordCount, 0);
    const now = cb.clock.nowMs();
    const slug = basename(finalDir);
    cb.globalRepo.upsertBookIndex({
      id: book.id,
      title: book.title,
      slug,
      dbPath: finalDbPath,
      genrePreset: book.genrePreset,
      targetTotalWords: book.targetTotalWords,
      wordCount,
      lastOpenedAt: now,
      createdAt: book.createdAt,
      updatedAt: now
    });

    const ctx = cb.registerContext(book.id, finalDbPath, db, repo);
    const workspace = cb.readWorkspaceState(ctx);
    registered = true;
    return {
      workspace,
      manifest: extracted.manifest,
      restoredBackupsCount: extracted.restoredBackupsCount,
      restoredCharacterCardsCount: extracted.restoredCharacterCardsCount
    };
  } catch (err) {
    if (!registered) {
      if (db?.open) {
        db.close();
      }
      cb.opened.delete(extracted.manifest.bookId);
      try {
        if (existsSync(finalDir)) {
          rmSync(finalDir, { recursive: true, force: true });
        }
      } catch {
        // ignore rollback cleanup failure
      }
    }
    throw err;
  }
}
