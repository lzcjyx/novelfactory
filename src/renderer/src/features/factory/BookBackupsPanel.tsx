import { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  FolderOpen,
  History,
  PackagePlus,
  RefreshCw,
  ShieldAlert
} from 'lucide-react';
import type { BookBackupReason, BookBackupRecord } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const REASON_META: Record<
  BookBackupReason,
  { label: string; tone: 'ok' | 'info' | 'warn' | 'neutral' }
> = {
  manual: { label: '手动备份', tone: 'ok' },
  pre_batch: { label: '批跑前', tone: 'info' },
  quit: { label: '退出自动', tone: 'neutral' },
  pre_restore: { label: '恢复前保护', tone: 'warn' }
};

function formatBackupTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BookBackupsPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const backupsRevision = useAppStore((s) => s.backupsRevision);
  const bumpRestoreRevision = useAppStore((s) => s.bumpRestoreRevision);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const bookTitle = useWorkspaceStore((s) => s.bookState?.book.title ?? null);
  const isPipelineRunning = useWorkspaceStore((s) => s.liveRun?.status === 'running');
  const liveRunStatus = useWorkspaceStore((s) => s.liveRun?.status ?? null);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);

  const [backupsDir, setBackupsDir] = useState<string>('');
  const [maxKeep, setMaxKeep] = useState<number>(5);
  const [backups, setBackups] = useState<BookBackupRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [confirmFileName, setConfirmFileName] = useState<string | null>(null);
  const [restoringFileName, setRestoringFileName] = useState<string | null>(null);
  const [isExportingArchive, setIsExportingArchive] = useState(false);
  const [isImportingArchive, setIsImportingArchive] = useState(false);
  const openBook = useWorkspaceStore((s) => s.openBook);
  const refreshBooks = useWorkspaceStore((s) => s.refreshBooks);

  const loadBackups = useCallback(async () => {
    if (!activeBookId) {
      setBackups([]);
      setBackupsDir('');
      return;
    }
    setIsLoading(true);
    try {
      const res = await getApi().listBookBackups({ bookId: activeBookId });
      setBackupsDir(res.backupsDir);
      setMaxKeep(res.maxKeep);
      setBackups(res.backups);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsLoading(false);
    }
  }, [activeBookId, pushToast]);

  useEffect(() => {
    setConfirmFileName(null);
    void loadBackups();
  }, [activeBookId, liveRunStatus, backupsRevision, loadBackups]);

  if (!activeBookId) {
    return null;
  }

  const handleCreateBackup = async () => {
    setIsCreating(true);
    try {
      const res = await getApi().createBookBackup({
        bookId: activeBookId,
        reason: 'manual'
      });
      setBackups(res.backups);
      setMaxKeep(res.maxKeep);
      pushToast(
        'ok',
        `已创建一致性备份：${res.backup.fileName}（滚动保留 ${res.backups.length}/${res.maxKeep} 份）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsCreating(false);
    }
  };

  const handleRevealBackupsDir = async () => {
    if (!backupsDir) return;
    try {
      await getApi().revealPath({ path: backupsDir });
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleExportArchive = async () => {
    setIsExportingArchive(true);
    try {
      const safeTitle = (bookTitle ?? 'novel').replace(/[\\/:*?"<>|]+/g, '_');
      const pick = await getApi().selectArchiveSavePath({
        title: '导出整书归档 (.anfbook)',
        defaultPath: `${safeTitle}.anfbook`
      });
      if (pick.canceled || !pick.path) return;
      const res = await getApi().exportBookArchive({
        bookId: activeBookId,
        outputPath: pick.path,
        includeBackups: true,
        includeCharacterCards: true
      });
      pushToast(
        'ok',
        `已导出整书归档（${formatBytes(res.byteLength)}，含 ${res.manifest.files.length} 个校验文件）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsExportingArchive(false);
    }
  };

  const handleImportArchive = async () => {
    setIsImportingArchive(true);
    try {
      const pick = await getApi().selectArchiveOpenPath({
        title: '选择整书归档 (.anfbook)'
      });
      if (pick.canceled || !pick.path) return;
      const res = await getApi().importBookArchive({ archivePath: pick.path });
      await refreshBooks();
      await openBook(res.workspace.book.id);
      pushToast(
        'ok',
        `已导入《${res.manifest.title}》（恢复 ${res.restoredBackupsCount} 份备份 / ${res.restoredCharacterCardsCount} 张角色卡）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsImportingArchive(false);
    }
  };

  const handleConfirmRestore = async (fileName: string) => {
    if (isPipelineRunning) {
      pushToast('warn', '流水线正在运行，请先暂停并等待完成后再恢复备份');
      return;
    }
    setRestoringFileName(fileName);
    try {
      const res = await getApi().restoreBookBackup({
        bookId: activeBookId,
        fileName
      });
      setBackups(res.backups);
      setConfirmFileName(null);
      await refreshActiveBook();
      await refreshChapterDetail();
      bumpRestoreRevision();
      pushToast(
        'ok',
        `已恢复备份 ${res.restoredFrom}` +
          (res.safetyBackup ? `（当前库已自动保护为 ${res.safetyBackup.fileName}）` : '')
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setRestoringFileName(null);
    }
  };

  return (
    <div
      className="space-y-2.5 border-t px-3.5 py-3"
      style={{ borderColor: 'var(--border-subtle)' }}
      data-testid="book-backups-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            <History size={13} style={{ color: 'var(--text-muted)' }} />
            <span>
              自动滚动备份与一键恢复
              {bookTitle ? `（《${bookTitle}》）` : ''}
            </span>
            <Badge tone="neutral">
              {backups.length} / {maxKeep} 份
            </Badge>
          </div>
          <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            批跑前与退出应用时自动执行 SQLite online backup，保存至 backups/ 并滚动保留最近 {maxKeep} 份。
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isCreating}
            onClick={() => void handleCreateBackup()}
            data-testid="create-backup-btn"
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11.5px]"
          >
            <History size={12} />
            {isCreating ? '备份中…' : '立即备份'}
          </button>
          <button
            type="button"
            disabled={isLoading}
            onClick={() => void loadBackups()}
            data-testid="refresh-backups-btn"
            className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
            title="刷新备份列表"
            aria-label="刷新备份列表"
          >
            <RefreshCw size={12} className={isLoading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            disabled={isExportingArchive || isPipelineRunning}
            onClick={() => void handleExportArchive()}
            data-testid="export-anfbook-btn"
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11.5px]"
            title="导出含书库、备份与 V2 角色卡的 .anfbook 归档"
          >
            <Archive size={12} />
            {isExportingArchive ? '打包中…' : '导出归档'}
          </button>
          <button
            type="button"
            disabled={isImportingArchive || isPipelineRunning}
            onClick={() => void handleImportArchive()}
            data-testid="import-anfbook-btn"
            className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
            title="从 .anfbook 整书归档恢复/迁移书籍"
          >
            <PackagePlus size={12} />
            {isImportingArchive ? '导入中…' : '导入归档'}
          </button>
          <button
            type="button"
            disabled={!backupsDir || backups.length === 0}
            onClick={() => void handleRevealBackupsDir()}
            data-testid="reveal-backups-dir-btn"
            className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
            title="在资源管理器中打开 backups 目录"
          >
            <FolderOpen size={12} />
            打开目录
          </button>
        </div>
      </div>

      {isPipelineRunning && (
        <div
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px]"
          style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}
        >
          <ShieldAlert size={12.5} />
          流水线运行中，已锁定备份恢复入口以防损坏数据库。
        </div>
      )}

      {backups.length === 0 ? (
        <div
          className="rounded-md border border-dashed px-3 py-3 text-center text-[11.5px]"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
          data-testid="backups-empty-state"
        >
          暂无历史备份，可点击「立即备份」生成首份一致性快照。
        </div>
      ) : (
        <div className="space-y-1.5" data-testid="backups-list">
          {backups.map((item) => {
            const meta = REASON_META[item.reason] ?? { label: item.reason, tone: 'neutral' as const };
            const isConfirming = confirmFileName === item.fileName;
            const isRestoring = restoringFileName === item.fileName;
            return (
              <div
                key={item.fileName}
                data-testid={`backup-item-${item.fileName}`}
                className="rounded-md border px-3 py-2 text-[11.5px]"
                style={{
                  borderColor: isConfirming ? 'var(--status-warn)' : 'var(--border-subtle)',
                  background: isConfirming ? 'var(--status-warn-soft)' : 'var(--bg-surface)'
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    <span className="font-mono-data font-medium" style={{ color: 'var(--text-primary)' }}>
                      {formatBackupTime(item.createdAt)}
                    </span>
                    <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                      {formatBytes(item.sizeBytes)}
                    </span>
                    <span
                      className="font-mono-data max-w-[260px] truncate text-[10.5px]"
                      style={{ color: 'var(--text-muted)' }}
                      title={item.fileName}
                    >
                      {item.fileName}
                    </span>
                  </div>

                  {!isConfirming && (
                    <button
                      type="button"
                      disabled={isPipelineRunning || Boolean(restoringFileName)}
                      onClick={() => setConfirmFileName(item.fileName)}
                      data-testid={`restore-backup-btn-${item.fileName}`}
                      className="nf-btn-ghost inline-flex shrink-0 items-center gap-1 px-2 py-1 text-[11px]"
                    >
                      <ArchiveRestore size={12} />
                      恢复此备份
                    </button>
                  )}
                </div>

                {isConfirming && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                    <span className="text-[11px]" style={{ color: 'var(--text-primary)' }}>
                      恢复前将自动把当前库保存为「恢复前保护」备份，再校验并替换当前书库。确认继续？
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isRestoring}
                        onClick={() => setConfirmFileName(null)}
                        className="nf-btn-secondary px-2.5 py-1 text-[11px]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={isRestoring || isPipelineRunning}
                        onClick={() => void handleConfirmRestore(item.fileName)}
                        data-testid="confirm-restore-backup-btn"
                        className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                      >
                        <ArchiveRestore size={11.5} />
                        {isRestoring ? '校验并恢复中…' : '确认恢复'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
