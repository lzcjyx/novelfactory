import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const folders = ['chapters', 'codex', 'history'] as const;
type Folder = typeof folders[number];

// Stored in the application's global database, not in the writable export or an imported book.
export interface MirrorDirectory {
  root: string;
  identities: Record<Folder | 'root', string>;
}

function directoryId(path: string): string {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync.native(path)) !== '') {
    throw new Error('镜像不能使用符号链接、目录联接或重定向路径。');
  }
  return `${info.dev}:${info.ino}`;
}

function validateLocalPath(path: string): void {
  if (!isAbsolute(path) || path.includes('\0') || /^[\\/]{2}/.test(path) ||
      path.split(/[\\/]/).includes('..') || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw new Error('请选择本机磁盘上的绝对目录，不支持网络路径或上级引用。');
  }
}

export function createMirrorDirectory(parent: string, title: string): MirrorDirectory {
  validateLocalPath(parent);
  // Windows may report %TEMP% or a chosen folder in 8.3 notation. Check the
  // selected path before expanding aliases so a junction cannot grant access.
  const selected = resolve(parent);
  for (let current = selected; ; current = dirname(current)) {
    const info = lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('请选择未重定向的本地目录。');
    if (current === dirname(current)) break;
  }
  const base = realpathSync.native(selected);
  validateLocalPath(base);
  const slug = title.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 36).replace(/[\uD800-\uDBFF]$/, '');
  // Always create a fresh child. Two books with the same name never share a destination.
  const root = mkdtempSync(join(base, `ANF-${slug || 'book'}-`));
  for (const folder of folders) mkdirSync(join(root, folder));
  return {
    root,
    identities: {
      root: directoryId(root),
      chapters: directoryId(join(root, 'chapters')),
      codex: directoryId(join(root, 'codex')),
      history: directoryId(join(root, 'history'))
    }
  };
}

export function verifyMirrorDirectory(directory: MirrorDirectory): string {
  const { root, identities } = directory;
  validateLocalPath(root);
  if (!basename(root).startsWith('ANF-') || directoryId(root) !== identities.root) {
    throw new Error('镜像目录已被替换，请重新绑定。');
  }
  for (const folder of folders) {
    if (directoryId(join(root, folder)) !== identities[folder]) {
      throw new Error(`镜像子目录 ${folder} 已被替换，请重新绑定。`);
    }
  }
  return root;
}

const chapterName = /^chapters\/\d{4,}-[^\x00-\x1f\\/:*?"<>|]+\.md$/;
const staticName = /^(?:book\.json|outline\.md|codex\/(?:characters|foreshadowing|lore|timeline|unique_items|volumes|world_rules)\.json)$/;

function resolveEntry(directory: MirrorDirectory, name: string): string {
  if (!chapterName.test(name) && !staticName.test(name)) throw new Error('镜像文件名不合法。');
  const path = resolve(directory.root, name);
  const folder = name.includes('/') ? name.split('/')[0] as Folder : 'root';
  if (directoryId(dirname(path)) !== directory.identities[folder]) {
    throw new Error('目标目录已变化，已停止写入。');
  }
  return path;
}

export function digest(data: string | Buffer): string {
  return `${Buffer.byteLength(data)}:${createHash('sha256').update(data).digest('hex')}`;
}

// Never follow a file link, and never read an unexpectedly large external file into memory.
function inspect(path: string, previous: string | undefined, next?: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return 'conflict';
  if (![previous, next].some((d) => d?.startsWith(`${stat.size}:`))) return 'conflict';
  return digest(readFileSync(path));
}

/** Per-file publication. A partial failure is retryable without trusting a directory manifest. */
export function publishMirrorFile(
  directory: MirrorDirectory,
  name: string,
  text: string,
  previous: string | undefined,
  next: string
): 'unchanged' | 'written' | 'conflict' {
  const path = resolveEntry(directory, name);
  const current = inspect(path, previous, next);
  if (current === next) return 'unchanged';
  if (current !== previous) return 'conflict';

  const temporary = join(dirname(path), `.anf-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Recheck ownership after writing the temp file; never truncate an existing file in place.
    resolveEntry(directory, name);
    if (previous === undefined) {
      // A hard link atomically creates a new name without replacing an intervening file.
      try { linkSync(temporary, path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'conflict';
        throw error;
      }
    } else {
      if (inspect(path, previous) !== previous) return 'conflict';
      renameSync(temporary, path);
      published = true;
    }
    return 'written';
  } finally {
    if (!published) {
      resolveEntry(directory, name);
      unlinkSync(temporary);
    }
  }
}

export function retireMirrorChapter(directory: MirrorDirectory, name: string, previous: string) {
  if (!chapterName.test(name)) throw new Error('只能归档已跟踪的章节。');
  const path = resolveEntry(directory, name);
  const current = inspect(path, previous);
  if (current === undefined) return 'absent';
  if (current !== previous) return 'conflict';
  const history = join(directory.root, 'history');
  if (directoryId(history) !== directory.identities.history) throw new Error('历史目录已变化。');
  const archived = join(history, `${randomUUID()}-${basename(path)}`);
  renameSync(path, archived);
  return 'archived';
}
