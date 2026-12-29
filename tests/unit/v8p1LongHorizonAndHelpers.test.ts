import { describe, expect, it } from 'vitest';
import { buildBatchJsonlPreview } from '@shared/utils/batchJsonlPreview';
import {
  GITHUB_RELEASES_LATEST_URL,
  buildGitHubReleaseTagUrl,
  normalizeReleaseNotesSummary
} from '@shared/utils/updateFormatting';
import { getEvalChapters } from '../eval/fixture';

describe('V8 P1: Batch JSONL preview, updater formatting, and 10-chapter Eval fixture', () => {
  it('previews OpenAI & Gemini Batch JSONL payloads with word counts, unmatched keys, and parse errors', () => {
    const chapters = [
      { id: 'c1', chapterIndex: 1, title: '雪夜断秤', wordCount: 120 },
      { id: 'c2', chapterIndex: 2, title: '马厩血契', wordCount: 0 }
    ];
    const raw = [
      JSON.stringify({
        custom_id: 'ch-1-c1',
        response: {
          body: {
            model: 'gpt-4o-mini',
            choices: [{ message: { content: '雪夜寒风吹过街口，林渊收起铜秤。' } }]
          }
        }
      }),
      JSON.stringify({
        key: 'ch-2-c2',
        response: {
          modelVersion: 'gemini-4-hydrogen-high',
          candidates: [{ content: { parts: [{ text: '马厩门闩轰然碎裂，火把照亮长廊。' }] } }]
        }
      }),
      JSON.stringify({
        custom_id: 'ch-99-missing',
        response: { body: { choices: [{ message: { content: '未匹配文本' } }] } }
      }),
      '{bad-json'
    ].join('\n');

    const preview = buildBatchJsonlPreview(raw, chapters);
    expect(preview.readyCount).toBe(2);
    expect(preview.unmatchedCount).toBe(1);
    expect(preview.errorCount).toBe(1);
    expect(preview.items[0]).toMatchObject({
      status: 'ready',
      chapterId: 'c1',
      existingWordCount: 120,
      model: 'gpt-4o-mini'
    });
    expect(preview.items[1]).toMatchObject({
      status: 'ready',
      chapterId: 'c2',
      existingWordCount: 0,
      model: 'gemini-4-hydrogen-high'
    });
  });

  it('normalizes HTML and array releaseNotes safely and formats GitHub Release URLs', () => {
    expect(buildGitHubReleaseTagUrl('v0.9.0')).toBe(
      'https://github.com/lzcjyx/novelfactory/releases/tag/v0.9.0'
    );
    expect(buildGitHubReleaseTagUrl('')).toBe(GITHUB_RELEASES_LATEST_URL);

    const htmlNote = '<h3>更新亮点</h3><ul><li>新增 <b>DNA 钩子保护</b></li><li>修复 #185</li></ul>';
    const text = normalizeReleaseNotesSummary(htmlNote);
    expect(text).toContain('更新亮点');
    expect(text).toContain('DNA 钩子保护');
    expect(text).not.toContain('<');

    const arrNote = normalizeReleaseNotesSummary([{ version: '0.9.0', note: '条目A' }, { version: '0.8.0', note: '条目B' }]);
    expect(arrNote).toBe('条目A\n条目B');
    expect(normalizeReleaseNotesSummary('x'.repeat(800), 100)?.length).toBe(101);
  });

  it('provides 10 cohesive Eval chapters spanning ch1 seeds to ch8-10 resolution', () => {
    const ch10 = getEvalChapters(10);
    expect(ch10).toHaveLength(10);
    expect(ch10.map((c) => c.chapterIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(ch10[7]!.mockDraft).toContain('老铜秤');
    expect(ch10[8]!.mockDraft).toContain('副牌');
    expect(ch10[9]!.mockDraft).toContain('暗红印泥');
  });
});
