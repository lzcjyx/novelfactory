import { randomUUID } from 'node:crypto';
import {
  NovelFactoryCardExtensionSchema,
  type CharaCardV2,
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
import {
  CharaCardFormatError,
  computePngChunkCrc,
  crc32,
  createMinimalPng,
  embedCharaCardV2InPng,
  extractCharaCardV2FromPng,
  isPngBytes,
  parseCharaCardV2Json,
  parsePngChunks,
  serializePngChunks,
  type PngChunk
} from './pngChunkCodec';

export {
  CharaCardFormatError,
  computePngChunkCrc,
  crc32,
  createMinimalPng,
  embedCharaCardV2InPng,
  extractCharaCardV2FromPng,
  isPngBytes,
  parseCharaCardV2Json,
  parsePngChunks,
  serializePngChunks,
  type PngChunk
};

const VALID_LORE_CATEGORIES = new Set<LoreCategory>([
  'faction',
  'location',
  'magic_tech',
  'item',
  'history',
  'rule'
]);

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
