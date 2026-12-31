import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  GLOBAL_MIGRATIONS, GlobalRepository, openSqliteDatabase, runSqliteMigrations, type SqliteDatabase
} from '@main/infra/db';
import { digest, publishMirrorFile, createMirrorDirectory } from '@main/infra/formats/localMirrorFiles';
import { LocalMirrorInputSchema, type LocalMirrorStatus } from '@shared/contracts/localMirror';

let root: string;
let parent: string;
let db: SqliteDatabase;
let manager: BookWorkspaceManager;
let router: ModelRouter;
const events: LocalMirrorStatus[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nf-mirror-'));
  parent = join(root, '外部仓库');
  mkdirSync(parent);
  db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, GLOBAL_MIGRATIONS);
  const globalRepo = new GlobalRepository(db, {
    isEncryptionAvailable: () => true,
    encrypt: () => { throw new Error('unexpected vault access'); },
    decrypt: () => { throw new Error('unexpected vault access'); }
  });
  router = ModelRouter.fromGlobalRepository(globalRepo, { adapters: [] });
  events.length = 0;
  manager = new BookWorkspaceManager({
    booksRootDir: join(root, 'books'), globalRepo, modelRouter: router,
    onLocalMirrorStatus: (status) => events.push(status)
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  manager.closeAll();
  db.close();
  if (dirname(resolve(root)) === resolve(tmpdir())) rmSync(root, { recursive: true, force: true });
});

function seed(title = '大雪封关') {
  const { book } = manager.createBook({
    title, genrePreset: 'mystery', povMode: 'third_limited', targetTotalWords: 80_000,
    targetChapterWords: 2000
  });
  const bookId = book.id;
  const source = manager.ensureOpened(bookId);
  const repo = source.repo;
  const volume = manager.createVolume({ bookId, title: '寒灯卷', arcGoal: '找出内鬼' });
  const chapter = manager.createChapter({ bookId, volumeId: volume.id, title: '城门', outlineBrief: '风雪入城' });
  const save = (contentMd: string) => {
    const version = repo.createChapterVersion({
      id: crypto.randomUUID(), chapterId: chapter.id, source: 'human_edit', contentMd,
      contextManifestJson: '{}', criticReportJson: null, modelUsed: 'human', tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(chapter.id, version.id);
    manager.syncBookIndex(bookId);
  };
  save('窗外风雪渐紧。');
  return { bookId, source, repo, chapter, volume, save, mirror: manager.localMirror };
}

describe('V9 P2d single-book plaintext mirror', () => {
  it('uses a new directory per book, skips unchanged versions, and coalesces rapid saves', async () => {
    const a = seed();
    const b = seed();
    const { mirror } = a;
    expect(mirror.status(a.bookId).phase).toBe('off');
    expect(readdirSync(parent)).toEqual([]);
    const initial = await mirror.bind(a.source, parent);
    expect(initial).toMatchObject({ phase: 'synced', written: 10, conflicts: [] });
    const dir = initial.directory!;
    const other = (await mirror.bind(b.source, parent)).directory!;
    expect(dirname(dir)).toBe(realpathSync.native(parent));
    expect(other).not.toBe(dir);
    expect(readFileSync(join(dir, 'outline.md'), 'utf8')).toContain('风雪入城');
    expect(JSON.parse(readFileSync(join(dir, 'book.json'), 'utf8')).id).toBe(a.bookId);
    expect(readdirSync(join(dir, 'codex'))).toContain('characters.json');
    expect(readdirSync(dir)).not.toContain('novel.sqlite');
    const chapter = join(dir, 'chapters', '0001-城门.md');
    const sentinel = new Date(2000, 0, 2);
    utimesSync(chapter, sentinel, sentinel);
    expect((await mirror.sync(a.bookId)).written).toBe(0);
    expect(statSync(chapter).mtimeMs).toBe(sentinel.getTime());
    const reads = vi.spyOn(a.repo, 'getChapterVersion');
    a.repo.updateBook(a.bookId, { title: '书名更新' });
    manager.syncBookIndex(a.bookId);
    await mirror.flushPending();
    expect(reads).not.toHaveBeenCalled();
    expect(mirror.status(a.bookId).directory).toBe(dir);
    expect(statSync(chapter).mtimeMs).toBe(sentinel.getTime());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    events.length = 0;
    a.save('第一稿');
    vi.advanceTimersByTime(700);
    a.save('第二稿');
    vi.advanceTimersByTime(700);
    a.save('　　最后一稿\r\n\r\n　　保持缩进。\r\n');
    vi.advanceTimersByTime(899);
    expect(readFileSync(chapter, 'utf8')).toContain('窗外风雪');
    expect(events.some((s) => s.phase === 'syncing')).toBe(false);
    vi.advanceTimersByTime(1);
    await mirror.flushPending();
    expect(events.filter((s) => s.phase === 'synced')).toHaveLength(1);
    expect(mirror.status(a.bookId).written).toBe(1);
    expect(readFileSync(chapter, 'utf8').endsWith('　　最后一稿\r\n\r\n　　保持缩进。\r\n')).toBe(true);
    expect(readFileSync(join(other, 'chapters', '0001-城门.md'), 'utf8')).toContain('窗外风雪');
    expect(readdirSync(join(dir, 'chapters'))).toEqual(['0001-城门.md']);
  });

  it('preserves external edits, deleted files and unrelated files, and safely archives old names', async () => {
    const { mirror, source, bookId, save, repo, chapter } = seed();
    const dir = (await mirror.bind(source, parent)).directory!;
    const path = join(dir, 'chapters', '0001-城门.md');
    const original = readFileSync(path);
    const unrelated = join(dir, 'chapters', '手记.md');
    writeFileSync(unrelated, '不属于镜像');
    writeFileSync(path, '外部编辑');
    save('书库新稿');
    await mirror.flushPending();
    expect(mirror.status(bookId)).toMatchObject({ phase: 'conflict', conflicts: ['chapters/0001-城门.md'] });
    expect(readFileSync(path, 'utf8')).toBe('外部编辑');
    expect(repo.getChapterVersion(repo.getChapter(chapter.id)!.activeVersionId!)?.contentMd).toBe('书库新稿');
    unlinkSync(path);
    expect((await mirror.sync(bookId)).phase).toBe('conflict');
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, original);
    expect((await mirror.sync(bookId)).written).toBe(1);
    const beforeRename = readFileSync(path, 'utf8');
    repo.updateChapter(chapter.id, { title: '../雪夜\\追凶:开端' });
    writeFileSync(path, '作者批注');
    expect((await mirror.sync(bookId)).phase).toBe('conflict');
    expect(readFileSync(path, 'utf8')).toBe('作者批注');
    writeFileSync(path, beforeRename);
    expect(await mirror.sync(bookId)).toMatchObject({ phase: 'synced', archived: 1 });
    expect(existsSync(path)).toBe(false);
    const old = readdirSync(join(dir, 'history'));
    expect(old).toHaveLength(1);
    expect(readFileSync(join(dir, 'history', old[0]!), 'utf8')).toBe(beforeRename);
    expect(readdirSync(join(dir, 'chapters'))).toHaveLength(2);
    expect(readFileSync(unrelated, 'utf8')).toBe('不属于镜像');
  });

  it('links chapters from the outline, preserves unowned collisions on reorder and never exports avatars', async () => {
    const { bookId, mirror, source, repo, volume, chapter } = seed();
    const second = manager.createChapter({ bookId, volumeId: volume.id, title: '哨所', outlineBrief: '守夜' });
    repo.updateBook(bookId, {
      masterOutlineJson: JSON.stringify({
        logline: '寻找内鬼', central_conflict: '敌友难辨',
        volumes: [{ volume_index: 1, title: '寒灯卷', arc_goal: '失而复得' }]
      }),
      worldRulesJson: JSON.stringify({ hard_taboos: ['禁用火把'] })
    });
    repo.upsertCharacter({
      id: 'a', name: '张三', aliasesJson: '[]', roleTier: 'major', coreCardV2Json: '{}',
      avatarPng: new Uint8Array([1, 2, 3]), arcPlanJson: '{}', isActive: true
    });
    const dir = (await mirror.bind(source, parent)).directory!;
    const outline = readFileSync(join(dir, 'outline.md'), 'utf8');
    expect(outline).toContain('**核心冲突**：敌友难辨');
    expect(outline).toContain('chapters/0002-哨所.md');
    expect(readFileSync(join(dir, 'codex', 'world_rules.json'), 'utf8')).toContain('禁用火把');
    expect(readFileSync(join(dir, 'codex', 'characters.json'), 'utf8')).not.toContain('avatarPng');
    const collision = join(dir, 'chapters', '0001-哨所.md');
    writeFileSync(collision, '外部同名文件');
    manager.swapChapterOrder({ bookId, volumeId: volume.id, sourceChapterId: chapter.id, targetChapterId: second.id });
    expect(await mirror.sync(bookId)).toMatchObject({ phase: 'conflict', conflicts: ['chapters/0001-哨所.md'] });
    expect(readFileSync(collision, 'utf8')).toBe('外部同名文件');
    expect(readdirSync(join(dir, 'history'))).toHaveLength(0);
    renameSync(collision, join(dir, '手记.md'));
    expect(await mirror.sync(bookId)).toMatchObject({ phase: 'synced', archived: 2 });
    expect(readFileSync(collision, 'utf8')).toContain('【细纲占位】守夜');
    expect(readFileSync(join(dir, 'chapters', '0002-城门.md'), 'utf8')).toContain('窗外风雪');
  });

  it('rejects untrusted paths and replaced directories, then retries after the original directory returns', async () => {
    const { mirror, bookId, source, save } = seed();
    for (const path of ['..', 'x\0y', `${parent}/../outside`, '\\\\server\\share']) {
      await expect(mirror.bind(source, path)).rejects.toThrow();
    }
    expect(LocalMirrorInputSchema.safeParse({ bookId, action: 'bind', path: parent }).success).toBe(false);
    const isolated = createMirrorDirectory(parent, '检查');
    expect(() => publishMirrorFile(isolated, 'chapters/../../x.md', 'x', undefined, digest('x'))).toThrow();
    const dir = (await mirror.bind(source, parent)).directory!;
    const chapters = join(dir, 'chapters');
    const moved = join(dir, 'original');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    renameSync(chapters, moved);
    symlinkSync(outside, chapters, 'junction');
    try {
      save('不可越界');
      await mirror.flushPending();
      expect(mirror.status(bookId).phase).toBe('error');
      expect(readdirSync(outside)).toEqual([]);
      expect(() => mirror.revealDirectory(bookId)).toThrow();
    } finally { unlinkSync(chapters); }
    renameSync(moved, chapters);
    expect((await mirror.sync(bookId)).phase).toBe('synced');
    const file = join(chapters, '0001-城门.md');
    expect(readFileSync(file, 'utf8')).toContain('不可越界');
    const link = join(outside, 'linked.md');
    linkSync(file, link);
    save('新版本');
    await mirror.flushPending();
    expect(mirror.status(bookId).phase).toBe('conflict');
    expect(readFileSync(link, 'utf8')).toContain('不可越界');
  });

  it('persists bindings by book and DB path, flushes pending saves and cancels an unbound job', async () => {
    const { bookId, mirror, source, save } = seed();
    const dir = (await mirror.bind(source, parent)).directory!;
    const file = join(dir, 'chapters', '0001-城门.md');
    save('退出前最后一稿');
    expect(mirror.hasPending()).toBe(true);
    await mirror.flushPending();
    expect(mirror.hasPending()).toBe(false);
    expect(readFileSync(file, 'utf8')).toContain('退出前最后一稿');
    mirror.dispose();
    mirror.onOpen({ ...source, dbPath: join(root, 'other.sqlite') });
    expect(mirror.status(bookId).phase).toBe('off');
    mirror.onOpen(source);
    await mirror.flushPending();
    expect(mirror.status(bookId)).toMatchObject({ directory: dir, written: 0 });
    save('解绑后不再导出');
    mirror.unbind(bookId);
    await mirror.flushPending();
    mirror.onOpen(source);
    expect(mirror.status(bookId).phase).toBe('off');
    expect(readFileSync(file, 'utf8')).toContain('退出前最后一稿');
  });

  it('publishes finalized chapter text and extracted timeline only after the pipeline commits', async () => {
    const { source, mirror, bookId, repo, chapter, volume } = seed();
    repo.updateBook(bookId, { masterOutlineStatus: 'approved' });
    repo.updateVolume(volume.id, { outlineStatus: 'approved' });
    const dir = (await mirror.bind(source, parent)).directory!;
    vi.spyOn(router, 'generateStructuredJsonForRole').mockImplementation(async (_role, request) => ({
      data: request.schema.parse({
        chapter_summary_short: '城门夜审', timeline_event: { event_summary: '守军换防' }
      }),
      model: 'mock', providerId: 'mock', repaired: false, rawText: '{}', costUsd: 0,
      usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 }
    }));
    const upload = vi.spyOn(manager, 'uploadBookToWebDav');
    const result = await source.pipelineRunner.runSingleChapter({
      repo, bookId, chapterId: chapter.id, startStage: 'extract', options: { enableVolumeSummary: false }
    });
    expect(result.status).toBe('finalized');
    expect(mirror.hasPending()).toBe(true);
    await mirror.flushPending();
    expect(readFileSync(join(dir, 'chapters', '0001-城门.md'), 'utf8')).toContain('status: finalized');
    expect(readFileSync(join(dir, 'codex', 'timeline.json'), 'utf8')).toContain('守军换防');
    expect(upload).not.toHaveBeenCalled();
  });
});
