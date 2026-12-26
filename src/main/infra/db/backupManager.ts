import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { BookBackupReason, BookBackupRecord } from '@shared/types/domain';
import { openSqliteDatabase, type SqliteDatabase } from './sqliteConnection';

export const DEFAULT_MAX_BOOK_BACKUPS = 5;

export const BACKUP_FILE_NAME_RE =
  /^novel-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})-(manual|pre_batch|quit|pre_restore)-([0-9a-f]{6})\.sqlite$/;

const BACKUP_TMP_FILE_NAME_RE =
  /^novel-\d{8}-\d{6}-\d{3}-(manual|pre_batch|quit|pre_restore)-[0-9a-f]{6}\.sqlite\.tmp$/;

const STALE_BACKUP_TMP_MAX_AGE_MS = 10 * 60 * 1000;

const REQUIRED_TABLES = [
  'books',
  'volumes',
  'chapters',
  'chapter_versions',
  'characters',
  'lore_entries'
] as const;

const REQUIRED_BOOK_COLUMNS = [
  'id',
  'title',
  'genre_preset',
  'target_total_words'
] as const;

function normalizeCompare(target: string): string {
  const normalized = resolve(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function getBookBackupsDir(dbPath: string): string {
  return join(dirname(resolve(dbPath)), 'backups');
}

export function isValidBackupFileName(fileName: string): boolean {
  return BACKUP_FILE_NAME_RE.test(fileName);
}

function formatBackupTimestamp(nowMs: number): string {
  const d = new Date(nowMs);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}-` +
    `${pad3(d.getMilliseconds())}`
  );
}

function parseBackupFileMeta(fileName: string, fallbackMs: number): {
  reason: BookBackupReason;
  createdAt: number;
} | null {
  const match = BACKUP_FILE_NAME_RE.exec(fileName);
  if (!match) {
    return null;
  }
  const [, yyyy, mm, dd, hh, mi, ss, ms, reason] = match;
  const parsedMs = new Date(
    Number(yyyy),
    Number(mm) - 1,
    Number(dd),
    Number(hh),
    Number(mi),
    Number(ss),
    Number(ms)
  ).getTime();
  return {
    reason: reason as BookBackupReason,
    createdAt: Number.isFinite(parsedMs) ? parsedMs : fallbackMs
  };
}

/**
 * Resolves a backup filename strictly inside `<bookDir>/backups`, rejecting
 * traversal attempts, unknown filenames, and symlinks.
 */
export function resolveSafeBackupPath(dbPath: string, fileName: string): string {
  const trimmed = fileName.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed !== basename(trimmed) ||
    !isValidBackupFileName(trimmed)
  ) {
    throw new Error('备份文件名非法，已拒绝访问。');
  }
  const backupsDir = getBookBackupsDir(dbPath);
  if (!existsSync(backupsDir)) {
    throw new Error('备份目录不存在。');
  }
  const dirStat = lstatSync(backupsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('备份目录路径不安全（不允许符号链接）。');
  }
  const resolved = resolve(join(backupsDir, trimmed));
  if (normalizeCompare(dirname(resolved)) !== normalizeCompare(backupsDir)) {
    throw new Error('备份文件路径越界，已拒绝访问。');
  }
  if (!existsSync(resolved)) {
    throw new Error(`找不到指定备份文件：${trimmed}`);
  }
  const entryStat = lstatSync(resolved);
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw new Error('目标备份不是合法的普通文件（不允许符号链接）。');
  }
  const realDir = realpathSync(backupsDir);
  const realFile = realpathSync(resolved);
  if (normalizeCompare(dirname(realFile)) !== normalizeCompare(realDir)) {
    throw new Error('备份文件真实路径越界，已拒绝访问。');
  }
  return realFile;
}

export function listSqliteBackups(dbPath: string): BookBackupRecord[] {
  const backupsDir = getBookBackupsDir(dbPath);
  if (!existsSync(backupsDir)) {
    return [];
  }
  let entries: string[];
  try {
    entries = readdirSync(backupsDir);
  } catch {
    return [];
  }

  const out: BookBackupRecord[] = [];
  for (const name of entries) {
    if (!isValidBackupFileName(name)) {
      continue;
    }
    const fullPath = join(backupsDir, name);
    try {
      const lstat = lstatSync(fullPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        continue;
      }
      const parsed = parseBackupFileMeta(name, lstat.mtimeMs);
      if (!parsed) {
        continue;
      }
      out.push({
        fileName: name,
        filePath: resolve(fullPath),
        reason: parsed.reason,
        sizeBytes: lstat.size,
        createdAt: parsed.createdAt
      });
    } catch {
      // skip inaccessible entries
    }
  }

  // Sort newest-first; tie-break lexicographically on filename for deterministic pruning.
  out.sort((a, b) => {
    if (b.createdAt !== a.createdAt) {
      return b.createdAt - a.createdAt;
    }
    return b.fileName.localeCompare(a.fileName);
  });
  return out;
}

export function pruneSqliteBackups(
  dbPath: string,
  maxKeep: number = DEFAULT_MAX_BOOK_BACKUPS
): string[] {
  const keepCount = Math.max(1, Math.floor(maxKeep));
  const backups = listSqliteBackups(dbPath);
  const removed: string[] = [];
  for (const old of backups.slice(keepCount)) {
    try {
      unlinkSync(old.filePath);
      removed.push(old.fileName);
    } catch {
      // best effort cleanup
    }
  }
  return removed;
}

/**
 * Performs a consistent SQLite online backup to `<bookDir>/backups/` using a temp file
 * followed by atomic rename, then prunes older matching backups beyond `maxKeep`.
 */
export async function createSqliteBackup(
  db: SqliteDatabase,
  dbPath: string,
  reason: BookBackupReason,
  options: { maxKeep?: number; nowMs?: number } = {}
): Promise<BookBackupRecord> {
  if (!db.open) {
    throw new Error('数据库当前未打开，无法创建在线备份。');
  }
  const backupsDir = getBookBackupsDir(dbPath);
  mkdirSync(backupsDir, { recursive: true });
  const dirStat = lstatSync(backupsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error('备份目录路径不安全（不允许符号链接）。');
  }

  const nowMs = options.nowMs ?? Date.now();
  const rand = randomBytes(3).toString('hex');
  const fileName = `novel-${formatBackupTimestamp(nowMs)}-${reason}-${rand}.sqlite`;
  const finalPath = resolve(join(backupsDir, fileName));
  const tmpPath = `${finalPath}.tmp`;

  try {
    await db.backup(tmpPath);
    renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }

  const sizeBytes = statSync(finalPath).size;
  pruneSqliteBackups(dbPath, options.maxKeep ?? DEFAULT_MAX_BOOK_BACKUPS);
  cleanupStaleBackupTempFiles(backupsDir, nowMs);

  return {
    fileName,
    filePath: finalPath,
    reason,
    sizeBytes,
    createdAt: nowMs
  };
}

/**
 * Best-effort cleanup of orphaned backup temp files left by an aborted/timed-out quit backup.
 * Only touches files strictly matching the app's backup `.sqlite.tmp` pattern and older than 10 minutes.
 */
export function cleanupStaleBackupTempFiles(
  backupsDir: string,
  nowMs: number = Date.now(),
  maxAgeMs: number = STALE_BACKUP_TMP_MAX_AGE_MS
): string[] {
  if (!existsSync(backupsDir)) {
    return [];
  }
  let entries: string[];
  try {
    entries = readdirSync(backupsDir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of entries) {
    if (!BACKUP_TMP_FILE_NAME_RE.test(name)) {
      continue;
    }
    const fullPath = join(backupsDir, name);
    try {
      const lstat = lstatSync(fullPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        continue;
      }
      if (nowMs - lstat.mtimeMs >= maxAgeMs) {
        unlinkSync(fullPath);
        removed.push(name);
      }
    } catch {
      // best effort cleanup
    }
  }
  return removed;
}

/**
 * Validates a backup SQLite file read-only (integrity check, core schema, exact bookId match).
 * Never creates WAL/SHM sidecars or modifies the candidate backup file.
 */
export function validateNovelBackupFile(
  filePath: string,
  expectedBookId?: string | null
): { bookId: string; title: string } {
  let probe: SqliteDatabase | null = null;
  try {
    probe = openSqliteDatabase(filePath, { readonly: true, fileMustExist: true });

    const integrityRows = probe
      .pragma('integrity_check') as Array<Record<string, unknown>>;
    const firstVal =
      integrityRows.length === 1
        ? Object.values(integrityRows[0] ?? {})[0]
        : undefined;
    if (integrityRows.length !== 1 || firstVal !== 'ok') {
      throw new Error('备份文件完整性校验未通过（SQLite 数据库可能已损坏）。');
    }

    const tables = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));
    for (const required of REQUIRED_TABLES) {
      if (!tableSet.has(required)) {
        throw new Error(`备份文件缺少必需数据表「${required}」，不是有效的书库备份。`);
      }
    }

    const cols = probe
      .prepare('PRAGMA table_info(books)')
      .all() as Array<{ name: string }>;
    const colSet = new Set(cols.map((c) => c.name));
    for (const col of REQUIRED_BOOK_COLUMNS) {
      if (!colSet.has(col)) {
        throw new Error(`备份文件缺少必需书籍字段「${col}」。`);
      }
    }

    const rows = probe
      .prepare('SELECT id, title FROM books LIMIT 2')
      .all() as Array<{ id: string; title: string }>;
    if (rows.length !== 1 || !rows[0]?.id) {
      throw new Error('备份文件中的书籍记录数量异常，已拒绝恢复。');
    }
    if (expectedBookId && rows[0].id !== expectedBookId) {
      throw new Error('备份文件所属书籍与当前打开书籍不一致，已拒绝覆盖恢复。');
    }

    return { bookId: rows[0].id, title: rows[0].title };
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('备份文件') || err.message.includes('已拒绝'))
    ) {
      throw err;
    }
    throw new Error(
      `无法校验备份文件（可能已损坏或不是有效的 SQLite 文件）：${
        err instanceof Error ? err.message : String(err)
      }`
    );
  } finally {
    if (probe?.open) {
      probe.close();
    }
  }
}
