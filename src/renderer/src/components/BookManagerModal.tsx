import { useEffect, useState } from 'react';
import { BookPlus, Copy, FilePlus2, FolderOpen, FolderSearch, X } from 'lucide-react';
import { DEFAULT_TARGET_CHAPTER_WORDS, GENRE_PRESETS } from '@shared/presets/genres';
import type { GenrePresetId, PovMode } from '@shared/types/domain';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import {
  copyTextToClipboard,
  getParentDir,
  joinDisplayPath,
  previewBookSlug
} from '@renderer/lib/pathUtils';

const POV_OPTIONS: ReadonlyArray<{ id: PovMode; label: string }> = [
  { id: 'third_limited', label: '第三人称限制视角（推荐）' },
  { id: 'first_person', label: '第一人称视角' },
  { id: 'third_omniscient', label: '第三人称全知视角' }
];

export function BookManagerModal() {
  const showBookModal = useAppStore((s) => s.showBookModal);
  const setShowBookModal = useAppStore((s) => s.setShowBookModal);
  const setShowImportModal = useAppStore((s) => s.setShowImportModal);
  const pushToast = useAppStore((s) => s.pushToast);
  const setActiveView = useAppStore((s) => s.setActiveView);

  const books = useWorkspaceStore((s) => s.books);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const storageInfo = useWorkspaceStore((s) => s.storageInfo);
  const openBook = useWorkspaceStore((s) => s.openBook);
  const refreshStorageInfo = useWorkspaceStore((s) => s.refreshStorageInfo);

  const [title, setTitle] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [hasEditedParentDir, setHasEditedParentDir] = useState(false);
  const [genrePreset, setGenrePreset] = useState<GenrePresetId>('cn_xuanhuan');
  const [povMode, setPovMode] = useState<PovMode>('third_limited');
  const [targetTotalWords, setTargetTotalWords] = useState(500000);
  const [targetChapterWords, setTargetChapterWords] = useState(DEFAULT_TARGET_CHAPTER_WORDS);
  const [isCreating, setIsCreating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);

  useEffect(() => {
    if (!showBookModal) {
      setHasEditedParentDir(false);
      return;
    }
    void refreshStorageInfo();
  }, [showBookModal, refreshStorageInfo]);

  useEffect(() => {
    if (showBookModal && !hasEditedParentDir && storageInfo?.defaultBooksRootDir) {
      setParentDir(storageInfo.defaultBooksRootDir);
    }
  }, [showBookModal, hasEditedParentDir, storageInfo?.defaultBooksRootDir]);

  if (!showBookModal) {
    return null;
  }

  const effectiveSaveDir = parentDir.trim() || storageInfo?.defaultBooksRootDir || '';
  const previewPath = effectiveSaveDir
    ? joinDisplayPath(
        joinDisplayPath(effectiveSaveDir, previewBookSlug(title || 'book')),
        'novel.sqlite'
      )
    : '';

  const handlePickFolder = async () => {
    try {
      const picked = await getApi().selectFolder({
        title: '选择新书保存目录',
        ...(effectiveSaveDir ? { defaultPath: effectiveSaveDir } : {})
      });
      if (!picked.canceled && picked.path) {
        setHasEditedParentDir(true);
        setParentDir(picked.path);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleOpenExistingBook = async () => {
    try {
      const picked = await getApi().selectBookFile({
        title: '选择已有小说项目文件 (novel.sqlite)',
        ...(effectiveSaveDir ? { defaultPath: effectiveSaveDir } : {})
      });
      if (picked.canceled || !picked.path) {
        return;
      }
      setIsImporting(true);
      const opened = await getApi().openExistingBook({ path: picked.path });
      await openBook(opened.book.id);
      setShowBookModal(false);
      setActiveView('studio');
      pushToast('ok', `已导入并打开《${opened.book.title}》`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsImporting(false);
    }
  };

  const handleRevealBook = async (dbPath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await getApi().revealPath({ path: dbPath });
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleCopyPath = async (targetPath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyTextToClipboard(targetPath);
    pushToast(ok ? 'ok' : 'warn', ok ? '已复制项目路径' : '复制失败，请手动查看');
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      pushToast('warn', '请输入书名');
      return;
    }
    setIsCreating(true);
    try {
      const created = await getApi().createBook({
        title: title.trim(),
        ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
        genrePreset,
        povMode,
        targetTotalWords,
        targetChapterWords
      });
      await openBook(created.book.id);
      setTitle('');
      setHasEditedParentDir(false);
      setShowBookModal(false);
      setActiveView('architect');
      pushToast('ok', `已创建新书《${created.book.title}》`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <div
      className="animate-nf-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--backdrop-scrim)' }}
      role="dialog"
      aria-modal="true"
      aria-label="书籍库与新建书籍"
    >
      <div
        className="nf-panel animate-nf-modal grid w-full max-w-[820px] overflow-hidden md:grid-cols-[minmax(0,1fr)_minmax(0,1.22fr)]"
        style={{
          background: 'var(--bg-surface-elevated)',
          boxShadow: 'var(--shadow-float)'
        }}
      >
        {/* Left: Local Library */}
        <div
          className="flex min-w-0 flex-col border-b p-5 md:border-b-0 md:border-r"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-2">
              <h2 className="text-[14px] font-semibold tracking-[-0.01em]">本地书库</h2>
              <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {books.length} 本
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setShowBookModal(false);
                  setShowImportModal(true);
                }}
                data-testid="open-reverse-import-btn"
                className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                title="从已有 .md / .txt 正文或大纲逆向拆解并创建新书"
              >
                <FilePlus2 size={12} />
                逆向导入
              </button>
              <button
                type="button"
                disabled={isImporting}
                onClick={() => void handleOpenExistingBook()}
                data-testid="open-existing-book-btn"
                className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                title="从本地磁盘导入已有的 novel.sqlite 小说项目"
              >
                <FolderSearch size={12} />
                {isImporting ? '打开中…' : '导入已有'}
              </button>
            </div>
          </div>

          <div className="max-h-[340px] flex-1 space-y-1.5 overflow-y-auto pr-0.5">
            {books.length === 0 ? (
              <div
                className="flex h-40 items-center justify-center rounded-md border border-dashed text-center text-xs"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
              >
                尚无书籍，请在右侧创建第一部作品
              </div>
            ) : (
              books.map((book) => {
                const isActive = book.id === activeBookId;
                const folderPath = getParentDir(book.dbPath);
                return (
                  <div
                    key={book.id}
                    className="group rounded-md border px-3 py-2.5 transition-colors duration-150"
                    style={{
                      borderColor: isActive ? 'var(--accent-border)' : 'var(--border-subtle)',
                      background: isActive ? 'var(--bg-surface-active)' : 'var(--bg-surface)'
                    }}
                  >
                    <button
                      type="button"
                      data-testid={`open-book-item-${book.id}`}
                      onClick={async () => {
                        try {
                          await openBook(book.id);
                          setShowBookModal(false);
                        } catch (error) {
                          pushToast(
                            'danger',
                            error instanceof Error ? error.message : String(error)
                          );
                        }
                      }}
                      className="flex w-full items-center justify-between gap-2 text-left"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-medium">{book.title}</div>
                        <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {GENRE_PRESETS[book.genrePreset]?.label ?? book.genrePreset} ·{' '}
                          <span className="tabular-nums">
                            {book.wordCount.toLocaleString()} / {book.targetTotalWords.toLocaleString()} 字
                          </span>
                        </div>
                      </div>
                      <FolderOpen
                        size={14}
                        strokeWidth={1.6}
                        className="shrink-0"
                        style={{ color: isActive ? 'var(--mark-warm)' : 'var(--text-muted)' }}
                      />
                    </button>

                    <div
                      className="mt-2 flex items-center justify-between gap-1.5 border-t pt-1.5"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <span
                        className="font-mono-data min-w-0 flex-1 truncate text-[10px]"
                        style={{ color: 'var(--text-muted)' }}
                        title={book.dbPath}
                      >
                        {folderPath}
                      </span>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={(e) => void handleCopyPath(folderPath, e)}
                          title="复制文件夹路径"
                          aria-label={`复制 ${book.title} 路径`}
                          className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center"
                        >
                          <Copy size={11} />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => void handleRevealBook(book.dbPath, e)}
                          title="在资源管理器中打开"
                          aria-label={`打开 ${book.title} 所在位置`}
                          data-testid={`reveal-book-btn-${book.id}`}
                          className="nf-btn-ghost inline-flex h-5 items-center gap-1 px-1.5 text-[10px]"
                        >
                          打开位置
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Create New Book */}
        <form onSubmit={(e) => void handleCreate(e)} className="min-w-0 space-y-3.5 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-[14px] font-semibold tracking-[-0.01em]">新建小说项目</h2>
            <button
              type="button"
              onClick={() => setShowBookModal(false)}
              className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
              aria-label="关闭书籍弹窗"
            >
              <X size={16} />
            </button>
          </div>

          <div className="space-y-1">
            <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              书名
            </label>
            <input
              className="nf-input w-full px-3 py-2 text-[13px]"
              placeholder="例如：烬火问天录"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="new-book-title"
              required
            />
          </div>

          {/* Save Path Picker */}
          <div className="min-w-0 space-y-1">
            <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              保存位置（每本书将创建独立文件夹与 novel.sqlite）
            </label>
            <div className="flex min-w-0 items-center gap-1.5">
              <input
                className="nf-input font-mono-data min-w-0 flex-1 px-2.5 py-1.5 text-[11.5px]"
                value={parentDir}
                onChange={(e) => {
                  setHasEditedParentDir(true);
                  setParentDir(e.target.value);
                }}
                placeholder={storageInfo?.defaultBooksRootDir ?? '默认应用数据目录/books'}
                data-testid="new-book-save-dir-input"
              />
              <button
                type="button"
                onClick={() => void handlePickFolder()}
                data-testid="browse-new-book-dir-btn"
                className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2.5 py-1.5 text-[11.5px]"
              >
                <FolderSearch size={13} />
                浏览…
              </button>
            </div>
            {previewPath && (
              <div
                className="font-mono-data truncate text-[10.5px]"
                style={{ color: 'var(--text-muted)' }}
                title={previewPath}
                data-testid="new-book-path-preview"
              >
                将保存至：{previewPath}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                体裁预设
              </label>
              <select
                className="nf-input w-full px-2.5 py-2 text-[12.5px]"
                value={genrePreset}
                onChange={(e) => {
                  const preset = e.target.value as GenrePresetId;
                  setGenrePreset(preset);
                  setTargetChapterWords(GENRE_PRESETS[preset].defaultChapterWords);
                  setPovMode(GENRE_PRESETS[preset].defaultPov);
                }}
              >
                {Object.values(GENRE_PRESETS).map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                叙事视角
              </label>
              <select
                className="nf-input w-full px-2.5 py-2 text-[12.5px]"
                value={povMode}
                onChange={(e) => setPovMode(e.target.value as PovMode)}
              >
                {POV_OPTIONS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                目标总字数
              </label>
              <input
                type="number"
                min={1000}
                max={50000000}
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-[12.5px]"
                value={targetTotalWords}
                onChange={(e) => setTargetTotalWords(Number(e.target.value) || 500000)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                单章目标字数
              </label>
              <input
                type="number"
                min={300}
                max={20000}
                data-testid="new-book-target-chapter-words"
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-[12.5px]"
                value={targetChapterWords}
                onChange={(e) =>
                  setTargetChapterWords(Number(e.target.value) || DEFAULT_TARGET_CHAPTER_WORDS)
                }
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isCreating}
            data-testid="create-book-submit"
            className="nf-btn-primary mt-1 inline-flex w-full items-center justify-center gap-1.5 px-4 py-2 text-[13px]"
          >
            <BookPlus size={15} />
            {isCreating ? '初始化项目库…' : '创建并进入策划向导'}
          </button>
        </form>
      </div>
    </div>
  );
}
