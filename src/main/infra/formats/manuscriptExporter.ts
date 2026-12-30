import type { BookRepositoryPort } from '@main/domain/ports';
import { EXPORT_PLATFORM_PRESETS } from '@shared/presets/exportPresets';
import type {
  ExportPlatformPreset,
  ManuscriptExportResult
} from '@shared/types/domain';
import { exportBookBibleMarkdown } from './bibleExporter';
import { generateDefaultCoverPng, resolveCoverAsset } from './coverRenderer';
import { buildDocxBuffer } from './docxExporter';
import { buildEpubBuffer } from './epubBuilder';
import {
  escapeXml,
  formatTxtChapterBody,
  markdownToXhtmlParagraphs,
  renderMarkdownDocument,
  renderTxtDocument,
  runExportPreflightChecks,
  sanitizeFileSlug,
  toUrnUuid,
  type GroupedVolume,
  type ResolvedExportChapter
} from './manuscriptRenderers';
import { buildOpmlOutline, buildPrintableBookHtml } from './opmlAndPdfExporter';
import { buildZipArchive, type ZipEntry } from './zipBuilder';

export { buildZipArchive, generateDefaultCoverPng, runExportPreflightChecks };

export interface ExportManuscriptOptions {
  bookId: string;
  format: 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'opml' | 'bible_md';
  volumeId?: string;
  includeUnwrittenOutline?: boolean;
  splitByVolume?: boolean;
  splitByChapter?: boolean;
  indentParagraphs?: boolean;
  platformPreset?: ExportPlatformPreset;
  authorName?: string;
  coverImageBase64?: string;
  coverImageMimeType?: 'image/png' | 'image/jpeg';
}

const DEFAULT_AUTHOR = 'AI Novel Factory';

function collectChapters(
  repo: BookRepositoryPort,
  options: ExportManuscriptOptions
): ResolvedExportChapter[] {
  const allVolumes = repo.listVolumes(options.bookId);
  if (options.volumeId && !allVolumes.some((v) => v.id === options.volumeId)) {
    throw new Error(`Volume "${options.volumeId}" not found in book "${options.bookId}".`);
  }
  const volumes = allVolumes.filter((vol) => !options.volumeId || vol.id === options.volumeId);

  const resolved: ResolvedExportChapter[] = [];
  for (const volume of volumes) {
    const chapters = repo
      .listChaptersByVolume(volume.id)
      .slice()
      .sort((a, b) => a.chapterIndex - b.chapterIndex);
    for (const chapter of chapters) {
      const version = chapter.activeVersionId
        ? repo.getChapterVersion(chapter.activeVersionId)
        : null;
      const contentMd = version?.contentMd.trim() ?? '';
      if (!contentMd && !options.includeUnwrittenOutline) {
        continue;
      }
      resolved.push({
        volume,
        chapter,
        contentMd:
          contentMd ||
          (chapter.outlineBrief.trim()
            ? `> 【本章细纲占位】\n> ${chapter.outlineBrief.trim()}`
            : '')
      });
    }
  }
  return resolved;
}

function groupByVolume(chapters: ResolvedExportChapter[]): GroupedVolume[] {
  const map = new Map<string, GroupedVolume>();
  for (const item of chapters) {
    let group = map.get(item.volume.id);
    if (!group) {
      group = { volume: item.volume, chapters: [], wordCount: 0 };
      map.set(item.volume.id, group);
    }
    group.chapters.push(item);
    group.wordCount += item.contentMd.replace(/\s+/g, '').length;
  }
  return [...map.values()].sort((a, b) => a.volume.volumeIndex - b.volume.volumeIndex);
}

export function buildPrintableBookHtmlForExport(
  repo: BookRepositoryPort,
  options: Omit<ExportManuscriptOptions, 'format'>
): { html: string; fileName: string; chapterCount: number; totalWords: number; volumeCount: number } {
  const book = repo.getBook(options.bookId);
  if (!book) throw new Error(`Book "${options.bookId}" not found.`);
  const volumes = repo.listVolumes(options.bookId);
  const selectedVols = options.volumeId ? volumes.filter((v) => v.id === options.volumeId) : volumes;
  const printableVols = selectedVols.map((vol) => {
    const chs = repo.listChaptersByVolume(vol.id).sort((a, b) => a.chapterIndex - b.chapterIndex);
    return {
      volumeIndex: vol.volumeIndex,
      title: vol.title,
      arcGoal: vol.arcGoal,
      chapters: chs.map((ch) => {
        const ver = ch.activeVersionId ? repo.getChapterVersion(ch.activeVersionId) : null;
        return {
          chapterIndex: ch.chapterIndex,
          title: ch.title,
          outlineBrief: ch.outlineBrief,
          contentMd: ver?.contentMd ?? (options.includeUnwrittenOutline ? ch.outlineBrief : '')
        };
      })
    };
  });
  const totalChapters = printableVols.reduce((sum, v) => sum + v.chapters.length, 0);
  const totalWords = printableVols.reduce(
    (sum, v) =>
      sum + v.chapters.reduce((cs, c) => cs + c.contentMd.replace(/\s+/g, '').length, 0),
    0
  );
  const html = buildPrintableBookHtml({
    bookTitle: book.title,
    authorName: options.authorName,
    volumes: printableVols
  });
  const safeName = book.title.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40) || 'novel';
  return {
    html,
    fileName: `${safeName}.pdf`,
    chapterCount: totalChapters,
    totalWords,
    volumeCount: printableVols.length
  };
}

export function exportBookManuscript(
  repo: BookRepositoryPort,
  options: ExportManuscriptOptions
): ManuscriptExportResult {
  if (options.splitByVolume && options.splitByChapter) {
    throw new Error('按卷拆包与按章拆包不能同时启用。');
  }
  if (options.splitByChapter && options.format !== 'txt') {
    throw new Error('按章拆分压缩包仅支持纯文本 TXT 格式。');
  }
  if (options.format === 'bible_md') {
    if (options.splitByVolume || options.splitByChapter) {
      throw new Error('全书设定圣经仅支持导出单个 Markdown 文件。');
    }
    return exportBookBibleMarkdown(repo, {
      bookId: options.bookId,
      authorName: options.authorName
    });
  }

  const book = repo.getBook(options.bookId);
  if (!book) {
    throw new Error(`Book "${options.bookId}" not found.`);
  }

  const authorName = options.authorName?.trim() || DEFAULT_AUTHOR;
  const chapters = collectChapters(repo, options);
  const groups = groupByVolume(chapters);
  const platformPreset: ExportPlatformPreset = options.platformPreset ?? 'standard';
  const presetDef = EXPORT_PLATFORM_PRESETS[platformPreset];
  const effectiveIndent =
    options.indentParagraphs !== undefined
      ? options.indentParagraphs
      : presetDef.defaultIndentParagraphs;
  const preflightWarnings = runExportPreflightChecks(
    chapters,
    options.format,
    platformPreset
  );
  const totalWords = chapters.reduce(
    (acc, item) => acc + item.contentMd.replace(/\s+/g, '').length,
    0
  );
  const baseName = sanitizeFileSlug(book.title);
  const scopeSuffix = options.volumeId ? '-vol' : '';
  const coverAsset =
    options.format === 'epub' ? resolveCoverAsset(book, options) : null;

  if (options.splitByChapter) {
    const zipEntries: ZipEntry[] = [];
    const archiveEntryNames: string[] = [];
    const usedNames = new Set<string>();

    const indexLines: string[] = [
      `《${book.title}》按章拆分 TXT 导出清单`,
      `作者：${authorName}`,
      `排版预设：${presetDef.label}（${effectiveIndent ? '段首两格全角空格' : '无缩进'}）`,
      `导出卷数：${groups.length} 卷`,
      `总章节数：${chapters.length} 章`,
      `总字数：约 ${totalWords} 字`,
      '----------------------------------------'
    ];

    for (const item of chapters) {
      const chSlug = sanitizeFileSlug(item.chapter.title, 40);
      const padIdx = String(item.chapter.chapterIndex).padStart(4, '0');
      let entryName = `${padIdx}-第${item.chapter.chapterIndex}章_${chSlug}.txt`;
      let collision = 2;
      while (usedNames.has(entryName)) {
        entryName = `${padIdx}-第${item.chapter.chapterIndex}章_${chSlug}_${collision}.txt`;
        collision += 1;
      }
      usedNames.add(entryName);

      const formattedBody = formatTxtChapterBody(item.contentMd, {
        indentParagraphs: effectiveIndent,
        blankLineBetweenParagraphs: presetDef.blankLineBetweenParagraphs
      });
      const chWords = item.contentMd.replace(/\s+/g, '').length;
      const chHeading = presetDef.chapterTitleTemplate(
        item.chapter.chapterIndex,
        item.chapter.title
      );
      const chapterTxt =
        `${chHeading}\n\n` +
        `${formattedBody}${presetDef.chapterDivider ? `\n\n${presetDef.chapterDivider}` : ''}\n`;

      zipEntries.push({
        name: entryName,
        data: Buffer.from(chapterTxt, 'utf8')
      });
      archiveEntryNames.push(entryName);
      indexLines.push(`${entryName}  (第${item.volume.volumeIndex}卷 · 约 ${chWords} 字)`);
    }

    if (chapters.length === 0) {
      indexLines.push('（当前筛选范围内暂无可导出的已生成章节）');
    }

    zipEntries.unshift({
      name: '00-导出清单.txt',
      data: Buffer.from(indexLines.join('\n') + '\n', 'utf8')
    });
    archiveEntryNames.unshift('00-导出清单.txt');

    const zipBuf = buildZipArchive(zipEntries);
    return {
      fileName: `${baseName}${scopeSuffix}-chapters-txt.zip`,
      mimeType: 'application/zip',
      contentBase64: zipBuf.toString('base64'),
      byteLength: zipBuf.byteLength,
      chapterCount: chapters.length,
      totalWords,
      format: 'txt',
      volumeCount: groups.length,
      fileCount: chapters.length,
      isArchive: true,
      archiveEntries: archiveEntryNames,
      preflightWarnings
    };
  }

  if (options.splitByVolume) {
    const zipEntries: ZipEntry[] = [];
    const archiveEntryNames: string[] = [];
    const usedNames = new Set<string>();

    const indexLines: string[] = [
      `《${book.title}》分卷导出清单`,
      `作者：${authorName}`,
      `格式：${options.format.toUpperCase()}`,
      `导出卷数：${groups.length} 卷`,
      `总章节数：${chapters.length} 章`,
      `总字数：约 ${totalWords} 字`,
      '----------------------------------------'
    ];

    for (const group of groups) {
      const volSlug = sanitizeFileSlug(group.volume.title, 40);
      const padIdx = String(group.volume.volumeIndex).padStart(2, '0');
      let entryName = `${padIdx}-第${group.volume.volumeIndex}卷_${volSlug}.${options.format}`;
      let collision = 2;
      while (usedNames.has(entryName)) {
        entryName = `${padIdx}-第${group.volume.volumeIndex}卷_${volSlug}_${collision}.${options.format}`;
        collision += 1;
      }
      usedNames.add(entryName);

      const volDisplayTitle = `${book.title} · 第${group.volume.volumeIndex}卷 ${group.volume.title}`;
      let payload: Buffer;
      if (options.format === 'md') {
        payload = renderMarkdownDocument({
          book,
          groups: [group],
          authorName,
          headingTitle: volDisplayTitle,
          totalChapters: group.chapters.length,
          totalWords: group.wordCount
        });
      } else if (options.format === 'txt') {
        payload = renderTxtDocument({
          groups: [group],
          headingTitle: volDisplayTitle,
          authorName,
          totalChapters: group.chapters.length,
          totalWords: group.wordCount,
          indentParagraphs: effectiveIndent,
          platformPreset
        });
      } else if (options.format === 'docx') {
        payload = buildDocxBuffer({
          book,
          groups: [group],
          authorName,
          totalChapters: group.chapters.length,
          totalWords: group.wordCount
        });
      } else {
        payload = buildEpubBuffer({
          book,
          groups: [group],
          authorName,
          displayTitle: book.title,
          subtitle: `第${group.volume.volumeIndex}卷 ${group.volume.title}`,
          bookIdentifier: toUrnUuid(`novelfactory:${book.id}:vol-${group.volume.volumeIndex}`),
          coverAsset: coverAsset!,
          totalChapters: group.chapters.length,
          totalWords: group.wordCount,
          escapeXml,
          markdownToXhtmlParagraphs
        });
      }

      zipEntries.push({
        name: entryName,
        data: payload,
        store: options.format === 'epub'
      });
      archiveEntryNames.push(entryName);
      indexLines.push(
        `${entryName}  (${group.chapters.length} 章 / 约 ${group.wordCount} 字)`
      );
    }

    if (groups.length === 0) {
      indexLines.push('（当前筛选范围内暂无可导出的已生成章节）');
    }

    zipEntries.unshift({
      name: '00-导出清单.txt',
      data: Buffer.from(indexLines.join('\n') + '\n', 'utf8')
    });
    archiveEntryNames.unshift('00-导出清单.txt');

    const zipBuf = buildZipArchive(zipEntries);
    return {
      fileName: `${baseName}-split-${options.format}.zip`,
      mimeType: 'application/zip',
      contentBase64: zipBuf.toString('base64'),
      byteLength: zipBuf.byteLength,
      chapterCount: chapters.length,
      totalWords,
      format: options.format,
      volumeCount: groups.length,
      fileCount: groups.length,
      isArchive: true,
      archiveEntries: archiveEntryNames,
      preflightWarnings
    };
  }

  if (options.format === 'md') {
    const buf = renderMarkdownDocument({
      book,
      groups,
      authorName,
      headingTitle: book.title,
      totalChapters: chapters.length,
      totalWords
    });
    return {
      fileName: `${baseName}${scopeSuffix}.md`,
      mimeType: 'text/markdown; charset=utf-8',
      contentBase64: buf.toString('base64'),
      byteLength: buf.byteLength,
      chapterCount: chapters.length,
      totalWords,
      format: 'md',
      volumeCount: groups.length,
      fileCount: 1,
      isArchive: false,
      preflightWarnings
    };
  }

  if (options.format === 'txt') {
    const buf = renderTxtDocument({
      groups,
      headingTitle: book.title,
      authorName,
      totalChapters: chapters.length,
      totalWords,
      indentParagraphs: effectiveIndent,
      platformPreset
    });
    return {
      fileName: `${baseName}${scopeSuffix}.txt`,
      mimeType: 'text/plain; charset=utf-8',
      contentBase64: buf.toString('base64'),
      byteLength: buf.byteLength,
      chapterCount: chapters.length,
      totalWords,
      format: 'txt',
      volumeCount: groups.length,
      fileCount: 1,
      isArchive: false,
      preflightWarnings
    };
  }

  if (options.format === 'opml') {
    const opml = buildOpmlOutline({
      bookTitle: book.title,
      authorName,
      volumes: groups.map((g) => ({
        volumeIndex: g.volume.volumeIndex,
        title: g.volume.title,
        arcGoal: g.volume.arcGoal,
        chapters: g.chapters.map((c) => ({
          chapterIndex: c.chapter.chapterIndex,
          title: c.chapter.title,
          outlineBrief: c.chapter.outlineBrief,
          contentMd: c.contentMd
        }))
      }))
    });
    const opmlBuf = Buffer.from(opml, 'utf8');
    return {
      fileName: `${baseName}${scopeSuffix}.opml`,
      mimeType: 'text/x-opml',
      contentBase64: opmlBuf.toString('base64'),
      byteLength: opmlBuf.byteLength,
      chapterCount: chapters.length,
      totalWords,
      format: 'opml',
      volumeCount: groups.length,
      fileCount: 1,
      isArchive: false,
      preflightWarnings
    };
  }

  if (options.format === 'docx') {
    const docxBuf = buildDocxBuffer({
      book,
      groups,
      authorName,
      totalChapters: chapters.length,
      totalWords
    });
    return {
      fileName: `${baseName}${scopeSuffix}.docx`,
      mimeType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      contentBase64: docxBuf.toString('base64'),
      byteLength: docxBuf.byteLength,
      chapterCount: chapters.length,
      totalWords,
      format: 'docx',
      volumeCount: groups.length,
      fileCount: 1,
      isArchive: false,
      preflightWarnings
    };
  }

  const singleGroup = options.volumeId && groups.length === 1 ? groups[0]! : null;
  const epubBuf = buildEpubBuffer({
    book,
    groups,
    authorName,
    displayTitle: book.title,
    subtitle: singleGroup
      ? `第${singleGroup.volume.volumeIndex}卷 ${singleGroup.volume.title}`
      : undefined,
    bookIdentifier: singleGroup
      ? toUrnUuid(`novelfactory:${book.id}:vol-${singleGroup.volume.volumeIndex}`)
      : toUrnUuid(`novelfactory:${book.id}`, book.id),
    coverAsset: coverAsset!,
    totalChapters: chapters.length,
    totalWords,
    escapeXml,
    markdownToXhtmlParagraphs
  });

  return {
    fileName: `${baseName}${scopeSuffix}.epub`,
    mimeType: 'application/epub+zip',
    contentBase64: epubBuf.toString('base64'),
    byteLength: epubBuf.byteLength,
    chapterCount: chapters.length,
    totalWords,
    format: 'epub',
    volumeCount: groups.length,
    fileCount: 1,
    isArchive: false,
    preflightWarnings
  };
}
