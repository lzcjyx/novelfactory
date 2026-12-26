import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import {
  crc32,
  exportBookManuscript,
  parsePngChunks
} from '@main/infra/formats';

const RFC4122_URN_UUID_RE =
  /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Lightweight strict XML tag-nesting & entity well-formedness checker for unit tests
 * (external .NET XmlReader verification is also run separately).
 */
function assertWellFormedXml(xml: string, label: string): void {
  expect(xml, `${label} forbidden control char`).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  // Check raw unescaped `&` (allow only standard XML entities or numeric char refs)
  expect(xml, `${label} unescaped ampersand`).not.toMatch(
    /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/
  );

  // Strip XML declaration, DOCTYPE, and comments before tag stack verification
  const body = xml
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const stack: string[] = [];
  const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)(?:\s[^<>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(body)) !== null) {
    const isClose = match[1] === '/';
    const name = match[2]!;
    const isSelfClosing = match[3] === '/';
    if (isSelfClosing) continue;
    if (isClose) {
      const popped = stack.pop();
      expect(popped, `${label} mismatched close tag </${name}> (top=${popped})`).toBe(name);
    } else {
      stack.push(name);
    }
  }
  expect(stack, `${label} unclosed tags`).toEqual([]);
}

interface ParsedZipEntry {
  name: string;
  method: number;
  crc: number;
  flags: number;
  extraLen: number;
  localOffset: number;
  data: Buffer;
}

/**
 * Strict ZIP parser validating Local File Headers, Central Directory Headers,
 * EOCD record counts/offsets, and CRC32 checksums.
 */
function parseAndValidateZip(zipBuf: Buffer): ParsedZipEntry[] {
  const entries: ParsedZipEntry[] = [];
  let offset = 0;

  while (offset + 4 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) {
      break;
    }
    const localOffset = offset;
    const flags = zipBuf.readUInt16LE(offset + 6);
    const method = zipBuf.readUInt16LE(offset + 8);
    const crc = zipBuf.readUInt32LE(offset + 14);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const uncompSize = zipBuf.readUInt32LE(offset + 22);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    expect(data.byteLength).toBe(uncompSize);
    expect(crc32(data)).toBe(crc);
    entries.push({ name, method, crc, flags, extraLen, localOffset, data });
    offset = dataStart + compSize;
  }

  // Validate Central Directory matches Local File Headers 1:1
  const cdStartOffset = offset;
  let cdCount = 0;
  while (offset + 4 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x02014b50) {
    const cdFlags = zipBuf.readUInt16LE(offset + 8);
    const cdMethod = zipBuf.readUInt16LE(offset + 10);
    const cdCrc = zipBuf.readUInt32LE(offset + 16);
    const cdNameLen = zipBuf.readUInt16LE(offset + 28);
    const cdExtraLen = zipBuf.readUInt16LE(offset + 30);
    const cdCommentLen = zipBuf.readUInt16LE(offset + 32);
    const relLocalOffset = zipBuf.readUInt32LE(offset + 42);
    const cdName = zipBuf.subarray(offset + 46, offset + 46 + cdNameLen).toString('utf8');

    const local = entries[cdCount];
    expect(local).toBeDefined();
    expect(cdName).toBe(local!.name);
    expect(cdFlags).toBe(local!.flags);
    expect(cdMethod).toBe(local!.method);
    expect(cdCrc).toBe(local!.crc);
    expect(relLocalOffset).toBe(local!.localOffset);

    cdCount += 1;
    offset += 46 + cdNameLen + cdExtraLen + cdCommentLen;
  }

  // Validate EOCD record
  expect(zipBuf.readUInt32LE(offset)).toBe(0x06054b50);
  const cdSize = offset - cdStartOffset;
  expect(zipBuf.readUInt16LE(offset + 8)).toBe(entries.length);
  expect(zipBuf.readUInt16LE(offset + 10)).toBe(entries.length);
  expect(zipBuf.readUInt32LE(offset + 12)).toBe(cdSize);
  expect(zipBuf.readUInt32LE(offset + 16)).toBe(cdStartOffset);
  expect(offset + 22).toBe(zipBuf.byteLength);

  return entries;
}

describe('Manuscript Exporter (MD / TXT / EPUB 3 Cover+TOC / Split-Volume ZIP)', () => {
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) db.close();
    }
  });

  function createSeededBook() {
    const db = openSqliteDatabase(':memory:');
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    repo.createBook({
      id: 'b-exp',
      title: '青铜秤<试炼>:卷一',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });

    repo.createVolume({
      id: 'v1',
      bookId: 'b-exp',
      volumeIndex: 1,
      title: '烬火初燃',
      arcGoal: '走出黑铁矿区 & 探明残秤',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    repo.createVolume({
      id: 'v2',
      bookId: 'b-exp',
      volumeIndex: 2,
      title: '北境风云',
      arcGoal: '查明旧案真相',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    const ch1 = repo.createChapter({
      id: 'c1',
      volumeId: 'v1',
      chapterIndex: 1,
      title: '残秤醒来',
      outlineBrief: '沈烬在矿坑拾得青铜秤。',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '',
      wordCount: 0
    });
    const ver1 = repo.createChapterVersion({
      id: 'ver1',
      chapterId: ch1.id,
      source: 'ai_initial',
      contentMd:
        '# 矿坑夜火\n\n> 引子说明\u0007\n\n---\n\n- 铁镐\n- 残灯\n\n他抬起**青铜秤**，低声说：“这笔账<还没完> & 必须算清。”',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock/test',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch1.id, ver1.id);

    const ch2 = repo.createChapter({
      id: 'c2',
      volumeId: 'v2',
      chapterIndex: 2,
      title: '雪夜来客',
      outlineBrief: '第二卷首章细纲。',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '',
      wordCount: 0
    });
    const ver2 = repo.createChapterVersion({
      id: 'ver2',
      chapterId: ch2.id,
      source: 'ai_initial',
      contentMd: '雪压栈道，执秤司的铁牌在风中叮当轻响。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock/test',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch2.id, ver2.id);

    // Chapter 3 planned (unwritten) in v2
    repo.createChapter({
      id: 'c3',
      volumeId: 'v2',
      chapterIndex: 3,
      title: '未写之章',
      outlineBrief: '未动笔的第二卷细纲占位。',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'planned',
      summaryShort: '',
      wordCount: 0
    });

    return repo;
  }

  it('exports Markdown and strips formatting cleanly for TXT while honoring filters', () => {
    const repo = createSeededBook();

    const md = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'md',
      authorName: '测试作者',
      includeUnwrittenOutline: false
    });
    const mdText = Buffer.from(md.contentBase64, 'base64').toString('utf8');
    expect(md.fileName).toBe('青铜秤_试炼_卷一.md');
    expect(md.chapterCount).toBe(2);
    expect(md.volumeCount).toBe(2);
    expect(mdText).toContain('# 青铜秤<试炼>:卷一');
    expect(mdText).toContain('- 作者：测试作者');
    expect(mdText).toContain('## 第1卷 烬火初燃');
    expect(mdText).toContain('## 第2卷 北境风云');
    expect(mdText).toContain('**青铜秤**');
    expect(mdText).not.toContain('未写之章');

    const mdWithOutline = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'md',
      includeUnwrittenOutline: true
    });
    expect(mdWithOutline.chapterCount).toBe(3);
    expect(Buffer.from(mdWithOutline.contentBase64, 'base64').toString('utf8')).toContain(
      '未动笔的第二卷细纲占位'
    );

    const txt = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'txt',
      volumeId: 'v1',
      authorName: '测试作者'
    });
    const txtContent = Buffer.from(txt.contentBase64, 'base64').toString('utf8');
    expect(txt.fileName).toContain('-vol.txt');
    expect(txtContent).toContain('《青铜秤<试炼>:卷一》');
    expect(txtContent).toContain('作者：测试作者');
    expect(txtContent).not.toContain('**青铜秤**');
    expect(txtContent).toContain('青铜秤');
    expect(txtContent).not.toContain('雪夜来客');

    expect(() =>
      exportBookManuscript(repo, { bookId: 'b-exp', format: 'txt', volumeId: 'missing-vol' })
    ).toThrow(/not found/i);
  });

  it('exports spec-valid EPUB 3 archive with default PNG cover, volume-nested TOC, NCX, and escaped XHTML', () => {
    const repo = createSeededBook();
    const res = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'epub',
      authorName: '墨笔工坊',
      includeUnwrittenOutline: false
    });
    const epubBuf = Buffer.from(res.contentBase64, 'base64');
    expect(res.mimeType).toBe('application/epub+zip');
    expect(res.fileName.endsWith('.epub')).toBe(true);
    expect(res.volumeCount).toBe(2);
    expect(res.isArchive).toBe(false);

    const entries = parseAndValidateZip(epubBuf);
    expect(entries[0]?.name).toBe('mimetype');
    expect(entries[0]?.method).toBe(0);
    expect(entries[0]?.extraLen).toBe(0);
    expect(entries[0]?.data.toString('ascii')).toBe('application/epub+zip');

    // Cover image is valid pure-TS PNG
    const coverPng = entries.find((e) => e.name === 'OEBPS/cover.png')!;
    expect(coverPng).toBeDefined();
    expect(coverPng.method).toBe(0);
    const pngChunks = parsePngChunks(coverPng.data, { verifyCrc: true });
    expect(pngChunks[0]?.type).toBe('IHDR');
    expect(pngChunks[0]?.data.readUInt32BE(0)).toBe(480);
    expect(pngChunks[0]?.data.readUInt32BE(4)).toBe(720);
    expect(pngChunks[pngChunks.length - 1]?.type).toBe('IEND');

    const coverXhtml = entries.find((e) => e.name === 'OEBPS/cover.xhtml')!.data.toString('utf8');
    expect(coverXhtml).toContain('cover.png');
    expect(coverXhtml).toContain('青铜秤&lt;试炼&gt;:卷一');
    expect(coverXhtml).toContain('墨笔工坊');
    expect(coverXhtml).toContain('2 卷 · 2 章');

    // OPF metadata, cover property, NCX spine reference, guide
    const opf = entries.find((e) => e.name === 'OEBPS/content.opf')!.data.toString('utf8');
    expect(opf).toContain('&lt;试炼&gt;');
    expect(opf).toContain('<dc:creator>墨笔工坊</dc:creator>');
    expect(opf).toContain('properties="cover-image"');
    expect(opf).toContain('properties="nav"');
    expect(opf).toContain('<meta name="cover" content="cover-image" />');
    expect(opf).toContain('<spine toc="ncx">');
    expect(opf).toContain('<reference type="cover"');
    expect(opf).toContain('idref="vol_0001"');
    expect(opf).toContain('idref="vol_0002"');

    // Volume-nested nav.xhtml & landmarks
    const nav = entries.find((e) => e.name === 'OEBPS/nav.xhtml')!.data.toString('utf8');
    expect(nav).toContain('<a href="vol_0001.xhtml">第1卷 烬火初燃</a>');
    expect(nav).toContain('<a href="ch_0001.xhtml">第1章 残秤醒来</a>');
    expect(nav).toContain('<a href="vol_0002.xhtml">第2卷 北境风云</a>');
    expect(nav).toContain('<a href="ch_0002.xhtml">第2章 雪夜来客</a>');
    expect(nav).toContain('epub:type="landmarks"');
    expect(nav).toContain('epub:type="bodymatter" href="vol_0001.xhtml"');

    // EPUB 2 toc.ncx matches book ID (valid RFC 4122 urn:uuid:) & volume nesting
    const ncx = entries.find((e) => e.name === 'OEBPS/toc.ncx')!.data.toString('utf8');
    const opfIdMatch = opf.match(/<dc:identifier[^>]*>([^<]+)<\/dc:identifier>/);
    expect(opfIdMatch).not.toBeNull();
    expect(opfIdMatch![1]).toMatch(RFC4122_URN_UUID_RE);
    expect(ncx).toContain(`content="${opfIdMatch![1]}"`);
    expect(ncx).toContain('name="dtb:depth" content="2"');
    expect(ncx).toContain('playOrder="1"');
    expect(ncx).toContain('playOrder="4"');

    // Volume divider page & Markdown conversion
    const vol1 = entries.find((e) => e.name === 'OEBPS/vol_0001.xhtml')!.data.toString('utf8');
    expect(vol1).toContain('走出黑铁矿区 &amp; 探明残秤');
    const ch1Xml = entries.find((e) => e.name === 'OEBPS/ch_0001.xhtml')!.data.toString('utf8');
    expect(ch1Xml).toContain('&lt;还没完&gt; &amp; 必须算清');
    expect(ch1Xml).toContain('<strong>青铜秤</strong>');
    expect(ch1Xml).toContain('<blockquote><p>引子说明</p></blockquote>');
    expect(ch1Xml).toContain('<hr />');
    expect(ch1Xml).toContain('<ul><li>铁镐</li><li>残灯</li></ul>');
    expect(ch1Xml).not.toContain('\u0007');

    // Validate every XML/OPF/XHTML/NCX file is well-formed
    for (const entry of entries) {
      if (/\.(xml|opf|xhtml|ncx)$/i.test(entry.name)) {
        assertWellFormedXml(entry.data.toString('utf8'), entry.name);
      }
    }
  });

  it('keeps EPUB XHTML strictly well-formed on tricky Markdown and sanitizes TXT output', () => {
    const repo = createSeededBook();
    const nastyProse = [
      '这里有 ***加粗斜体*** 和 **粗体里的 *斜体** 交叉*。',
      '行内代码里有星号：`**不是粗体**` 以及 `a * b` 和 `**unclosed` 接 `end**`，还有 **外层 `code` 包裹**。',
      '# 单行标题紧接正文\n紧跟着的第二行正文不该吞成标题。',
      '#### 四级标题测试',
      '> 引用第一行\n非引用正文行',
      '1. 有序A\n2. 有序B',
      '```\n<raw> & *not-em*\n```',
      '控制字符 \u0000\u0007\u0008\u001b 和 3 * 4 * 5 以及 ---'
    ].join('\n\n');

    const ch = repo.createChapter({
      id: 'c-nasty',
      volumeId: 'v1',
      chapterIndex: 99,
      title: '边界<测试> & "引号"',
      outlineBrief: 'edge cases',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '',
      wordCount: 0
    });
    const ver = repo.createChapterVersion({
      id: 'ver-nasty',
      chapterId: ch.id,
      source: 'ai_initial',
      contentMd: nastyProse,
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock/test',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch.id, ver.id);

    const epub = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'epub',
      volumeId: 'v1'
    });
    const entries = parseAndValidateZip(Buffer.from(epub.contentBase64, 'base64'));
    for (const entry of entries) {
      if (/\.(xml|opf|xhtml|ncx)$/i.test(entry.name)) {
        assertWellFormedXml(entry.data.toString('utf8'), entry.name);
      }
    }
    const chXml = entries.find((e) => e.name === 'OEBPS/ch_0002.xhtml')!.data.toString('utf8');
    expect(chXml).toContain('<em><strong>加粗斜体</strong></em>');
    expect(chXml).toContain('<code>**不是粗体**</code>');
    expect(chXml).toContain('<code>**unclosed</code> 接 <code>end**</code>');
    expect(chXml).toContain('<strong>外层 <code>code</code> 包裹</strong>');
    expect(chXml).toContain('<h2>单行标题紧接正文</h2>');
    expect(chXml).toContain('<p>紧跟着的第二行正文不该吞成标题。</p>');
    expect(chXml).toContain('<h4>四级标题测试</h4>');
    expect(chXml).toContain('<blockquote><p>引用第一行</p></blockquote>');
    expect(chXml).toContain('<p>非引用正文行</p>');
    expect(chXml).toContain('<ol><li>有序A</li><li>有序B</li></ol>');
    expect(chXml).toContain('<pre><code>&lt;raw&gt; &amp; *not-em*</code></pre>');
    expect(chXml).toContain('3 * 4 * 5');

    const txt = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'txt',
      volumeId: 'v1'
    });
    const txtContent = Buffer.from(txt.contentBase64, 'base64').toString('utf8');
    expect(txtContent).toContain('3 * 4 * 5');
    expect(txtContent).toContain('**不是粗体**');
    expect(txtContent).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    expect(txtContent).not.toContain('#### ');
    expect(txtContent).toContain('四级标题测试');
  });

  it('supports custom JPEG/PNG covers and rejects mismatched or corrupt cover data', () => {
    const repo = createSeededBook();
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

    const res = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'epub',
      coverImageBase64: fakeJpeg.toString('base64'),
      coverImageMimeType: 'image/jpeg'
    });
    const entries = parseAndValidateZip(Buffer.from(res.contentBase64, 'base64'));
    const coverJpg = entries.find((e) => e.name === 'OEBPS/cover.jpg')!;
    expect(coverJpg).toBeDefined();
    expect(coverJpg.data.equals(fakeJpeg)).toBe(true);
    const coverXhtml = entries.find((e) => e.name === 'OEBPS/cover.xhtml')!.data.toString('utf8');
    expect(coverXhtml).toContain('src="cover.jpg"');
    expect(coverXhtml).not.toContain('cover-overlay');

    expect(() =>
      exportBookManuscript(repo, {
        bookId: 'b-exp',
        format: 'epub',
        coverImageBase64: fakeJpeg.toString('base64'),
        coverImageMimeType: 'image/png'
      })
    ).toThrow(/PNG/);

    expect(() =>
      exportBookManuscript(repo, {
        bookId: 'b-exp',
        format: 'epub',
        coverImageBase64: Buffer.from('not-an-image').toString('base64')
      })
    ).toThrow(/PNG|JPEG/);

    // Valid PNG 8-byte signature followed by corrupt/truncated body must be rejected
    const corruptPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('corrupt-png-payload')
    ]);
    expect(() =>
      exportBookManuscript(repo, {
        bookId: 'b-exp',
        format: 'epub',
        coverImageBase64: corruptPng.toString('base64'),
        coverImageMimeType: 'image/png'
      })
    ).toThrow(/损坏|不合法/);
  });

  it('exports split-volume ZIP bundles for MD, TXT, and nested EPUB 3 volumes', () => {
    const repo = createSeededBook();

    const splitMd = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'md',
      splitByVolume: true
    });
    expect(splitMd.isArchive).toBe(true);
    expect(splitMd.mimeType).toBe('application/zip');
    expect(splitMd.fileName).toBe('青铜秤_试炼_卷一-split-md.zip');
    expect(splitMd.volumeCount).toBe(2);
    expect(splitMd.fileCount).toBe(2);

    const mdEntries = parseAndValidateZip(Buffer.from(splitMd.contentBase64, 'base64'));
    expect(mdEntries.map((e) => e.name)).toEqual([
      '00-导出清单.txt',
      '01-第1卷_烬火初燃.md',
      '02-第2卷_北境风云.md'
    ]);
    expect(mdEntries[0]!.data.toString('utf8')).toContain('导出卷数：2 卷');
    expect(mdEntries[1]!.data.toString('utf8')).toContain('残秤醒来');
    expect(mdEntries[1]!.data.toString('utf8')).not.toContain('雪夜来客');

    const splitEpub = exportBookManuscript(repo, {
      bookId: 'b-exp',
      format: 'epub',
      splitByVolume: true
    });
    const epubBundleEntries = parseAndValidateZip(Buffer.from(splitEpub.contentBase64, 'base64'));
    expect(epubBundleEntries).toHaveLength(3);
    expect(epubBundleEntries[1]!.method).toBe(0); // nested EPUB stored without double compression

    const vol1EpubEntries = parseAndValidateZip(epubBundleEntries[1]!.data);
    expect(vol1EpubEntries[0]?.name).toBe('mimetype');
    expect(vol1EpubEntries[0]?.method).toBe(0);
    const vol1Opf = vol1EpubEntries.find((e) => e.name === 'OEBPS/content.opf')!.data.toString('utf8');
    const vol1Id = vol1Opf.match(/<dc:identifier[^>]*>([^<]+)<\/dc:identifier>/)?.[1];
    expect(vol1Id).toMatch(RFC4122_URN_UUID_RE);
    expect(vol1EpubEntries.some((e) => e.name === 'OEBPS/cover.png')).toBe(true);

    const vol2EpubEntries = parseAndValidateZip(epubBundleEntries[2]!.data);
    const vol2Opf = vol2EpubEntries.find((e) => e.name === 'OEBPS/content.opf')!.data.toString('utf8');
    const vol2Id = vol2Opf.match(/<dc:identifier[^>]*>([^<]+)<\/dc:identifier>/)?.[1];
    expect(vol2Id).toMatch(RFC4122_URN_UUID_RE);
    expect(vol2Id).not.toBe(vol1Id);
    const vol2Nav = vol2EpubEntries.find((e) => e.name === 'OEBPS/nav.xhtml')!.data.toString('utf8');
    expect(vol2Nav).toContain('第2章 雪夜来客');
    expect(vol2Nav).not.toContain('残秤醒来');
  });

  it('handles empty books gracefully across MD, TXT, EPUB, and split-volume ZIP', () => {
    const db = openSqliteDatabase(':memory:');
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    repo.createBook({
      id: 'b-empty',
      title: '空书测试',
      genrePreset: 'scifi',
      povMode: 'first_person',
      targetTotalWords: 50000,
      targetChapterWords: 2000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'draft',
      styleProfileJson: '{}'
    });

    for (const format of ['md', 'txt', 'epub'] as const) {
      const res = exportBookManuscript(repo, { bookId: 'b-empty', format });
      expect(res.chapterCount).toBe(0);
      expect(res.byteLength).toBeGreaterThan(0);

      if (format === 'epub') {
        const entries = parseAndValidateZip(Buffer.from(res.contentBase64, 'base64'));
        expect(entries.some((e) => e.name === 'OEBPS/cover.png')).toBe(true);
        expect(entries.some((e) => e.name === 'OEBPS/toc.ncx')).toBe(true);
      }

      const splitRes = exportBookManuscript(repo, {
        bookId: 'b-empty',
        format,
        splitByVolume: true
      });
      expect(splitRes.isArchive).toBe(true);
      expect(splitRes.volumeCount).toBe(0);
      const entries = parseAndValidateZip(Buffer.from(splitRes.contentBase64, 'base64'));
      expect(entries.map((e) => e.name)).toEqual(['00-导出清单.txt']);
    }
  });

  it('exports split-by-chapter TXT ZIP with idempotent full-width two-space paragraph indentation', () => {
    const db = openSqliteDatabase(':memory:');
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    repo.createBook({
      id: 'b-webnovel',
      title: '东海问道录',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1000000,
      targetChapterWords: 4000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v-1',
      bookId: 'b-webnovel',
      volumeIndex: 1,
      title: '潜龙起渊',
      arcGoal: '走出东海',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const ch1 = repo.createChapter({
      id: 'c-1',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '雨夜执秤',
      outlineBrief: '细纲一',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '雨夜偶得青铜秤',
      wordCount: 40
    });
    const ver1 = repo.createChapterVersion({
      id: 'ver-1',
      chapterId: ch1.id,
      source: 'ai_initial',
      contentMd: '第一段没有缩进。\n\n\u3000\u3000第二段已有两格全角。\n\n\u3000第三段只有一格全角。\n\n---',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch1.id, ver1.id);

    const ch2 = repo.createChapter({
      id: 'c-2',
      volumeId: vol.id,
      chapterIndex: 2,
      title: '潮声入剑',
      outlineBrief: '细纲二',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '剑意初成',
      wordCount: 20
    });
    const ver2 = repo.createChapterVersion({
      id: 'ver-2',
      chapterId: ch2.id,
      source: 'ai_initial',
      contentMd: '**粗体开篇**与*斜体*，浪潮拍打礁石。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch2.id, ver2.id);

    // Single TXT with indentation
    const singleTxt = exportBookManuscript(repo, {
      bookId: 'b-webnovel',
      format: 'txt',
      indentParagraphs: true
    });
    const singleText = Buffer.from(singleTxt.contentBase64, 'base64').toString('utf8');
    expect(singleText).toContain('\u3000\u3000第一段没有缩进。');
    expect(singleText).toContain('\n\u3000\u3000第二段已有两格全角。');
    expect(singleText).not.toContain('\u3000\u3000\u3000\u3000第二段已有两格全角。');
    expect(singleText).toContain('\n\u3000\u3000第三段只有一格全角。');

    // Split-by-chapter TXT ZIP
    const splitRes = exportBookManuscript(repo, {
      bookId: 'b-webnovel',
      format: 'txt',
      splitByChapter: true,
      indentParagraphs: true
    });
    expect(splitRes.isArchive).toBe(true);
    expect(splitRes.fileName).toBe('东海问道录-chapters-txt.zip');
    expect(splitRes.fileCount).toBe(2);
    expect(splitRes.chapterCount).toBe(2);

    const entries = parseAndValidateZip(Buffer.from(splitRes.contentBase64, 'base64'));
    expect(entries.map((e) => e.name)).toEqual([
      '00-导出清单.txt',
      '0001-第1章_雨夜执秤.txt',
      '0002-第2章_潮声入剑.txt'
    ]);
    const ch1Txt = entries[1]!.data.toString('utf8');
    expect(ch1Txt.startsWith('第1章 雨夜执秤\n\n')).toBe(true);
    expect(ch1Txt).toContain('\u3000\u3000第一段没有缩进。');
    expect(ch1Txt).toContain('\n----------------------------------------');
    expect(ch1Txt).not.toContain('\u3000\u3000----------------------------------------');

    const ch2Txt = entries[2]!.data.toString('utf8');
    expect(ch2Txt).toContain('\u3000\u3000粗体开篇与斜体，浪潮拍打礁石。');

    // Mutually exclusive flags & non-TXT rejection
    expect(() =>
      exportBookManuscript(repo, {
        bookId: 'b-webnovel',
        format: 'txt',
        splitByVolume: true,
        splitByChapter: true
      })
    ).toThrow(/不能同时启用/);
    expect(() =>
      exportBookManuscript(repo, {
        bookId: 'b-webnovel',
        format: 'md',
        splitByChapter: true
      })
    ).toThrow(/仅支持纯文本 TXT/);
  });

  it('exports Story Bible Markdown (bible_md) including world rules, characters with latest snapshots, lore, foreshadowing, and timeline', () => {
    const db = openSqliteDatabase(':memory:');
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    repo.createBook({
      id: 'b-bible',
      title: '青铜纪年',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 500000,
      targetChapterWords: 4500,
      worldRulesJson: JSON.stringify({
        era_and_geography: '灰烬纪元，九域割据。',
        power_or_tech_system: [
          { tier_order: 1, name: '听潮境', capability_boundary: '感知暗流', scarce_resource: '潮珠' }
        ],
        factions: [{ name: '渡海盟', alignment: '中立', core_interest: '守卫航线', keys: ['渡海盟'] }],
        hard_taboos: ['不可逆潮强渡']
      }),
      masterOutlineJson: JSON.stringify({
        logline: '孤舟少年寻回海图。',
        central_conflict: '迷雾封海。',
        volumes: [{ volume_index: 1, title: '起航', estimated_chapters: 30, arc_goal: '出海' }]
      }),
      masterOutlineStatus: 'approved',
      styleProfileJson: JSON.stringify({
        toneDescription: '冷峻克制',
        bannedPhrases: ['不由得'],
        fewShotSamples: ['雨打青石。']
      })
    });
    const vol = repo.createVolume({
      id: 'v-1',
      bookId: 'b-bible',
      volumeIndex: 1,
      title: '起航',
      arcGoal: '走出青石港',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '少年启程。',
      budgetLimitUsd: null
    });
    repo.createChapter({
      id: 'c-1',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '断舵',
      outlineBrief: '修复旧舟',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '顾舟修好旧舟',
      wordCount: 3200
    });
    const char = repo.upsertCharacter({
      id: 'char-1',
      name: '顾舟',
      aliasesJson: JSON.stringify(['孤客']),
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          description: '海港少年。',
          personality: '沉静坚韧',
          mes_example: '顾舟：风向变了。\n```text\n[罗盘刻度：北三]\n```'
        }
      }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-1',
      characterId: char.id,
      effectiveChapterIndex: 1,
      location: '青石港',
      powerRealm: '听潮初期',
      physicalMentalStatus: '健康',
      inventoryJson: JSON.stringify(['铜罗盘']),
      relationshipsJson: JSON.stringify([]),
      knownSecretsJson: JSON.stringify(['半枚海图下落']),
      isAlive: true,
      sourceChapterId: 'c-1'
    });
    repo.upsertLoreEntry({
      id: 'lore-1',
      category: 'item',
      title: '铜罗盘',
      keysJson: JSON.stringify(['罗盘']),
      secondaryKeysJson: '[]',
      content: '能指向古航道的残器。',
      constant: false,
      selective: true,
      insertionOrder: 100,
      tokenEstimate: 10,
      unlockedChapterIndex: 0,
      enabled: true
    });
    repo.upsertForeshadowing({
      id: 'fs-1',
      title: '沉船坐标',
      description: '罗盘背面刻有数字。',
      importance: 'main_arc',
      plantedChapterIndex: 1,
      targetResolveVolume: 2,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: JSON.stringify([char.id]),
      lastReferencedChapter: 1
    });
    repo.createTimelineEvent({
      id: 'tl-1',
      chapterIndex: 1,
      storyTimeLabel: '冬至夜',
      location: '青石港',
      eventSummary: '顾舟启动旧罗盘。',
      participantsJson: JSON.stringify([char.id])
    });

    const bible = exportBookManuscript(repo, {
      bookId: 'b-bible',
      format: 'bible_md',
      authorName: '测试作者'
    });
    expect(bible.format).toBe('bible_md');
    expect(bible.fileName).toBe('青铜纪年-bible.md');
    expect(bible.bibleStats).toEqual({
      characterCount: 1,
      loreCount: 1,
      foreshadowingCount: 1,
      timelineCount: 1
    });
    const text = Buffer.from(bible.contentBase64, 'base64').toString('utf8');
    expect(text).toContain('# 《青铜纪年》全书设定圣经（Story Bible）');
    expect(text).toContain('灰烬纪元，九域割据');
    expect(text).toContain('听潮境');
    expect(text).toContain('孤舟少年寻回海图');
    expect(text).toContain('顾舟');
    expect(text).toContain('铜罗盘');
    expect(text).toContain('沉船坐标');
    expect(text).toContain('冬至夜');
    expect(text).toContain('测试作者');
    // Dynamic Markdown fence prevents embedded ```text from breaking the dialogue sample block
    expect(text).toContain('````text\n顾舟：风向变了。\n```text\n[罗盘刻度：北三]\n```\n````');
  });
});
