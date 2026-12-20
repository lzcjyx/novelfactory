import type { SqliteDatabase } from './sqliteConnection';

export interface SqliteMigration {
  version: number;
  name: string;
  up(db: SqliteDatabase): void;
}

export interface AppliedMigrationRecord {
  version: number;
  name: string;
  appliedAt: number;
}

/**
 * Applies versioned schema migrations atomically and enforces strict monotonic version order.
 */
export function runSqliteMigrations(
  db: SqliteDatabase,
  migrations: readonly SqliteMigration[],
  nowMs: () => number = () => Date.now()
): AppliedMigrationRecord[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);

  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i]!;
    if (current.version <= 0 || !Number.isInteger(current.version)) {
      throw new Error(`Invalid migration version: ${current.version}`);
    }
    if (i > 0 && sorted[i - 1]!.version === current.version) {
      throw new Error(`Duplicate migration version: ${current.version}`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const existingRows = db
    .prepare<[], { version: number; name: string; applied_at: number }>(
      'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC'
    )
    .all();

  const existingMap = new Map<number, { name: string; appliedAt: number }>();
  for (const row of existingRows) {
    existingMap.set(row.version, { name: row.name, appliedAt: row.applied_at });
  }

  const newlyApplied: AppliedMigrationRecord[] = [];
  const insertMigrationStmt = db.prepare<[number, string, number]>(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
  );

  for (const migration of sorted) {
    const already = existingMap.get(migration.version);
    if (already) {
      if (already.name !== migration.name) {
        throw new Error(
          `Migration v${migration.version} name mismatch: database has "${already.name}", code has "${migration.name}"`
        );
      }
      continue;
    }

    const applyOne = db.transaction(() => {
      migration.up(db);
      const ts = nowMs();
      insertMigrationStmt.run(migration.version, migration.name, ts);
      newlyApplied.push({
        version: migration.version,
        name: migration.name,
        appliedAt: ts
      });
    });

    applyOne();
  }

  // Re-assert foreign key enforcement after schema DDL statements.
  db.pragma('foreign_keys = ON');
  return newlyApplied;
}

export function getSchemaVersion(db: SqliteDatabase): number {
  const tableExists = db
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    )
    .get();
  if (!tableExists) {
    return 0;
  }
  const row = db
    .prepare<[], { max_version: number | null }>(
      'SELECT MAX(version) AS max_version FROM schema_migrations'
    )
    .get();
  return row?.max_version ?? 0;
}
