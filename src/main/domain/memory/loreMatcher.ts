import type {
  CharacterRecord,
  LoreActivationState,
  LoreEntryRecord,
  LoreTimingMeta
} from '@shared/types/domain';
import { estimateTokenCount } from './tokenCounter';

export interface LoreScanInput {
  entries: readonly LoreEntryRecord[];
  seedText: string;
  currentChapterIndex: number;
  characters?: readonly CharacterRecord[];
  maxRecursionDepth?: number;
  /** Optional temporal activation history keyed by lore entry id for sticky/cooldown evaluation. */
  activationHistory?: Readonly<Record<string, LoreActivationState>>;
}

export interface TriggeredLoreItem {
  entry: LoreEntryRecord;
  depth: number;
  matchedKeys: string[];
  tokenCount: number;
  stickyActive?: boolean;
}

export interface MatchedCharacterAlias {
  character: CharacterRecord;
  matchedTerms: string[];
}

export interface LoreMatchResult {
  constantEntries: TriggeredLoreItem[];
  dynamicEntries: TriggeredLoreItem[];
  spoilerLockedIds: string[];
  suppressedByRuleIds?: string[];
  nextActivationState?: Record<string, LoreActivationState>;
  matchedCharacters: MatchedCharacterAlias[];
}

const CLAUSE_BOUNDARY_RE = /[，。；！？、,.;!?\r\n]/;
const NEGATION_PREFIX_RE =
  /(?:不是|并非|从未去过|从未见过|早已毁灭|早已失传|已不复存在|不曾|无缘|绝非|莫提|切忌提及|不必提|不再是|没有|无所谓|根本不是)\s*$/;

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

export function parseLoreTimingMeta(v2MetaJson?: string): LoreTimingMeta {
  if (!v2MetaJson) {
    return {};
  }
  try {
    const p = JSON.parse(v2MetaJson) as Record<string, unknown>;
    const ext =
      p.extensions && typeof p.extensions === 'object'
        ? (p.extensions as Record<string, unknown>)
        : {};
    const numOrUndef = (...vals: unknown[]): number | undefined => {
      for (const v of vals) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          return Math.floor(v);
        }
      }
      return undefined;
    };
    const boolOrUndef = (...vals: unknown[]): boolean | undefined => {
      for (const v of vals) {
        if (typeof v === 'boolean') return v;
      }
      return undefined;
    };
    const strOrUndef = (...vals: unknown[]): string | undefined => {
      for (const v of vals) {
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
      return undefined;
    };
    return {
      sticky: numOrUndef(p.sticky, ext.sticky),
      cooldown: numOrUndef(p.cooldown, ext.cooldown),
      delay: numOrUndef(p.delay, ext.delay),
      inclusionGroup: strOrUndef(p.inclusion_group, p.group, ext.group),
      priority: numOrUndef(p.priority, ext.priority),
      groupWeight: numOrUndef(p.group_weight, ext.group_weight),
      preventRecursion: boolOrUndef(p.prevent_recursion, ext.prevent_recursion),
      excludeRecursion: boolOrUndef(p.exclude_recursion, ext.exclude_recursion),
      ignoreNegation: boolOrUndef(p.ignore_negation, ext.ignore_negation),
      caseSensitive: boolOrUndef(p.case_sensitive, ext.case_sensitive)
    };
  } catch {
    return {};
  }
}

function isNegatedInContext(text: string, matchStart: number): boolean {
  let clauseStart = Math.max(0, matchStart - 10);
  for (let i = matchStart - 1; i >= clauseStart; i -= 1) {
    if (CLAUSE_BOUNDARY_RE.test(text[i]!)) {
      clauseStart = i + 1;
      break;
    }
  }
  const prefix = text.slice(clauseStart, matchStart);
  return NEGATION_PREFIX_RE.test(prefix);
}

function doesKeyMatch(
  text: string,
  lowerText: string,
  key: string,
  caseSensitive: boolean,
  checkNegation: boolean
): boolean {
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
          const m = regex.exec(text);
          if (!m) return false;
          if (checkNegation && isNegatedInContext(text, m.index)) {
            return false;
          }
          return true;
        } catch {
          // Fall through to literal substring check on invalid regex syntax
        }
      }
    }
  }

  const haystack = caseSensitive ? text : lowerText;
  const needle = caseSensitive ? trimmed : trimmed.toLowerCase();
  let offset = 0;
  while (offset < haystack.length) {
    const idx = haystack.indexOf(needle, offset);
    if (idx < 0) {
      return false;
    }
    if (!checkNegation || !isNegatedInContext(text, idx)) {
      return true;
    }
    offset = idx + Math.max(1, needle.length);
  }
  return false;
}

function matchEntryKeys(
  entry: LoreEntryRecord,
  primaryText: string,
  secondaryContextText: string,
  meta: LoreTimingMeta
): string[] | null {
  const keys = parseJsonStringArray(entry.keysJson);
  if (keys.length === 0) {
    return null;
  }

  const caseSensitive = meta.caseSensitive === true;
  const checkNegation = meta.ignoreNegation !== true;
  const lowerPrimary = primaryText.toLowerCase();
  const matchedPrimary = keys.filter((key) =>
    doesKeyMatch(primaryText, lowerPrimary, key, caseSensitive, checkNegation)
  );

  if (matchedPrimary.length === 0) {
    return null;
  }

  const secondaryKeys = parseJsonStringArray(entry.secondaryKeysJson);
  if (entry.selective && secondaryKeys.length > 0) {
    const lowerSecondary = secondaryContextText.toLowerCase();
    const matchedSecondary = secondaryKeys.filter((key) =>
      doesKeyMatch(secondaryContextText, lowerSecondary, key, caseSensitive, false)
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

function applyInclusionGroups(
  items: TriggeredLoreItem[],
  metaMap: Map<string, LoreTimingMeta>,
  suppressedByRuleIds: string[]
): TriggeredLoreItem[] {
  const winnerByGroup = new Map<string, TriggeredLoreItem>();
  const nonGrouped: TriggeredLoreItem[] = [];

  for (const item of items) {
    const meta = metaMap.get(item.entry.id);
    const group = meta?.inclusionGroup;
    if (!group) {
      nonGrouped.push(item);
      continue;
    }
    const existing = winnerByGroup.get(group);
    if (!existing) {
      winnerByGroup.set(group, item);
      continue;
    }
    const existingMeta = metaMap.get(existing.entry.id);
    const candidatePriority = meta?.priority ?? meta?.groupWeight ?? -item.entry.insertionOrder;
    const existingPriority =
      existingMeta?.priority ?? existingMeta?.groupWeight ?? -existing.entry.insertionOrder;

    if (
      candidatePriority > existingPriority ||
      (candidatePriority === existingPriority &&
        item.entry.insertionOrder < existing.entry.insertionOrder)
    ) {
      suppressedByRuleIds.push(existing.entry.id);
      winnerByGroup.set(group, item);
    } else {
      suppressedByRuleIds.push(item.entry.id);
    }
  }

  const resolved = [...nonGrouped, ...winnerByGroup.values()];
  resolved.sort((a, b) => compareLoreOrder(a.entry, b.entry));
  return resolved;
}

export class LoreMatcher {
  scan(input: LoreScanInput): LoreMatchResult {
    const maxDepth = Math.max(1, input.maxRecursionDepth ?? 2);
    const activeCharMap = new Map(
      (input.characters ?? []).map((char) => [char.id, char.isActive])
    );
    const history = input.activationHistory ?? {};
    const metaMap = new Map<string, LoreTimingMeta>();

    const spoilerLockedIds: string[] = [];
    const suppressedByRuleIds: string[] = [];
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

      const meta = parseLoreTimingMeta(entry.v2MetaJson);
      metaMap.set(entry.id, meta);

      if (meta.delay && meta.delay > 0) {
        const earliest = entry.unlockedChapterIndex + meta.delay;
        if (input.currentChapterIndex < earliest) {
          suppressedByRuleIds.push(entry.id);
          continue;
        }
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
    const nextActivationState: Record<string, LoreActivationState> = { ...history };

    // Apply sticky holdovers before keyword scanning
    for (const entry of eligibleDynamic) {
      const prev = history[entry.id];
      if (!prev) {
        continue;
      }
      if (
        prev.stickyUntilChapter !== undefined &&
        input.currentChapterIndex <= prev.stickyUntilChapter &&
        input.currentChapterIndex > prev.lastActivatedChapter
      ) {
        activatedIds.add(entry.id);
        activatedDynamic.push({
          entry,
          depth: 0,
          matchedKeys: ['*sticky*'],
          tokenCount:
            entry.tokenEstimate > 0
              ? entry.tokenEstimate
              : estimateTokenCount(entry.content),
          stickyActive: true
        });
      }
    }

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
        const meta = metaMap.get(entry.id) ?? {};
        if (depth > 1 && meta.excludeRecursion) {
          suppressedByRuleIds.push(entry.id);
          continue;
        }
        const prev = history[entry.id];
        if (
          prev?.cooldownUntilChapter !== undefined &&
          input.currentChapterIndex <= prev.cooldownUntilChapter &&
          input.currentChapterIndex > prev.lastActivatedChapter
        ) {
          suppressedByRuleIds.push(entry.id);
          continue;
        }

        const matchedKeys = matchEntryKeys(
          entry,
          depth === 1 ? currentLayerText : accumulatedContextText,
          accumulatedContextText,
          meta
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

      // Respect prevent_recursion: entries flagged preventRecursion do not seed deeper hops.
      const recursible = newlyTriggered.filter(
        (item) => !metaMap.get(item.entry.id)?.preventRecursion
      );
      if (recursible.length === 0) {
        break;
      }

      const nextBuffer = recursible
        .map((item) => `${item.entry.title}\n${item.entry.content}`)
        .join('\n\n');
      currentLayerText = nextBuffer;
      accumulatedContextText = `${accumulatedContextText}\n\n${nextBuffer}`;
    }

    const filteredDynamic = applyInclusionGroups(
      activatedDynamic,
      metaMap,
      suppressedByRuleIds
    );

    // Record next sticky/cooldown state for winning dynamic entries
    for (const item of filteredDynamic) {
      if (item.stickyActive) {
        continue;
      }
      const meta = metaMap.get(item.entry.id) ?? {};
      const stickyUntil =
        meta.sticky && meta.sticky > 0
          ? input.currentChapterIndex + meta.sticky
          : undefined;
      const cooldownBase = stickyUntil ?? input.currentChapterIndex;
      const cooldownUntil =
        meta.cooldown && meta.cooldown > 0
          ? cooldownBase + meta.cooldown
          : undefined;
      nextActivationState[item.entry.id] = {
        lastActivatedChapter: input.currentChapterIndex,
        ...(stickyUntil !== undefined ? { stickyUntilChapter: stickyUntil } : {}),
        ...(cooldownUntil !== undefined ? { cooldownUntilChapter: cooldownUntil } : {})
      };
    }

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
      dynamicEntries: filteredDynamic,
      spoilerLockedIds,
      ...(suppressedByRuleIds.length > 0 ? { suppressedByRuleIds } : {}),
      nextActivationState,
      matchedCharacters
    };
  }
}
