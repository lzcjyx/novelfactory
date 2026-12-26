import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BookWorkspaceManager
} from '@main/app/bookWorkspaceManager';
import {
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  listSqliteBackups,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  buildZipArchive,
  extractAndValidateAnfbookArchive,
  parseZipArchiveSafe
} from '@main/infra/formats';
import { ElectronSecretVault, type SafeStorageAsyncBackend } from '@main/infra/security/secretVault';
import {
  ImportBookFromTextInputSchema,
  MAX_BOOK_IMPORT_TOTAL_BYTES,
  PreviewBookImportInputSchema
} from '@shared/contracts/pipeline';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore on Windows cleanup race
    }
  }
});

describe('v0.3 P3: async safeStorage, 5 MB import guard, dirty-flag quit backup, and .anfbook archive', () => {
  it('uses Electron 45 async safeStorage exclusively, rotates when shouldReEncrypt=true, and evicts cache', async () => {
    let available = true;
    let rotateNext = true;
    const asyncBackend: SafeStorageAsyncBackend & {
      isEncryptionAvailable?: () => boolean;
      encryptString?: () => Buffer;
      decryptString?: () => string;
    } = {
      isAsyncEncryptionAvailable: async () => available,
      encryptStringAsync: async (plainText: string) =>
        Buffer.from(`ENC:${plainText}`, 'utf8'),
      decryptStringAsync: async (encrypted: Buffer) => {
        const text = encrypted.toString('utf8');
        if (!text.startsWith('ENC:')) {
          throw new Error('bad cipher');
        }
        const shouldReEncrypt = rotateNext;
        rotateNext = false;
        return { shouldReEncrypt, result: text.slice(4) };
      }
    };

    const vault = new ElectronSecretVault(asyncBackend);
    expect(await vault.initializeAsync()).toBe(true);
    expect(vault.isEncryptionAvailable()).toBe(true);

    // Save via GlobalRepository.saveProviderAsync
    const dir = makeTempDir('nf-v3p3-vault-');
    const globalDb = openSqliteDatabase(join(dir, 'global.sqlite'));
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
    const repo = new GlobalRepository(globalDb, vault);

    const saved = await repo.saveProviderAsync({
      id: 'ds-async',
      name: 'DeepSeek Async',
      providerType: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test-async-1234567890',
      timeoutMs: 60000,
      isEnabled: true
    });
    expect(saved.hasApiKey).toBe(true);
    expect(repo.getDecryptedProvider('ds-async')?.apiKey).toBe('sk-test-async-1234567890');

    // Simulate cold start on a brand-new vault instance: warmSecretVaultAsync rotates once
    const coldVault = new ElectronSecretVault(asyncBackend);
    expect(await coldVault.initializeAsync()).toBe(true);
    const coldRepo = new GlobalRepository(globalDb, coldVault);
    const warmed = await coldRepo.warmSecretVaultAsync();
    expect(warmed).toEqual({ warmed: 1, rotated: 1 });
    expect(coldRepo.getDecryptedProvider('ds-async')?.apiKey).toBe('sk-test-async-1234567890');

    // Deleting provider evicts cached plaintext
    coldRepo.deleteProvider('ds-async');
    expect(() => coldVault.decrypt('dpapi:v1:' + Buffer.from('ENC:sk-test-async-1234567890').toString('base64'))).toThrow();

    // Fail-closed when async encryption unavailable
    available = false;
    const closedVault = new ElectronSecretVault(asyncBackend);
    expect(await closedVault.initializeAsync()).toBe(false);
    await expect(closedVault.encryptAsync('sk-secret')).rejects.toThrow(/unavailable/i);

    globalDb.close();
  });

  it('rejects reverse import payloads exceeding 5 MB total UTF-8 bytes at Zod IPC schema layer', () => {
    // 2.6M Chinese chars = ~7.8 MB UTF-8 (well under 5,000,000 JS char count, over 5 MB bytes!)
    const bigChinese = '雾'.repeat(2_000_000); // 6,000,000 UTF-8 bytes
    expect(bigChinese.length).toBeLessThan(MAX_BOOK_IMPORT_TOTAL_BYTES);

    const previewRes = PreviewBookImportInputSchema.safeParse({
      rawText: bigChinese
    });
    expect(previewRes.success).toBe(false);
    if (!previewRes.success) {
      expect(previewRes.error.issues[0]?.message).toContain('5 MB');
    }

    const importRes = ImportBookFromTextInputSchema.safeParse({
      title: '超大导入测试',
      files: [
        { fileName: 'a.txt', content: '甲'.repeat(1_000_000) }, // 3 MB
        { fileName: 'b.txt', content: '乙'.repeat(1_000_000) }  // 3 MB
      ]
    });
    expect(importRes.success).toBe(false);
    if (!importRes.success) {
      expect(importRes.error.issues[0]?.message).toContain('5 MB');
    }

    // Small payload passes cleanly
    expect(
      PreviewBookImportInputSchema.safeParse({ rawText: '第一章 夜灯\n正文内容' }).success
    ).toBe(true);
  });

  it('skips quit backup when DB is clean, creates quit backup when dirty, and round-trips .anfbook archive safely', async () => {
    const dirA = makeTempDir('nf-v3p3-a-');
    const dirB = makeTempDir('nf-v3p3-b-');

    const vaultA = new ElectronSecretVault({
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    });
    const dbA = openSqliteDatabase(join(dirA, 'global.sqlite'));
    runSqliteMigrations(dbA, GLOBAL_MIGRATIONS);
    const repoA = new GlobalRepository(dbA, vaultA);
    const routerA = ModelRouter.fromGlobalRepository(repoA);

    const wmA = new BookWorkspaceManager({
      booksRootDir: join(dirA, 'books'),
      userDataDir: dirA,
      globalDbPath: join(dirA, 'global.sqlite'),
      appVersion: '0.3.0',
      globalRepo: repoA,
      modelRouter: routerA
    });

    const created = wmA.createBook({
      title: '北境孤灯录',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 200000,
      targetChapterWords: 5000
    });
    const bookId = created.book.id;

    // Freshly created & registered book is clean -> quit backup skipped
    expect(wmA.hasDirtyOpenedBooks()).toBe(false);
    await wmA.backupAllOpened('quit', { onlyDirty: true });
    expect(listSqliteBackups(wmA.listBooks()[0]!.dbPath)).toHaveLength(0);

    // Mutate workspace (add volume, chapter, character) -> dirty!
    const vol = wmA.createVolume({
      bookId,
      title: '第一卷 霜起',
      arcGoal: '查明矿口失踪案'
    });
    wmA.createChapter({
      bookId,
      volumeId: vol.id,
      title: '夜梆惊雪',
      outlineBrief: '沈砚在矿口发现旧徽记。'
    });
    wmA.upsertCharacter({
      bookId,
      name: '沈砚',
      aliasesJson: '["阿砚"]',
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: '沈砚',
          description: '年轻守夜人',
          personality: '沉稳',
          scenario: '',
          first_mes: '',
          mes_example: '',
          creator_notes: '',
          system_prompt: '',
          post_history_instructions: '',
          alternate_greetings: [],
          tags: [],
          creator: 'test',
          character_version: '1.0',
          extensions: {}
        }
      }),
      arcPlanJson: '{}',
      isActive: true
    });

    expect(wmA.hasDirtyOpenedBooks()).toBe(true);
    await wmA.backupAllOpened('quit', { onlyDirty: true });
    expect(wmA.hasDirtyOpenedBooks()).toBe(false);
    const backupsAfterQuit = listSqliteBackups(wmA.listBooks()[0]!.dbPath);
    expect(backupsAfterQuit).toHaveLength(1);
    expect(backupsAfterQuit[0]!.reason).toBe('quit');

    // Second clean quit backup creates no extra backup
    await wmA.backupAllOpened('quit', { onlyDirty: true });
    expect(listSqliteBackups(wmA.listBooks()[0]!.dbPath)).toHaveLength(1);

    // Export .anfbook archive
    const archivePath = join(dirA, 'north-lantern.anfbook');
    const exported = await wmA.exportBookArchive({
      bookId,
      outputPath: archivePath,
      includeBackups: true,
      includeCharacterCards: true
    });
    expect(existsSync(exported.filePath)).toBe(true);
    expect(exported.manifest.appVersion).toBe('0.3.0');
    expect(exported.manifest.includedBackups).toBe(true);
    expect(exported.manifest.includedCharacterCards).toBe(true);
    expect(exported.manifest.chapterCount).toBe(1);

    // Import into a completely separate "new machine" workspace B
    const vaultB = new ElectronSecretVault({
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(t, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    });
    const dbB = openSqliteDatabase(join(dirB, 'global.sqlite'));
    runSqliteMigrations(dbB, GLOBAL_MIGRATIONS);
    const repoB = new GlobalRepository(dbB, vaultB);
    const routerB = ModelRouter.fromGlobalRepository(repoB);
    const wmB = new BookWorkspaceManager({
      booksRootDir: join(dirB, 'books'),
      userDataDir: dirB,
      globalDbPath: join(dirB, 'global.sqlite'),
      appVersion: '0.3.0',
      globalRepo: repoB,
      modelRouter: routerB
    });

    const imported = wmB.importBookArchive({ archivePath });
    expect(imported.workspace.book.id).toBe(bookId);
    expect(imported.workspace.book.title).toBe('北境孤灯录');
    expect(imported.workspace.chapters).toHaveLength(1);
    expect(imported.workspace.characters[0]?.name).toBe('沈砚');
    expect(imported.restoredBackupsCount).toBe(1);
    expect(imported.restoredCharacterCardsCount).toBe(1);

    // Reject duplicate import into the same workspace when book ID already exists on disk
    expect(() => wmB.importBookArchive({ archivePath })).toThrow(/已存在同 ID 书籍/);

    // Tampered manifest/file SHA-256 rejected
    const rawZip = readFileSync(archivePath);
    const entries = parseZipArchiveSafe(rawZip);
    const tampered = buildZipArchive(
      entries.map((e) =>
        e.name === 'novel.sqlite'
          ? { name: e.name, data: Buffer.concat([e.data, Buffer.from('x')]) }
          : { name: e.name, data: e.data }
      )
    );
    const tamperedPath = join(dirB, 'tampered.anfbook');
    writeFileSync(tamperedPath, tampered);
    expect(() =>
      extractAndValidateAnfbookArchive({
        archivePath: tamperedPath,
        targetBookDir: join(dirB, 'bad-extract')
      })
    ).toThrow(/字节长度不匹配|SHA-256/);

    // Path traversal ZIP rejected by parseZipArchiveSafe
    const traversalZip = buildZipArchive([
      { name: '../evil.txt', data: Buffer.from('bad') }
    ]);
    expect(() => parseZipArchiveSafe(traversalZip)).toThrow(/非法/);

    wmA.closeAll();
    wmB.closeAll();
    dbA.close();
    dbB.close();
  });
});
