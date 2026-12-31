import { useEffect, useState } from 'react';
import { Copy, FolderOpen, FolderSearch, HardDrive } from 'lucide-react';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { copyTextToClipboard } from '@renderer/lib/pathUtils';
import { BookBackupsPanel } from './BookBackupsPanel';
import { LocalMirrorPanel } from './LocalMirrorPanel';
import { SectionHeading } from './factoryShared';

export function LocalStoragePanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const activeBookTitle = useWorkspaceStore((s) => s.bookState?.book.title ?? null);
  const activeBookDbPath = useWorkspaceStore((s) =>
    s.activeBookId ? s.books.find((b) => b.id === s.activeBookId)?.dbPath ?? null : null
  );
  const storageInfo = useWorkspaceStore((s) => s.storageInfo);
  const refreshStorageInfo = useWorkspaceStore((s) => s.refreshStorageInfo);

  const [isUpdatingDir, setIsUpdatingDir] = useState(false);

  useEffect(() => {
    void refreshStorageInfo();
  }, [refreshStorageInfo]);

  const handleChangeDefaultDir = async () => {
    setIsUpdatingDir(true);
    try {
      const pick = await getApi().selectFolder({
        title: '选择默认新书保存目录',
        defaultPath: storageInfo?.defaultBooksRootDir
      });
      if (pick.canceled || !pick.path) return;
      await getApi().setDefaultBooksDir({ dirPath: pick.path });
      await refreshStorageInfo();
      pushToast('ok', `默认保存目录已更新为：${pick.path}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsUpdatingDir(false);
    }
  };

  const handleRevealPath = async (targetPath: string) => {
    try {
      await getApi().revealPath({ path: targetPath });
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleCopyPath = async (targetPath: string, label: string) => {
    const ok = await copyTextToClipboard(targetPath);
    pushToast(ok ? 'ok' : 'warn', ok ? `已复制${label}` : `无法复制${label}`);
  };

  return (
    <section className="nf-panel space-y-3.5 p-5" data-testid="factory-storage-section">
      <SectionHeading
        icon={HardDrive}
        title="本地存储与默认保存路径"
        description="每本小说独立保存为文件夹与 novel.sqlite；修改默认目录仅影响后续新建项目，已有项目位置保持不变。"
      />

      <div
        className="rounded-md border"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--bg-rail)'
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              默认新书保存目录
            </div>
            <div
              className="font-mono-data mt-0.5 truncate text-[11.5px]"
              style={{ color: 'var(--text-primary)' }}
              title={storageInfo?.defaultBooksRootDir ?? ''}
              data-testid="storage-default-dir"
            >
              {storageInfo?.defaultBooksRootDir ?? '加载中…'}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={isUpdatingDir}
              onClick={() => void handleChangeDefaultDir()}
              data-testid="change-default-dir-btn"
              className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11.5px]"
            >
              <FolderSearch size={12} />
              {isUpdatingDir ? '切换中…' : '更改目录…'}
            </button>
            <button
              type="button"
              disabled={!storageInfo?.defaultBooksRootDir}
              onClick={() =>
                storageInfo?.defaultBooksRootDir &&
                void handleCopyPath(storageInfo.defaultBooksRootDir, '默认保存目录')
              }
              data-testid="copy-default-dir-btn"
              className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
              title="复制默认保存目录"
              aria-label="复制默认保存目录"
            >
              <Copy size={12} />
            </button>
            <button
              type="button"
              disabled={!storageInfo?.defaultBooksRootDir}
              onClick={() =>
                storageInfo?.defaultBooksRootDir &&
                void handleRevealPath(storageInfo.defaultBooksRootDir)
              }
              data-testid="reveal-default-dir-btn"
              className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
            >
              <FolderOpen size={12} />
              打开
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="min-w-0 flex-1">
            <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              当前书籍项目文件
              {activeBookId && activeBookTitle ? `（《${activeBookTitle}》）` : ''}
            </div>
            <div
              className="font-mono-data mt-0.5 truncate text-[11.5px]"
              style={{ color: activeBookDbPath ? 'var(--text-primary)' : 'var(--text-muted)' }}
              title={activeBookDbPath ?? ''}
              data-testid="storage-active-book-path"
            >
              {activeBookDbPath ?? '当前未打开任何书籍'}
            </div>
          </div>
          {activeBookDbPath && (
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyPath(activeBookDbPath, '项目文件路径')}
                data-testid="copy-active-book-btn"
                className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
                title="复制当前项目路径"
                aria-label="复制当前项目路径"
              >
                <Copy size={12} />
              </button>
              <button
                type="button"
                onClick={() => void handleRevealPath(activeBookDbPath)}
                data-testid="reveal-active-book-btn"
                className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
              >
                <FolderOpen size={12} />
                打开位置
              </button>
            </div>
          )}
        </div>

        {activeBookId && <LocalMirrorPanel key={activeBookId} bookId={activeBookId} />}
        <BookBackupsPanel />

        <div className="flex flex-wrap items-center justify-between gap-3 border-t px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="min-w-0 flex-1">
            <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              全局配置与密钥库（global.sqlite）
            </div>
            <div
              className="font-mono-data mt-0.5 truncate text-[11.5px]"
              style={{ color: 'var(--text-primary)' }}
              title={storageInfo?.globalDbPath ?? ''}
              data-testid="storage-global-db-path"
            >
              {storageInfo?.globalDbPath ?? '加载中…'}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={!storageInfo?.globalDbPath}
              onClick={() =>
                storageInfo?.globalDbPath &&
                void handleCopyPath(storageInfo.globalDbPath, '全局配置库路径')
              }
              data-testid="copy-global-db-btn"
              className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
              title="复制全局配置库路径"
              aria-label="复制全局配置库路径"
            >
              <Copy size={12} />
            </button>
            <button
              type="button"
              disabled={!storageInfo?.globalDbPath}
              onClick={() =>
                storageInfo?.globalDbPath && void handleRevealPath(storageInfo.globalDbPath)
              }
              data-testid="reveal-global-db-btn"
              className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
            >
              <FolderOpen size={12} />
              打开位置
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
