import { deflateSync } from 'node:zlib';
import type { BookRecord, GenrePresetId } from '@shared/types/domain';
import { computePngChunkCrc, parsePngChunks } from './charaCardV2';

export interface CoverAsset {
  bytes: Buffer;
  ext: 'png' | 'jpg';
  mimeType: 'image/png' | 'image/jpeg';
  isCustom: boolean;
}

const MAX_CUSTOM_COVER_BYTES = 10 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
    raw[rowStart] = 0;
    const t = y / (height - 1);
    const baseR = palette.top[0] + (palette.bottom[0] - palette.top[0]) * t;
    const baseG = palette.top[1] + (palette.bottom[1] - palette.top[1]) * t;
    const baseB = palette.top[2] + (palette.bottom[2] - palette.top[2]) * t;

    for (let x = 0; x < width; x += 1) {
      let r = baseR;
      let g = baseG;
      let b = baseB;

      const dx = (x - cx) / 240;
      const dy = (y - height * 0.44) / 300;
      const glow = Math.max(0, 1 - (dx * dx + dy * dy)) * 0.14;
      r += (palette.accent[0] - r) * glow;
      g += (palette.accent[1] - g) * glow;
      b += (palette.accent[2] - b) * glow;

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

      const inCornerX = (x >= 26 && x <= 62) || (x >= width - 63 && x <= width - 27);
      const inCornerY = (y >= 26 && y <= 62) || (y >= height - 63 && y <= height - 27);
      const onCornerBracket =
        inCornerX && inCornerY && (x === 50 || x === width - 51 || y === 50 || y === height - 51);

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
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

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

export function resolveCoverAsset(
  book: BookRecord,
  options: {
    coverImageBase64?: string;
    coverImageMimeType?: 'image/png' | 'image/jpeg';
  }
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
