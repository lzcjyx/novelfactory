import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildReplacementPlan,
  findLiteralOccurrences,
  replaceLiteralOccurrences,
  searchChapters
} from '@main/domain/search';
import type { ChapterRecord, VolumeRecord } from '@shared/types/domain';

function makeVolume(id: string, volumeIndex: number, title: string): VolumeRecord {
  return {
    id,
    bookId: 'b-1',
    volumeIndex,
    title,
    arcGoal: '',
    outlineJson: '{}',
    outlineStatus: 'approved',
    summaryText: '',
    budgetLimitUsd: null
  };
}

function makeChapter(overrides: Partial<ChapterRecord> & { id: string; chapterIndex: number; title: string }): ChapterRecord {
  return {
    volumeId: 'v-1',
    outlineBrief: '',
    beatsJson: '[]',
    activeVersionId: null,
    status: 'finalized',
    summaryShort: '',
    wordCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  };
}

describe('Cross-Chapter Search & Replace (Pure Domain)', () => {
  it('keeps src/main/domain/search free of forbidden infra/SDK imports', () => {
    const file = readFileSync(
      resolve(process.cwd(), 'src/main/domain/search/crossChapterSearch.ts'),
      'utf8'
    );
    expect(file).not.toMatch(
      /from\s+['"](?:electron|better-sqlite3|@google\/genai|openai|@main\/infra|@main\/app)/
    );
  });

  it('performs non-overlapping literal matching and case sensitivity toggles', () => {
    expect(findLiteralOccurrences('aaa', 'aa', true)).toEqual([{ index: 0, length: 2 }]);
    expect(findLiteralOccurrences('QingYun 青云宗 qingyun', 'qingyun', true)).toEqual([
      { index: 12, length: 7 }
    ]);
    expect(findLiteralOccurrences('QingYun 青云宗 qingyun', 'qingyun', false)).toEqual([
      { index: 0, length: 7 },
      { index: 12, length: 7 }
    ]);
    expect(replaceLiteralOccurrences('青云宗弟子拜入青云宗', '青云宗', '太玄宗')).toEqual({
      result: '太玄宗弟子拜入太玄宗',
      count: 2
    });
    expect(replaceLiteralOccurrences('Regex.*Test (a+b)', '.*Test (a+b)', 'Safe')).toEqual({
      result: 'RegexSafe',
      count: 1
    });
  });

  it('rejects empty/whitespace queries and identical no-op replacements', () => {
    expect(() =>
      searchChapters({
        volumes: [],
        chapters: [],
        activeContentByVersionId: new Map(),
        query: '   '
      })
    ).toThrow(/空白/);

    expect(() =>
      buildReplacementPlan({
        chapters: [],
        activeContentByVersionId: new Map(),
        query: '林渊',
        replaceWith: '林渊',
        matchCase: true,
        selectedChapterIds: ['c1']
      })
    ).toThrow(/完全相同/);
  });

  it('searches across prose/title/outline with snippet truncation limits', () => {
    const vols = [makeVolume('v-1', 1, '卷一')];
    const chapters = [
      makeChapter({
        id: 'c1',
        chapterIndex: 1,
        title: '初入青云宗',
        outlineBrief: '林渊前往青云宗外门报到',
        activeVersionId: 'ver-1',
        wordCount: 50
      }),
      makeChapter({
        id: 'c2',
        chapterIndex: 2,
        title: '山门试炼',
        outlineBrief: '炼气期大比',
        activeVersionId: 'ver-2',
        wordCount: 50
      })
    ];
    const contents = new Map<string, string>([
      ['ver-1', '青云宗 '.repeat(8).trim()],
      ['ver-2', '炼气期巅峰修士看着青云宗方向。']
    ]);

    const proseOnly = searchChapters({
      volumes: vols,
      chapters,
      activeContentByVersionId: contents,
      query: '青云宗',
      includeTitles: false,
      includeOutlines: false,
      maxSnippetsPerChapter: 3
    });
    expect(proseOnly.totalChaptersMatched).toBe(2);
    expect(proseOnly.totalMatches).toBe(9);
    expect(proseOnly.hits[0]?.titleMatches).toBe(0);
    expect(proseOnly.hits[0]?.outlineMatches).toBe(0);
    expect(proseOnly.hits[0]?.snippets).toHaveLength(3);
    expect(proseOnly.hits[0]?.truncatedSnippets).toBe(5);

    const allFields = searchChapters({
      volumes: vols,
      chapters,
      activeContentByVersionId: contents,
      query: '青云宗',
      includeTitles: true,
      includeOutlines: true,
      maxSnippetsPerChapter: 10
    });
    expect(allFields.hits[0]?.titleMatches).toBe(1);
    expect(allFields.hits[0]?.outlineMatches).toBe(1);
    expect(allFields.hits[0]?.proseMatches).toBe(8);
    expect(allFields.totalMatches).toBe(11);
  });

  it('skips chapters whose activeVersionId changed since preview and allows case-only or deletion replacement', () => {
    const ch1 = makeChapter({
      id: 'c1',
      chapterIndex: 1,
      title: '旧宗门',
      activeVersionId: 'ver-2' // drifted from previewed ver-1
    });
    const ch2 = makeChapter({
      id: 'c2',
      chapterIndex: 2,
      title: '炼气期入门',
      activeVersionId: 'ver-20'
    });
    const contents = new Map<string, string>([
      ['ver-2', '林渊踏出青云宗。'],
      ['ver-20', '林渊停留在炼气期，宗门是青云宗。']
    ]);

    const plan = buildReplacementPlan({
      chapters: [ch1, ch2],
      activeContentByVersionId: contents,
      query: '青云宗',
      replaceWith: '太玄宗',
      selectedChapterIds: ['c1', 'c2'],
      expectedVersionIds: {
        c1: 'ver-1', // stale!
        c2: 'ver-20'
      }
    });
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]?.chapterId).toBe('c1');
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]?.nextProse).toBe('林渊停留在炼气期，宗门是太玄宗。');

    // Case-fix replacement works when matchCase = false
    const casePlan = buildReplacementPlan({
      chapters: [makeChapter({ id: 'c3', chapterIndex: 3, title: 'T', activeVersionId: 'v3' })],
      activeContentByVersionId: new Map([['v3', 'abc and Abc']]),
      query: 'abc',
      replaceWith: 'ABC',
      matchCase: false,
      selectedChapterIds: ['c3']
    });
    expect(casePlan.totalReplacements).toBe(2);
    expect(casePlan.updates[0]?.nextProse).toBe('ABC and ABC');

    // Deletion (empty replacement)
    const delPlan = buildReplacementPlan({
      chapters: [ch2],
      activeContentByVersionId: contents,
      query: '炼气期',
      replaceWith: '',
      includeTitles: true,
      selectedChapterIds: ['c2']
    });
    expect(delPlan.updates[0]?.nextTitle).toBe('入门');
    expect(delPlan.updates[0]?.nextProse).toBe('林渊停留在，宗门是青云宗。');
  });

  it('skips chapters when title deletion would leave an empty title and handles Unicode length-expanding case folding', () => {
    const onlyTitle = makeChapter({
      id: 'c-title',
      chapterIndex: 1,
      title: '青云宗',
      outlineBrief: '保持',
      activeVersionId: 'v-t'
    });
    const plan = buildReplacementPlan({
      chapters: [onlyTitle],
      activeContentByVersionId: new Map([['v-t', '青云宗山门']]),
      query: '青云宗',
      replaceWith: '',
      includeTitles: true,
      selectedChapterIds: ['c-title']
    });
    expect(plan.updates).toHaveLength(0);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]?.reason).toMatch(/标题为空/);

    // 'İ' (length 1) lowercases to 'i\u0307' (length 2) — verify original indices stay aligned
    const sample = 'prefix İX suffix';
    const hits = findLiteralOccurrences(sample, 'i\u0307x', false);
    expect(hits).toEqual([{ index: 7, length: 2 }]);
    expect(replaceLiteralOccurrences(sample, 'i\u0307x', 'OK', false)).toEqual({
      result: 'prefix OK suffix',
      count: 1
    });
  });
});
