import type {
  ImportPreviewResult,
  ImportSourceMode,
  ImportTextFileInput,
  ParsedImportChapter
} from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';

export interface ParsedImportSource {
  detectedMode: 'chapters' | 'outline';
  chapters: ParsedImportChapter[];
  outlineText: string;
  analysisText: string;
  totalWordCount: number;
  truncatedForAnalysis: boolean;
  warnings: string[];
}

export const MAX_IMPORT_ANALYSIS_CHARS = 48_000;
export const MAX_IMPORT_TOTAL_BYTES = 5 * 1024 * 1024;
const EXCERPT_CHARS = 120;

const CHAPTER_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:第\s*[0-9零〇一二两三四五六七八九十百千]+\s*卷[\s,，:：\-—·]+)?(?:(序章|楔子|引子|前言|尾声|番外)(?:(?:[\s:：\-—·]+|(?=[《（(]))(.+))?|第\s*([0-9零〇一二两三四五六七八九十百千]+)\s*[章回节](?:(?:[\s:：\-—·]+|(?=[《（(]))(.+))?|chapter\s*([0-9]+)(?:(?:[\s:：\-—·]+|(?=[《（(]))(.+))?)\s*$/i;

const OUTLINE_KEYWORDS_RE =
  /(?:世界观|大纲|总纲|分卷|卷纲|细纲|人物设定|主角|核心冲突|力量体系|势力|时间线|伏笔)/g;

function countWords(text: string): number {
  return text.replace(/\s+/g, '').length;
}

function stripBomAndNormalize(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function safeExcerpt(text: string, maxChars = EXCERPT_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) {
    return flat;
  }
  let end = maxChars;
  const prev = flat.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    end -= 1;
  }
  return `${flat.slice(0, end)}…`;
}

function naturalFileSort(a: ImportTextFileInput, b: ImportTextFileInput): number {
  return a.fileName.localeCompare(b.fileName, 'zh-CN', { numeric: true });
}

interface HeadingMatch {
  headingLine: string;
  cleanTitle: string;
  isPrologue: boolean;
  explicitNumber: number | null;
}

function parseChineseNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  const digitMap: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9
  };
  const unitMap: Record<string, number> = {
    十: 10,
    百: 100,
    千: 1000
  };
  let total = 0;
  let current = 0;
  let sawValid = false;
  for (const ch of trimmed) {
    if (ch in digitMap) {
      current = digitMap[ch]!;
      sawValid = true;
    } else if (ch in unitMap) {
      const unit = unitMap[ch]!;
      total += (current === 0 ? 1 : current) * unit;
      current = 0;
      sawValid = true;
    } else {
      return null;
    }
  }
  if (!sawValid) {
    return null;
  }
  return total + current;
}

function matchChapterHeading(line: string): HeadingMatch | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 80) {
    return null;
  }
  const match = CHAPTER_HEADING_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const rawHeading = trimmed.replace(/^#{1,4}\s*/, '').trim();
  const cleanSubtitle = (raw?: string): string =>
    (raw ?? '').trim().replace(/^[《](.+)[》]$/, '$1').trim();
  if (match[1]) {
    const label = match[1];
    const subtitle = cleanSubtitle(match[2]);
    return {
      headingLine: rawHeading,
      cleanTitle: subtitle ? `${label} ${subtitle}` : label,
      isPrologue: label === '序章' || label === '楔子' || label === '引子' || label === '前言',
      explicitNumber: null
    };
  }
  if (match[3]) {
    const num = parseChineseNumber(match[3]);
    const subtitle = cleanSubtitle(match[4]);
    return {
      headingLine: rawHeading,
      cleanTitle: subtitle || rawHeading,
      isPrologue: false,
      explicitNumber: num
    };
  }
  if (match[5]) {
    const num = Number(match[5]);
    const subtitle = cleanSubtitle(match[6]);
    return {
      headingLine: rawHeading,
      cleanTitle: subtitle || rawHeading,
      isPrologue: false,
      explicitNumber: Number.isSafeInteger(num) ? num : null
    };
  }
  return null;
}

function splitFileIntoSections(fileName: string, rawContent: string): {
  preamble: string;
  sections: Array<{
    title: string;
    contentMd: string;
    sourceFileName: string;
    explicitNumber: number | null;
    isPrologue: boolean;
  }>;
} {
  const normalized = stripBomAndNormalize(rawContent);
  const lines = normalized.split('\n');
  const preambleLines: string[] = [];
  const sections: Array<{
    title: string;
    contentMd: string;
    sourceFileName: string;
    explicitNumber: number | null;
    isPrologue: boolean;
  }> = [];

  let currentHeading: HeadingMatch | null = null;
  let currentLines: string[] = [];

  const flush = (): void => {
    if (!currentHeading) {
      return;
    }
    const body = currentLines.join('\n').trim();
    if (body) {
      sections.push({
        title: currentHeading.cleanTitle.slice(0, 120),
        contentMd: body,
        sourceFileName: fileName,
        explicitNumber: currentHeading.explicitNumber,
        isPrologue: currentHeading.isPrologue
      });
    }
    currentHeading = null;
    currentLines = [];
  };

  for (const line of lines) {
    const heading = matchChapterHeading(line);
    if (heading) {
      flush();
      currentHeading = heading;
    } else if (currentHeading) {
      currentLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  flush();

  return {
    preamble: preambleLines.join('\n').trim(),
    sections
  };
}

function looksLikeOutline(text: string): boolean {
  const matches = text.match(OUTLINE_KEYWORDS_RE);
  const keywordHits = matches ? matches.length : 0;
  const bulletLines = (text.match(/^\s*(?:[-*+]|\d+[.、])\s+/gm) ?? []).length;
  const headingLines = (text.match(/^#{1,4}\s+/gm) ?? []).length;
  const wordCount = countWords(text);
  if (keywordHits >= 3) {
    return true;
  }
  if (wordCount < 1500 && (bulletLines >= 4 || headingLines >= 3) && keywordHits >= 1) {
    return true;
  }
  return false;
}

function deriveTitleFromFileName(fileName: string, fallbackIndex: number): string {
  const base = fileName
    .replace(/^.*[\\/]/, '')
    .replace(/\.(md|markdown|txt)$/i, '')
    .trim();
  return (base || `导入章节 ${fallbackIndex}`).slice(0, 120);
}

/**
 * Pure parser converting uploaded `.md` / `.txt` files or pasted text into structured
 * chapter drafts or outline text for reverse book creation.
 */
export function parseManuscriptImportSource(input: {
  files?: readonly ImportTextFileInput[];
  rawText?: string;
  mode?: ImportSourceMode;
}): ParsedImportSource {
  const mode: ImportSourceMode = input.mode ?? 'auto';
  const warnings: string[] = [];

  const fileList: ImportTextFileInput[] = [];
  if (input.files && input.files.length > 0) {
    fileList.push(
      ...[...input.files]
        .filter((f) => f.content.trim().length > 0)
        .sort(naturalFileSort)
    );
  }
  if (input.rawText && input.rawText.trim().length > 0) {
    fileList.push({
      fileName: '粘贴文本.md',
      content: input.rawText
    });
  }

  if (fileList.length === 0) {
    throw new Error('请先选择至少一个非空的 .md / .txt 文件，或粘贴正文/大纲内容。');
  }

  let totalBytes = 0;
  for (const file of fileList) {
    if (file.content.includes('\0')) {
      throw new Error(`文件${formatCornerQuotedTitle(file.fileName)}包含非法二进制空字节，请确认它是 UTF-8 纯文本。`);
    }
    totalBytes += Buffer.byteLength(file.content, 'utf8');
    if (totalBytes > MAX_IMPORT_TOTAL_BYTES) {
      throw new Error('导入文本总大小超过 5 MB 上限，请分批或精简后再导入。');
    }
  }

  const allSections: Array<{
    title: string;
    contentMd: string;
    sourceFileName: string;
    explicitNumber: number | null;
    isPrologue: boolean;
  }> = [];
  const preambleParts: string[] = [];
  const rawWholeFiles: Array<{ fileName: string; text: string }> = [];

  for (const file of fileList) {
    const cleaned = stripBomAndNormalize(file.content).trim();
    rawWholeFiles.push({ fileName: file.fileName, text: cleaned });
    const parsed = splitFileIntoSections(file.fileName, cleaned);
    if (parsed.preamble) {
      preambleParts.push(parsed.preamble);
    }
    allSections.push(...parsed.sections);
  }

  const combinedRaw = rawWholeFiles
    .map((f) =>
      rawWholeFiles.length > 1 ? `【文件：${f.fileName}】\n${f.text}` : f.text
    )
    .join('\n\n');

  let detectedMode: 'chapters' | 'outline';
  if (mode === 'outline') {
    detectedMode = 'outline';
  } else if (mode === 'chapters') {
    detectedMode = 'chapters';
  } else if (allSections.length > 0) {
    detectedMode = 'chapters';
  } else if (looksLikeOutline(combinedRaw)) {
    detectedMode = 'outline';
  } else {
    detectedMode = countWords(combinedRaw) >= 600 ? 'chapters' : 'outline';
  }

  let chapters: ParsedImportChapter[] = [];
  let outlineText = '';

  if (detectedMode === 'chapters') {
    let rawChapters: Array<{
      title: string;
      contentMd: string;
      sourceFileName: string;
      explicitNumber: number | null;
      isPrologue: boolean;
    }> = [];

    if (allSections.length > 0) {
      rawChapters = allSections;
      if (preambleParts.length > 0) {
        outlineText = preambleParts.join('\n\n');
        warnings.push('检测到首个章节标题前存在前置说明/大纲文本，已并入逆向拆解上下文。');
      }
    } else if (rawWholeFiles.length > 1) {
      rawChapters = rawWholeFiles.map((f, idx) => ({
        title: deriveTitleFromFileName(f.fileName, idx + 1),
        contentMd: f.text,
        sourceFileName: f.fileName,
        explicitNumber: null,
        isPrologue: false
      }));
      warnings.push('未检测到标准章节标题，已按所选文件顺序拆分为独立章节。');
    } else {
      rawChapters = [
        {
          title: deriveTitleFromFileName(rawWholeFiles[0]!.fileName, 1),
          contentMd: rawWholeFiles[0]!.text,
          sourceFileName: rawWholeFiles[0]!.fileName,
          explicitNumber: 1,
          isPrologue: false
        }
      ];
      warnings.push('未检测到标准章节标题，已作为第 1 章导入。');
    }

    // Re-index sequentially 1..N so UNIQUE(chapter_index) is always satisfied.
    const seenExplicit = new Set<number>();
    let sawDuplicateOrGap = false;
    for (let i = 0; i < rawChapters.length; i += 1) {
      const item = rawChapters[i]!;
      if (item.explicitNumber !== null) {
        if (seenExplicit.has(item.explicitNumber)) {
          sawDuplicateOrGap = true;
        }
        seenExplicit.add(item.explicitNumber);
      }
      chapters.push({
        chapterIndex: i + 1,
        title: item.title,
        contentMd: item.contentMd,
        wordCount: countWords(item.contentMd),
        sourceFileName: item.sourceFileName
      });
    }
    if (sawDuplicateOrGap) {
      warnings.push('检测到重复章号，已按导入顺序重新编号为连续章节序号。');
    }
  } else {
    outlineText = combinedRaw;
  }

  const totalWordCount =
    detectedMode === 'chapters'
      ? chapters.reduce((acc, ch) => acc + ch.wordCount, 0) + countWords(outlineText)
      : countWords(outlineText);

  const rawAnalysis =
    detectedMode === 'chapters'
      ? [
          outlineText ? `【前置大纲/设定说明】\n${outlineText}` : '',
          ...chapters.map(
            (ch) => `=== 第${ch.chapterIndex}章《${ch.title}》 ===\n${ch.contentMd}`
          )
        ]
          .filter(Boolean)
          .join('\n\n')
      : outlineText;

  let analysisText = rawAnalysis;
  let truncatedForAnalysis = false;
  if (rawAnalysis.length > MAX_IMPORT_ANALYSIS_CHARS) {
    let cut = MAX_IMPORT_ANALYSIS_CHARS;
    const prev = rawAnalysis.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      cut -= 1;
    }
    analysisText = rawAnalysis.slice(0, cut);
    truncatedForAnalysis = true;
    warnings.push(
      `文本较长（共 ${rawAnalysis.length.toLocaleString()} 字符），AI 逆向分析仅截取前 ${MAX_IMPORT_ANALYSIS_CHARS.toLocaleString()} 字符；导入章节正文仍会完整保留。`
    );
  }

  return {
    detectedMode,
    chapters,
    outlineText,
    analysisText,
    totalWordCount,
    truncatedForAnalysis,
    warnings
  };
}

export function buildImportPreview(parsed: ParsedImportSource): ImportPreviewResult {
  return {
    detectedMode: parsed.detectedMode,
    chapters: parsed.chapters.map((ch) => ({
      chapterIndex: ch.chapterIndex,
      title: ch.title,
      wordCount: ch.wordCount,
      sourceFileName: ch.sourceFileName,
      excerpt: safeExcerpt(ch.contentMd)
    })),
    outlineWordCount: countWords(parsed.outlineText),
    totalWordCount: parsed.totalWordCount,
    truncatedForAnalysis: parsed.truncatedForAnalysis,
    warnings: parsed.warnings
  };
}
