import { GENRE_PRESETS } from '@shared/presets/genres';
import type { BookRecord, ChapterRecord, VolumeRecord } from '@shared/types/domain';
import type { CoverAsset } from './coverRenderer';
import { buildZipArchive, type ZipEntry } from './zipBuilder';

export interface EpubGroupedVolume {
  volume: VolumeRecord;
  chapters: Array<{ volume: VolumeRecord; chapter: ChapterRecord; contentMd: string }>;
  wordCount: number;
}

export function buildEpubBuffer(params: {
  book: BookRecord;
  groups: EpubGroupedVolume[];
  authorName: string;
  displayTitle: string;
  subtitle?: string;
  bookIdentifier: string;
  coverAsset: CoverAsset;
  totalChapters: number;
  totalWords: number;
  escapeXml: (raw: string) => string;
  markdownToXhtmlParagraphs: (md: string) => string;
}): Buffer {
  const { escapeXml, markdownToXhtmlParagraphs } = params;
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const genreLabel = GENRE_PRESETS[params.book.genrePreset]?.label ?? params.book.genrePreset;
  const coverHref = `cover.${params.coverAsset.ext}`;

  const styles = `body { font-family: serif; line-height: 1.85; padding: 1em 1.2em; color: #222; }
h1, h2, h3 { font-weight: bold; margin: 1.2em 0 0.6em; }
p { text-indent: 2em; margin: 0.45em 0; }
blockquote { margin: 0.8em 1.2em; padding-left: 0.8em; border-left: 3px solid #b38a46; color: #444; }
blockquote p { text-indent: 0; }
ul { margin: 0.6em 0 0.6em 1.5em; }
hr { border: 0; border-top: 1px solid #d4cfc4; margin: 1.4em auto; width: 40%; }
.meta { color: #666; font-size: 0.9em; text-indent: 0; }
.cover-body { margin: 0; padding: 0; text-align: center; background: #141924; color: #f3e9d2; }
.cover-wrap { position: relative; max-width: 480px; margin: 0 auto; }
.cover-img { width: 100%; height: auto; display: block; }
.cover-overlay { position: absolute; top: 18%; left: 10%; right: 10%; text-align: center; }
.cover-kicker { font-size: 0.85em; letter-spacing: 0.16em; color: #d6b272; text-indent: 0; margin: 0 0 0.8em; }
.cover-title { font-size: 2em; line-height: 1.25; margin: 0.2em 0; color: #f8f0dc; }
.cover-subtitle { font-size: 1.05em; margin: 0.8em 0 0; color: #dfcb9f; text-indent: 0; }
.cover-footer { position: absolute; bottom: 8%; left: 10%; right: 10%; text-align: center; font-size: 0.85em; color: #cbb68a; text-indent: 0; }
.volume-page { text-align: center; padding-top: 24%; }
.volume-page p { text-indent: 0; }
.volume-kicker { letter-spacing: 0.18em; color: #8c6a32; font-size: 0.95em; }
.volume-goal { margin-top: 1.2em; color: #555; font-size: 0.95em; }
nav#toc ol { padding-left: 1.4em; line-height: 1.75; }
nav#toc > ol > li { margin-top: 0.5em; font-weight: bold; }
nav#toc > ol > li > ol { font-weight: normal; margin-top: 0.25em; }`;

  const coverXhtml = params.coverAsset.isCustom
    ? `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>封面 - ${escapeXml(params.displayTitle)}</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body class="cover-body" epub:type="cover">
    <div class="cover-wrap">
      <img class="cover-img" src="${coverHref}" alt="${escapeXml(params.displayTitle)}" />
    </div>
  </body>
</html>`
    : `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>封面 - ${escapeXml(params.displayTitle)}</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body class="cover-body" epub:type="cover">
    <div class="cover-wrap">
      <img class="cover-img" src="${coverHref}" alt="${escapeXml(params.displayTitle)}" />
      <div class="cover-overlay">
        <p class="cover-kicker">${escapeXml(genreLabel)}</p>
        <h1 class="cover-title">${escapeXml(params.displayTitle)}</h1>
        ${params.subtitle ? `<p class="cover-subtitle">${escapeXml(params.subtitle)}</p>` : ''}
      </div>
      <div class="cover-footer">
        <p style="text-indent:0;margin:0;">${escapeXml(params.authorName)}</p>
        <p style="text-indent:0;margin:0.3em 0 0;">${params.groups.length} 卷 · ${params.totalChapters} 章 · 约 ${params.totalWords} 字</p>
      </div>
    </div>
  </body>
</html>`;

  interface VolumeAsset {
    id: string;
    href: string;
    title: string;
    xhtml: string;
    chapters: Array<{ id: string; href: string; title: string; xhtml: string }>;
  }

  const volumeAssets: VolumeAsset[] = [];
  let chCounter = 0;

  for (let vIdx = 0; vIdx < params.groups.length; vIdx += 1) {
    const group = params.groups[vIdx]!;
    const volId = `vol_${String(vIdx + 1).padStart(4, '0')}`;
    const volHref = `${volId}.xhtml`;
    const volTitle = `第${group.volume.volumeIndex}卷 ${group.volume.title}`;
    const volXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeXml(volTitle)}</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body epub:type="part">
    <div class="volume-page">
      <p class="volume-kicker">第 ${group.volume.volumeIndex} 卷</p>
      <h1>${escapeXml(group.volume.title)}</h1>
      ${group.volume.arcGoal.trim() ? `<p class="volume-goal">${escapeXml(group.volume.arcGoal.trim())}</p>` : ''}
      <p class="meta">本卷共 ${group.chapters.length} 章 · 约 ${group.wordCount} 字</p>
    </div>
  </body>
</html>`;

    const chapterAssets = group.chapters.map((item) => {
      chCounter += 1;
      const id = `ch_${String(chCounter).padStart(4, '0')}`;
      const href = `${id}.xhtml`;
      const title = `第${item.chapter.chapterIndex}章 ${item.chapter.title}`;
      const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeXml(title)}</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body>
    <p class="meta">${escapeXml(volTitle)}</p>
    <h1>${escapeXml(title)}</h1>
    ${markdownToXhtmlParagraphs(item.contentMd)}
  </body>
</html>`;
      return { id, href, title, xhtml };
    });

    volumeAssets.push({
      id: volId,
      href: volHref,
      title: volTitle,
      xhtml: volXhtml,
      chapters: chapterAssets
    });
  }

  const hasContent = volumeAssets.length > 0;
  const emptyPage = hasContent
    ? null
    : {
        id: 'ch_empty',
        href: 'ch_empty.xhtml',
        title: '导言',
        xhtml: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeXml(params.displayTitle)}</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body>
    <h1>${escapeXml(params.displayTitle)}</h1>
    <p>当前暂无已生成正文。</p>
  </body>
</html>`
      };

  const firstBodyHref = hasContent ? volumeAssets[0]!.href : emptyPage!.href;

  const nestedNavItems = hasContent
    ? volumeAssets
        .map((vol) => {
          const chLis = vol.chapters
            .map((ch) => `            <li><a href="${ch.href}">${escapeXml(ch.title)}</a></li>`)
            .join('\n');
          return `        <li>
          <a href="${vol.href}">${escapeXml(vol.title)}</a>
          <ol>
${chLis}
          </ol>
        </li>`;
        })
        .join('\n')
    : `        <li><a href="${emptyPage!.href}">${escapeXml(emptyPage!.title)}</a></li>`;

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>目录</title>
    <link rel="stylesheet" type="text/css" href="styles.css" />
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>目录</h1>
      <ol>
${nestedNavItems}
      </ol>
    </nav>
    <nav epub:type="landmarks" hidden="">
      <h2>导览</h2>
      <ol>
        <li><a epub:type="cover" href="cover.xhtml">封面</a></li>
        <li><a epub:type="toc" href="nav.xhtml">目录</a></li>
        <li><a epub:type="bodymatter" href="${firstBodyHref}">正文</a></li>
      </ol>
    </nav>
  </body>
</html>`;

  let playOrder = 0;
  const ncxNavPoints = hasContent
    ? volumeAssets
        .map((vol) => {
          playOrder += 1;
          const volOrder = playOrder;
          const childPoints = vol.chapters
            .map((ch) => {
              playOrder += 1;
              return `      <navPoint id="np_${ch.id}" playOrder="${playOrder}">
        <navLabel><text>${escapeXml(ch.title)}</text></navLabel>
        <content src="${ch.href}" />
      </navPoint>`;
            })
            .join('\n');
          return `    <navPoint id="np_${vol.id}" playOrder="${volOrder}">
      <navLabel><text>${escapeXml(vol.title)}</text></navLabel>
      <content src="${vol.href}" />
${childPoints}
    </navPoint>`;
        })
        .join('\n')
    : `    <navPoint id="np_empty" playOrder="1">
      <navLabel><text>${escapeXml(emptyPage!.title)}</text></navLabel>
      <content src="${emptyPage!.href}" />
    </navPoint>`;

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(params.bookIdentifier)}" />
    <meta name="dtb:depth" content="${hasContent ? 2 : 1}" />
    <meta name="dtb:totalPageCount" content="0" />
    <meta name="dtb:maxPageNumber" content="0" />
  </head>
  <docTitle><text>${escapeXml(params.displayTitle)}</text></docTitle>
  <docAuthor><text>${escapeXml(params.authorName)}</text></docAuthor>
  <navMap>
${ncxNavPoints}
  </navMap>
</ncx>`;

  const manifestLines: string[] = [
    `    <item id="cover-image" href="${coverHref}" media-type="${params.coverAsset.mimeType}" properties="cover-image" />`,
    `    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml" />`,
    `    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />`,
    `    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />`,
    `    <item id="css" href="styles.css" media-type="text/css" />`
  ];
  const spineLines: string[] = [
    `    <itemref idref="cover" />`,
    `    <itemref idref="nav" />`
  ];

  if (hasContent) {
    for (const vol of volumeAssets) {
      manifestLines.push(
        `    <item id="${vol.id}" href="${vol.href}" media-type="application/xhtml+xml" />`
      );
      spineLines.push(`    <itemref idref="${vol.id}" />`);
      for (const ch of vol.chapters) {
        manifestLines.push(
          `    <item id="${ch.id}" href="${ch.href}" media-type="application/xhtml+xml" />`
        );
        spineLines.push(`    <itemref idref="${ch.id}" />`);
      }
    }
  } else {
    manifestLines.push(
      `    <item id="${emptyPage!.id}" href="${emptyPage!.href}" media-type="application/xhtml+xml" />`
    );
    spineLines.push(`    <itemref idref="${emptyPage!.id}" />`);
  }

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(params.bookIdentifier)}</dc:identifier>
    <dc:title>${escapeXml(params.displayTitle)}</dc:title>
    <dc:language>zh-CN</dc:language>
    <dc:creator>${escapeXml(params.authorName)}</dc:creator>
    <meta property="dcterms:modified">${modifiedIso}</meta>
    <meta name="cover" content="cover-image" />
  </metadata>
  <manifest>
${manifestLines.join('\n')}
  </manifest>
  <spine toc="ncx">
${spineLines.join('\n')}
  </spine>
  <guide>
    <reference type="cover" title="封面" href="cover.xhtml" />
    <reference type="toc" title="目录" href="nav.xhtml" />
  </guide>
</package>`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />
  </rootfiles>
</container>`;

  const entries: ZipEntry[] = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from(containerXml, 'utf8') },
    { name: 'OEBPS/content.opf', data: Buffer.from(contentOpf, 'utf8') },
    { name: 'OEBPS/nav.xhtml', data: Buffer.from(navXhtml, 'utf8') },
    { name: 'OEBPS/toc.ncx', data: Buffer.from(tocNcx, 'utf8') },
    { name: 'OEBPS/styles.css', data: Buffer.from(styles, 'utf8') },
    { name: `OEBPS/${coverHref}`, data: params.coverAsset.bytes, store: true },
    { name: 'OEBPS/cover.xhtml', data: Buffer.from(coverXhtml, 'utf8') }
  ];

  if (hasContent) {
    for (const vol of volumeAssets) {
      entries.push({ name: `OEBPS/${vol.href}`, data: Buffer.from(vol.xhtml, 'utf8') });
      for (const ch of vol.chapters) {
        entries.push({ name: `OEBPS/${ch.href}`, data: Buffer.from(ch.xhtml, 'utf8') });
      }
    }
  } else {
    entries.push({
      name: `OEBPS/${emptyPage!.href}`,
      data: Buffer.from(emptyPage!.xhtml, 'utf8')
    });
  }

  return buildZipArchive(entries);
}
