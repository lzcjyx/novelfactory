import type { GlobalRepositoryPort, SecretVaultPort } from '@main/domain/ports';
import type { WebDavConfigMeta, WebDavSyncFileInfo } from '@shared/types/domain';
import { PipelineStateError } from '../pipelineErrors';

const WEBDAV_SETTING_KEY = 'webdav_sync_config_v1';

interface StoredWebDavConfig {
  endpointUrl: string;
  username: string;
  encryptedPassword: string | null;
  remoteDir: string;
  autoSyncEnabled: boolean;
}

function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new PipelineStateError('WebDAV 地址仅支持 http:// 或 https://。');
  }
  return trimmed;
}

function buildRemoteUrl(endpointUrl: string, remoteDir: string, fileName?: string): string {
  const cleanDir = remoteDir.trim().replace(/^\/+|\/+$/g, '');
  const parts = [endpointUrl.replace(/\/+$/, '')];
  if (cleanDir) parts.push(...cleanDir.split('/').map(encodeURIComponent));
  if (fileName) parts.push(encodeURIComponent(fileName));
  return parts.join('/');
}

function buildAuthHeader(username: string, password: string | null): Record<string, string> {
  if (!username && !password) return {};
  const token = Buffer.from(`${username}:${password ?? ''}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${token}` };
}

export function getWebDavConfigImpl(globalRepo: GlobalRepositoryPort): WebDavConfigMeta {
  const raw = globalRepo.getSetting<StoredWebDavConfig>(WEBDAV_SETTING_KEY);
  return {
    endpointUrl: raw?.endpointUrl ?? '',
    username: raw?.username ?? '',
    hasPassword: Boolean(raw?.encryptedPassword),
    remoteDir: raw?.remoteDir ?? '/novel-factory',
    autoSyncEnabled: Boolean(raw?.autoSyncEnabled)
  };
}

export function saveWebDavConfigImpl(params: {
  globalRepo: GlobalRepositoryPort;
  vault: SecretVaultPort;
  endpointUrl: string;
  username: string;
  password?: string | null;
  remoteDir: string;
  autoSyncEnabled: boolean;
}): WebDavConfigMeta {
  const prev = params.globalRepo.getSetting<StoredWebDavConfig>(WEBDAV_SETTING_KEY);
  let encryptedPassword = prev?.encryptedPassword ?? null;
  if (params.password === null) {
    encryptedPassword = null;
  } else if (typeof params.password === 'string' && params.password.length > 0) {
    encryptedPassword = params.vault.encrypt(params.password);
  }
  const stored: StoredWebDavConfig = {
    endpointUrl: normalizeEndpointUrl(params.endpointUrl),
    username: params.username.trim(),
    encryptedPassword,
    remoteDir: params.remoteDir.trim() || '/novel-factory',
    autoSyncEnabled: params.autoSyncEnabled
  };
  params.globalRepo.setSetting(WEBDAV_SETTING_KEY, stored);
  return {
    endpointUrl: stored.endpointUrl,
    username: stored.username,
    hasPassword: Boolean(stored.encryptedPassword),
    remoteDir: stored.remoteDir,
    autoSyncEnabled: stored.autoSyncEnabled
  };
}

function loadDecryptedConfig(
  globalRepo: GlobalRepositoryPort,
  vault: SecretVaultPort
): { endpointUrl: string; username: string; password: string | null; remoteDir: string } {
  const raw = globalRepo.getSetting<StoredWebDavConfig>(WEBDAV_SETTING_KEY);
  if (!raw || !raw.endpointUrl) {
    throw new PipelineStateError('请先配置 WebDAV 服务器地址。');
  }
  const password = raw.encryptedPassword ? vault.decrypt(raw.encryptedPassword) : null;
  return {
    endpointUrl: raw.endpointUrl,
    username: raw.username,
    password,
    remoteDir: raw.remoteDir || '/novel-factory'
  };
}

export async function testWebDavConnectionImpl(params: {
  globalRepo: GlobalRepositoryPort;
  vault: SecretVaultPort;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; message: string }> {
  const cfg = loadDecryptedConfig(params.globalRepo, params.vault);
  const fetchFn = params.fetchImpl ?? fetch;
  const targetUrl = buildRemoteUrl(cfg.endpointUrl, cfg.remoteDir);
  const res = await fetchFn(targetUrl, {
    method: 'PROPFIND',
    headers: {
      ...buildAuthHeader(cfg.username, cfg.password),
      Depth: '0'
    }
  });
  const ok = res.status >= 200 && res.status < 300;
  return {
    ok,
    status: res.status,
    message: ok
      ? `连接成功（HTTP ${res.status}）`
      : `服务器返回异常状态 HTTP ${res.status}（请检查路径或凭据）`
  };
}

export async function uploadBytesToWebDavImpl(params: {
  globalRepo: GlobalRepositoryPort;
  vault: SecretVaultPort;
  fileName: string;
  content: Buffer;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; remotePath: string; byteLength: number }> {
  const cfg = loadDecryptedConfig(params.globalRepo, params.vault);
  const fetchFn = params.fetchImpl ?? fetch;
  const remotePath = buildRemoteUrl(cfg.endpointUrl, cfg.remoteDir, params.fileName);
  const res = await fetchFn(remotePath, {
    method: 'PUT',
    headers: {
      ...buildAuthHeader(cfg.username, cfg.password),
      'Content-Type': 'application/octet-stream'
    },
    body: new Uint8Array(params.content)
  });
  if (res.status < 200 || res.status >= 300) {
    throw new PipelineStateError(`WebDAV 上传失败：HTTP ${res.status}`);
  }
  return { ok: true, remotePath, byteLength: params.content.length };
}

export function parseWebDavPropfindXml(xml: string): WebDavSyncFileInfo[] {
  const results: WebDavSyncFileInfo[] = [];
  const responseRegex = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = responseRegex.exec(xml)) !== null) {
    const block = match[1] ?? '';
    const hrefMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i
    );
    if (!hrefMatch) continue;
    const href = (hrefMatch[1] ?? '').trim();
    if (!href || href.endsWith('/')) continue;
    const lenMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i
    );
    const modMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?getlastmodified>/i
    );
    const decoded = decodeURIComponent(href.split('/').pop() || href);
    results.push({
      name: decoded,
      href,
      sizeBytes: lenMatch ? Number(lenMatch[1]) : 0,
      lastModified: modMatch ? (modMatch[1] ?? '').trim() : ''
    });
  }
  return results;
}

export async function listWebDavRemoteFilesImpl(params: {
  globalRepo: GlobalRepositoryPort;
  vault: SecretVaultPort;
  fetchImpl?: typeof fetch;
}): Promise<WebDavSyncFileInfo[]> {
  const cfg = loadDecryptedConfig(params.globalRepo, params.vault);
  const fetchFn = params.fetchImpl ?? fetch;
  const targetUrl = buildRemoteUrl(cfg.endpointUrl, cfg.remoteDir);
  const res = await fetchFn(targetUrl, {
    method: 'PROPFIND',
    headers: {
      ...buildAuthHeader(cfg.username, cfg.password),
      Depth: '1'
    }
  });
  if (res.status < 200 || res.status >= 300) {
    throw new PipelineStateError(`WebDAV 列目录失败：HTTP ${res.status}`);
  }
  const xml = await res.text();
  return parseWebDavPropfindXml(xml);
}

const MAX_WEBDAV_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export function sanitizeWebDavFileName(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    throw new PipelineStateError(`非法的远端文件名："${raw}"`);
  }
  return trimmed;
}

export async function downloadBytesFromWebDavImpl(params: {
  globalRepo: GlobalRepositoryPort;
  vault: SecretVaultPort;
  fileName: string;
  fetchImpl?: typeof fetch;
}): Promise<{ fileName: string; content: Buffer; byteLength: number }> {
  const safeName = sanitizeWebDavFileName(params.fileName);
  const cfg = loadDecryptedConfig(params.globalRepo, params.vault);
  const fetchFn = params.fetchImpl ?? fetch;
  const remotePath = buildRemoteUrl(cfg.endpointUrl, cfg.remoteDir, safeName);
  const res = await fetchFn(remotePath, {
    method: 'GET',
    headers: {
      ...buildAuthHeader(cfg.username, cfg.password)
    }
  });
  if (res.status < 200 || res.status >= 300) {
    throw new PipelineStateError(`WebDAV 下载失败：HTTP ${res.status}`);
  }
  const declaredLen = Number(res.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_WEBDAV_DOWNLOAD_BYTES) {
    throw new PipelineStateError(`远端文件超过 200 MB 安全上限（${Math.round(declaredLen / (1024 * 1024))} MB）。`);
  }
  const arr = await res.arrayBuffer();
  if (arr.byteLength > MAX_WEBDAV_DOWNLOAD_BYTES) {
    throw new PipelineStateError('远端文件超过 200 MB 安全上限。');
  }
  const content = Buffer.from(arr);
  return { fileName: safeName, content, byteLength: content.byteLength };
}

/**
 * Debounced non-blocking WebDAV auto-upload scheduler triggered after save/finalize
 * when `autoSyncEnabled` is enabled. Never throws into the writing flow.
 */
export class WebDavAutoSyncScheduler {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly uploadFn: (bookId: string) => Promise<unknown>,
    private readonly isEnabledFn: () => boolean,
    private readonly debounceMs = 2500,
    private readonly onError?: (bookId: string, err: unknown) => void
  ) {}

  notifyBookChanged(bookId: string): boolean {
    if (!this.isEnabledFn()) return false;
    const prev = this.timers.get(bookId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.timers.delete(bookId);
      if (!this.isEnabledFn()) return;
      void this.uploadFn(bookId).catch((err) => {
        this.onError?.(bookId, err);
      });
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(bookId, timer);
    return true;
  }

  dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
