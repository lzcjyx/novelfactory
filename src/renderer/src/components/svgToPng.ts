/**
 * Converts a UTF-8 SVG payload (encoded as base64) into a real PNG base64 string
 * using Chromium's built-in canvas renderer (supports CJK fonts, zero native deps).
 */
export async function svgBase64ToPngBase64(
  svgBase64: string,
  width = 512,
  height = 512
): Promise<string> {
  const dataUrl = `data:image/svg+xml;base64,${svgBase64}`;
  const img = new Image();
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('SVG 渲染为 PNG 失败。'));
    img.src = dataUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法初始化 Canvas 2D 上下文。');
  }
  ctx.drawImage(img, 0, 0, width, height);
  const pngUrl = canvas.toDataURL('image/png');
  const prefix = 'data:image/png;base64,';
  if (!pngUrl.startsWith(prefix)) {
    throw new Error('Canvas 未返回有效的 PNG 数据。');
  }
  return pngUrl.slice(prefix.length);
}
