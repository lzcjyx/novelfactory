import { createHash } from 'node:crypto';
import { EXPORT_PLATFORM_PRESETS } from '@shared/presets/exportPresets';
import type {
  BookRecord,
  ChapterRecord,
  ExportPlatformPreset,
  ExportPreflightWarning,
  VolumeRecord
} from '@shared/types/domain';

export interface ResolvedExportChapter {
  volume: VolumeRecord;
  chapter: ChapterRecord;
  contentMd: string;
}

export interface GroupedVolume {
  volume: VolumeRecord;
  chapters: ResolvedExportChapter[];
  wordCount: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function stripControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

export function escapeXml(raw: string): string {
  return stripControlChars(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function toUrnUuid(seed: string, existingUuid?: string): string {
  if (existingUuid && UUID_REGEX.test(existingUuid)) {
    return `urn:uuid:${existingUuid.toLowerCase()}`;
  }
  const hash = createHash('sha256').update(seed, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50; // RFC 4122 v5-shaped version nibble
  hash[8] = (hash[8]! & 0x3f) | 0x80; // RFC 4122 variant 10xx
  const hex = hash.subarray(0, 16).toString('hex');
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

/**
 * Balanced stack-based `*` emphasis renderer operating on already XML-escaped text.
 * Guarantees strictly nested, well-formed XHTML tags (`<strong>`/`<em>`) even for
 * `***bold-italic***` or overlapping delimiters, and leaves spaced asterisks untouched.
 */
function renderEmphasisSegment(escaped: string): string {
  const tokens: Array<{ count: number; canOpen: boolean; canClose: boolean; outIdx: number }> = [];
  const pieces: string[] = [];

  let i = 0;
  while (i < escaped.length) {
    if (escaped[i] !== '*') {
      const start = i;
      while (i < escaped.length && escaped[i] !== '*') i += 1;
      pieces.push(escaped.slice(start, i));
      continue;
    }
    const start = i;
    while (i < escaped.length && escaped[i] === '*') i += 1;
    const count = i - start;
    const prev = start > 0 ? escaped[start - 1] : undefined;
    const next = i < escaped.length ? escaped[i] : undefined;
    tokens.push({
      count,
      canOpen: !isWhitespaceChar(next),
      canClose: !isWhitespaceChar(prev),
      outIdx: pieces.length
    });
    pieces.push(escaped.slice(start, i));
  }

  const remaining = tokens.map((d) => d.count);
  const openTags = tokens.map(() => '');
  const closeTags = tokens.map(() => '');
  const stack: number[] = [];

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!;
    if (token.canClose && remaining[idx]! > 0) {
      while (remaining[idx]! > 0) {
        let matchStackPos = -1;
        for (let s = stack.length - 1; s >= 0; s -= 1) {
          if (remaining[stack[s]!]! > 0) {
            matchStackPos = s;
            break;
          }
        }
        if (matchStackPos < 0) break;

        const opIdx = stack[matchStackPos]!;
        const useStrong = remaining[opIdx]! >= 2 && remaining[idx]! >= 2;
        const step = useStrong ? 2 : 1;
        const tag = useStrong ? 'strong' : 'em';

        while (stack.length - 1 > matchStackPos) {
          stack.pop();
        }

        openTags[opIdx] = `<${tag}>${openTags[opIdx]}`;
        closeTags[idx] = `${closeTags[idx]}</${tag}>`;
        remaining[opIdx]! -= step;
        remaining[idx]! -= step;
        if (remaining[opIdx]! === 0) {
          stack.pop();
        }
      }
    }
    if (token.canOpen && remaining[idx]! > 0) {
      stack.push(idx);
    }
  }

  for (let idx = 0; idx < tokens.length; idx += 1) {
    pieces[tokens[idx]!.outIdx] = `${closeTags[idx]}${'*'.repeat(remaining[idx]!)}${openTags[idx]}`;
  }
  return pieces.join('');
}

function tokenizeInlineCode(raw: string): {
  masked: string;
  restore: (text: string, renderCode: (code: string) => string) => string;
} {
  let sentinel = 'NFCODEPH';
  while (raw.includes(sentinel)) {
    sentinel += 'X';
  }
  const codes: string[] = [];
  const out: string[] = [];
  let i = 0;

  while (i < raw.length) {
    const tick = raw.indexOf('`', i);
    if (tick === -1) {
      out.push(raw.slice(i));
      break;
    }
    let tickEnd = tick;
    while (tickEnd < raw.length && raw[tickEnd] === '`') tickEnd += 1;
    const fence = raw.slice(tick, tickEnd);
    let closePos = -1;
    let search = tickEnd;
    while (search < raw.length) {
      const next = raw.indexOf(fence, search);
      if (next === -1) break;
      const beforeOk = raw[next - 1] !== '`';
      const afterOk = raw[next + fence.length] !== '`';
      if (beforeOk && afterOk) {
        closePos = next;
        break;
      }
      search = next + 1;
      while (search < raw.length && raw[search] === '`') search += 1;
    }
    const codeBody = closePos === -1 ? '' : raw.slice(tickEnd, closePos);
    if (closePos === -1 || codeBody.length === 0) {
      out.push(raw.slice(i, tickEnd));
      i = tickEnd;
    } else {
      out.push(raw.slice(i, tick));
      const tokenId = codes.length;
      codes.push(codeBody);
      out.push(`${sentinel}${tokenId}END`);
      i = closePos + fence.length;
    }
  }

  const restoreRegex = new RegExp(`${sentinel}(\\d+)END`, 'g');
  return {
    masked: out.join(''),
    restore: (text, renderCode) =>
      text.replace(restoreRegex, (_m, idxStr: string) => renderCode(codes[Number(idxStr)]!))
  };
}

function renderInlineMarkdownXhtml(raw: string): string {
  const cleaned = stripControlChars(raw);
  const { masked, restore } = tokenizeInlineCode(cleaned);
  const rendered = renderEmphasisSegment(escapeXml(masked));
  return restore(rendered, (code) => `<code>${escapeXml(code)}</code>`);
}

function stripEmphasisMarkersForTxt(raw: string): string {
  const tokens: Array<{ count: number; canOpen: boolean; canClose: boolean; outIdx: number }> = [];
  const pieces: string[] = [];

  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '*') {
      const start = i;
      while (i < raw.length && raw[i] !== '*') i += 1;
      pieces.push(raw.slice(start, i));
      continue;
    }
    const start = i;
    while (i < raw.length && raw[i] === '*') i += 1;
    const prev = start > 0 ? raw[start - 1] : undefined;
    const next = i < raw.length ? raw[i] : undefined;
    tokens.push({
      count: i - start,
      canOpen: !isWhitespaceChar(next),
      canClose: !isWhitespaceChar(prev),
      outIdx: pieces.length
    });
    pieces.push(raw.slice(start, i));
  }

  const remaining = tokens.map((d) => d.count);
  const stack: number[] = [];
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!;
    if (token.canClose && remaining[idx]! > 0) {
      while (remaining[idx]! > 0) {
        let matchStackPos = -1;
        for (let s = stack.length - 1; s >= 0; s -= 1) {
          if (remaining[stack[s]!]! > 0) {
            matchStackPos = s;
            break;
          }
        }
        if (matchStackPos < 0) break;
        const opIdx = stack[matchStackPos]!;
        const step = remaining[opIdx]! >= 2 && remaining[idx]! >= 2 ? 2 : 1;
        while (stack.length - 1 > matchStackPos) stack.pop();
        remaining[opIdx]! -= step;
        remaining[idx]! -= step;
        if (remaining[opIdx]! === 0) stack.pop();
      }
    }
    if (token.canOpen && remaining[idx]! > 0) {
      stack.push(idx);
    }
  }
  for (let idx = 0; idx < tokens.length; idx += 1) {
    pieces[tokens[idx]!.outIdx] = '*'.repeat(remaining[idx]!);
  }
  return pieces.join('');
}

export function sanitizeFileSlug(title: string, maxLen = 60): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[_.\s]+|[_.\s]+$/g, '')
    .slice(0, maxLen)
    .replace(/[_.\s]+$/g, '');
  return cleaned || 'novel';
}

function stripMarkdownForTxt(md: string): string {
  const lines = stripControlChars(md).replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (/^(?:[-*_]\s*){3,}$/.test(line.trim())) {
      out.push('----------------------------------------');
      continue;
    }
    const strippedLine = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '');
    const { masked, restore } = tokenizeInlineCode(strippedLine);
    out.push(restore(stripEmphasisMarkersForTxt(masked), (code) => code));
  }

  return out.join('\n').trim();
}

function isHorizontalRuleLine(line: string): boolean {
  return /^(?:[-*_]\s*){3,}$/.test(line.trim());
}

export function markdownToXhtmlParagraphs(md: string): string {
  const lines = stripControlChars(md).replace(/\r\n/g, '\n').split('\n');
  const htmlBlocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    if (/^```/.test(line.trim())) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(escapeXml(lines[i]!));
        i += 1;
      }
      if (i < lines.length) i += 1;
      htmlBlocks.push(`<pre><code>${codeLines.join('\n')}</code></pre>`);
      continue;
    }

    if (isHorizontalRuleLine(line)) {
      htmlBlocks.push('<hr />');
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(6, Math.max(2, headingMatch[1]!.length));
      htmlBlocks.push(`<h${level}>${renderInlineMarkdownXhtml(headingMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) {
        quoteLines.push(renderInlineMarkdownXhtml(lines[i]!.replace(/^>\s?/, '')));
        i += 1;
      }
      htmlBlocks.push(`<blockquote><p>${quoteLines.join('<br/>')}</p></blockquote>`);
      continue;
    }

    if (/^[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownXhtml(lines[i]!.replace(/^[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      htmlBlocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownXhtml(lines[i]!.replace(/^\d+[.)]\s+/, ''))}</li>`);
        i += 1;
      }
      htmlBlocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^```/.test(lines[i]!.trim()) &&
      !isHorizontalRuleLine(lines[i]!) &&
      !/^#{1,6}\s+/.test(lines[i]!) &&
      !lines[i]!.startsWith('>') &&
      !/^[-*+]\s+/.test(lines[i]!) &&
      !/^\d+[.)]\s+/.test(lines[i]!)
    ) {
      paraLines.push(renderInlineMarkdownXhtml(lines[i]!));
      i += 1;
    }
    htmlBlocks.push(`<p>${paraLines.join('<br/>')}</p>`);
  }

  if (htmlBlocks.length === 0) {
    return '<p>（本章暂无正文）</p>';
  }

  return htmlBlocks.join('\n    ');
}

export function renderMarkdownDocument(params: {
  book: BookRecord;
  groups: GroupedVolume[];
  authorName: string;
  headingTitle: string;
  totalChapters: number;
  totalWords: number;
}): Buffer {
  const lines: string[] = [
    `# ${params.headingTitle}`,
    '',
    `- 作者：${params.authorName}`,
    `- 体裁预设：\`${params.book.genrePreset}\``,
    `- 导出卷数：${params.groups.length} 卷`,
    `- 导出章节：${params.totalChapters} 章`,
    `- 总字数：约 ${params.totalWords} 字`,
    '',
    '---',
    ''
  ];

  for (const group of params.groups) {
    lines.push(`## 第${group.volume.volumeIndex}卷 ${group.volume.title}`, '');
    if (group.volume.arcGoal.trim()) {
      lines.push(`> ${group.volume.arcGoal.trim()}`, '');
    }
    for (const item of group.chapters) {
      lines.push(`### 第${item.chapter.chapterIndex}章 ${item.chapter.title}`, '');
      lines.push(item.contentMd, '', '---', '');
    }
  }
  if (params.totalChapters === 0) {
    lines.push('（当前筛选范围内暂无已生成正文）', '');
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}

export function formatTxtChapterBody(
  contentMd: string,
  options: {
    indentParagraphs?: boolean;
    blankLineBetweenParagraphs: boolean;
  }
): string {
  const clean = stripMarkdownForTxt(contentMd).replace(/\r\n/g, '\n');
  const paragraphs = clean
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if (!options.indentParagraphs || /^-{6,}$/.test(p)) {
        return p;
      }
      return `\u3000\u3000${p.replace(/^[ \t\u3000]+/, '')}`;
    });
  return paragraphs.join(options.blankLineBetweenParagraphs ? '\n\n' : '\n');
}

export function runExportPreflightChecks(
  chapters: readonly ResolvedExportChapter[],
  format: 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'opml',
  platformPreset: ExportPlatformPreset = 'standard'
): ExportPreflightWarning[] {
  const preset = EXPORT_PLATFORM_PRESETS[platformPreset];
  const warnings: ExportPreflightWarning[] = [];
  const maxWarnings = 40;

  for (const item of chapters) {
    if (warnings.length >= maxWarnings) break;
    const raw = item.contentMd;
    const idx = item.chapter.chapterIndex;
    const title = item.chapter.title;

    if (/【本章细纲占位】|\bTODO\b|\bTBD\b|待补充|待完善/.test(raw)) {
      warnings.push({
        chapterIndex: idx,
        chapterTitle: title,
        kind: 'placeholder',
        message: `第${idx}章《${title}》包含未完成的占位标记（如 TODO / 待补充 / 细纲占位）。`
      });
    }
    if (/^\s*(?:好的[，,。]|以下是(?:正文|第?\s*\d*\s*章)|下面是正文|我已为你)/m.test(raw)) {
      warnings.push({
        chapterIndex: idx,
        chapterTitle: title,
        kind: 'ai_meta',
        message: `第${idx}章《${title}》疑似残留 AI 开场元话语（如“以下是正文”）。`
      });
    }
    if (format === 'txt' && (/\*\*[^*]+\*\*|^#{1,4}\s+|```/m.test(raw))) {
      warnings.push({
        chapterIndex: idx,
        chapterTitle: title,
        kind: 'markdown_leftover',
        message: `第${idx}章《${title}》原稿含 Markdown 标记（导出 TXT 时已尽量剥离，建议抽查）。`
      });
    }
    if (/\n{4,}/.test(raw)) {
      warnings.push({
        chapterIndex: idx,
        chapterTitle: title,
        kind: 'blank_lines',
        message: `第${idx}章《${title}》存在连续 3 行以上空白换行。`
      });
    }
    if (preset.mobileLongParaChars) {
      const hasLongPara = raw
        .split(/\n+/)
        .some((p) => p.replace(/\s+/g, '').length > preset.mobileLongParaChars!);
      if (hasLongPara) {
        warnings.push({
          chapterIndex: idx,
          chapterTitle: title,
          kind: 'long_paragraph',
          message: `第${idx}章《${title}》有超过 ${preset.mobileLongParaChars} 字的长段落，建议在 ${preset.label} 后台适当拆段以适配手机阅读。`
        });
      }
    }
  }
  return warnings;
}

export function renderTxtDocument(params: {
  groups: GroupedVolume[];
  headingTitle: string;
  authorName: string;
  totalChapters: number;
  totalWords: number;
  indentParagraphs?: boolean;
  platformPreset?: ExportPlatformPreset;
}): Buffer {
  const preset = EXPORT_PLATFORM_PRESETS[params.platformPreset ?? 'standard'];
  const effectiveIndent =
    params.indentParagraphs !== undefined
      ? params.indentParagraphs
      : preset.defaultIndentParagraphs;

  const lines: string[] = [
    `《${params.headingTitle}》`,
    `作者：${params.authorName}`,
    `排版预设：${preset.label}（${effectiveIndent ? '段首全角缩进' : '无缩进'}）`,
    `导出卷数：${params.groups.length} 卷  |  导出章节：${params.totalChapters} 章  |  总字数：约 ${params.totalWords} 字`,
    '========================================',
    ''
  ];

  for (const group of params.groups) {
    lines.push(
      '',
      `【第${group.volume.volumeIndex}卷 ${group.volume.title}】`,
      '----------------------------------------',
      ''
    );
    if (group.volume.arcGoal.trim()) {
      lines.push(`本卷主线：${group.volume.arcGoal.trim()}`, '');
    }
    for (const item of group.chapters) {
      const formattedBody = formatTxtChapterBody(item.contentMd, {
        indentParagraphs: effectiveIndent,
        blankLineBetweenParagraphs: preset.blankLineBetweenParagraphs
      });
      const chHeading = preset.chapterTitleTemplate(
        item.chapter.chapterIndex,
        item.chapter.title
      );
      lines.push(chHeading, '', formattedBody);
      if (preset.chapterDivider) {
        lines.push('', preset.chapterDivider);
      }
      lines.push('', '');
    }
  }
  if (params.totalChapters === 0) {
    lines.push('（当前筛选范围内暂无已生成正文）', '');
  }
  return Buffer.from(lines.join('\n'), 'utf8');
}
