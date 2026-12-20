import type { CharacterRecord, LoreEntryRecord } from '@shared/types/domain';
import { estimateTokenCount } from './tokenCounter';

export interface LoreScanInput {
  entries: readonly LoreEntryRecord[];
  seedText: string;
  currentChapterIndex: number;
  characters?: readonly CharacterRecord[];
  maxRecursionDepth?: number;
}

export interface TriggeredLoreItem {
  entry: LoreEntryRecord;
  depth: number;
  matchedKeys: string[];
  tokenCount: number;
}

export interface MatchedCharacterAlias {
  character: CharacterRecord;
  matchedTerms: string[];
}

export interface LoreMatchResult {
  constantEntries: TriggeredLoreItem[];
  dynamicEntries: TriggeredLoreItem[];
  spoilerLockedIds: string[];
  matchedCharacters: MatchedCharacterAlias[];
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readCaseSensitiveFromMeta(v2MetaJson?: string): boolean {
  if (!v2MetaJson) {
    return false;
  }
  try {
    const parsed = JSON.parse(v2MetaJson) as { case_sensitive?: unknown };
    return parsed.case_sensitive === true;
  } catch {
    return false;
  }
}

function doesKeyMatch(text: string, lowerText: string, key: string, caseSensitive: boolean): boolean {
  const trimmed = key.trim();
  if (!trimmed) {
    return false;
  }

  // Optional SillyTavern-style regex key: /pattern/flags
  if (trimmed.length >= 3 && trimmed.startsWith('/')) {
    const lastSlash = trimmed.lastIndexOf('/');
    if (lastSlash > 0) {
      const pattern = trimmed.slice(1, lastSlash);
      const rawFlags = trimmed.slice(lastSlash + 1);
      if (/^[gimsuy]*$/.test(rawFlags)) {
        try {
          const safeFlags = rawFlags.replace(/[gy]/g, '');
          const regex = new RegExp(pattern, safeFlags);
          return regex.test(text);
        } catch {
          // Fall through to literal substring check on invalid regex syntax
        }
      }
    }
  }

  if (caseSensitive) {
    return text.includes(trimmed);
  }
  return lowerText.includes(trimmed.toLowerCase());
}

function matchEntryKeys(
  entry: LoreEntryRecord,
  primaryText: string,
  secondaryContextText: string
): string[] | null {
  const keys = parseJsonStringArray(entry.keysJson);
  if (keys.length === 0) {
    return null;
  }

  const caseSensitive = readCaseSensitiveFromMeta(entry.v2MetaJson);
  const lowerPrimary = primaryText.toLowerCase();
  const matchedPrimary = keys.filter((key) =>
    doesKeyMatch(primaryText, lowerPrimary, key, caseSensitive)
  );

  if (matchedPrimary.length === 0) {
    return null;
  }

  const secondaryKeys = parseJsonStringArray(entry.secondaryKeysJson);
  if (entry.selective && secondaryKeys.length > 0) {
    const lowerSecondary = secondaryContextText.toLowerCase();
    const matchedSecondary = secondaryKeys.filter((key) =>
      doesKeyMatch(secondaryContextText, lowerSecondary, key, caseSensitive)
    );
    if (matchedSecondary.length === 0) {
      return null;
    }
    return [...matchedPrimary, ...matchedSecondary];
  }

  return matchedPrimary;
}

function compareLoreOrder(a: LoreEntryRecord, b: LoreEntryRecord): number {
  if (a.insertionOrder !== b.insertionOrder) {
    return a.insertionOrder - b.insertionOrder;
  }
  return a.title.localeCompare(b.title);
}

export class LoreMatcher {
  scan(input: LoreScanInput): LoreMatchResult {
    const maxDepth = Math.max(1, input.maxRecursionDepth ?? 2);
    const activeCharMap = new Map(
      (input.characters ?? []).map((char) => [char.id, char.isActive])
    );

    const spoilerLockedIds: string[] = [];
    const eligibleConstant: LoreEntryRecord[] = [];
    const eligibleDynamic: LoreEntryRecord[] = [];

    for (const entry of input.entries) {
      if (!entry.enabled) {
        continue;
      }
      if (
        entry.ownerCharacterId &&
        activeCharMap.has(entry.ownerCharacterId) &&
        activeCharMap.get(entry.ownerCharacterId) === false
      ) {
        continue;
      }
      if (entry.unlockedChapterIndex > input.currentChapterIndex) {
        spoilerLockedIds.push(entry.id);
        continue;
      }

      if (entry.constant) {
        eligibleConstant.push(entry);
      } else {
        eligibleDynamic.push(entry);
      }
    }

    eligibleConstant.sort(compareLoreOrder);
    eligibleDynamic.sort(compareLoreOrder);

    const constantEntries: TriggeredLoreItem[] = eligibleConstant.map((entry) => ({
      entry,
      depth: 0,
      matchedKeys: ['*constant*'],
      tokenCount:
        entry.tokenEstimate > 0 ? entry.tokenEstimate : estimateTokenCount(entry.content)
    }));

    const activatedDynamic: TriggeredLoreItem[] = [];
    const activatedIds = new Set<string>();

    let currentLayerText = input.seedText;
    let accumulatedContextText = input.seedText;

    for (let depth = 1; depth <= maxDepth; depth += 1) {
      if (!currentLayerText.trim()) {
        break;
      }

      const newlyTriggered: TriggeredLoreItem[] = [];

      for (const entry of eligibleDynamic) {
        if (activatedIds.has(entry.id)) {
          continue;
        }
        const matchedKeys = matchEntryKeys(
          entry,
          depth === 1 ? currentLayerText : accumulatedContextText,
          accumulatedContextText
        );
        if (matchedKeys) {
          activatedIds.add(entry.id);
          newlyTriggered.push({
            entry,
            depth,
            matchedKeys,
            tokenCount:
              entry.tokenEstimate > 0
                ? entry.tokenEstimate
                : estimateTokenCount(entry.content)
          });
        }
      }

      if (newlyTriggered.length === 0) {
        break;
      }

      activatedDynamic.push(...newlyTriggered);

      const nextBuffer = newlyTriggered
        .map((item) => `${item.entry.title}\n${item.entry.content}`)
        .join('\n\n');
      currentLayerText = nextBuffer;
      accumulatedContextText = `${accumulatedContextText}\n\n${nextBuffer}`;
    }

    activatedDynamic.sort((a, b) => compareLoreOrder(a.entry, b.entry));

    const matchedCharacters: MatchedCharacterAlias[] = [];
    const charScanText = accumulatedContextText.toLowerCase();
    for (const char of input.characters ?? []) {
      if (!char.isActive) {
        continue;
      }
      const candidates = [char.name, ...parseJsonStringArray(char.aliasesJson)];
      const matchedTerms: string[] = [];
      for (const term of candidates) {
        if (term && charScanText.includes(term.toLowerCase())) {
          matchedTerms.push(term);
        }
      }
      if (matchedTerms.length > 0) {
        matchedCharacters.push({ character: char, matchedTerms });
      }
    }

    return {
      constantEntries,
      dynamicEntries: activatedDynamic,
      spoilerLockedIds,
      matchedCharacters
    };
  }
}
