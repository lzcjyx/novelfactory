import type { ChapterRecord } from '@shared/types/domain';

export interface BatchPreviewItem {
  lineIndex: number;
  key: string;
  chapterIndex: number | null;
  chapterId: string | null;
  chapterTitle: string;
  existingWordCount: number;
  incomingWordCount: number;
  incomingExcerpt: string;
  model: string;
  status: 'ready' | 'unmatched' | 'error';
  error?: string;
}

export interface BatchJsonlPreviewResult {
  items: BatchPreviewItem[];
  readyCount: number;
  unmatchedCount: number;
  errorCount: number;
}

function parseRawBatchLine(
  line: string
): { key: string; content: string; model: string } | null {
  const parsed = JSON.parse(line) as Record<string, unknown>;
  if (typeof parsed.custom_id === 'string') {
    const resp = parsed.response as
      | { body?: { model?: string; choices?: Array<{ message?: { content?: string } }> } }
      | undefined;
    const text = resp?.body?.choices?.[0]?.message?.content;
    if (typeof text === 'string' && text.trim()) {
      return {
        key: parsed.custom_id,
        content: text.trim(),
        model: typeof resp?.body?.model === 'string' ? resp.body.model : 'batch-openai'
      };
    }
    return null;
  }
  if (typeof parsed.key === 'string') {
    const resp = parsed.response as
      | {
          modelVersion?: string;
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        }
      | undefined;
    const text = resp?.candidates?.[0]?.content?.parts
      ?.map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('');
    if (typeof text === 'string' && text.trim()) {
      return {
        key: parsed.key,
        content: text.trim(),
        model: typeof resp?.modelVersion === 'string' ? resp.modelVersion : 'batch-gemini'
      };
    }
    return null;
  }
  return null;
}

/**
 * Parses OpenAI / Gemini Batch result `.jsonl` text against current book chapters
 * so users can inspect word-count deltas and content excerpts before committing drafts.
 */
export function buildBatchJsonlPreview(
  rawJsonl: string,
  chapters: readonly Pick<ChapterRecord, 'id' | 'chapterIndex' | 'title' | 'wordCount'>[]
): BatchJsonlPreviewResult {
  const byId = new Map(chapters.map((c) => [c.id, c]));
  const byIndex = new Map(chapters.map((c) => [c.chapterIndex, c]));

  const lines = rawJsonl
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const items: BatchPreviewItem[] = [];
  let readyCount = 0;
  let unmatchedCount = 0;
  let errorCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    let parsed: { key: string; content: string; model: string } | null = null;
    try {
      parsed = parseRawBatchLine(lines[i]!);
    } catch (err) {
      errorCount += 1;
      items.push({
        lineIndex: i + 1,
        key: `line-${i + 1}`,
        chapterIndex: null,
        chapterId: null,
        chapterTitle: '解析失败',
        existingWordCount: 0,
        incomingWordCount: 0,
        incomingExcerpt: '',
        model: '—',
        status: 'error',
        error: err instanceof Error ? err.message : String(err)
      });
      continue;
    }

    if (!parsed) {
      unmatchedCount += 1;
      items.push({
        lineIndex: i + 1,
        key: `line-${i + 1}`,
        chapterIndex: null,
        chapterId: null,
        chapterTitle: '跳过空结果行',
        existingWordCount: 0,
        incomingWordCount: 0,
        incomingExcerpt: '',
        model: '—',
        status: 'unmatched',
        error: '未检测到 OpenAI / Gemini 正文载荷'
      });
      continue;
    }

    const match = parsed.key.match(/^ch-(\d+)-(.+)$/);
    const chapter =
      (match ? byId.get(match[2]!) : undefined) ??
      (match ? byIndex.get(Number(match[1])) : undefined);

    if (!chapter) {
      unmatchedCount += 1;
      items.push({
        lineIndex: i + 1,
        key: parsed.key,
        chapterIndex: match ? Number(match[1]) : null,
        chapterId: match ? match[2]! : null,
        chapterTitle: '未匹配章节',
        existingWordCount: 0,
        incomingWordCount: parsed.content.replace(/\s+/g, '').length,
        incomingExcerpt: parsed.content.replace(/\s+/g, ' ').slice(0, 64),
        model: parsed.model,
        status: 'unmatched',
        error: `未找到对应章节：${parsed.key}`
      });
      continue;
    }

    readyCount += 1;
    items.push({
      lineIndex: i + 1,
      key: parsed.key,
      chapterIndex: chapter.chapterIndex,
      chapterId: chapter.id,
      chapterTitle: chapter.title,
      existingWordCount: chapter.wordCount,
      incomingWordCount: parsed.content.replace(/\s+/g, '').length,
      incomingExcerpt: parsed.content.replace(/\s+/g, ' ').slice(0, 72),
      model: parsed.model,
      status: 'ready'
    });
  }

  return { items, readyCount, unmatchedCount, errorCount };
}
