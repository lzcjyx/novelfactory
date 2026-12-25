import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import {
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import type { SecretVaultPort } from '@main/domain/ports';
import {
  getParentDir,
  joinDisplayPath,
  previewBookSlug
} from '../../src/renderer/src/lib/pathUtils';

const memoryVault: SecretVaultPort = {
  isEncryptionAvailable: () => true,
  encrypt: (plain) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
  decrypt: (cipher) => Buffer.from(cipher.slice(4), 'base64').toString('utf8')
};

describe('Local Storage Paths, Custom Save Dir, Open Existing & Reveal Allowlist', () => {
  const dirs: string[] = [];
  const dbs: SqliteDatabase[] = [];
  const managers: BookWorkspaceManager[] = [];

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()?.closeAll();
    }
    while (dbs.length > 0) {
      const db = dbs.pop();
      if (db?.open) db.close();
    }
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupWorkspace() {
    const tempDir = mkdtempSync(join(tmpdir(), 'nf-storage-'));
    dirs.push(tempDir);
    const defaultBooksRoot = join(tempDir, 'books');
    const globalDbPath = join(tempDir, 'global.sqlite');
    const globalDb = openSqliteDatabase(globalDbPath);
    dbs.push(globalDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);

    const globalRepo = new GlobalRepository(globalDb, memoryVault);
    const modelRouter = ModelRouter.fromGlobalRepository(globalRepo, { adapters: [] });
    const manager = new BookWorkspaceManager({
      booksRootDir: defaultBooksRoot,
      userDataDir: tempDir,
      globalDbPath,
      globalRepo,
      modelRouter
    });
    managers.push(manager);

    return { tempDir, defaultBooksRoot, globalDbPath, globalRepo, manager };
  }

  it('persists default books root dir and rejects empty, relative, or regular file paths', () => {
    const { tempDir, defaultBooksRoot, globalDbPath, manager } = setupWorkspace();

    const initial = manager.getStorageInfo();
    expect(initial.defaultBooksRootDir).toBe(resolve(defaultBooksRoot));
    expect(initial.userDataDir).toBe(resolve(tempDir));
    expect(initial.globalDbPath).toBe(resolve(globalDbPath));

    const customRoot = join(tempDir, 'my-novels');
    const updated = manager.setDefaultBooksRootDir(customRoot);
    expect(updated.defaultBooksRootDir).toBe(resolve(customRoot));
    expect(existsSync(customRoot)).toBe(true);
    expect(manager.getDefaultBooksRootDir()).toBe(resolve(customRoot));

    expect(() => manager.setDefaultBooksRootDir('   ')).toThrow(/不能为空/);
    expect(() => manager.setDefaultBooksRootDir('relative/path')).toThrow(/绝对路径/);
    expect(() => manager.setDefaultBooksRootDir(`${customRoot}\0evil`)).toThrow(/非法字符/);

    const blockingFile = join(tempDir, 'not-a-dir.txt');
    writeFileSync(blockingFile, 'hello', 'utf8');
    expect(() => manager.setDefaultBooksRootDir(blockingFile)).toThrow(/不是有效文件夹/);
  });

  it('creates books inside custom parentDir and updates books_index & reveal allowlist', () => {
    const { tempDir, defaultBooksRoot, globalDbPath, manager } = setupWorkspace();
    const customParent = join(tempDir, 'shelf-d');

    const created = manager.createBook({
      title: '山海余烬',
      parentDir: customParent,
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 120000,
      targetChapterWords: 5500
    });

    const entry = manager.listBooks().find((b) => b.id === created.book.id);
    expect(entry).toBeDefined();
    expect(dirname(dirname(entry!.dbPath))).toBe(resolve(customParent));
    expect(existsSync(entry!.dbPath)).toBe(true);

    // Allowlisted paths
    expect(manager.isAllowedRevealPath(entry!.dbPath)).toBe(true);
    expect(manager.isAllowedRevealPath(dirname(entry!.dbPath))).toBe(true);
    expect(manager.isAllowedRevealPath(defaultBooksRoot)).toBe(true);
    expect(manager.isAllowedRevealPath(globalDbPath)).toBe(true);

    // Arbitrary system / unindexed paths rejected
    expect(manager.isAllowedRevealPath(join(tempDir, 'unregistered.txt'))).toBe(false);
    expect(manager.isAllowedRevealPath('C:\\Windows\\System32')).toBe(false);
    expect(manager.isAllowedRevealPath('relative/dir')).toBe(false);
  });

  it('imports existing novel.sqlite or folder and rejects global.sqlite / foreign DB / missing path without mutating', () => {
    const { tempDir, globalDbPath, manager } = setupWorkspace();
    const externalDir = join(tempDir, 'external-books');

    // Create a book, then remove it from index and close context to simulate importing from disk
    const created = manager.createBook({
      title: '旧档长歌',
      parentDir: externalDir,
      genrePreset: 'cn_urban',
      povMode: 'third_limited',
      targetTotalWords: 80000,
      targetChapterWords: 5000
    });
    const entry = manager.listBooks().find((b) => b.id === created.book.id)!;
    const savedDbPath = entry.dbPath;
    const savedFolder = dirname(savedDbPath);
    manager.closeAll();

    // Open by folder path
    const reopenedFromDir = manager.openExistingBook(savedFolder);
    expect(reopenedFromDir.book.id).toBe(created.book.id);
    expect(reopenedFromDir.book.title).toBe('旧档长歌');

    // Open by exact novel.sqlite file path
    const reopenedFromFile = manager.openExistingBook(savedDbPath);
    expect(reopenedFromFile.book.id).toBe(created.book.id);

    // Reject global.sqlite without modifying it
    expect(() => manager.openExistingBook(globalDbPath)).toThrow(/缺少 books 表/);

    // Reject missing path
    expect(() => manager.openExistingBook(join(tempDir, 'does-not-exist'))).toThrow(/不存在/);

    // Reject non-SQLite corrupt file without mutating contents
    const bogusFile = join(tempDir, 'corrupt.sqlite');
    writeFileSync(bogusFile, 'not a sqlite database', 'utf8');
    expect(() => manager.openExistingBook(bogusFile)).toThrow(/无法读取|并非 SQLite/);
    expect(readFileSync(bogusFile, 'utf8')).toBe('not a sqlite database');

    // Reject foreign SQLite database missing required books columns
    const foreignDbPath = join(tempDir, 'foreign.sqlite');
    const foreignDb = openSqliteDatabase(foreignDbPath);
    foreignDb.exec('CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT);');
    foreignDb.close();
    expect(() => manager.openExistingBook(foreignDbPath)).toThrow(/缺少 books 表/);

    const emptyBooksDbPath = join(tempDir, 'wrong-books.sqlite');
    const wrongColsDb = openSqliteDatabase(emptyBooksDbPath);
    wrongColsDb.exec('CREATE TABLE books (id TEXT PRIMARY KEY);');
    wrongColsDb.close();
    expect(() => manager.openExistingBook(emptyBooksDbPath)).toThrow(/缺少必需的书籍字段/);
  });

  it('handles pathUtils helpers across Windows and POSIX formats', () => {
    expect(getParentDir('D:\\novels\\book-1\\novel.sqlite')).toBe('D:\\novels\\book-1');
    expect(getParentDir('C:\\novel.sqlite')).toBe('C:\\');
    expect(getParentDir('/home/user/books/novel.sqlite')).toBe('/home/user/books');
    expect(joinDisplayPath('D:\\novels\\', 'my-book')).toBe('D:\\novels\\my-book');
    expect(joinDisplayPath('/tmp/novels/', 'my-book')).toBe('/tmp/novels/my-book');
    expect(previewBookSlug('烬火问天录')).toBe('烬火问天录-xxxxxxxx');
    expect(previewBookSlug('   ')).toBe('book-xxxxxxxx');
  });
});
