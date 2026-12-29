import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { crc32 } from './charaCardV2';

export interface ZipEntry {
  name: string;
  data: Buffer;
  store?: boolean;
}

/**
 * Minimal pure-TS ZIP builder supporting STORE (required for EPUB mimetype
 * and pre-compressed nested EPUBs) and raw DEFLATE for all other entries.
 */
export function buildZipArchive(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed);
    const shouldStore = entry.store === true;
    const compressed = shouldStore ? uncompressed : deflateRawSync(uncompressed);
    const method = shouldStore ? 0 : 8;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDirBuffer = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirBuffer.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuffer, endRecord]);
}

/**
 * Minimal safe ZIP reader for non-.anfbook containers (e.g. .anfskill, .charx, .docx).
 * Rejects path traversal entries and enforces an aggregate uncompressed byte limit.
 */
export function readZipEntries(
  zipBuffer: Buffer,
  options?: { maxTotalBytes?: number; maxEntries?: number }
): Map<string, Buffer> {
  const maxTotalBytes = options?.maxTotalBytes ?? 64 * 1024 * 1024;
  const maxEntries = options?.maxEntries ?? 256;
  const entries = new Map<string, Buffer>();

  let offset = 0;
  let totalBytes = 0;
  while (offset + 30 <= zipBuffer.length) {
    const sig = zipBuffer.readUInt32LE(offset);
    if (sig === 0x02014b50 || sig === 0x06054b50) {
      break;
    }
    if (sig !== 0x04034b50) {
      throw new Error('无效的 ZIP 文件头签名。');
    }
    if (entries.size >= maxEntries) {
      throw new Error(`ZIP 条目数超过安全上限（${maxEntries}）。`);
    }
    const method = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const uncompressedSize = zipBuffer.readUInt32LE(offset + 22);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error('ZIP 文件已截断或损坏。');
    }
    const rawName = zipBuffer.toString('utf8', offset + 30, offset + 30 + nameLen);
    if (
      !rawName ||
      rawName.includes('..') ||
      rawName.startsWith('/') ||
      rawName.startsWith('\\') ||
      /^[a-zA-Z]:/.test(rawName)
    ) {
      throw new Error(`拒绝不安全的 ZIP 条目路径：${rawName}`);
    }
    if (uncompressedSize > maxTotalBytes || totalBytes + uncompressedSize > maxTotalBytes) {
      throw new Error('ZIP 解压体积超过安全上限。');
    }
    const payload = zipBuffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(payload);
    } else if (method === 8) {
      data = inflateRawSync(payload, { maxOutputLength: maxTotalBytes });
    } else {
      throw new Error(`不支持的 ZIP 压缩方法：${method}`);
    }
    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error('ZIP 解压体积超过安全上限。');
    }
    entries.set(rawName, data);
    offset = dataEnd;
  }
  return entries;
}
