import type { BookRecord, ChapterRecord, VolumeRecord } from '@shared/types/domain';
import { buildZipArchive, type ZipEntry } from './zipBuilder';

export interface DocxGroupedVolume {
  volume: VolumeRecord;
  chapters: Array<{ volume: VolumeRecord; chapter: ChapterRecord; contentMd: string }>;
  wordCount: number;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function makeParagraph(text: string, style?: string, indent = false): string {
  const pPrParts: string[] = [];
  if (style) pPrParts.push(`<w:pStyle w:val="${style}"/>`);
  if (indent) pPrParts.push('<w:ind w:firstLine="480"/>');
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
  const clean = text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1');
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${escapeXml(clean)}</w:t></w:r></w:p>`;
}

/**
 * Pure-TS OOXML `.docx` exporter reusing `buildZipArchive`.
 * Produces Word / WPS / Google Docs compatible manuscripts with headings and Chinese indentation.
 */
export function buildDocxBuffer(params: {
  book: BookRecord;
  groups: DocxGroupedVolume[];
  authorName: string;
  totalChapters: number;
  totalWords: number;
}): Buffer {
  const bodyParts: string[] = [
    makeParagraph(params.book.title, 'Title'),
    makeParagraph(
      `作者：${params.authorName} · ${params.groups.length} 卷 · ${params.totalChapters} 章 · 约 ${params.totalWords} 字`
    ),
    makeParagraph('')
  ];

  for (const group of params.groups) {
    bodyParts.push(
      makeParagraph(`第${group.volume.volumeIndex}卷 ${group.volume.title}`, 'Heading1')
    );
    if (group.volume.arcGoal.trim()) {
      bodyParts.push(makeParagraph(`本卷主线：${group.volume.arcGoal.trim()}`));
    }
    for (const item of group.chapters) {
      bodyParts.push(
        makeParagraph(`第${item.chapter.chapterIndex}章 ${item.chapter.title}`, 'Heading2')
      );
      const lines = item.contentMd
        .replace(/\r\n?/g, '\n')
        .split(/\n+/)
        .map((line) => line.replace(/^#{1,4}\s*/, '').trim())
        .filter(Boolean);
      for (const line of lines) {
        if (/^-{3,}$|^\*{3,}$/.test(line)) {
          bodyParts.push(makeParagraph('────────'));
        } else {
          bodyParts.push(makeParagraph(line, undefined, true));
        }
      }
      bodyParts.push(makeParagraph(''));
    }
  }

  if (params.totalChapters === 0) {
    bodyParts.push(makeParagraph('（当前筛选范围内暂无已生成正文）'));
  }

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyParts.join('\n    ')}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:eastAsia="SimSun" w:ascii="Georgia"/><w:sz w:val="24"/></w:rPr>
    <w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:rPr><w:b/><w:sz w:val="44"/></w:rPr>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="240" w:after="240"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:rPr><w:b/><w:sz w:val="34"/></w:rPr>
    <w:pPr><w:spacing w:before="360" w:after="180"/><w:pageBreakBefore/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:rPr><w:b/><w:sz w:val="28"/></w:rPr>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
  </w:style>
</w:styles>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(docRelsXml, 'utf8') }
  ];

  return buildZipArchive(entries);
}
