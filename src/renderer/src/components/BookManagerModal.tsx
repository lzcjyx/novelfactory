import { useState } from 'react';
import { BookPlus, FolderOpen, X } from 'lucide-react';
import { DEFAULT_TARGET_CHAPTER_WORDS, GENRE_PRESETS } from '@shared/presets/genres';
import type { GenrePresetId, PovMode } from '@shared/types/domain';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const POV_OPTIONS: ReadonlyArray<{ id: PovMode; label: string }> = [
  { id: 'third_limited', label: '第三人称限制视角（推荐）' },
  { id: 'first_person', label: '第一人称视角' },
  { id: 'third_omniscient', label: '第三人称全知视角' }
];

export function BookManagerModal() {
  const { showBookModal, setShowBookModal, pushToast, setActiveView } = useAppStore();
  const { books, activeBookId, openBook } = useWorkspaceStore();

  const [title, setTitle] = useState('');
  const [genrePreset, setGenrePreset] = useState<GenrePresetId>('cn_xuanhuan');
  const [povMode, setPovMode] = useState<PovMode>('third_limited');
  const [targetTotalWords, setTargetTotalWords] = useState(500000);
  const [targetChapterWords, setTargetChapterWords] = useState(DEFAULT_TARGET_CHAPTER_WORDS);
  const [isCreating, setIsCreating] = useState(false);

  if (!showBookModal) {
    return null;
  }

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
        genrePreset,
        povMode,
        targetTotalWords,
        targetChapterWords
      });
      await openBook(created.book.id);
      setTitle('');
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
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.56)', backdropFilter: 'blur(3px)' }}
      role="dialog"
      aria-modal="true"
      aria-label="书籍库与新建书籍"
    >
      <div
        className="nf-panel animate-nf-in grid w-full max-w-3xl gap-6 p-6 md:grid-cols-2"
        style={{ boxShadow: 'var(--shadow-float)' }}
      >
        <div className="flex flex-col space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-serif-prose text-lg font-semibold">切换本地书库</h2>
          </div>
          <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
            {books.length === 0 ? (
              <p
                className="rounded-lg border border-dashed p-6 text-center text-xs"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
              >
                尚无本地书籍，请在右侧新建第一部作品。
              </p>
            ) : (
              books.map((book) => {
                const isActive = book.id === activeBookId;
                return (
                  <button
                    key={book.id}
                    type="button"
                    onClick={async () => {
                      try {
                        await openBook(book.id);
                        setShowBookModal(false);
                      } catch (error) {
                        pushToast('danger', error instanceof Error ? error.message : String(error));
                      }
                    }}
                    className="flex w-full items-center justify-between rounded-lg border p-3 text-left transition"
                    style={{
                      borderColor: isActive ? 'var(--accent-border)' : 'var(--border-subtle)',
                      background: isActive ? 'var(--accent-soft)' : 'var(--bg-input)'
                    }}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{book.title}</div>
                      <div className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {GENRE_PRESETS[book.genrePreset]?.label ?? book.genrePreset} ·{' '}
                        {book.wordCount.toLocaleString()} / {book.targetTotalWords.toLocaleString()} 字
                      </div>
                    </div>
                    <FolderOpen
                      size={16}
                      style={{ color: isActive ? 'var(--accent-text)' : 'var(--text-muted)' }}
                    />
                  </button>
                );
              })
            )}
          </div>
        </div>

        <form onSubmit={(e) => void handleCreate(e)} className="space-y-3 border-t pt-4 md:border-l md:border-t-0 md:pl-6 md:pt-0" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center justify-between">
            <h2 className="font-serif-prose text-lg font-semibold">新建独立单库书籍</h2>
            <button
              type="button"
              onClick={() => setShowBookModal(false)}
              className="rounded p-1 hover:opacity-80"
              aria-label="关闭书籍弹窗"
            >
              <X size={18} />
            </button>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              书名
            </label>
            <input
              className="nf-input w-full px-3 py-2 text-sm"
              placeholder="例如：烬火问天录"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="new-book-title"
              required
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              体裁预设
            </label>
            <select
              className="nf-input w-full px-3 py-2 text-sm"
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
            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              叙事视角硬锁
            </label>
            <select
              className="nf-input w-full px-3 py-2 text-sm"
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

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                目标总字数
              </label>
              <input
                type="number"
                min={1000}
                max={50000000}
                className="nf-input font-mono-data w-full px-3 py-2 text-sm"
                value={targetTotalWords}
                onChange={(e) => setTargetTotalWords(Number(e.target.value) || 500000)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                单章目标字数
              </label>
              <input
                type="number"
                min={300}
                max={20000}
                data-testid="new-book-target-chapter-words"
                className="nf-input font-mono-data w-full px-3 py-2 text-sm"
                value={targetChapterWords}
                onChange={(e) => setTargetChapterWords(Number(e.target.value) || DEFAULT_TARGET_CHAPTER_WORDS)}
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isCreating}
            data-testid="create-book-submit"
            className="nf-btn-primary mt-2 inline-flex w-full items-center justify-center gap-2 px-4 py-2.5 text-sm"
          >
            <BookPlus size={16} />
            {isCreating ? '初始化单书 SQLite...' : '创建并进入策划向导'}
          </button>
        </form>
      </div>
    </div>
  );
}
