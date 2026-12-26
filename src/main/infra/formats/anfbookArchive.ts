import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import type { BookRepositoryPort } from '@main/domain/ports';
import {
  BACKUP_FILE_NAME_RE,
  getBookBackupsDir,
  listSqliteBackups,
  validateNovelBackupFile
} from '@main/infra/db/backupManager';
import type { SqliteDatabase } from '@main/infra/db/sqliteConnection';
import type { AnfbookManifest, AnfbookManifestFile } from '@shared/types/domain';
import { crc32, internalToCharaCardV2 } from './charaCardV2';
import { buildZipArchive } from './manuscriptExporter';

export const ANFBOOK_FORMAT_ID = 'ai-novel-factory-archive';
export const ANFBOOK_SCHEMA_VERSION = 1;
export const ANFBOOK_EXTENSION = '.anfbook';

const MAX_ARCHIVE_ENTRIES = 128;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_ENTRY_BYTES = 500 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const CHARACTER_ENTRY_RE = /^characters\/[A-Za-z0-9._-]{1,120}\.json$/;

const ManifestFileSchema = z.object({
  path: z.string().min(1).max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.number().int().nonnegative()
});

const AnfbookManifestSchema = z.object({
  format: z.literal(ANFBOOK_FORMAT_ID),
  schemaVersion: z.literal(ANFBOOK_SCHEMA_VERSION),
  appVersion: z.string().min(1).max(40),
  exportedAt: z.number().int().nonnegative(),
  bookId: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  genrePreset: z.string().min(1).max(60),
  chapterCount: z.number().int().nonnegative(),
  wordCount: z.number().int().nonnegative(),
  includedBackups: z.boolean(),
  includedCharacterCards: z.boolean(),
  files: z.array(ManifestFileSchema).min(1).max(MAX_ARCHIVE_ENTRIES)
});

export interface ParsedZipEntry {
  name: string;
  data: Buffer;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isSafeArchiveEntryPath(entryPath: string): boolean {
  if (!entryPath || entryPath.includes('\0') || entryPath.includes('\\')) {
    return false;
  }
  if (entryPath.startsWith('/') || entryPath.includes('..') || entryPath.includes(':')) {
    return false;
  }
  if (entryPath === 'manifest.json' || entryPath === 'novel.sqlite') {
    return true;
  }
  if (entryPath.startsWith('backups/')) {
    const fileName = entryPath.slice('backups/'.length);
    return BACKUP_FILE_NAME_RE.test(fileName);
  }
  return CHARACTER_ENTRY_RE.test(entryPath);
}

function sanitizeCharacterFileStem(name: string, id: string): string {
  const ascii = name
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const shortId = sha256Hex(Buffer.from(id, 'utf8')).slice(0, 10);
  return `${ascii || 'char'}-${shortId}`;
}

/**
 * Strict pure-TS ZIP reader supporting STORE (0) and raw DEFLATE (8) with CRC32
 * verification, path-traversal blocking, and bounded decompression caps.
 */
export function parseZipArchiveSafe(
  zipBytes: Buffer,
  options: {
    maxEntries?: number;
    maxEntryBytes?: number;
    maxTotalBytes?: number;
  } = {}
): ParsedZipEntry[] {
  const maxEntries = options.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_UNCOMPRESSED_BYTES;

  if (zipBytes.length < 22) {
    throw new Error('归档文件过小或已损坏（缺少 ZIP 目录结束标记）。');
  }

  const minEocdOffset = Math.max(0, zipBytes.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBytes.length - 22; i >= minEocdOffset; i -= 1) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('归档文件不是有效的 .anfbook / ZIP 格式（找不到 EOCD 标记）。');
  }

  const diskNo = zipBytes.readUInt16LE(eocdOffset + 4);
  const cdDiskNo = zipBytes.readUInt16LE(eocdOffset + 6);
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);

  if (diskNo !== 0 || cdDiskNo !== 0) {
    throw new Error('暂不支持分卷 ZIP 归档文件。');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 超大归档格式。');
  }
  if (totalEntries === 0 || totalEntries > maxEntries) {
    throw new Error(`归档条目数量异常（${totalEntries}，允许 1–${maxEntries}）。`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('归档中央目录越界，文件可能已损坏。');
  }

  const seenNames = new Set<string>();
  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  let totalBytes = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > eocdOffset || zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('归档中央目录条目头已损坏。');
    }
    const flags = zipBytes.readUInt16LE(cursor + 8);
    const method = zipBytes.readUInt16LE(cursor + 10);
    const expectedCrc = zipBytes.readUInt32LE(cursor + 16);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    if ((flags & 0x0001) !== 0) {
      throw new Error('不支持加密密码的 ZIP 归档。');
    }
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > eocdOffset) {
      throw new Error('归档条目元数据越界。');
    }
    const name = zipBytes.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    if (!isSafeArchiveEntryPath(name)) {
      throw new Error(`归档包含非法或不允许的文件路径：${name}`);
    }
    if (seenNames.has(name)) {
      throw new Error(`归档包含重复文件路径：${name}`);
    }
    seenNames.add(name);

    const entryLimit = name === 'manifest.json' ? Math.min(maxEntryBytes, MAX_MANIFEST_BYTES) : maxEntryBytes;
    if (uncompressedSize > entryLimit) {
      throw new Error(`归档内文件「${name}」超出大小限制。`);
    }
    totalBytes += uncompressedSize;
    if (totalBytes > maxTotalBytes) {
      throw new Error('归档解压后总大小超出安全上限。');
    }

    if (
      localHeaderOffset + 30 > cdOffset ||
      zipBytes.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(`归档条目「${name}」的本地文件头已损坏。`);
    }
    const localNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`归档条目「${name}」数据区间越界。`);
    }

    const compressed = zipBytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: entryLimit });
    } else {
      throw new Error(`归档条目「${name}」使用了不支持的压缩方式（method=${method}）。`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`归档条目「${name}」解压长度与目录不符，文件可能已损坏。`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`归档条目「${name}」CRC32 校验失败，文件可能已损坏。`);
    }

    entries.push({ name, data });
  }

  return entries;
}

export async function buildAnfbookArchive(input: {
  db: SqliteDatabase;
  dbPath: string;
  repo: BookRepositoryPort;
  bookId: string;
  outputPath: string;
  appVersion: string;
  includeBackups?: boolean;
  includeCharacterCards?: boolean;
  nowMs?: number;
}): Promise<{ filePath: string; byteLength: number; manifest: AnfbookManifest }> {
  const book = input.repo.getBook(input.bookId);
  if (!book) {
    throw new Error(`找不到书籍：${input.bookId}`);
  }
  const resolvedOutput = resolve(input.outputPath);
  if (extname(resolvedOutput).toLowerCase() !== ANFBOOK_EXTENSION) {
    throw new Error(`整书归档文件必须使用 ${ANFBOOK_EXTENSION} 扩展名。`);
  }
  mkdirSync(dirname(resolvedOutput), { recursive: true });

  const nowMs = input.nowMs ?? Date.now();
  const tempDbPath = join(
    dirname(resolvedOutput),
    `.anfbook-snap-${randomBytes(4).toString('hex')}.sqlite.tmp`
  );
  const tmpArchivePath = `${resolvedOutput}.${randomBytes(4).toString('hex')}.tmp`;

  try {
    await input.db.backup(tempDbPath);
    const dbBytes = readFileSync(tempDbPath);

    const files: AnfbookManifestFile[] = [];
    const zipEntries: Array<{ name: string; data: Buffer; store?: boolean }> = [];

    const addFile = (entryPath: string, data: Buffer, store = false) => {
      files.push({
        path: entryPath,
        sha256: sha256Hex(data),
        byteLength: data.byteLength
      });
      zipEntries.push({ name: entryPath, data, store });
    };

    // SQLite files are compact enough to deflate well; storing manifest first helps quick inspection.
    addFile('novel.sqlite', dbBytes, false);

    let includedBackups = false;
    if (input.includeBackups) {
      const backupsDir = getBookBackupsDir(input.dbPath);
      const backups = listSqliteBackups(input.dbPath);
      for (const backup of backups) {
        if (dirname(resolve(backup.filePath)).toLowerCase() !== resolve(backupsDir).toLowerCase()) {
          continue;
        }
        try {
          const stat = lstatSync(backup.filePath);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          const bytes = readFileSync(backup.filePath);
          addFile(`backups/${backup.fileName}`, bytes, false);
          includedBackups = true;
        } catch {
          // Skip inaccessible backup file gracefully.
        }
      }
    }

    let includedCharacterCards = false;
    if (input.includeCharacterCards) {
      const characters = input.repo.listCharacters();
      const allLore = input.repo.listLoreEntries();
      for (const character of characters) {
        const privateLoreEntries = allLore.filter((l) => l.ownerCharacterId === character.id);
        const card = internalToCharaCardV2({ character, privateLoreEntries });
        const fileName = `${sanitizeCharacterFileStem(character.name, character.id)}.json`;
        const data = Buffer.from(JSON.stringify(card, null, 2), 'utf8');
        addFile(`characters/${fileName}`, data, false);
        includedCharacterCards = true;
      }
    }

    const chapters = input.repo.listChaptersByBook(input.bookId);
    const wordCount = chapters.reduce((sum, ch) => sum + (ch.wordCount ?? 0), 0);

    const manifest: AnfbookManifest = {
      format: ANFBOOK_FORMAT_ID,
      schemaVersion: ANFBOOK_SCHEMA_VERSION,
      appVersion: input.appVersion,
      exportedAt: nowMs,
      bookId: book.id,
      title: book.title,
      genrePreset: book.genrePreset,
      chapterCount: chapters.length,
      wordCount,
      includedBackups,
      includedCharacterCards,
      files
    };

    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    zipEntries.unshift({ name: 'manifest.json', data: manifestBuf, store: false });

    const archiveBuf = buildZipArchive(zipEntries);
    writeFileSync(tmpArchivePath, archiveBuf);
    renameSync(tmpArchivePath, resolvedOutput);

    return {
      filePath: resolvedOutput,
      byteLength: statSync(resolvedOutput).size,
      manifest
    };
  } catch (err) {
    try {
      if (existsSync(tmpArchivePath)) unlinkSync(tmpArchivePath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  } finally {
    try {
      if (existsSync(tempDbPath)) unlinkSync(tempDbPath);
    } catch {
      // ignore temp snapshot cleanup failure
    }
  }
}

/**
 * Safely extracts and validates a `.anfbook` archive into a brand-new book directory.
 * Always validates manifest checksums and SQLite integrity before finalizing the directory.
 */
export function extractAndValidateAnfbookArchive(input: {
  archivePath: string;
  targetBookDir: string;
}): {
  manifest: AnfbookManifest;
  dbPath: string;
  restoredBackupsCount: number;
  restoredCharacterCardsCount: number;
} {
  const archivePath = resolve(input.archivePath);
  if (!existsSync(archivePath)) {
    throw new Error(`找不到归档文件：${archivePath}`);
  }
  const archiveStat = lstatSync(archivePath);
  if (archiveStat.isSymbolicLink() || !archiveStat.isFile()) {
    throw new Error('归档文件必须是普通文件（不允许符号链接）。');
  }
  if (archiveStat.size > MAX_TOTAL_UNCOMPRESSED_BYTES) {
    throw new Error('归档文件体积超出安全上限（1 GB）。');
  }

  const targetBookDir = resolve(input.targetBookDir);
  if (existsSync(targetBookDir)) {
    throw new Error(`目标书籍目录已存在：${targetBookDir}`);
  }

  const zipBytes = readFileSync(archivePath);
  const entries = parseZipArchiveSafe(zipBytes);
  const entryMap = new Map<string, Buffer>(entries.map((e) => [e.name, e.data]));

  const manifestBuf = entryMap.get('manifest.json');
  if (!manifestBuf) {
    throw new Error('归档缺少 manifest.json 清单文件。');
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestBuf.toString('utf8'));
  } catch {
    throw new Error('归档 manifest.json 不是合法的 JSON。');
  }
  const manifestResult = AnfbookManifestSchema.safeParse(parsedJson);
  if (!manifestResult.success) {
    throw new Error(
      `归档 manifest.json 校验失败：${manifestResult.error.issues[0]?.message ?? '格式不兼容'}`
    );
  }
  const manifest = manifestResult.data;

  const expectedPaths = new Set<string>(['manifest.json']);
  for (const fileMeta of manifest.files) {
    if (!isSafeArchiveEntryPath(fileMeta.path) || fileMeta.path === 'manifest.json') {
      throw new Error(`归档清单包含非法文件路径：${fileMeta.path}`);
    }
    const content = entryMap.get(fileMeta.path);
    if (!content) {
      throw new Error(`归档缺少清单声明的文件：${fileMeta.path}`);
    }
    if (content.byteLength !== fileMeta.byteLength) {
      throw new Error(`归档文件「${fileMeta.path}」字节长度不匹配。`);
    }
    if (sha256Hex(content) !== fileMeta.sha256) {
      throw new Error(`归档文件「${fileMeta.path}」SHA-256 校验失败，可能已被篡改或损坏。`);
    }
    expectedPaths.add(fileMeta.path);
  }

  for (const entry of entries) {
    if (!expectedPaths.has(entry.name)) {
      throw new Error(`归档包含清单未声明的多余文件：${entry.name}`);
    }
  }
  if (!entryMap.has('novel.sqlite')) {
    throw new Error('归档缺少核心书库文件 novel.sqlite。');
  }

  const parentDir = dirname(targetBookDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = join(
    parentDir,
    `.anfbook-import-${randomBytes(4).toString('hex')}`
  );
  mkdirSync(stageDir, { recursive: true });

  let restoredBackupsCount = 0;
  let restoredCharacterCardsCount = 0;

  try {
    for (const fileMeta of manifest.files) {
      const content = entryMap.get(fileMeta.path)!;
      if (fileMeta.path === 'novel.sqlite') {
        writeFileSync(join(stageDir, 'novel.sqlite'), content);
      } else if (fileMeta.path.startsWith('backups/')) {
        const backupsDir = join(stageDir, 'backups');
        mkdirSync(backupsDir, { recursive: true });
        writeFileSync(join(backupsDir, basename(fileMeta.path)), content);
        restoredBackupsCount += 1;
      } else if (fileMeta.path.startsWith('characters/')) {
        const charsDir = join(stageDir, 'characters');
        mkdirSync(charsDir, { recursive: true });
        writeFileSync(join(charsDir, basename(fileMeta.path)), content);
        restoredCharacterCardsCount += 1;
      }
    }

    const stagedDbPath = join(stageDir, 'novel.sqlite');
    const dbCheck = validateNovelBackupFile(stagedDbPath, null);
    if (dbCheck.bookId !== manifest.bookId) {
      throw new Error('归档 manifest.json 的 bookId 与 novel.sqlite 不一致，已拒绝导入。');
    }

    renameSync(stageDir, targetBookDir);
    return {
      manifest,
      dbPath: join(targetBookDir, 'novel.sqlite'),
      restoredBackupsCount,
      restoredCharacterCardsCount
    };
  } catch (err) {
    try {
      if (existsSync(stageDir)) {
        rmSync(stageDir, { recursive: true, force: true });
      }
    } catch {
      // ignore stage cleanup failure
    }
    throw err;
  }
}
