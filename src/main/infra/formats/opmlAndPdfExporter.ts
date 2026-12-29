function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface PrintableVolume {
  volumeIndex: number;
  title: string;
  arcGoal: string;
  chapters: Array<{
    chapterIndex: number;
    title: string;
    outlineBrief: string;
    contentMd: string;
  }>;
}

/**
 * Generates a Scrivener / Workflowy compatible OPML 2.0 outline document.
 */
export function buildOpmlOutline(params: {
  bookTitle: string;
  authorName?: string;
  volumes: PrintableVolume[];
}): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    '  <head>',
    `    <title>${escapeXml(params.bookTitle)}</title>`,
    `    <ownerName>${escapeXml(params.authorName || 'AI Novel Factory')}</ownerName>`,
    `    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
    '  </head>',
    '  <body>'
  ];

  for (const vol of params.volumes) {
    lines.push(
      `    <outline text="${escapeXml(`第${vol.volumeIndex}卷 ${vol.title}`)}" _note="${escapeXml(vol.arcGoal)}">`
    );
    for (const ch of vol.chapters) {
      const note = ch.contentMd
        ? `${ch.outlineBrief ? `${ch.outlineBrief}\n\n` : ''}${ch.contentMd}`
        : ch.outlineBrief;
      lines.push(
        `      <outline text="${escapeXml(`第${ch.chapterIndex}章 ${ch.title}`)}" _note="${escapeXml(note)}" />`
      );
    }
    lines.push('    </outline>');
  }

  lines.push('  </body>', '</opml>');
  return lines.join('\n');
}

/**
 * Builds print-ready styled HTML for Electron `webContents.printToPDF()`.
 */
export function buildPrintableBookHtml(params: {
  bookTitle: string;
  authorName?: string;
  volumes: PrintableVolume[];
}): string {
  const sections: string[] = [];
  for (const vol of params.volumes) {
    sections.push(
      `<section class="volume-cover"><h2>第${vol.volumeIndex}卷</h2><h1>${escapeHtml(vol.title)}</h1>${vol.arcGoal ? `<p class="arc-goal">${escapeHtml(vol.arcGoal)}</p>` : ''}</section>`
    );
    for (const ch of vol.chapters) {
      const paragraphs = (ch.contentMd || ch.outlineBrief || '（待写）')
        .split(/\n+/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => `<p>${escapeHtml(p)}</p>`)
        .join('\n');
      sections.push(
        `<article class="chapter"><h3>第${ch.chapterIndex}章 ${escapeHtml(ch.title)}</h3>${paragraphs}</article>`
      );
    }
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(params.bookTitle)}</title>
<style>
  @page { size: A4; margin: 22mm 20mm; }
  body {
    font-family: "Noto Serif SC", "Source Han Serif SC", "SimSun", Georgia, serif;
    color: #1c1917;
    line-height: 1.85;
    font-size: 11pt;
  }
  .book-cover {
    page-break-after: always;
    text-align: center;
    padding-top: 38%;
  }
  .book-cover h1 { font-size: 28pt; letter-spacing: 0.08em; margin-bottom: 12pt; }
  .book-cover .author { font-size: 12pt; color: #57534e; }
  .volume-cover {
    page-break-before: always;
    page-break-after: always;
    text-align: center;
    padding-top: 32%;
  }
  .volume-cover h2 { font-size: 14pt; color: #78716c; letter-spacing: 0.14em; }
  .volume-cover h1 { font-size: 22pt; margin: 8pt 0; }
  .volume-cover .arc-goal { font-size: 10.5pt; color: #57534e; max-width: 72%; margin: 16pt auto; }
  .chapter { page-break-before: always; }
  .chapter h3 { font-size: 15pt; margin: 0 0 14pt 0; padding-bottom: 6pt; border-bottom: 1px solid #d6d3d1; }
  .chapter p { text-indent: 2em; margin: 0 0 8pt 0; text-align: justify; }
</style>
</head>
<body>
  <section class="book-cover">
    <h1>${escapeHtml(params.bookTitle)}</h1>
    <p class="author">${escapeHtml(params.authorName || 'AI 小说工厂导出')}</p>
  </section>
  ${sections.join('\n')}
</body>
</html>`;
}
