import type { GlobalRepositoryPort } from '@main/domain/ports';
import type { ImageGenResult } from '@shared/types/domain';

function escapeSvg(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildProceduralSvgFallback(params: {
  kind: 'cover' | 'portrait';
  title: string;
  subtitle: string;
}): string {
  const w = params.kind === 'cover' ? 600 : 512;
  const h = params.kind === 'cover' ? 840 : 512;
  const accent = params.kind === 'cover' ? '#d9a441' : '#7dd3fc';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#111318" />
      <stop offset="55%" stop-color="#1e222b" />
      <stop offset="100%" stop-color="#0b0c0f" />
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="35%" r="55%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.28" />
      <stop offset="100%" stop-color="#000000" stop-opacity="0" />
    </radialGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#bg)" />
  <rect width="${w}" height="${h}" fill="url(#glow)" />
  <rect x="28" y="28" width="${w - 56}" height="${h - 56}" fill="none" stroke="${accent}" stroke-opacity="0.4" stroke-width="1.5" />
  <text x="50%" y="${Math.round(h * 0.48)}" text-anchor="middle" fill="#f5f2ea" font-family="Noto Serif SC, Georgia, serif" font-size="${params.kind === 'cover' ? 46 : 38}" font-weight="600">${escapeSvg(params.title.slice(0, 12))}</text>
  <text x="50%" y="${Math.round(h * 0.56)}" text-anchor="middle" fill="${accent}" font-family="Noto Sans SC, sans-serif" font-size="${params.kind === 'cover' ? 18 : 16}" letter-spacing="2">${escapeSvg(params.subtitle.slice(0, 20))}</text>
</svg>`;
}

/**
 * Generates a cover or character portrait via configured OpenAI-compatible `/images/generations`.
 * When no compatible image provider/key is configured, honestly returns a deterministic SVG preview
 * with `usedFallback: true` instead of failing or faking an AI render.
 */
export async function generateImageAssetImpl(params: {
  globalRepo: GlobalRepositoryPort;
  kind: 'cover' | 'portrait';
  prompt: string;
  title?: string;
  subtitle?: string;
  providerId?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}): Promise<ImageGenResult> {
  const providers = params.globalRepo.listProviders();
  const targetMeta = params.providerId
    ? providers.find((p) => p.id === params.providerId)
    : providers.find((p) => p.isEnabled && p.providerType === 'openai');
  const runtime = targetMeta ? params.globalRepo.getDecryptedProvider(targetMeta.id) : null;

  if (!runtime || !runtime.apiKey) {
    const svg = buildProceduralSvgFallback({
      kind: params.kind,
      title: params.title || (params.kind === 'cover' ? '未命名小说' : '角色立绘'),
      subtitle: params.subtitle || params.prompt.slice(0, 20) || 'AI Novel Factory'
    });
    return {
      mimeType: 'image/svg+xml',
      base64: Buffer.from(svg, 'utf8').toString('base64'),
      usedFallback: true,
      modelUsed: 'procedural-svg-fallback',
      note: '未检测到可用的 OpenAI 兼容生图 API Key，已生成本地 SVG 版式预览；接入生图供应商后可一键出 PNG 大图。'
    };
  }

  const baseUrl = (runtime.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = params.model || 'gpt-image-1';
  const fetchFn = params.fetchImpl ?? fetch;
  const res = await fetchFn(`${baseUrl}/images/generations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${runtime.apiKey}`
    },
    body: JSON.stringify({
      model,
      prompt: params.prompt,
      size: params.kind === 'cover' ? '1024x1536' : '1024x1024',
      response_format: 'b64_json'
    })
  });
  if (!res.ok) {
    const svg = buildProceduralSvgFallback({
      kind: params.kind,
      title: params.title || (params.kind === 'cover' ? '未命名小说' : '角色立绘'),
      subtitle: params.subtitle || '生成降级预览'
    });
    return {
      mimeType: 'image/svg+xml',
      base64: Buffer.from(svg, 'utf8').toString('base64'),
      usedFallback: true,
      modelUsed: 'procedural-svg-fallback',
      note: `生图端点返回 HTTP ${res.status}，已自动回退为 SVG 版式预览。`
    };
  }
  const payload = (await res.json()) as { data?: Array<{ b64_json?: string }> };
  const b64 = payload.data?.[0]?.b64_json;
  if (!b64) {
    throw new Error('生图 API 未返回有效的 b64_json 图像数据。');
  }
  return {
    mimeType: 'image/png',
    base64: b64,
    usedFallback: false,
    modelUsed: model,
    note: 'AI 生图完成'
  };
}
