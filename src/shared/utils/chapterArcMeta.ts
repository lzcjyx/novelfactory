import type {
  ChapterForeshadowingAction,
  ChapterRecord,
  ForeshadowingRecord,
  VolumeRecord
} from '@shared/types/domain';

export interface ResolvedChapterArcMeta {
  chapterHook: string;
  featuredCharacterNames: string[];
  foreshadowingActions: ChapterForeshadowingAction[];
  source: 'chapter_columns' | 'volume_outline_fallback' | 'empty';
}

function parseJsonSafe(raw: string | undefined | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .filter((item): item is string => typeof item === 'string')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function normalizeForeshadowingActions(raw: unknown): ChapterForeshadowingAction[] {
  if (!Array.isArray(raw)) return [];
  const out: ChapterForeshadowingAction[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { action?: unknown; title?: unknown; note?: unknown };
    const action = obj.action;
    if (action !== 'plant' && action !== 'hint' && action !== 'resolve') continue;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    if (!title) continue;
    const note = typeof obj.note === 'string' ? obj.note.trim() : '';
    out.push({ action, title, ...(note ? { note } : {}) });
  }
  return out;
}

function findLegacyVolumeEntry(
  volume: Pick<VolumeRecord, 'outlineJson'> | null | undefined,
  chapterIndex: number
): Record<string, unknown> | null {
  if (!volume?.outlineJson) return null;
  const parsed = parseJsonSafe(volume.outlineJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const chapters = (parsed as { chapters?: unknown }).chapters;
  if (!Array.isArray(chapters)) return null;
  const found = chapters.find(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      (entry as { chapter_index?: unknown }).chapter_index === chapterIndex
  );
  return found && typeof found === 'object' ? (found as Record<string, unknown>) : null;
}

/**
 * Resolves structured chapter outline metadata from SQLite v6 columns first,
 * falling back seamlessly to legacy `volume.outlineJson.chapters` entries.
 */
export function resolveChapterArcMeta(
  chapter: Pick<
    ChapterRecord,
    | 'chapterIndex'
    | 'chapterHook'
    | 'featuredCharactersJson'
    | 'foreshadowingActionsJson'
  >,
  volume?: Pick<VolumeRecord, 'outlineJson'> | null
): ResolvedChapterArcMeta {
  const colHook = typeof chapter.chapterHook === 'string' ? chapter.chapterHook.trim() : '';
  const colChars = normalizeStringArray(parseJsonSafe(chapter.featuredCharactersJson));
  const colActions = normalizeForeshadowingActions(
    parseJsonSafe(chapter.foreshadowingActionsJson)
  );

  const hasAnyColumnData =
    colHook.length > 0 || colChars.length > 0 || colActions.length > 0;
  if (hasAnyColumnData) {
    return {
      chapterHook: colHook,
      featuredCharacterNames: colChars,
      foreshadowingActions: colActions,
      source: 'chapter_columns'
    };
  }

  const legacy = findLegacyVolumeEntry(volume, chapter.chapterIndex);
  if (legacy) {
    const legacyHook =
      typeof legacy.chapter_hook === 'string' ? legacy.chapter_hook.trim() : '';
    const legacyChars = normalizeStringArray(legacy.featured_character_names);
    const legacyActions = normalizeForeshadowingActions(legacy.foreshadowing_actions);
    if (legacyHook || legacyChars.length > 0 || legacyActions.length > 0) {
      return {
        chapterHook: legacyHook,
        featuredCharacterNames: legacyChars,
        foreshadowingActions: legacyActions,
        source: 'volume_outline_fallback'
      };
    }
  }

  return {
    chapterHook: '',
    featuredCharacterNames: [],
    foreshadowingActions: [],
    source: 'empty'
  };
}

function normalizeTitle(title: string): string {
  return title.replace(/[\s《》「」"'·]/g, '').toLowerCase();
}

export function findMatchingForeshadowingAction(
  entryTitle: string,
  actions: readonly ChapterForeshadowingAction[]
): ChapterForeshadowingAction | null {
  const normEntry = normalizeTitle(entryTitle);
  if (!normEntry) return null;
  for (const act of actions) {
    const normAct = normalizeTitle(act.title);
    if (!normAct) continue;
    if (normEntry === normAct || normEntry.includes(normAct) || normAct.includes(normEntry)) {
      return act;
    }
  }
  return null;
}

/**
 * Non-blocking post-chapter verification helper: reports planned foreshadowing actions
 * that do not appear reflected in the foreshadowing ledger yet.
 */
export function computeUnfulfilledForeshadowingActions(
  chapterIndex: number,
  actions: readonly ChapterForeshadowingAction[],
  ledger: readonly ForeshadowingRecord[]
): ChapterForeshadowingAction[] {
  if (actions.length === 0) return [];
  const pending: ChapterForeshadowingAction[] = [];
  for (const act of actions) {
    const matched = ledger.find((entry) => {
      if (act.action === 'plant' && entry.plantedChapterIndex !== chapterIndex) return false;
      const normEntry = normalizeTitle(entry.title);
      const normAct = normalizeTitle(act.title);
      if (!normEntry || !normAct) return false;
      return normEntry === normAct || normEntry.includes(normAct) || normAct.includes(normEntry);
    });
    if (act.action === 'resolve') {
      if (!matched || matched.status !== 'resolved') {
        pending.push(act);
      }
    } else if (act.action === 'hint') {
      if (
        !matched ||
        (matched.status !== 'resolved' &&
          matched.lastReferencedChapter < chapterIndex)
      ) {
        pending.push(act);
      }
    } else if (act.action === 'plant') {
      if (!matched) {
        pending.push(act);
      }
    }
  }
  return pending;
}

export function formatForeshadowingActionsEditorText(
  actions: readonly ChapterForeshadowingAction[]
): string {
  return actions
    .map((a) => `${a.action}:${a.title}${a.note ? `:${a.note}` : ''}`)
    .join('\n');
}

export function parseForeshadowingActionsEditorText(
  rawText: string
): ChapterForeshadowingAction[] {
  const out: ChapterForeshadowingAction[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/[:：]/);
    const first = (parts[0] ?? '').trim().toLowerCase();
    let action: ChapterForeshadowingAction['action'] = 'hint';
    let title = '';
    let note = '';
    if (first === 'plant' || first === '埋' || first === '埋设') {
      action = 'plant';
      title = (parts[1] ?? '').trim();
      note = parts.slice(2).join(':').trim();
    } else if (first === 'hint' || first === '推' || first === '推进' || first === '暗示') {
      action = 'hint';
      title = (parts[1] ?? '').trim();
      note = parts.slice(2).join(':').trim();
    } else if (first === 'resolve' || first === '收' || first === '回收') {
      action = 'resolve';
      title = (parts[1] ?? '').trim();
      note = parts.slice(2).join(':').trim();
    } else {
      title = parts[0]!.trim();
      note = parts.slice(1).join(':').trim();
    }
    if (title) {
      out.push({ action, title, ...(note ? { note } : {}) });
    }
  }
  return out;
}
