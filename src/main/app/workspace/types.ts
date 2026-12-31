import { accessSync, constants, existsSync, mkdirSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { ClockPort, GlobalRepositoryPort, SecretVaultPort } from '@main/domain/ports';
import type { BookRepository, SqliteDatabase } from '@main/infra/db';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type { HybridRetriever } from '@main/infra/retrieval';
import type {
  VectorIndexRebuildProgressEvent
} from '@shared/types/domain';
import type { PipelineStreamEvent } from '@shared/contracts/pipeline';
import type { LocalMirrorStatus } from '@shared/contracts/localMirror';
import type { BookGateService } from '../bookGateService';
import type { PipelineRunner } from '../pipelineRunner';
import { PipelineStateError } from '../pipelineErrors';

export interface OpenedBookContext {
  bookId: string;
  dbPath: string;
  db: SqliteDatabase;
  repo: BookRepository;
  retriever: HybridRetriever;
  gateService: BookGateService;
  pipelineRunner: PipelineRunner;
  lastBackedUpTotalChanges: number;
}

export interface BookWorkspaceManagerDeps {
  booksRootDir: string;
  userDataDir?: string;
  globalDbPath?: string;
  appVersion?: string;
  globalRepo: GlobalRepositoryPort;
  secretVault?: SecretVaultPort;
  modelRouter: ModelRouter;
  clock?: ClockPort;
  onPipelineEvent?: (event: PipelineStreamEvent) => void;
  onLocalMirrorStatus?: (status: LocalMirrorStatus) => void;
  onVectorIndexProgress?: (event: VectorIndexRebuildProgressEvent) => void;
}

export function getDbTotalChanges(db: SqliteDatabase): number {
  if (!db.open) {
    return 0;
  }
  const row = db.prepare('SELECT total_changes() AS total').get() as
    | { total: number }
    | undefined;
  return row?.total ?? 0;
}

export function normalizePathForCompare(target: string): string {
  const normalized = resolve(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function validateAndEnsureWritableDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new PipelineStateError('保存路径不能为空或包含非法字符。');
  }
  if (!isAbsolute(trimmed)) {
    throw new PipelineStateError(`保存路径必须是绝对路径：${trimmed}`);
  }
  const resolved = resolve(trimmed);
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new PipelineStateError(`所选路径不是有效文件夹：${resolved}`);
  }
  mkdirSync(resolved, { recursive: true });
  const stat = statSync(resolved);
  if (!stat.isDirectory()) {
    throw new PipelineStateError(`所选路径不是有效文件夹：${resolved}`);
  }
  accessSync(resolved, constants.W_OK);
  return resolved;
}

export function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function buildBookSlug(title: string, bookId: string): string {
  const sanitized = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const shortId = bookId.replace(/-/g, '').slice(0, 8);
  return `${sanitized || 'book'}-${shortId}`;
}
