import type {
  ChapterRecord,
  CrossChapterMatchSnippet,
  CrossChapterSearchHit,
  CrossChapterSearchResult,
  SearchMatchField,
  VolumeRecord
} from '@shared/types/domain';

export interface LiteralOccurrence {
  index: number;
  length: number;
}

export interface SearchChaptersInput {
  volumes: readonly VolumeRecord[];
  chapters: readonly ChapterRecord[];
  activeContentByVersionId: ReadonlyMap<string, string>;
  query: string;
  matchCase?: boolean;
  includeTitles?: boolean;
  includeOutlines?: boolean;
  maxSnippetsPerChapter?: number;
  snippetContextChars?: number;
}

export interface ReplacementPlanChapter {
  chapter: ChapterRecord;
  previousVersionId: string | null;
  proseChanged: boolean;
  nextProse: string | null;
  proseReplacements: number;
  titleChanged: boolean;
  nextTitle: string;
  titleReplacements: number;
  outlineChanged: boolean;
  nextOutlineBrief: string;
  outlineReplacements: number;
  totalReplacements: number;
}

export interface ReplacementPlan {
  query: string;
  replaceWith: string;
  matchCase: boolean;
  includeTitles: boolean;
  includeOutlines: boolean;
  updates: ReplacementPlanChapter[];
  skipped: Array<{ chapterId: string; chapterIndex: number; reason: string }>;
  totalReplacements: number;
}

export interface BuildReplacementPlanInput {
  chapters: readonly ChapterRecord[];
  activeContentByVersionId: ReadonlyMap<string, string>;
  query: string;
  replaceWith: string;
  matchCase?: boolean;
  includeTitles?: boolean;
  includeOutlines?: boolean;
  selectedChapterIds: readonly string[];
  expectedVersionIds?: Readonly<Record<string, string | null>>;
}

function validateSearchQuery(rawQuery: string): string {
  if (!rawQuery || rawQuery.trim().length === 0) {
    throw new Error('查找词不能为空或仅包含空白字符。');
  }
  if (rawQuery.length > 200) {
    throw new Error('查找词长度不能超过 200 个字符。');
  }
  return rawQuery;
}

function buildLowercaseWithOffsets(text: string): {
  lower: string;
  unitToOrigStart: number[];
  unitToOrigEnd: number[];
} {
  let lower = '';
  const unitToOrigStart: number[] = [];
  const unitToOrigEnd: number[] = [];
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const chLen = cp > 0xffff ? 2 : 1;
    const folded = text.slice(i, i + chLen).toLowerCase();
    for (let j = 0; j < folded.length; j += 1) {
      unitToOrigStart.push(i);
      unitToOrigEnd.push(i + chLen);
    }
    lower += folded;
    i += chLen;
  }
  return { lower, unitToOrigStart, unitToOrigEnd };
}

/**
 * Finds non-overlapping literal occurrences using simple substring scanning
 * (no regex, preventing ReDoS and accidental wildcard replacement).
 */
export function findLiteralOccurrences(
  text: string,
  query: string,
  matchCase = true
): LiteralOccurrence[] {
  if (!text || !query) {
    return [];
  }
  const haystack = matchCase ? text : text.toLowerCase();
  const needle = matchCase ? query : query.toLowerCase();
  if (needle.length === 0) {
    return [];
  }

  // Fallback to exact UTF-16 offset mapping when case-folding changes string length (e.g. 'İ' -> 'i\u0307').
  if (!matchCase && haystack.length !== text.length) {
    const mapped = buildLowercaseWithOffsets(text);
    const hits: LiteralOccurrence[] = [];
    let cursor = 0;
    while (cursor <= mapped.lower.length - needle.length) {
      const idx = mapped.lower.indexOf(needle, cursor);
      if (idx === -1) {
        break;
      }
      const origStart = mapped.unitToOrigStart[idx]!;
      const origEnd = mapped.unitToOrigEnd[idx + needle.length - 1]!;
      hits.push({ index: origStart, length: origEnd - origStart });
      cursor = idx + needle.length;
    }
    return hits;
  }

  const hits: LiteralOccurrence[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx === -1) {
      break;
    }
    hits.push({ index: idx, length: matchCase ? query.length : needle.length });
    cursor = idx + needle.length;
  }
  return hits;
}

export function replaceLiteralOccurrences(
  text: string,
  query: string,
  replaceWith: string,
  matchCase = true
): { result: string; count: number } {
  const occurrences = findLiteralOccurrences(text, query, matchCase);
  if (occurrences.length === 0) {
    return { result: text, count: 0 };
  }

  const parts: string[] = [];
  let lastIdx = 0;
  for (const occ of occurrences) {
    parts.push(text.slice(lastIdx, occ.index));
    parts.push(replaceWith);
    lastIdx = occ.index + occ.length;
  }
  parts.push(text.slice(lastIdx));

  return { result: parts.join(''), count: occurrences.length };
}

function buildSnippet(
  text: string,
  occ: LiteralOccurrence,
  field: SearchMatchField,
  contextChars: number
): CrossChapterMatchSnippet {
  const start = Math.max(0, occ.index - contextChars);
  const end = Math.min(text.length, occ.index + occ.length + contextChars);
  const rawBefore = text.slice(start, occ.index).replace(/\r?\n/g, ' ');
  const matchText = text.slice(occ.index, occ.index + occ.length);
  const rawAfter = text.slice(occ.index + occ.length, end).replace(/\r?\n/g, ' ');
  return {
    field,
    index: occ.index,
    matchLength: occ.length,
    before: `${start > 0 ? '…' : ''}${rawBefore}`,
    matchText,
    after: `${rawAfter}${end < text.length ? '…' : ''}`
  };
}

export function searchChapters(input: SearchChaptersInput): CrossChapterSearchResult {
  const query = validateSearchQuery(input.query);
  const matchCase = input.matchCase ?? true;
  const includeTitles = input.includeTitles ?? false;
  const includeOutlines = input.includeOutlines ?? false;
  const maxSnippetsPerChapter = input.maxSnippetsPerChapter ?? 5;
  const snippetContextChars = input.snippetContextChars ?? 24;

  const volumeById = new Map(input.volumes.map((v) => [v.id, v]));
  const sortedChapters = [...input.chapters].sort((a, b) => a.chapterIndex - b.chapterIndex);

  const hits: CrossChapterSearchHit[] = [];
  let totalMatches = 0;

  for (const chapter of sortedChapters) {
    const prose = chapter.activeVersionId
      ? (input.activeContentByVersionId.get(chapter.activeVersionId) ?? '')
      : '';
    const titleOccs = includeTitles
      ? findLiteralOccurrences(chapter.title, query, matchCase)
      : [];
    const outlineOccs = includeOutlines
      ? findLiteralOccurrences(chapter.outlineBrief, query, matchCase)
      : [];
    const proseOccs = prose
      ? findLiteralOccurrences(prose, query, matchCase)
      : [];

    const chTotal = titleOccs.length + outlineOccs.length + proseOccs.length;
    if (chTotal === 0) {
      continue;
    }

    const snippets: CrossChapterMatchSnippet[] = [];
    const appendSnippets = (
      text: string,
      occs: LiteralOccurrence[],
      field: SearchMatchField
    ) => {
      for (const occ of occs) {
        if (snippets.length >= maxSnippetsPerChapter) {
          break;
        }
        snippets.push(buildSnippet(text, occ, field, snippetContextChars));
      }
    };

    appendSnippets(chapter.title, titleOccs, 'title');
    appendSnippets(chapter.outlineBrief, outlineOccs, 'outline');
    appendSnippets(prose, proseOccs, 'prose');

    const vol = volumeById.get(chapter.volumeId);
    hits.push({
      chapterId: chapter.id,
      volumeId: chapter.volumeId,
      volumeIndex: vol?.volumeIndex ?? 0,
      volumeTitle: vol?.title ?? '未分卷',
      chapterIndex: chapter.chapterIndex,
      chapterTitle: chapter.title,
      status: chapter.status,
      activeVersionId: chapter.activeVersionId,
      wordCount: chapter.wordCount,
      proseMatches: proseOccs.length,
      titleMatches: titleOccs.length,
      outlineMatches: outlineOccs.length,
      totalMatches: chTotal,
      snippets,
      truncatedSnippets: Math.max(0, chTotal - snippets.length)
    });
    totalMatches += chTotal;
  }

  return {
    query,
    matchCase,
    includeTitles,
    includeOutlines,
    totalChaptersMatched: hits.length,
    totalMatches,
    hits
  };
}

export function buildReplacementPlan(input: BuildReplacementPlanInput): ReplacementPlan {
  const query = validateSearchQuery(input.query);
  const replaceWith = input.replaceWith;
  if (replaceWith.length > 200) {
    throw new Error('替换词长度不能超过 200 个字符。');
  }
  const matchCase = input.matchCase ?? true;
  if (matchCase && query === replaceWith) {
    throw new Error('查找词与替换词完全相同，无需执行替换。');
  }
  const includeTitles = input.includeTitles ?? false;
  const includeOutlines = input.includeOutlines ?? false;

  const selectedIds = new Set(input.selectedChapterIds);
  const chapterById = new Map(input.chapters.map((c) => [c.id, c]));
  const updates: ReplacementPlanChapter[] = [];
  const skipped: Array<{ chapterId: string; chapterIndex: number; reason: string }> = [];
  let totalReplacements = 0;

  for (const chapterId of selectedIds) {
    const chapter = chapterById.get(chapterId);
    if (!chapter) {
      skipped.push({ chapterId, chapterIndex: 0, reason: '章节不存在或已被删除' });
      continue;
    }

    if (
      input.expectedVersionIds &&
      Object.prototype.hasOwnProperty.call(input.expectedVersionIds, chapterId)
    ) {
      const expected = input.expectedVersionIds[chapterId] ?? null;
      const actual = chapter.activeVersionId ?? null;
      if (expected !== actual) {
        skipped.push({
          chapterId,
          chapterIndex: chapter.chapterIndex,
          reason: '章节正文在预览后已发生变更，已跳过以防覆盖'
        });
        continue;
      }
    }

    const prose = chapter.activeVersionId
      ? (input.activeContentByVersionId.get(chapter.activeVersionId) ?? '')
      : '';
    const proseRes = prose
      ? replaceLiteralOccurrences(prose, query, replaceWith, matchCase)
      : { result: prose, count: 0 };
    const titleRes = includeTitles
      ? replaceLiteralOccurrences(chapter.title, query, replaceWith, matchCase)
      : { result: chapter.title, count: 0 };
    const outlineRes = includeOutlines
      ? replaceLiteralOccurrences(chapter.outlineBrief, query, replaceWith, matchCase)
      : { result: chapter.outlineBrief, count: 0 };

    const proseChanged = proseRes.count > 0 && proseRes.result !== prose;
    const titleChanged = titleRes.count > 0 && titleRes.result !== chapter.title;
    const outlineChanged =
      outlineRes.count > 0 && outlineRes.result !== chapter.outlineBrief;

    if (titleChanged && titleRes.result.trim().length === 0) {
      skipped.push({
        chapterId: chapter.id,
        chapterIndex: chapter.chapterIndex,
        reason: '替换会导致章节标题为空，已跳过该章'
      });
      continue;
    }

    const chReplacements =
      (proseChanged ? proseRes.count : 0) +
      (titleChanged ? titleRes.count : 0) +
      (outlineChanged ? outlineRes.count : 0);

    if (chReplacements === 0) {
      continue;
    }

    updates.push({
      chapter,
      previousVersionId: chapter.activeVersionId,
      proseChanged,
      nextProse: proseChanged ? proseRes.result : null,
      proseReplacements: proseChanged ? proseRes.count : 0,
      titleChanged,
      nextTitle: titleChanged ? titleRes.result : chapter.title,
      titleReplacements: titleChanged ? titleRes.count : 0,
      outlineChanged,
      nextOutlineBrief: outlineChanged ? outlineRes.result : chapter.outlineBrief,
      outlineReplacements: outlineChanged ? outlineRes.count : 0,
      totalReplacements: chReplacements
    });
    totalReplacements += chReplacements;
  }

  updates.sort((a, b) => a.chapter.chapterIndex - b.chapter.chapterIndex);

  return {
    query,
    replaceWith,
    matchCase,
    includeTitles,
    includeOutlines,
    updates,
    skipped,
    totalReplacements
  };
}
