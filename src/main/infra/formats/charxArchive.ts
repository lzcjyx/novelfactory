import { inflateRawSync } from 'node:zlib';
import type { BookRepositoryPort } from '@main/domain/ports';
import type { CharacterRecord, LoreEntryRecord } from '@shared/types/domain';
import {
  importCharaCardV3ToBook,
  internalToCharaCardV3,
  type CharaCardV3Asset
} from './charaCardV3';
import { CharaCardFormatError } from './charaCardV2';
import { buildZipArchive, type ZipEntry } from './zipBuilder';

/**
 * Pure-TS SillyTavern CharX (`.charx`) ZIP wrapper containing `card.json` (CCv3)
 * and optional embedded assets under `assets/`.
 */
export function exportCharacterToCharx(input: {
  character: CharacterRecord;
  loreEntries?: readonly LoreEntryRecord[];
  includeWorldBook?: boolean;
}): { buffer: Buffer; suggestedFileName: string } {
  const assets: CharaCardV3Asset[] = [];
  const entries: ZipEntry[] = [];

  if (input.character.avatarPng && input.character.avatarPng.byteLength > 0) {
    assets.push({
      type: 'icon',
      uri: 'embeded://assets/icon/images/main.png',
      name: 'main',
      ext: 'png'
    });
    entries.push({
      name: 'assets/icon/images/main.png',
      data: Buffer.from(input.character.avatarPng),
      store: true
    });
  }

  const card = internalToCharaCardV3({
    character: input.character,
    loreEntries: input.loreEntries,
    includeWorldBook: input.includeWorldBook ?? true,
    ...(assets.length > 0 ? { assets } : {})
  });
  entries.unshift({
    name: 'card.json',
    data: Buffer.from(JSON.stringify(card, null, 2), 'utf8')
  });

  const safeName =
    input.character.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 32) || 'character';
  return {
    buffer: buildZipArchive(entries),
    suggestedFileName: `${safeName}.charx`
  };
}

function readZipEntriesBounded(buf: Buffer, maxEntries = 64, maxTotalBytes = 32 * 1024 * 1024): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  let offset = 0;
  let totalOut = 0;
  let count = 0;

  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    count += 1;
    if (count > maxEntries) {
      throw new CharaCardFormatError('CharX 压缩包条目数超过安全上限。');
    }
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) {
      throw new CharaCardFormatError(`CharX 包含不安全路径：${name}`);
    }
    const dataStart = offset + 30 + nameLen + extraLen;
    if (dataStart + compSize > buf.length) {
      throw new CharaCardFormatError('CharX 压缩包结构截断或损坏。');
    }
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? raw : inflateRawSync(raw);
    totalOut += data.byteLength;
    if (totalOut > maxTotalBytes) {
      throw new CharaCardFormatError('CharX 解压体积超过 32MB 上限。');
    }
    map.set(name, data);
    offset = dataStart + compSize;
  }
  return map;
}

export function importCharxToBook(
  repo: BookRepositoryPort,
  archiveBytes: Uint8Array,
  options: { unlockedChapterIndex?: number } = {}
): { character: CharacterRecord; importedLoreCount: number; hasAvatar: boolean } {
  const buf = Buffer.from(archiveBytes.buffer, archiveBytes.byteOffset, archiveBytes.byteLength);
  const files = readZipEntriesBounded(buf);
  const cardBuf = files.get('card.json');
  if (!cardBuf) {
    throw new CharaCardFormatError('CharX 归档缺少根目录 card.json。');
  }
  const imported = importCharaCardV3ToBook(repo, cardBuf.toString('utf8'), options);

  const avatarBuf =
    files.get('assets/icon/images/main.png') ??
    [...files.entries()].find(([k]) => /^assets\/icon\/.+\.png$/i.test(k))?.[1];

  let character = imported.character;
  if (avatarBuf && avatarBuf.byteLength > 0) {
    character = repo.upsertCharacter({
      ...character,
      avatarPng: new Uint8Array(avatarBuf)
    });
  }
  return {
    character,
    importedLoreCount: imported.importedLoreCount,
    hasAvatar: Boolean(avatarBuf && avatarBuf.byteLength > 0)
  };
}
