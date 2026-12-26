import { createHash } from 'node:crypto';
import { deflateRawSync, deflateSync } from 'node:zlib';
import type { BookRepositoryPort } from '@main/domain/ports';
import { GENRE_PRESETS } from '@shared/presets/genres';
import { EXPORT_PLATFORM_PRESETS } from '@shared/presets/exportPresets';
import type {
  BookRecord,
  ChapterRecord,
  ExportPlatformPreset,
  ExportPreflightWarning,
  GenrePresetId,
  ManuscriptExportResult,
  VolumeRecord
} from '@shared/types/domain';
import { exportBookBibleMarkdown } from './bibleExporter';
import { computePngChunkCrc, crc32, parsePngChunks } from './charaCardV2';

export interface ExportManuscriptOptions {
  bookId: string;
  format: 'md' | 'txt' | 'epub' | 'bible_md';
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

interface ZipEntry {
  name: string;
  data: Buffer;
  store?: boolean;
}

interface CoverAsset {
  bytes: Buffer;
  ext: 'png' | 'jpg';
  mimeType: 'image/png' | 'image/jpeg';
  isCustom: boolean;
}

interface ResolvedExportChapter {
  volume: VolumeRecord;
  chapter: ChapterRecord;
  contentMd: string;
}

interface GroupedVolume {
  volume: VolumeRecord;
  chapters: ResolvedExportChapter[];
  wordCount: number;
}

const MAX_CUSTOM_COVER_BYTES = 10 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_AUTHOR = 'AI Novel Factory';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

function escapeXml(raw: string): string {
  return stripControlChars(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toUrnUuid(seed: string, existingUuid?: string): string {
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

        // Discard unclosed inner openers so tag intervals never cross.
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

function sanitizeFileSlug(title: string, maxLen = 60): string {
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

function markdownToXhtmlParagraphs(md: string): string {
  const lines = stripControlChars(md).replace(/\r\n/g, '\n').split('\n');
  const htmlBlocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (/^```/.test(line.trim())) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(escapeXml(lines[i]!));
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      htmlBlocks.push(`<pre><code>${codeLines.join('\n')}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (isHorizontalRuleLine(line)) {
      htmlBlocks.push('<hr />');
      i += 1;
      continue;
    }

    // ATX heading (single line only; `#` maps to `<h2>` since chapter title is `<h1>`)
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(6, Math.max(2, headingMatch[1]!.length));
      htmlBlocks.push(`<h${level}>${renderInlineMarkdownXhtml(headingMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    // Blockquote
    if (line.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) {
        quoteLines.push(renderInlineMarkdownXhtml(lines[i]!.replace(/^>\s?/, '')));
        i += 1;
      }
      htmlBlocks.push(`<blockquote><p>${quoteLines.join('<br/>')}</p></blockquote>`);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownXhtml(lines[i]!.replace(/^[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      htmlBlocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineMarkdownXhtml(lines[i]!.replace(/^\d+[.)]\s+/, ''))}</li>`);
        i += 1;
      }
      htmlBlocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Regular paragraph (stop before next blank line or block-level construct)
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

function buildPngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(computePngChunkCrc(type, data), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

type Rgb = readonly [number, number, number];

const GENRE_COVER_PALETTES: Record<GenrePresetId, { top: Rgb; bottom: Rgb; accent: Rgb }> = {
  cn_xuanhuan: { top: [20, 25, 36], bottom: [42, 30, 22], accent: [204, 156, 78] },
  cn_urban: { top: [19, 28, 43], bottom: [30, 44, 62], accent: [212, 166, 94] },
  scifi: { top: [10, 18, 32], bottom: [21, 42, 64], accent: [106, 181, 212] },
  mystery: { top: [26, 20, 24], bottom: [46, 30, 35], accent: [196, 149, 94] },
  cn_romance: { top: [38, 25, 35], bottom: [62, 37, 48], accent: [219, 168, 146] }
};

/**
 * Generates a clean pure-TS PNG cover image (480x720 RGB) with genre-aware
 * gradient, gilt double border frame, and centered geometric compass motif.
 */
export function generateDefaultCoverPng(genrePreset: GenrePresetId = 'cn_xuanhuan'): Buffer {
  const width = 480;
  const height = 720;
  const palette = GENRE_COVER_PALETTES[genrePreset] ?? GENRE_COVER_PALETTES.cn_xuanhuan;
  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(height * rowStride);

  const cx = width / 2;
  const cy = height * 0.61;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // filter type None
    const t = y / (height - 1);
    const baseR = palette.top[0] + (palette.bottom[0] - palette.top[0]) * t;
    const baseG = palette.top[1] + (palette.bottom[1] - palette.top[1]) * t;
    const baseB = palette.top[2] + (palette.bottom[2] - palette.top[2]) * t;

    for (let x = 0; x < width; x += 1) {
      let r = baseR;
      let g = baseG;
      let b = baseB;

      // Subtle vignette radial glow behind title & emblem
      const dx = (x - cx) / 240;
      const dy = (y - height * 0.44) / 300;
      const glow = Math.max(0, 1 - (dx * dx + dy * dy)) * 0.14;
      r += (palette.accent[0] - r) * glow;
      g += (palette.accent[1] - g) * glow;
      b += (palette.accent[2] - b) * glow;

      // Outer and inner decorative frames
      const onOuter =
        ((x >= 26 && x <= 27) || (x >= width - 28 && x <= width - 27)) &&
        y >= 26 &&
        y <= height - 27;
      const onOuterH =
        ((y >= 26 && y <= 27) || (y >= height - 28 && y <= height - 27)) &&
        x >= 26 &&
        x <= width - 27;
      const onInner =
        ((x === 38 || x === width - 39) && y >= 38 && y <= height - 39) ||
        ((y === 38 || y === height - 39) && x >= 38 && x <= width - 39);

      // Corner ornaments
      const inCornerX = (x >= 26 && x <= 62) || (x >= width - 63 && x <= width - 27);
      const inCornerY = (y >= 26 && y <= 62) || (y >= height - 63 && y <= height - 27);
      const onCornerBracket =
        inCornerX && inCornerY && (x === 50 || x === width - 51 || y === 50 || y === height - 51);

      // Emblem: rotated diamond + circle + vertical rule
      const ex = x - cx;
      const ey = y - cy;
      const dist = Math.hypot(ex, ey);
      const manhattan = Math.abs(ex) + Math.abs(ey);
      const onRing = Math.abs(dist - 58) <= 1.2 || Math.abs(dist - 46) <= 0.7;
      const onDiamond = Math.abs(manhattan - 76) <= 1.2;
      const onAxis =
        (Math.abs(ex) <= 0.8 && Math.abs(ey) <= 92) ||
        (Math.abs(ey) <= 0.8 && Math.abs(ex) <= 92);
      const onTopRule = y >= 152 && y <= 153 && Math.abs(ex) <= 68;
      const onBottomRule = y >= height - 110 && y <= height - 109 && Math.abs(ex) <= 52;

      let alpha = 0;
      if (onOuter || onOuterH) alpha = 0.78;
      else if (onInner || onCornerBracket) alpha = 0.42;
      else if (onRing || onDiamond) alpha = 0.56;
      else if (onAxis || onTopRule || onBottomRule) alpha = 0.34;

      if (alpha > 0) {
        r = r * (1 - alpha) + palette.accent[0] * alpha;
        g = g * (1 - alpha) + palette.accent[1] * alpha;
        b = b * (1 - alpha) + palette.accent[2] * alpha;
      }

      const px = rowStart + 1 + x * 3;
      raw[px] = Math.max(0, Math.min(255, Math.round(r)));
      raw[px + 1] = Math.max(0, Math.min(255, Math.round(g)));
      raw[px + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    PNG_SIG,
    buildPngChunk('IHDR', ihdr),
    buildPngChunk('IDAT', idat),
    buildPngChunk('IEND', Buffer.alloc(0))
  ]);
}

function isJpegBytes(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function isPngSignature(buf: Buffer): boolean {
  return buf.length >= PNG_SIG.length && buf.subarray(0, PNG_SIG.length).equals(PNG_SIG);
}

function resolveCoverAsset(
  book: BookRecord,
  options: ExportManuscriptOptions
): CoverAsset {
  if (!options.coverImageBase64?.trim()) {
    return {
      bytes: generateDefaultCoverPng(book.genrePreset),
      ext: 'png',
      mimeType: 'image/png',
      isCustom: false
    };
  }

  const bytes = Buffer.from(options.coverImageBase64.trim(), 'base64');
  if (bytes.byteLength === 0) {
    throw new Error('自定义封面图片数据为空。');
  }
  if (bytes.byteLength > MAX_CUSTOM_COVER_BYTES) {
    throw new Error('自定义封面图片超过 10MB 上限。');
  }

  const detectedPng = isPngSignature(bytes);
  const detectedJpeg = isJpegBytes(bytes);
  if (!detectedPng && !detectedJpeg) {
    throw new Error('自定义封面仅支持有效的 PNG 或 JPEG 图片。');
  }
  if (options.coverImageMimeType === 'image/png' && !detectedPng) {
    throw new Error('声明为 PNG 的封面文件头不匹配。');
  }
  if (options.coverImageMimeType === 'image/jpeg' && !detectedJpeg) {
    throw new Error('声明为 JPEG 的封面文件头不匹配。');
  }

  if (detectedPng) {
    try {
      parsePngChunks(bytes, { verifyCrc: true });
    } catch {
      throw new Error('自定义 PNG 封面文件已损坏或结构不合法。');
    }
    return { bytes, ext: 'png', mimeType: 'image/png', isCustom: true };
  }
  return { bytes, ext: 'jpg', mimeType: 'image/jpeg', isCustom: true };
}

/**
 * Minimal pure-TS ZIP builder supporting STORE (required for EPUB mimetype
 * and pre-compressed nested EPUBs) and raw DEFLATE for all other entries.
 */
export function buildZipArchive(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed);
    const shouldStore = entry.store === true;
    const compressed = shouldStore ? uncompressed : deflateRawSync(uncompressed);
    const method = shouldStore ? 0 : 8;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDirBuffer = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirBuffer.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuffer, endRecord]);
}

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

function renderMarkdownDocument(params: {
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

function formatTxtChapterBody(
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
  format: 'md' | 'txt' | 'epub',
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

function renderTxtDocument(params: {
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

function buildEpubBuffer(params: {
  book: BookRecord;
  groups: GroupedVolume[];
  authorName: string;
  displayTitle: string;
  subtitle?: string;
  bookIdentifier: string;
  coverAsset: CoverAsset;
  totalChapters: number;
  totalWords: number;
}): Buffer {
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

  // EPUB 2 NCX for broad reader compatibility (Kindle/Calibre/legacy apps)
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

  // Split-by-chapter TXT ZIP bundle (platform batch upload ready: Fanqie / Qidian / Feilu)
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

  // Split-volume ZIP bundle export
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
          totalWords: group.wordCount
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
    totalWords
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
