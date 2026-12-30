import { deflateSync, inflateSync } from 'node:zlib';
import {
  CharaCardV2Schema,
  type CharaCardV2,
  type CharaCardV2Input
} from '@shared/contracts/charaCardV2';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export class CharaCardFormatError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CharaCardFormatError';
  }
}

export interface PngChunk {
  type: string;
  data: Buffer;
}

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function computePngChunkCrc(type: string, data: Uint8Array): number {
  if (type.length !== 4) {
    throw new CharaCardFormatError(`Invalid PNG chunk type "${type}".`);
  }
  const typeBytes = Buffer.from(type, 'ascii');
  let crc = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ typeBytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) {
    return false;
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return false;
    }
  }
  return true;
}

export function parsePngChunks(
  bytes: Uint8Array,
  options: { verifyCrc?: boolean } = {}
): PngChunk[] {
  const verifyCrc = options.verifyCrc ?? true;
  if (!isPngBytes(bytes)) {
    throw new CharaCardFormatError('Invalid PNG signature.');
  }

  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: PngChunk[] = [];
  let offset = PNG_SIGNATURE.length;
  let sawIend = false;

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw new CharaCardFormatError(`Truncated PNG chunk header at offset ${offset}.`);
    }

    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new CharaCardFormatError(`Invalid PNG chunk type "${type}" at offset ${offset}.`);
    }

    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new CharaCardFormatError(
        `PNG chunk "${type}" length ${length} exceeds buffer bounds at offset ${offset}.`
      );
    }

    const data = Buffer.from(buf.subarray(dataStart, dataEnd));
    const storedCrc = buf.readUInt32BE(dataEnd);

    if (verifyCrc) {
      const computedCrc = computePngChunkCrc(type, data);
      if (computedCrc !== storedCrc) {
        throw new CharaCardFormatError(
          `CRC32 mismatch on PNG chunk "${type}" (expected 0x${computedCrc
            .toString(16)
            .padStart(8, '0')}, got 0x${storedCrc.toString(16).padStart(8, '0')}).`
        );
      }
    }

    chunks.push({ type, data });
    offset = dataEnd + 4;

    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (chunks.length === 0 || chunks[0]?.type !== 'IHDR') {
    throw new CharaCardFormatError('PNG is missing required leading IHDR chunk.');
  }
  if (!sawIend) {
    throw new CharaCardFormatError('PNG is missing required IEND chunk.');
  }

  return chunks;
}

export function serializePngChunks(chunks: readonly PngChunk[]): Uint8Array {
  if (chunks.length === 0 || chunks[0]?.type !== 'IHDR') {
    throw new CharaCardFormatError('Cannot serialize PNG without leading IHDR chunk.');
  }
  if (chunks[chunks.length - 1]?.type !== 'IEND') {
    throw new CharaCardFormatError('Cannot serialize PNG without trailing IEND chunk.');
  }

  const parts: Buffer[] = [Buffer.from(PNG_SIGNATURE)];
  for (const chunk of chunks) {
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32BE(chunk.data.length, 0);
    header.write(chunk.type, 4, 4, 'ascii');

    const crcBuf = Buffer.allocUnsafe(4);
    crcBuf.writeUInt32BE(computePngChunkCrc(chunk.type, chunk.data), 0);

    parts.push(header, chunk.data, crcBuf);
  }

  return new Uint8Array(Buffer.concat(parts));
}

/**
 * Generates a minimal valid 1x1 RGBA PNG for exporting characters without an avatar image.
 */
export function createMinimalPng(
  rgba: readonly [number, number, number, number] = [48, 56, 72, 255]
): Uint8Array {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const rawScanline = Buffer.from([0, rgba[0], rgba[1], rgba[2], rgba[3]]);
  const idat = deflateSync(rawScanline);

  return serializePngChunks([
    { type: 'IHDR', data: ihdr },
    { type: 'IDAT', data: idat },
    { type: 'IEND', data: Buffer.alloc(0) }
  ]);
}

function getTextChunkKeyword(chunk: PngChunk): string | null {
  if (chunk.type !== 'tEXt' && chunk.type !== 'iTXt' && chunk.type !== 'zTXt') {
    return null;
  }
  const sep = chunk.data.indexOf(0);
  if (sep <= 0) {
    return null;
  }
  return chunk.data.subarray(0, sep).toString('latin1');
}

function decodeCharaPayloadFromChunk(chunk: PngChunk): string | null {
  const sep = chunk.data.indexOf(0);
  if (sep <= 0) {
    return null;
  }
  const keyword = chunk.data.subarray(0, sep).toString('latin1');
  if (keyword !== 'chara') {
    return null;
  }

  if (chunk.type === 'tEXt') {
    const base64Payload = chunk.data.subarray(sep + 1).toString('latin1').trim();
    if (!base64Payload) {
      throw new CharaCardFormatError('PNG tEXt "chara" chunk is empty.');
    }
    return Buffer.from(base64Payload, 'base64').toString('utf8');
  }

  if (chunk.type === 'zTXt') {
    const methodOffset = sep + 1;
    if (methodOffset >= chunk.data.length) {
      return null;
    }
    const compressionMethod = chunk.data[methodOffset]!;
    if (compressionMethod !== 0) {
      throw new CharaCardFormatError(
        `Unsupported PNG zTXt compression method ${compressionMethod}.`
      );
    }
    try {
      const inflated = inflateSync(chunk.data.subarray(methodOffset + 1));
      const base64Payload = inflated.toString('latin1').trim();
      if (!base64Payload) {
        throw new CharaCardFormatError('PNG zTXt "chara" chunk is empty.');
      }
      return Buffer.from(base64Payload, 'base64').toString('utf8');
    } catch (err) {
      if (err instanceof CharaCardFormatError) {
        throw err;
      }
      throw new CharaCardFormatError('Failed to decompress zTXt "chara" chunk.', {
        cause: err
      });
    }
  }

  if (chunk.type === 'iTXt') {
    let cursor = sep + 1;
    if (cursor + 2 > chunk.data.length) {
      return null;
    }
    const compressionFlag = chunk.data[cursor]!;
    cursor += 2;
    const langEnd = chunk.data.indexOf(0, cursor);
    if (langEnd === -1) {
      return null;
    }
    const transEnd = chunk.data.indexOf(0, langEnd + 1);
    if (transEnd === -1) {
      return null;
    }
    if (compressionFlag !== 0) {
      throw new CharaCardFormatError('Compressed iTXt "chara" chunks are not supported.');
    }
    const base64Payload = chunk.data.subarray(transEnd + 1).toString('utf8').trim();
    return Buffer.from(base64Payload, 'base64').toString('utf8');
  }

  return null;
}

export function parseCharaCardV2Json(input: string | unknown): CharaCardV2 {
  let rawObj: unknown = input;
  if (typeof input === 'string') {
    try {
      rawObj = JSON.parse(input);
    } catch (err) {
      throw new CharaCardFormatError('Failed to parse chara_card_v2 JSON.', {
        cause: err
      });
    }
  }

  const parsed = CharaCardV2Schema.safeParse(rawObj);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new CharaCardFormatError(`Invalid chara_card_v2 schema: ${summary}`, {
      cause: parsed.error
    });
  }

  return parsed.data;
}

export function extractCharaCardV2FromPng(
  pngBytes: Uint8Array,
  options: { verifyCrc?: boolean } = {}
): CharaCardV2 {
  const chunks = parsePngChunks(pngBytes, options);

  const textChunk = chunks.find(
    (c) => c.type === 'tEXt' && getTextChunkKeyword(c) === 'chara'
  );
  const fallbackZtxt = !textChunk
    ? chunks.find((c) => c.type === 'zTXt' && getTextChunkKeyword(c) === 'chara')
    : undefined;
  const fallbackItxt =
    !textChunk && !fallbackZtxt
      ? chunks.find((c) => c.type === 'iTXt' && getTextChunkKeyword(c) === 'chara')
      : undefined;

  const target = textChunk ?? fallbackZtxt ?? fallbackItxt;
  if (!target) {
    throw new CharaCardFormatError(
      'PNG does not contain a "chara" tEXt metadata chunk.'
    );
  }

  const decodedJson = decodeCharaPayloadFromChunk(target);
  if (!decodedJson) {
    throw new CharaCardFormatError('Failed to decode "chara" metadata payload.');
  }

  return parseCharaCardV2Json(decodedJson);
}

export function embedCharaCardV2InPng(
  pngBytes: Uint8Array,
  card: CharaCardV2 | CharaCardV2Input,
  options: { verifySourceCrc?: boolean } = {}
): Uint8Array {
  const validated = parseCharaCardV2Json(card);
  const chunks = parsePngChunks(pngBytes, { verifyCrc: options.verifySourceCrc ?? true });

  const filtered = chunks.filter((chunk) => {
    const keyword = getTextChunkKeyword(chunk);
    if (keyword === 'chara' || keyword === 'ccv3') {
      return false;
    }
    return true;
  });

  const iendIndex = filtered.findIndex((chunk) => chunk.type === 'IEND');
  if (iendIndex === -1) {
    throw new CharaCardFormatError('PNG is missing required IEND chunk.');
  }

  const jsonString = JSON.stringify(validated);
  const base64 = Buffer.from(jsonString, 'utf8').toString('base64');
  const textData = Buffer.concat([
    Buffer.from('chara\0', 'latin1'),
    Buffer.from(base64, 'ascii')
  ]);

  const updatedChunks: PngChunk[] = [
    ...filtered.slice(0, iendIndex),
    { type: 'tEXt', data: textData },
    ...filtered.slice(iendIndex)
  ];

  return serializePngChunks(updatedChunks);
}
