import { useEffect, useState } from 'react';
import { FolderOpen, FolderPlus, GitBranch, RefreshCw, Unlink } from 'lucide-react';
import type { LocalMirrorInput, LocalMirrorStatus } from '@shared/contracts/localMirror';
import { Badge } from '@renderer/components/Badge';
import { getApi } from '@renderer/lib/ipc';
import { useAppStore } from '@renderer/stores/useAppStore';

const phases = {
  off: ['未绑定', 'neutral'],
  pending: ['等待同步', 'info'],
  syncing: ['同步中', 'info'],
  synced: ['已同步', 'ok'],
  conflict: ['有外部改动', 'warn'],
  error: ['同步失败', 'danger']
} as const;

export function LocalMirrorPanel({ bookId }: { bookId: string }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const [status, setStatus] = useState<LocalMirrorStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    let current = true;
    const unsubscribe = getApi().onLocalMirrorStatus((next) => {
      if (next.bookId === bookId) setStatus(next);
    });
    void getApi().localMirror({ bookId, action: 'status' }).then((initial) => {
      if (current) setStatus((next) => next ?? initial);
    }).catch((err) => { if (current) pushToast('danger', String(err)); });
    return () => { current = false; unsubscribe(); };
  }, [bookId, pushToast]);

  const run = async (action: LocalMirrorInput['action']) => {
    setBusy(true);
    try {
      const next = await getApi().localMirror({ bookId, action });
      setStatus(next);
      setConfirm(false);
      if (action === 'unbind') pushToast('info', '已停止本书的自动镜像，原有文件已保留。');
      if (action === 'sync' && next.phase === 'synced') {
        pushToast('ok', next.written || next.archived ? '本地镜像已更新' : '校验完成，文件没有变化');
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  };

  const [label, tone] = phases[status?.phase ?? 'off'];
  const syncing = status?.phase === 'syncing';
  const button = 'nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11.5px]';
  return (
    <div className="space-y-2 border-t px-3.5 py-3" style={{ borderColor: 'var(--border-subtle)' }} data-testid="local-mirror-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium">
          <GitBranch size={14} style={{ color: 'var(--mark-warm)' }} />本书明文镜像
          <span role="status"><Badge tone={tone} dot>{status ? label : '读取中'}</Badge></span>
        </div>
        {status?.directory ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" disabled={busy || syncing} className={button} onClick={() => void run('sync')}>
              <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} />立即同步
            </button>
            <button type="button" disabled={busy} className={button} onClick={() => void run('reveal')}>
              <FolderOpen size={12} />打开目录
            </button>
            <button type="button" disabled={busy} className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]" onClick={() => setConfirm(true)}>
              <Unlink size={12} />解绑
            </button>
          </div>
        ) : (
          <button type="button" disabled={busy || !status} className={button} onClick={() => void run('bind')}>
            <FolderPlus size={12} />选择镜像目录…
          </button>
        )}
      </div>
      <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
        {status?.directory
          ? '保存或定稿后自动更新。外部修改不会写回书库，改名或移除的旧章节保留在 history/。'
          : '在所选目录下新建本书专属文件夹，以明文保存章节、大纲和设定。适合 Git 或 Obsidian，不会自动提交或上传。'}
      </p>
      {status?.directory && (
        <div className="space-y-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
          <div className="font-mono-data break-all" data-testid="local-mirror-directory">{status.directory}</div>
          {status.phase === 'synced' && status.lastSyncAt !== null && (
            <p>上次同步 {new Date(status.lastSyncAt).toLocaleString('zh-CN', { hour12: false })} · 更新 {status.written} 个文件 · 归档 {status.archived} 章</p>
          )}
        </div>
      )}
      {status?.error && <p role="alert" className="break-all text-xs" style={{ color: 'var(--status-danger)' }}>{status.error} 书库不受影响，请检查目录后重试。</p>}
      {!!status?.conflicts.length && (
        <div role="alert" className="space-y-1 rounded-md px-3 py-2 text-[11.5px]" style={{ background: 'var(--status-warn-soft)', color: 'var(--status-warn)' }}>
          <p>以下 {status.conflicts.length} 个文件在外部被修改或移除，已跳过。请保留副本，恢复原文件后重新同步，或解绑后另建镜像。</p>
          <ul className="font-mono-data max-h-28 overflow-y-auto break-all">{status.conflicts.map((name) => <li key={name}>{name}</li>)}</ul>
        </div>
      )}
      {confirm && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>停止自动同步？已导出的明文文件仍会保留。</span>
          <button type="button" className={button} disabled={busy} onClick={() => void run('unbind')}>确认解绑</button>
          <button type="button" className="nf-btn-ghost px-2 py-1" onClick={() => setConfirm(false)}>取消</button>
        </div>
      )}
    </div>
  );
}
