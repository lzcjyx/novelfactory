import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { parseLoreTimingMeta } from '@main/domain/memory/loreMatcher';
import type {
  CharacterRecord,
  LoreCategory,
  LoreEntryRecord,
  RoleTier
} from '@shared/types/domain';
import {
  CharaCardFormatError,
  internalToCharaCardV2,
  type SnapshotOverlayInput
} from './charaCardV2';

export interface CharaCardV3Asset {
  type: string;
  uri: string;
  name: string;
  ext: string;
}

export interface CharaCardV3 {
  spec: 'chara_card_v3';
  spec_version: '3.0';
  data: Record<string, unknown> & {
    name: string;
    description: string;
    personality: string;
    scenario: string;
    first_mes: string;
    mes_example: string;
    creator_notes: string;
    system_prompt: string;
    post_history_instructions: string;
    alternate_greetings: string[];
    group_only_greetings?: string[];
    tags: string[];
    creator: string;
    character_version: string;
    assets?: CharaCardV3Asset[];
    extensions: Record<string, unknown>;
    character_book?: {
      name?: string;
      entries: Array<Record<string, unknown>>;
    };
  };
}

const VALID_LORE_CATEGORIES = new Set<LoreCategory>([
  'faction',
  'location',
  'magic_tech',
  'item',
  'history',
  'rule'
]);

function extractTimingFields(rawEntry: Record<string, unknown>): Record<string, unknown> {
  const ext =
    rawEntry.extensions && typeof rawEntry.extensions === 'object'
      ? (rawEntry.extensions as Record<string, unknown>)
      : {};
  const timingKeys = [
    'sticky',
    'cooldown',
    'delay',
    'inclusion_group',
    'group',
    'group_weight',
    'priority',
    'prevent_recursion',
    'exclude_recursion',
    'ignore_negation',
    'case_sensitive'
  ] as const;
  const out: Record<string, unknown> = {};
  for (const key of timingKeys) {
    if (rawEntry[key] !== undefined) {
      out[key] = rawEntry[key];
    } else if (ext[key] !== undefined) {
      out[key] = ext[key];
    }
  }
  return out;
}

export function parseCharaCardV3Json(raw: string | unknown): CharaCardV3 {
  const parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!parsed || typeof parsed !== 'object') {
    throw new CharaCardFormatError('CCv3 卡片内容必须是 JSON 对象。');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.spec !== 'chara_card_v3') {
    throw new CharaCardFormatError(
      `期望 spec="chara_card_v3"，实际收到 "${String(obj.spec)}"。`
    );
  }
  const data = obj.data;
  if (!data || typeof data !== 'object') {
    throw new CharaCardFormatError('CCv3 卡片缺少 data 对象。');
  }
  const d = data as Record<string, unknown>;
  if (typeof d.name !== 'string' || !d.name.trim()) {
    throw new CharaCardFormatError('CCv3 角色卡缺少有效的 data.name。');
  }
  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      ...d,
      name: d.name.trim(),
      description: typeof d.description === 'string' ? d.description : '',
      personality: typeof d.personality === 'string' ? d.personality : '',
      scenario: typeof d.scenario === 'string' ? d.scenario : '',
      first_mes: typeof d.first_mes === 'string' ? d.first_mes : '',
      mes_example: typeof d.mes_example === 'string' ? d.mes_example : '',
      creator_notes: typeof d.creator_notes === 'string' ? d.creator_notes : '',
      system_prompt: typeof d.system_prompt === 'string' ? d.system_prompt : '',
      post_history_instructions:
        typeof d.post_history_instructions === 'string'
          ? d.post_history_instructions
          : '',
      alternate_greetings: Array.isArray(d.alternate_greetings)
        ? d.alternate_greetings.filter((s): s is string => typeof s === 'string')
        : [],
      tags: Array.isArray(d.tags)
        ? d.tags.filter((s): s is string => typeof s === 'string')
        : [],
      creator: typeof d.creator === 'string' ? d.creator : '',
      character_version:
        typeof d.character_version === 'string' ? d.character_version : '1.0',
      extensions:
        d.extensions && typeof d.extensions === 'object'
          ? (d.extensions as Record<string, unknown>)
          : {}
    }
  };
}

export function internalToCharaCardV3(input: {
  character: CharacterRecord;
  snapshot?: SnapshotOverlayInput | null;
  loreEntries?: readonly LoreEntryRecord[];
  includeWorldBook?: boolean;
  assets?: CharaCardV3Asset[];
}): CharaCardV3 {
  let characterForV2 = input.character;
  let storedAssets: CharaCardV3Asset[] = [];
  try {
    const parsed = JSON.parse(input.character.coreCardV2Json) as {
      spec?: unknown;
      data?: Record<string, unknown>;
    };
    if (Array.isArray(parsed.data?.assets)) {
      storedAssets = parsed.data.assets as CharaCardV3Asset[];
    }
    if (parsed.spec === 'chara_card_v3' && parsed.data && typeof parsed.data === 'object') {
      characterForV2 = {
        ...input.character,
        coreCardV2Json: JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: parsed.data
        })
      };
    }
  } catch {
    storedAssets = [];
  }

  const v2 = internalToCharaCardV2({
    character: characterForV2,
    ...(input.snapshot ? { snapshotOverlay: input.snapshot } : {}),
    ...(input.includeWorldBook !== false && input.loreEntries
      ? { privateLoreEntries: [...input.loreEntries] }
      : {})
  });

  const loreByTitle = new Map<string, LoreEntryRecord>();
  for (const lore of input.loreEntries ?? []) {
    loreByTitle.set(lore.title.trim(), lore);
  }
  const v3Entries = v2.data.character_book?.entries.map((entry, idx) => {
    const titleKey = (
      (typeof entry.comment === 'string' && entry.comment) ||
      (typeof entry.name === 'string' && entry.name) ||
      ''
    ).trim();
    const sourceLore = (titleKey ? loreByTitle.get(titleKey) : undefined) ?? input.loreEntries?.[idx];
    const meta = parseLoreTimingMeta(sourceLore?.v2MetaJson);
    const extraTiming: Record<string, unknown> = {
      ...(meta.sticky !== undefined ? { sticky: meta.sticky } : {}),
      ...(meta.cooldown !== undefined ? { cooldown: meta.cooldown } : {}),
      ...(meta.delay !== undefined ? { delay: meta.delay } : {}),
      ...(meta.inclusionGroup ? { inclusion_group: meta.inclusionGroup } : {}),
      ...(meta.priority !== undefined ? { priority: meta.priority } : {}),
      ...(meta.groupWeight !== undefined ? { group_weight: meta.groupWeight } : {}),
      ...(meta.preventRecursion !== undefined
        ? { prevent_recursion: meta.preventRecursion }
        : {}),
      ...(meta.excludeRecursion !== undefined
        ? { exclude_recursion: meta.excludeRecursion }
        : {}),
      ...(meta.ignoreNegation !== undefined
        ? { ignore_negation: meta.ignoreNegation }
        : {})
    };
    return {
      ...entry,
      ...extraTiming,
      extensions: {
        ...(entry.extensions ?? {}),
        ...extraTiming
      }
    };
  });

  const finalAssets =
    input.assets && input.assets.length > 0 ? input.assets : storedAssets;

  return {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      ...v2.data,
      assets: finalAssets,
      ...(v2.data.character_book
        ? {
            character_book: {
              ...v2.data.character_book,
              entries: v3Entries ?? []
            }
          }
        : {})
    }
  };
}

export function importCharaCardV3ToBook(
  repo: BookRepositoryPort,
  rawJson: string,
  options: { unlockedChapterIndex?: number } = {}
): { character: CharacterRecord; importedLoreCount: number } {
  const card = parseCharaCardV3Json(rawJson);
  const nfExt =
    card.data.extensions.novel_factory &&
    typeof card.data.extensions.novel_factory === 'object'
      ? (card.data.extensions.novel_factory as Record<string, unknown>)
      : {};
  const roleTierRaw = nfExt.roleTier;
  const roleTier: RoleTier =
    roleTierRaw === 'protagonist' ||
    roleTierRaw === 'major' ||
    roleTierRaw === 'supporting' ||
    roleTierRaw === 'antagonist'
      ? roleTierRaw
      : 'supporting';
  const aliases = Array.isArray(nfExt.aliases)
    ? nfExt.aliases.filter((s): s is string => typeof s === 'string')
    : [];

  return repo.transaction(() => {
    const characterId = randomUUID();
    const character = repo.upsertCharacter({
      id: characterId,
      name: card.data.name,
      aliasesJson: JSON.stringify(aliases),
      roleTier,
      coreCardV2Json: JSON.stringify(card),
      avatarPng: null,
      arcPlanJson:
        nfExt.arcPlan && typeof nfExt.arcPlan === 'object'
          ? JSON.stringify(nfExt.arcPlan)
          : '{}',
      isActive: true
    });

    const entries = card.data.character_book?.entries ?? [];
    let importedLoreCount = 0;
    for (const rawEntry of entries) {
      if (!rawEntry || typeof rawEntry !== 'object') continue;
      const e = rawEntry as Record<string, unknown>;
      const content = typeof e.content === 'string' ? e.content.trim() : '';
      if (!content) continue;
      const keys = Array.isArray(e.keys)
        ? e.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        : [];
      const secondaryKeys = Array.isArray(e.secondary_keys)
        ? e.secondary_keys.filter(
            (k): k is string => typeof k === 'string' && k.trim().length > 0
          )
        : [];
      const ext =
        e.extensions && typeof e.extensions === 'object'
          ? (e.extensions as Record<string, unknown>)
          : {};
      const nfLore =
        ext.novel_factory && typeof ext.novel_factory === 'object'
          ? (ext.novel_factory as Record<string, unknown>)
          : {};
      const rawCategory = nfLore.category;
      const category: LoreCategory =
        typeof rawCategory === 'string' && VALID_LORE_CATEGORIES.has(rawCategory as LoreCategory)
          ? (rawCategory as LoreCategory)
          : 'history';

      const timingMeta = extractTimingFields(e);
      const loreEntry: LoreEntryRecord = {
        id: randomUUID(),
        category,
        title:
          (typeof e.comment === 'string' && e.comment.trim()) ||
          (typeof e.name === 'string' && e.name.trim()) ||
          keys[0] ||
          `${card.data.name} 设定`,
        keysJson: JSON.stringify(keys),
        secondaryKeysJson: JSON.stringify(secondaryKeys),
        content,
        constant: e.constant === true,
        selective: e.selective !== false,
        insertionOrder:
          typeof e.insertion_order === 'number' && Number.isFinite(e.insertion_order)
            ? Math.floor(e.insertion_order)
            : 100,
        tokenEstimate: estimateTokenCount(content),
        unlockedChapterIndex:
          typeof options.unlockedChapterIndex === 'number'
            ? options.unlockedChapterIndex
            : 0,
        enabled: e.enabled !== false,
        ownerCharacterId: characterId,
        v2MetaJson: JSON.stringify({
          ...timingMeta,
          extensions: ext
        })
      };
      repo.upsertLoreEntry(loreEntry);
      importedLoreCount += 1;
    }

    return { character, importedLoreCount };
  });
}
