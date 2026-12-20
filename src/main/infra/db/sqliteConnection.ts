import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface OpenSqliteOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeoutMs?: number;
}

/**
 * Opens a better-sqlite3 database with WAL mode, foreign key enforcement, and busy timeout.
 */
export function openSqliteDatabase(
  dbPath: string,
  options: OpenSqliteOptions = {}
): SqliteDatabase {
  const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
  if (!isMemory && !options.readonly && !options.fileMustExist) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath, {
    readonly: options.readonly ?? false,
    fileMustExist: options.fileMustExist ?? false,
    timeout: options.timeoutMs ?? 5000
  });

  if (!options.readonly) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }
  db.pragma('foreign_keys = ON');
  db.pragma(`busy_timeout = ${options.timeoutMs ?? 5000}`);

  return db;
}

/**
 * Runs work inside an atomic SQLite transaction (supports nested calls via savepoints).
 */
export function runInTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  const tx = db.transaction(fn);
  return tx();
}
