import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { z } from 'zod';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import { collectGitMirrorFiles } from '@main/infra/formats/gitMirrorExporter';
import {
  createMirrorDirectory, digest, publishMirrorFile, retireMirrorChapter, verifyMirrorDirectory
} from '@main/infra/formats/localMirrorFiles';
import type { LocalMirrorStatus } from '@shared/contracts/localMirror';
import { normalizePathForCompare, type OpenedBookContext } from './types';

type Source = Pick<OpenedBookContext, 'bookId' | 'repo' | 'dbPath'>;
type Settings = Pick<GlobalRepositoryPort, 'getSetting' | 'setSetting'>;
const directoryId = z.string().regex(/^\d+:\d+$/);
const BindingSchema = z.object({
  directory: z.object({
    root: z.string().min(1),
    identities: z.object({ root: directoryId, chapters: directoryId, codex: directoryId, history: directoryId })
  }),
  hashes: z.record(z.string(), z.string().regex(/^\d+:[0-9a-f]{64}$/)),
  lastSyncAt: z.number().nullable()
});
type Binding = z.infer<typeof BindingSchema>;

interface Session {
  source: Source;
  binding: Binding;
  status: LocalMirrorStatus;
  revisions: Map<string, string>;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  dirty: boolean;
  verify: boolean;
}

// A copied .anfbook with the same book ID at another path must not inherit write access.
function settingKey(source: Source) {
  return `local_mirror_v1:${digest(JSON.stringify([source.bookId, normalizePathForCompare(source.dbPath)]))}`;
}

function inactive(bookId: string): LocalMirrorStatus {
  return { bookId, directory: null, phase: 'off', lastSyncAt: null, written: 0, archived: 0, conflicts: [], error: null };
}

function fileKey(name: string) {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

export class LocalMirrorService {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly settings: Settings,
    private readonly changed?: (status: LocalMirrorStatus) => void,
    private readonly debounceMs = 900
  ) {}

  private attach(source: Source, binding: Binding) {
    const session: Session = {
      source, binding, dirty: false, verify: true, revisions: new Map(),
      status: { ...inactive(source.bookId), directory: binding.directory.root, lastSyncAt: binding.lastSyncAt }
    };
    this.sessions.set(source.bookId, session);
    return session;
  }

  onOpen(source: Source) {
    this.cancel(source.bookId);
    try {
      const binding = this.settings.getSetting(settingKey(source));
      if (binding) {
        this.attach(source, BindingSchema.parse(binding));
        this.notify(source.bookId); // Reconcile interrupted writes and changes made while closed.
      }
    } catch {
      // Invalid local settings must never prevent the SQLite project from opening.
      this.emit({ ...inactive(source.bookId), phase: 'error', error: '无法读取本地镜像配置，请重新绑定。' });
    }
  }

  status(bookId: string): LocalMirrorStatus {
    return this.sessions.get(bookId)?.status ?? inactive(bookId);
  }

  async bind(source: Source, parent: string): Promise<LocalMirrorStatus> {
    if (this.sessions.has(source.bookId)) throw new Error('请先解绑本书已有的镜像。');
    const book = source.repo.getBook(source.bookId);
    if (!book) throw new Error('找不到当前书籍。');
    const binding: Binding = {
      directory: createMirrorDirectory(parent, book.title), hashes: {}, lastSyncAt: null
    };
    this.settings.setSetting(settingKey(source), binding);
    this.attach(source, binding);
    return this.sync(source.bookId);
  }

  unbind(bookId: string): LocalMirrorStatus {
    const s = this.sessions.get(bookId);
    if (s) {
      this.settings.setSetting(settingKey(s.source), null);
      this.cancel(bookId);
      this.emit(inactive(bookId));
    }
    return inactive(bookId);
  }

  revealDirectory(bookId: string): string {
    const s = this.sessions.get(bookId);
    if (!s) throw new Error('当前书籍未绑定镜像。');
    return verifyMirrorDirectory(s.binding.directory);
  }

  private update(s: Session, patch: Partial<LocalMirrorStatus>) {
    s.status = { ...s.status, ...patch };
    this.emit(s.status);
  }

  private emit(status: LocalMirrorStatus) {
    // Closing a renderer between isDestroyed() and send() must not fail a committed save.
    try { this.changed?.(status); } catch { /* Window closed. */ }
  }

  notify(bookId: string): void {
    const s = this.sessions.get(bookId);
    if (!s) return;
    s.dirty = true;
    clearTimeout(s.timer);
    if (!s.running) this.update(s, { phase: 'pending' });
    s.timer = setTimeout(() => { void this.start(s); }, this.debounceMs);
    s.timer.unref?.();
  }

  async sync(bookId: string): Promise<LocalMirrorStatus> {
    const s = this.sessions.get(bookId);
    if (!s) throw new Error('请先绑定本地镜像目录。');
    s.verify = true;
    s.dirty = true;
    await this.start(s);
    return this.status(bookId);
  }

  private start(s: Session): Promise<void> {
    clearTimeout(s.timer);
    s.timer = undefined;
    s.running ??= this.run(s).finally(() => { s.running = undefined; });
    return s.running;
  }

  private async run(s: Session) {
    await yieldToLoop();
    const { bookId, repo } = s.source;
    const { directory, hashes } = s.binding;
    const current = () => this.sessions.get(bookId) === s;
    while (current() && s.dirty) {
      clearTimeout(s.timer);
      s.timer = undefined;
      s.dirty = false;
      const verify = s.verify;
      s.verify = false;
      const conflicts: string[] = [];
      let written = 0;
      let archived = 0;
      this.update(s, { phase: 'syncing', error: null });
      try {
        // Capture a single SQLite snapshot before yielding. Never retain a transaction over I/O.
        const { files, revisions } = repo.transaction(() => collectGitMirrorFiles(repo, bookId, {
          previousRevisions: verify ? new Map() : s.revisions
        }));
        verifyMirrorDirectory(directory);
        const active = new Set(Array.from(revisions.keys(), fileKey));
        let sliceStart = Date.now();
        for (const [name, text] of files) {
          // Publish in short slices so first sync of a long book does not starve Electron IPC.
          if (Date.now() - sliceStart >= 8) {
            await yieldToLoop();
            if (!current()) return;
            sliceStart = Date.now();
          }
          const key = fileKey(name);
          const next = digest(text);
          const previous = hashes[key];
          if (!verify && previous === next && !s.status.conflicts.includes(name)) continue;
          const result = publishMirrorFile(directory, name, text, previous, next);
          if (result === 'conflict') {
            conflicts.push(name);
            revisions.delete(name);
          } else {
            hashes[key] = next;
            if (result === 'written') written++;
          }
        }

        // Only retire owned, unmodified chapters after every replacement has succeeded.
        if (!conflicts.length) {
          for (const name of Object.keys(hashes)) {
            if (!name.startsWith('chapters/') || active.has(name)) continue;
            if (Date.now() - sliceStart >= 8) {
              await yieldToLoop();
              if (!current()) return;
              sliceStart = Date.now();
            }
            const result = retireMirrorChapter(directory, name, hashes[name]!);
            if (result === 'conflict') conflicts.push(name);
            else {
              delete hashes[name];
              if (result === 'archived') archived++;
            }
          }
        }
        s.revisions = revisions;
        if (!conflicts.length) s.binding.lastSyncAt = Date.now();
        this.settings.setSetting(settingKey(s.source), s.binding);
        this.update(s, {
          phase: conflicts.length ? 'conflict' : 'synced',
          written, archived, conflicts, lastSyncAt: s.binding.lastSyncAt
        });
      } catch (error) {
        s.verify = true;
        // Keep ownership of files published before an I/O failure, including across restarts.
        if (written || archived) {
          try { this.settings.setSetting(settingKey(s.source), s.binding); } catch { /* Retry on next sync. */ }
        }
        this.update(s, {
          phase: 'error', written, archived, conflicts,
          error: error instanceof Error ? error.message : '镜像写入失败，请检查目录权限后重试。'
        });
      }
    }
  }

  hasPending(): boolean {
    return [...this.sessions.values()].some((s) => s.dirty || s.running);
  }

  async flushPending(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.start(s)));
  }

  private cancel(bookId: string) {
    clearTimeout(this.sessions.get(bookId)?.timer);
    this.sessions.delete(bookId);
  }

  dispose() {
    for (const bookId of this.sessions.keys()) this.cancel(bookId);
  }
}
