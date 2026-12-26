import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  BOOK_MIGRATIONS,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  cleanupStaleBackupTempFiles,
  createSqliteBackup,
  getBookBackupsDir,
  openSqliteDatabase,
  resolveSafeBackupPath,
  runSqliteMigrations,
  validateNovelBackupFile,
  type SqliteDatabase
} from '@main/infra/db';
import type { SecretVaultPort } from '@main/domain/ports';

class MemoryVault implements SecretVaultPort {
  isEncryptionAvailable(): boolean {
    return true;
  }
  encrypt(plaintext: string): string {
    return `enc:${plaintext}`;
  }
  decrypt(ciphertext: string): string {
    return ciphertext.startsWith('enc:') ? ciphertext.slice(4) : ciphertext;
  }
}

describe('SQLite Rolling Backups, Safe Restore & Atomic Cross-Chapter Replace', () => {
  const tempDirs: string[] = [];
  const openedGlobalDbs: SqliteDatabase[] = [];
  const managers: BookWorkspaceManager[] = [];

  function createFixture() {
    const root = mkdtempSync(join(tmpdir(), 'nf-p2-backup-'));
    tempDirs.push(root);
    let clockNow = 1_760_000_000_000;
    const clock = {
      nowMs: () => {
        clockNow += 1000;
        return clockNow;
      }
    };

    const globalDbPath = join(root, 'global.sqlite');
    const globalDb = openSqliteDatabase(globalDbPath);
    openedGlobalDbs.push(globalDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);

    const globalRepo = new GlobalRepository(globalDb, new MemoryVault(), clock);
    const modelRouter = ModelRouter.fromGlobalRepository(globalRepo, { clock });
    const manager = new BookWorkspaceManager({
      booksRootDir: join(root, 'books'),
      userDataDir: root,
      globalDbPath,
      globalRepo,
      modelRouter,
      clock
    });
    managers.push(manager);

    const created = manager.createBook({
      title: '青铜秤备份测试',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100000,
      targetChapterWords: 3000
    });
    const bookId = created.book.id;
    const vol = manager.createVolume({ bookId, title: '卷一', arcGoal: '测试备份' });
    const ch1 = manager.createChapter({
      bookId,
      volumeId: vol.id,
      chapterIndex: 1,
      title: '青云宗试炼',
      outlineBrief: '林渊初入青云宗，修为停在炼气期。'
    });
    const ch2 = manager.createChapter({
      bookId,
      volumeId: vol.id,
      chapterIndex: 2,
      title: '北境来客',
      outlineBrief: '太玄长老造访。'
    });

    const ctx = manager.ensureOpened(bookId);
    const v1 = ctx.repo.createChapterVersion({
      id: 'v1-init',
      chapterId: ch1.id,
      source: 'human_edit',
      contentMd: '林渊站在青云宗山门前，感受着炼气期的微弱灵力。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'human',
      tokenUsageJson: '{}'
    });
    ctx.repo.setActiveChapterVersion(ch1.id, v1.id);

    const v2 = ctx.repo.createChapterVersion({
      id: 'v2-init',
      chapterId: ch2.id,
      source: 'human_edit',
      contentMd: '青云宗外门弟子争抢灵石，林渊只守在石碑下。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'human',
      tokenUsageJson: '{}'
    });
    ctx.repo.setActiveChapterVersion(ch2.id, v2.id);
    manager.syncBookIndex(bookId);

    return { root, manager, bookId, vol, ch1, ch2, dbPath: ctx.dbPath, globalRepo };
  }

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.closeAll();
    }
    while (openedGlobalDbs.length > 0) {
      const db = openedGlobalDbs.pop();
      if (db?.open) db.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('creates online backups in <bookDir>/backups, prunes to 5, ignores unrelated files, and whitelists reveal path', async () => {
    const { manager, bookId, dbPath } = createFixture();
    const backupsDir = getBookBackupsDir(dbPath);
    expect(manager.isAllowedRevealPath(backupsDir)).toBe(true);
    expect(manager.isAllowedRevealPath(join(backupsDir, '..', '..', 'other'))).toBe(false);

    // Seed an unrelated file that must NEVER be pruned
    const first = await manager.createBookBackup(bookId, 'manual');
    const unrelatedPath = join(backupsDir, 'keep-me.txt');
    writeFileSync(unrelatedPath, 'user note', 'utf8');

    const createdFiles = [first.backup.fileName];
    for (let i = 0; i < 6; i += 1) {
      const res = await manager.createBookBackup(bookId, i % 2 === 0 ? 'pre_batch' : 'quit');
      createdFiles.push(res.backup.fileName);
    }

    const listed = manager.listBookBackups(bookId);
    expect(listed.maxKeep).toBe(5);
    expect(listed.backups).toHaveLength(5);
    // Oldest 2 backups were pruned; newest 5 remain
    expect(listed.backups.map((b) => b.fileName)).toEqual(createdFiles.slice(-5).reverse());
    expect(existsSync(unrelatedPath)).toBe(true);
    expect(readdirSync(backupsDir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  });

  it('safely restores even the oldest (#5) backup slot without losing it to pre_restore pruning', async () => {
    const { manager, bookId, ch1, dbPath } = createFixture();

    // Backup #1 captures original title "青铜秤备份测试" and original prose
    const snap1 = await manager.createBookBackup(bookId, 'manual');

    // Mutate book & prose, then create 4 more backups (#2..#5) so #1 is the oldest slot
    const ctx = manager.ensureOpened(bookId);
    ctx.repo.updateBook(bookId, { title: '已改名的新书' });
    const editedVer = ctx.repo.createChapterVersion({
      id: 'v1-later',
      chapterId: ch1.id,
      source: 'human_edit',
      contentMd: '后来改写过的完全不同的正文内容。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'human',
      tokenUsageJson: '{}'
    });
    ctx.repo.setActiveChapterVersion(ch1.id, editedVer.id);
    manager.syncBookIndex(bookId);

    for (let i = 0; i < 4; i += 1) {
      await manager.createBookBackup(bookId, 'quit');
    }
    expect(manager.listBookBackups(bookId).backups).toHaveLength(5);
    expect(manager.listBookBackups(bookId).backups.at(-1)?.fileName).toBe(snap1.backup.fileName);

    // Restore the oldest slot (#5)
    const restored = await manager.restoreBookBackup({
      bookId,
      fileName: snap1.backup.fileName
    });
    expect(restored.restoredFrom).toBe(snap1.backup.fileName);
    expect(restored.safetyBackup?.reason).toBe('pre_restore');
    expect(restored.workspace.book.title).toBe('青铜秤备份测试');
    expect(restored.backups).toHaveLength(5);
    expect(restored.backups[0]?.reason).toBe('pre_restore');

    const restoredCtx = manager.ensureOpened(bookId);
    const activeVer = restoredCtx.repo.getChapterVersion(
      restoredCtx.repo.getChapter(ch1.id)!.activeVersionId!
    );
    expect(activeVer?.contentMd).toContain('林渊站在青云宗山门前');

    // Global index word count & title synchronized
    const idx = manager.listBooks().find((b) => b.id === bookId);
    expect(idx?.title).toBe('青铜秤备份测试');

    // No stray restore temp or swap files left behind
    const bookDirFiles = readdirSync(dirname(dbPath));
    expect(bookDirFiles.some((f) => f.includes('restore-stage') || f.includes('bak-swap'))).toBe(false);
  });

  it('rejects path traversal, corrupt sqlite files, and backups belonging to a different book', async () => {
    const { manager, bookId, dbPath } = createFixture();
    const other = manager.createBook({
      title: '另一本书',
      genrePreset: 'scifi',
      povMode: 'third_limited',
      targetTotalWords: 100000,
      targetChapterWords: 3000
    });
    const otherCtx = manager.ensureOpened(other.book.id);

    const backupsDir = getBookBackupsDir(dbPath);
    // Create a valid backup of book A first so backupsDir exists
    await manager.createBookBackup(bookId, 'manual');

    // Path traversal rejected
    expect(() => resolveSafeBackupPath(dbPath, '..\\global.sqlite')).toThrow(/非法/);
    expect(() => resolveSafeBackupPath(dbPath, '../../evil.sqlite')).toThrow(/非法/);
    await expect(
      manager.restoreBookBackup({ bookId, fileName: '../novel.sqlite' })
    ).rejects.toThrow(/非法/);

    // Corrupt SQLite file with valid backup filename rejected
    const corruptName = 'novel-20261226-010203-004-manual-deadbe.sqlite';
    const corruptPath = join(backupsDir, corruptName);
    writeFileSync(corruptPath, 'NOT A SQLITE DATABASE', 'utf8');
    await expect(
      manager.restoreBookBackup({ bookId, fileName: corruptName })
    ).rejects.toThrow(/损坏|校验/);

    // Valid SQLite backup belonging to a different book rejected
    const wrongBookBackup = await createSqliteBackup(otherCtx.db, otherCtx.dbPath, 'manual');
    expect(() => validateNovelBackupFile(wrongBookBackup.filePath, bookId)).toThrow(/不一致/);

    // Valid non-novel SQLite DB (missing tables) rejected
    const emptyDbPath = join(backupsDir, 'novel-20261226-010204-005-manual-cafe01.sqlite');
    const foreignDb = openSqliteDatabase(emptyDbPath);
    foreignDb.exec('CREATE TABLE foo (id TEXT)');
    foreignDb.close();
    expect(() => validateNovelBackupFile(emptyDbPath, bookId)).toThrow(/缺少必需数据表/);

    // Also verify a fresh book migrated with BOOK_MIGRATIONS has valid backup structure
    const validDbPath = join(backupsDir, 'novel-20261226-010205-006-manual-cafe02.sqlite');
    const validDb = openSqliteDatabase(validDbPath);
    runSqliteMigrations(validDb, BOOK_MIGRATIONS);
    validDb.close();
    expect(() => validateNovelBackupFile(validDbPath, bookId)).toThrow(/书籍记录数量异常/);
  });

  it('performs atomic cross-chapter replace creating new human_edit versions and keeping old versions intact for Diff/rollback', () => {
    const { manager, bookId, ch1, ch2 } = createFixture();

    const preview = manager.searchAcrossChapters({
      bookId,
      query: '青云宗',
      includeTitles: true,
      includeOutlines: true
    });
    expect(preview.totalChaptersMatched).toBe(2);
    expect(preview.totalMatches).toBe(4); // ch1: title+outline+prose, ch2: prose

    const res = manager.replaceAcrossChapters({
      bookId,
      query: '青云宗',
      replaceWith: '太玄宗',
      includeTitles: true,
      includeOutlines: true,
      chapterIds: [ch1.id, ch2.id],
      expectedVersionIds: {
        [ch1.id]: 'v1-init',
        [ch2.id]: 'v2-init'
      }
    });
    expect(res.chaptersUpdated).toBe(2);
    expect(res.proseChaptersUpdated).toBe(2);
    expect(res.metadataChaptersUpdated).toBe(1);
    expect(res.totalReplacements).toBe(4);
    expect(res.skippedChapters).toHaveLength(0);

    const ctx = manager.ensureOpened(bookId);
    const updatedCh1 = ctx.repo.getChapter(ch1.id)!;
    expect(updatedCh1.title).toBe('太玄宗试炼');
    expect(updatedCh1.outlineBrief).toContain('林渊初入太玄宗');
    expect(updatedCh1.activeVersionId).not.toBe('v1-init');

    const ch1Versions = ctx.repo.listChapterVersions(ch1.id);
    expect(ch1Versions).toHaveLength(2);
    const latestVer = ctx.repo.getChapterVersion(updatedCh1.activeVersionId!)!;
    expect(latestVer.source).toBe('human_edit');
    expect(latestVer.modelUsed).toBe('batch_replace');
    expect(latestVer.contentMd).toContain('太玄宗山门前');

    // Old version still exists for Diff / rollback
    const oldVer = ctx.repo.getChapterVersion('v1-init')!;
    expect(oldVer.contentMd).toContain('青云宗山门前');

    // FTS5 prose chunk updated atomically (no stale "青云宗" prose chunk)
    const oldHits = ctx.repo.searchMemoryChunksFts('青云宗', 10);
    const newHits = ctx.repo.searchMemoryChunksFts('太玄宗', 10);
    expect(oldHits).toHaveLength(0);
    expect(newHits.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects destructive backup restore and cross-chapter replace while pipeline is locked', async () => {
    const { manager, bookId, ch1 } = createFixture();
    const snap = await manager.createBookBackup(bookId, 'manual');
    const ctx = manager.ensureOpened(bookId);
    // Simulate active pipeline lock without network calls
    const origIsLocked = ctx.pipelineRunner.isBookLocked.bind(ctx.pipelineRunner);
    ctx.pipelineRunner.isBookLocked = () => true;
    try {
      await expect(
        manager.restoreBookBackup({ bookId, fileName: snap.backup.fileName })
      ).rejects.toThrow(/运行中/);

      expect(() =>
        manager.replaceAcrossChapters({
          bookId,
          query: '青云宗',
          replaceWith: '太玄宗',
          chapterIds: [ch1.id]
        })
      ).toThrow(/运行中/);
    } finally {
      ctx.pipelineRunner.isBookLocked = origIsLocked;
    }
  });

  it('creates a pre_batch online backup before starting a ready batch run, and skips backup if gate rejects', async () => {
    const { manager, bookId, vol } = createFixture();
    const ctx = manager.ensureOpened(bookId);

    // Gate not approved yet -> rejects without creating any backup
    await expect(
      manager.startPipelineWithBackup({
        bookId,
        volumeId: vol.id,
        startChapterIndex: 1,
        endChapterIndex: 2
      })
    ).rejects.toThrow();
    expect(manager.listBookBackups(bookId).backups).toHaveLength(0);

    // Stub readiness & runner execution order
    const origGate = ctx.gateService.assertVolumeReadyForBatch.bind(ctx.gateService);
    const origStart = ctx.pipelineRunner.startVolumeRun.bind(ctx.pipelineRunner);
    let backupsCountWhenRunnerEntered = -1;
    ctx.gateService.assertVolumeReadyForBatch = () => ({
      book: ctx.repo.getBook(bookId)!,
      volume: ctx.repo.getVolume(vol.id)!,
      chapters: ctx.repo.listChaptersByVolume(vol.id)
    });
    ctx.pipelineRunner.startVolumeRun = async () => {
      backupsCountWhenRunnerEntered = manager.listBookBackups(bookId).backups.length;
      return {
        id: 'fake-run',
        volumeId: vol.id,
        startChapterIndex: 1,
        endChapterIndex: 2,
        currentChapterIndex: 2,
        currentStage: 'extract',
        status: 'completed',
        pauseReason: null,
        retryCount: 0,
        spentUsd: 0,
        createdAt: 1,
        updatedAt: 1
      };
    };
    try {
      const run = await manager.startPipelineWithBackup({
        bookId,
        volumeId: vol.id,
        startChapterIndex: 1,
        endChapterIndex: 2
      });
      expect(run.status).toBe('completed');
      expect(backupsCountWhenRunnerEntered).toBe(1);
      expect(manager.listBookBackups(bookId).backups[0]?.reason).toBe('pre_batch');
    } finally {
      ctx.gateService.assertVolumeReadyForBatch = origGate;
      ctx.pipelineRunner.startVolumeRun = origStart;
    }
  });

  it('captures uncheckpointed WAL frames on online backup, discards newer WAL on restore, and cleans only stale backup .tmp files', async () => {
    const { manager, bookId, ch1, dbPath } = createFixture();
    const ctx = manager.ensureOpened(bookId);
    // Keep all committed frames inside the WAL file (do not auto-checkpoint)
    ctx.db.pragma('wal_autocheckpoint = 0');

    const vWal = ctx.repo.createChapterVersion({
      id: 'v-wal-1',
      chapterId: ch1.id,
      source: 'human_edit',
      contentMd: 'WAL帧中的关键正文段落——青铜古秤苏醒。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'human',
      tokenUsageJson: '{}'
    });
    ctx.repo.setActiveChapterVersion(ch1.id, vWal.id);
    expect(existsSync(`${dbPath}-wal`)).toBe(true);

    const walBackup = await manager.createBookBackup(bookId, 'manual');

    // Write newer frames into WAL after the backup
    const vLater = ctx.repo.createChapterVersion({
      id: 'v-wal-2',
      chapterId: ch1.id,
      source: 'human_edit',
      contentMd: '备份之后的错误覆写内容，恢复后不得出现。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'human',
      tokenUsageJson: '{}'
    });
    ctx.repo.setActiveChapterVersion(ch1.id, vLater.id);

    const restored = await manager.restoreBookBackup({
      bookId,
      fileName: walBackup.backup.fileName
    });
    expect(restored.restoredFrom).toBe(walBackup.backup.fileName);
    const restoredCtx = manager.ensureOpened(bookId);
    const activeAfterRestore = restoredCtx.repo.getChapterVersion(
      restoredCtx.repo.getChapter(ch1.id)!.activeVersionId!
    );
    expect(activeAfterRestore?.contentMd).toContain('青铜古秤苏醒');
    expect(activeAfterRestore?.contentMd).not.toContain('错误覆写内容');

    // Stale backup temp file cleanup
    const backupsDir = getBookBackupsDir(dbPath);
    const staleTmp = join(backupsDir, 'novel-20260101-000000-000-quit-aaaaaa.sqlite.tmp');
    const freshTmp = join(backupsDir, 'novel-20261226-000000-000-quit-bbbbbb.sqlite.tmp');
    const userTmp = join(backupsDir, 'my-notes.tmp');
    writeFileSync(staleTmp, 'stale', 'utf8');
    writeFileSync(freshTmp, 'fresh', 'utf8');
    writeFileSync(userTmp, 'keep', 'utf8');
    const nowSec = Date.now() / 1000;
    utimesSync(staleTmp, nowSec - 3600, nowSec - 3600);

    const removed = cleanupStaleBackupTempFiles(backupsDir, Date.now());
    expect(removed).toEqual(['novel-20260101-000000-000-quit-aaaaaa.sqlite.tmp']);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(userTmp)).toBe(true);
  });

  it('preserves character and lore extraTerms when rebuilding FTS5 chunks during cross-chapter replace and blocks replace during pre_batch startup', async () => {
    const { manager, bookId, vol, ch1 } = createFixture();
    const ctx = manager.ensureOpened(bookId);
    ctx.repo.upsertCharacter({
      id: 'c-hero',
      name: '林渊',
      aliasesJson: JSON.stringify(['渊哥']),
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    ctx.repo.upsertLoreEntry({
      id: 'l-scale',
      category: 'item',
      title: '青铜山门',
      keysJson: JSON.stringify(['山门前']),
      secondaryKeysJson: '[]',
      content: '宗门入口石门',
      constant: false,
      selective: true,
      insertionOrder: 100,
      tokenEstimate: 5,
      unlockedChapterIndex: 0,
      enabled: true
    });

    const replaced = manager.replaceAcrossChapters({
      bookId,
      query: '青云宗',
      replaceWith: '太玄宗',
      chapterIds: [ch1.id],
      expectedVersionIds: { [ch1.id]: 'v1-init' }
    });
    expect(replaced.chaptersUpdated).toBe(1);
    const chunks = ctx.repo.listMemoryChunks({ sourceTypes: ['chapter_prose'] });
    const ch1Chunk = chunks.find((c) => c.sourceId === ch1.id)!;
    expect(ch1Chunk.segmentedTokens).toContain('太玄宗');
    expect(ch1Chunk.segmentedTokens).toContain('林渊');
    expect(ch1Chunk.segmentedTokens).toContain('山门前');

    // Simulate concurrent pre_batch startup lock and verify replaceAcrossChapters rejects it
    const origGate = ctx.gateService.assertVolumeReadyForBatch.bind(ctx.gateService);
    const origStart = ctx.pipelineRunner.startVolumeRun.bind(ctx.pipelineRunner);
    let releaseRun!: () => void;
    const runGate = new Promise<void>((r) => {
      releaseRun = r;
    });
    ctx.gateService.assertVolumeReadyForBatch = () => ({
      book: ctx.repo.getBook(bookId)!,
      volume: ctx.repo.getVolume(vol.id)!,
      chapters: ctx.repo.listChaptersByVolume(vol.id)
    });
    ctx.pipelineRunner.startVolumeRun = async () => {
      await runGate;
      return {
        id: 'fake-run-2',
        volumeId: vol.id,
        startChapterIndex: 1,
        endChapterIndex: 2,
        currentChapterIndex: 2,
        currentStage: 'extract',
        status: 'completed',
        pauseReason: null,
        retryCount: 0,
        spentUsd: 0,
        createdAt: 1,
        updatedAt: 1
      };
    };
    try {
      const startPromise = manager.startPipelineWithBackup({
        bookId,
        volumeId: vol.id,
        startChapterIndex: 1,
        endChapterIndex: 2
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(() =>
        manager.replaceAcrossChapters({
          bookId,
          query: '太玄宗',
          replaceWith: '星陨阁',
          chapterIds: [ch1.id]
        })
      ).toThrow(/运行中/);
      releaseRun();
      await startPromise;
    } finally {
      ctx.gateService.assertVolumeReadyForBatch = origGate;
      ctx.pipelineRunner.startVolumeRun = origStart;
    }
  });
});
