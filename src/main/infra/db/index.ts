export {
  openSqliteDatabase,
  runInTransaction,
  type OpenSqliteOptions,
  type SqliteDatabase
} from './sqliteConnection';
export {
  getSchemaVersion,
  runSqliteMigrations,
  type AppliedMigrationRecord,
  type SqliteMigration
} from './migrationRunner';
export { GLOBAL_MIGRATIONS } from './migrations/globalMigrations';
export { BOOK_MIGRATIONS } from './migrations/bookMigrations';
export { GlobalRepository } from './repositories/globalRepository';
export {
  BookRepository,
  countNonWhitespaceChars
} from './repositories/bookRepository';
export {
  BACKUP_FILE_NAME_RE,
  DEFAULT_MAX_BOOK_BACKUPS,
  cleanupStaleBackupTempFiles,
  createSqliteBackup,
  getBookBackupsDir,
  isValidBackupFileName,
  listSqliteBackups,
  pruneSqliteBackups,
  resolveSafeBackupPath,
  validateNovelBackupFile
} from './backupManager';
