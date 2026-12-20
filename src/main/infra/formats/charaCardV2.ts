import { randomUUID } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  CharaCardV2Schema,
  NovelFactoryCardExtensionSchema,
  type CharaCardV2,
  type CharaCardV2Input,
  type CharacterBookEntryV2,
  type CharacterBookV2
} from '@shared/contracts/charaCardV2';
import type {
  CharacterDynamicState,
  CharacterRecord,
  CharacterSnapshotRecord,
  LoreCategory,
  LoreEntryRecord,
  RoleTier
} from '@shared/types/domain';
import type { BookRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VALID_LORE_CATEGORIES = new Set<LoreCategory>([
  'faction',
  'location',
  'magic_tech',
  'item',
  'history',
  'rule'
]);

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
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(6, 9); // RGBA
  ihdr.writeUInt8(0, 10); // compression
  ihdr.writeUInt8(0, 11); // filter
  ihdr.writeUInt8(0, 12); // interlace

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
    // Format: keyword \0 compressionFlag(1B) compressionMethod(1B) languageTag \0 translatedKeyword \0 text
    let cursor = sep + 1;
    if (cursor + 2 > chunk.data.length) {
      return null;
    }
    const compressionFlag = chunk.data[cursor]!;
    cursor += 2; // skip compressionFlag & compressionMethod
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

interface StoredV2EntryMeta {
  isV2Imported?: boolean;
  originalIndex?: number;
  importedTitle?: string;
  importedCategory?: LoreCategory;
  importedUnlockedChapterIndex?: number;
  hadName?: boolean;
  originalName?: string;
  hadComment?: boolean;
  comment?: string;
  hadSelective?: boolean;
  selective?: boolean;
  hadSecondaryKeys?: boolean;
  hadConstant?: boolean;
  constant?: boolean;
  case_sensitive?: boolean;
  priority?: number;
  id?: number | string;
  position?: string | number;
  extensions?: Record<string, unknown>;
  extraFields?: Record<string, unknown>;
}

function parseJsonObjectSafe<T extends object>(raw: string | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function parseStringArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function extractExtraEntryFields(entry: CharacterBookEntryV2): Record<string, unknown> {
  const known = new Set([
    'keys',
    'content',
    'extensions',
    'enabled',
    'insertion_order',
    'case_sensitive',
    'name',
    'priority',
    'id',
    'comment',
    'selective',
    'secondary_keys',
    'constant',
    'position'
  ]);
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (!known.has(k)) {
      extra[k] = v;
    }
  }
  return extra;
}

export interface MappedCharaCardImport {
  character: Omit<CharacterRecord, 'createdAt' | 'updatedAt'>;
  privateLoreEntries: LoreEntryRecord[];
  initialSnapshot?: Omit<CharacterSnapshotRecord, 'createdAt'>;
  card: CharaCardV2;
}

export function charaCardV2ToInternal(
  rawCard: CharaCardV2 | unknown,
  options: {
    characterId?: string;
    avatarPng?: Uint8Array | null;
    roleTier?: RoleTier;
  } = {}
): MappedCharaCardImport {
  const card = parseCharaCardV2Json(rawCard);
  const characterId = options.characterId ?? randomUUID();

  const nfRaw = card.data.extensions?.novelFactory;
  const nfParsed =
    nfRaw && typeof nfRaw === 'object'
      ? NovelFactoryCardExtensionSchema.safeParse(nfRaw)
      : undefined;
  const nfExt = nfParsed?.success ? nfParsed.data : undefined;

  const aliases = nfExt?.aliases ?? [];
  const roleTier: RoleTier = options.roleTier ?? nfExt?.roleTier ?? 'supporting';
  const arcPlan = nfExt?.arcPlan ?? {};

  const character: Omit<CharacterRecord, 'createdAt' | 'updatedAt'> = {
    id: characterId,
    name: card.data.name,
    aliasesJson: JSON.stringify(aliases),
    roleTier,
    coreCardV2Json: JSON.stringify(card),
    avatarPng: options.avatarPng ?? null,
    arcPlanJson: JSON.stringify(arcPlan),
    isActive: true
  };

  const bookEntries = card.data.character_book?.entries ?? [];
  const privateLoreEntries: LoreEntryRecord[] = bookEntries.map((entry, index) => {
    const ext = entry.extensions ?? {};
    const extCat = ext.novelFactoryCategory;
    const category: LoreCategory =
      typeof extCat === 'string' && VALID_LORE_CATEGORIES.has(extCat as LoreCategory)
        ? (extCat as LoreCategory)
        : 'history';

    const unlockedRaw = ext.novelFactoryUnlockedChapter;
    const unlockedChapterIndex =
      typeof unlockedRaw === 'number' && Number.isInteger(unlockedRaw) && unlockedRaw >= 0
        ? unlockedRaw
        : 0;

    const title = entry.name || entry.comment || entry.keys[0] || `Entry ${index + 1}`;
    const secondaryKeys = entry.secondary_keys ?? [];

    const meta: StoredV2EntryMeta = {
      isV2Imported: true,
      originalIndex: index,
      importedTitle: title,
      importedCategory: category,
      importedUnlockedChapterIndex: unlockedChapterIndex,
      hadName: entry.name !== undefined,
      originalName: entry.name,
      hadComment: entry.comment !== undefined,
      comment: entry.comment,
      hadSelective: entry.selective !== undefined,
      selective: entry.selective,
      hadSecondaryKeys: entry.secondary_keys !== undefined,
      hadConstant: entry.constant !== undefined,
      constant: entry.constant,
      case_sensitive: entry.case_sensitive,
      priority: entry.priority,
      id: entry.id,
      position: entry.position,
      extensions: entry.extensions,
      extraFields: extractExtraEntryFields(entry)
    };

    return {
      id: `${characterId}:v2lore:${index}`,
      category,
      title,
      keysJson: JSON.stringify(entry.keys),
      secondaryKeysJson: JSON.stringify(secondaryKeys),
      content: entry.content,
      constant: entry.constant ?? false,
      selective: entry.selective ?? secondaryKeys.length > 0,
      insertionOrder: Math.trunc(entry.insertion_order),
      tokenEstimate: estimateTokenCount(entry.content),
      unlockedChapterIndex,
      enabled: entry.enabled,
      ownerCharacterId: characterId,
      v2MetaJson: JSON.stringify(meta)
    };
  });

  let initialSnapshot: Omit<CharacterSnapshotRecord, 'createdAt'> | undefined;
  if (nfExt?.snapshot) {
    initialSnapshot = {
      id: `${characterId}:snap:${nfExt.snapshot.effectiveChapterIndex}`,
      characterId,
      effectiveChapterIndex: nfExt.snapshot.effectiveChapterIndex,
      location: nfExt.snapshot.location,
      powerRealm: nfExt.snapshot.powerRealm,
      physicalMentalStatus: nfExt.snapshot.physicalMentalStatus,
      inventoryJson: JSON.stringify(nfExt.snapshot.inventory),
      relationshipsJson: JSON.stringify(nfExt.snapshot.relationships),
      knownSecretsJson: JSON.stringify(nfExt.snapshot.knownSecrets),
      isAlive: nfExt.snapshot.isAlive,
      sourceChapterId: null
    };
  }

  return {
    character,
    privateLoreEntries,
    initialSnapshot,
    card
  };
}

function loreEntryToV2BookEntry(lore: LoreEntryRecord): CharacterBookEntryV2 {
  const keys = parseStringArraySafe(lore.keysJson);
  const secondaryKeys = parseStringArraySafe(lore.secondaryKeysJson);
  const meta = parseJsonObjectSafe<StoredV2EntryMeta>(lore.v2MetaJson, {});

  const extensions: Record<string, unknown> = { ...(meta.extensions ?? {}) };

  if (meta.isV2Imported) {
    if (meta.importedCategory !== undefined && lore.category !== meta.importedCategory) {
      extensions.novelFactoryCategory = lore.category;
    }
    if (
      meta.importedUnlockedChapterIndex !== undefined &&
      lore.unlockedChapterIndex !== meta.importedUnlockedChapterIndex
    ) {
      extensions.novelFactoryUnlockedChapter = lore.unlockedChapterIndex;
    }
  } else {
    if (lore.category !== 'history') {
      extensions.novelFactoryCategory = lore.category;
    }
    if (lore.unlockedChapterIndex > 0) {
      extensions.novelFactoryUnlockedChapter = lore.unlockedChapterIndex;
    }
  }

  const result: CharacterBookEntryV2 = {
    ...(meta.extraFields ?? {}),
    keys,
    content: lore.content,
    extensions,
    enabled: lore.enabled,
    insertion_order: lore.insertionOrder
  };

  if (meta.isV2Imported) {
    const titleChanged =
      meta.importedTitle !== undefined
        ? lore.title !== meta.importedTitle
        : lore.title !== (meta.originalName ?? '') &&
          lore.title !== meta.comment &&
          lore.title !== keys[0];

    if (titleChanged) {
      result.name = lore.title;
    } else if (meta.hadName) {
      result.name = meta.originalName;
    }

    if (meta.hadComment && meta.comment !== undefined) {
      result.comment = meta.comment;
    }
    if (meta.case_sensitive !== undefined) {
      result.case_sensitive = meta.case_sensitive;
    }
    if (meta.priority !== undefined) {
      result.priority = meta.priority;
    }
    if (meta.id !== undefined) {
      result.id = meta.id;
    }
    if (meta.position !== undefined) {
      result.position = meta.position;
    }
    if (meta.hadSelective || lore.selective !== (secondaryKeys.length > 0)) {
      result.selective = lore.selective;
    }
    if (meta.hadSecondaryKeys || secondaryKeys.length > 0) {
      result.secondary_keys = secondaryKeys;
    }
    if (meta.hadConstant || lore.constant) {
      result.constant = lore.constant;
    }
  } else {
    result.name = lore.title;
    if (secondaryKeys.length > 0) {
      result.secondary_keys = secondaryKeys;
      result.selective = lore.selective;
    }
    if (lore.constant) {
      result.constant = true;
    }
  }

  return result;
}

export interface SnapshotOverlayInput {
  chapterIndex: number;
  snapshot: CharacterSnapshotRecord | CharacterDynamicState;
  appendToScenario?: boolean;
}

function normalizeSnapshotForExport(snapshot: CharacterSnapshotRecord | CharacterDynamicState) {
  if ('inventory' in snapshot) {
    return {
      effectiveChapterIndex: snapshot.effectiveChapterIndex,
      location: snapshot.location,
      powerRealm: snapshot.powerRealm,
      physicalMentalStatus: snapshot.physicalMentalStatus,
      inventory: snapshot.inventory,
      relationships: snapshot.relationships,
      knownSecrets: snapshot.knownSecrets,
      isAlive: snapshot.isAlive
    };
  }
  return {
    effectiveChapterIndex: snapshot.effectiveChapterIndex,
    location: snapshot.location,
    powerRealm: snapshot.powerRealm,
    physicalMentalStatus: snapshot.physicalMentalStatus,
    inventory: parseStringArraySafe(snapshot.inventoryJson),
    relationships: parseJsonObjectSafe<
      Array<{ targetId: string; attitudeScore: number; label: string; note: string }>
    >(snapshot.relationshipsJson, []),
    knownSecrets: parseStringArraySafe(snapshot.knownSecretsJson),
    isAlive: snapshot.isAlive
  };
}

export function internalToCharaCardV2(input: {
  character: CharacterRecord;
  privateLoreEntries?: LoreEntryRecord[];
  snapshotOverlay?: SnapshotOverlayInput;
}): CharaCardV2 {
  let baseCard: CharaCardV2;
  try {
    baseCard = parseCharaCardV2Json(input.character.coreCardV2Json);
  } catch {
    baseCard = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: input.character.name,
        description: '',
        personality: '',
        scenario: '',
        first_mes: '',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: '',
        character_version: '',
        extensions: {}
      }
    };
  }

  const nextData = {
    ...baseCard.data,
    name: input.character.name
  };

  if (input.privateLoreEntries !== undefined) {
    if (input.privateLoreEntries.length > 0 || baseCard.data.character_book !== undefined) {
      const baseBook: Partial<CharacterBookV2> = baseCard.data.character_book ?? {};
      const sortedEntries = [...input.privateLoreEntries].sort((a, b) => {
        const metaA = parseJsonObjectSafe<StoredV2EntryMeta>(a.v2MetaJson, {});
        const metaB = parseJsonObjectSafe<StoredV2EntryMeta>(b.v2MetaJson, {});
        const idxA = metaA.originalIndex ?? Number.MAX_SAFE_INTEGER;
        const idxB = metaB.originalIndex ?? Number.MAX_SAFE_INTEGER;
        if (idxA !== idxB) {
          return idxA - idxB;
        }
        return a.insertionOrder - b.insertionOrder;
      });
      nextData.character_book = {
        ...baseBook,
        extensions: baseBook.extensions ?? {},
        entries: sortedEntries.map((entry) => loreEntryToV2BookEntry(entry))
      };
    }
  }

  const aliases = parseStringArraySafe(input.character.aliasesJson);
  const arcPlan = parseJsonObjectSafe<Record<string, unknown>>(
    input.character.arcPlanJson,
    {}
  );
  const existingExtensions = { ...(baseCard.data.extensions ?? {}) };
  const rawNf = existingExtensions.novelFactory;
  const hasExistingNf =
    rawNf !== undefined &&
    rawNf !== null &&
    typeof rawNf === 'object' &&
    !Array.isArray(rawNf);

  if (input.snapshotOverlay) {
    const snap = normalizeSnapshotForExport(input.snapshotOverlay.snapshot);
    const existingNfObj = hasExistingNf ? { ...(rawNf as Record<string, unknown>) } : {};
    existingExtensions.novelFactory = {
      ...existingNfObj,
      aliases,
      roleTier: input.character.roleTier,
      arcPlan,
      snapshot: snap
    };

    if (input.snapshotOverlay.appendToScenario ?? true) {
      const stateBlock = [
        `[Chapter ${input.snapshotOverlay.chapterIndex} Dynamic State]`,
        `Location: ${snap.location || 'Unknown'}`,
        `Realm: ${snap.powerRealm || 'Unknown'}`,
        `Status: ${snap.physicalMentalStatus || 'Normal'}`,
        `Alive: ${snap.isAlive ? 'Yes' : 'No'}`,
        snap.inventory.length > 0 ? `Inventory: ${snap.inventory.join(', ')}` : null
      ]
        .filter(Boolean)
        .join('\n');
      nextData.scenario = nextData.scenario
        ? `${nextData.scenario}\n\n${stateBlock}`
        : stateBlock;
    }
  } else if (hasExistingNf || aliases.length > 0 || Object.keys(arcPlan).length > 0) {
    const nextNfObj = hasExistingNf ? { ...(rawNf as Record<string, unknown>) } : {};
    if (aliases.length > 0) {
      nextNfObj.aliases = aliases;
    } else {
      delete nextNfObj.aliases;
    }
    if (Object.keys(arcPlan).length > 0) {
      nextNfObj.arcPlan = arcPlan;
    } else {
      delete nextNfObj.arcPlan;
    }
    if (hasExistingNf) {
      nextNfObj.roleTier = input.character.roleTier;
    }
    existingExtensions.novelFactory = nextNfObj;
  }

  nextData.extensions = existingExtensions;

  return parseCharaCardV2Json({
    ...baseCard,
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: nextData
  });
}

export function importCharaCardV2PngToBook(
  repo: BookRepositoryPort,
  pngBytes: Uint8Array,
  options: {
    characterId?: string;
    roleTier?: RoleTier;
    verifyCrc?: boolean;
  } = {}
): {
  character: CharacterRecord;
  privateLoreEntries: LoreEntryRecord[];
  card: CharaCardV2;
} {
  const card = extractCharaCardV2FromPng(pngBytes, { verifyCrc: options.verifyCrc });
  const mapped = charaCardV2ToInternal(card, {
    characterId: options.characterId,
    avatarPng: pngBytes,
    roleTier: options.roleTier
  });

  return repo.transaction(() => {
    const character = repo.upsertCharacter(mapped.character);
    repo.deleteLoreEntriesByCharacter(character.id);
    const savedLore = mapped.privateLoreEntries.map((entry) =>
      repo.upsertLoreEntry(entry)
    );
    if (mapped.initialSnapshot) {
      repo.upsertCharacterSnapshot(mapped.initialSnapshot);
    }
    return {
      character,
      privateLoreEntries: savedLore,
      card
    };
  });
}

export function exportCharacterV2ToPng(
  repo: BookRepositoryPort,
  characterId: string,
  options: {
    chapterIndex?: number;
    includeDynamicSnapshot?: boolean;
    appendToScenario?: boolean;
    fallbackPngBytes?: Uint8Array;
  } = {}
): { pngBytes: Uint8Array; card: CharaCardV2 } {
  const character = repo.getCharacter(characterId);
  if (!character) {
    throw new CharaCardFormatError(`Character "${characterId}" not found.`);
  }

  const privateLoreEntries = repo.listLoreEntriesByCharacter(characterId);
  let snapshotOverlay: SnapshotOverlayInput | undefined;
  if (options.includeDynamicSnapshot && options.chapterIndex !== undefined) {
    const snap = repo.getLatestSnapshotBeforeChapter(characterId, options.chapterIndex);
    if (snap) {
      snapshotOverlay = {
        chapterIndex: options.chapterIndex,
        snapshot: snap,
        appendToScenario: options.appendToScenario
      };
    }
  }

  const card = internalToCharaCardV2({
    character,
    privateLoreEntries,
    snapshotOverlay
  });

  const basePng =
    character.avatarPng && isPngBytes(character.avatarPng)
      ? character.avatarPng
      : options.fallbackPngBytes ?? createMinimalPng();
  const pngBytes = embedCharaCardV2InPng(basePng, card);

  return { pngBytes, card };
}
