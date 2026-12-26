import { useCallback, useEffect, useState } from 'react';
import { Database, RefreshCw, Square } from 'lucide-react';
import type {
  VectorIndexRebuildMode,
  VectorIndexRebuildProgressEvent,
  VectorIndexStatus
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

export function VectorIndexPanel({
  refreshSignal
}: {
  refreshSignal?: string | number;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const embeddingStatus = useWorkspaceStore((s) => s.embeddingStatus);

  const [status, setStatus] = useState<VectorIndexStatus | null>(null);
  const [progress, setProgress] = useState<VectorIndexRebuildProgressEvent | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isStarting, setIsStarting] = useState(false);

  const loadStatus = useCallback(async (bookId: string) => {
    setIsLoading(true);
    try {
      const next = await getApi().getVectorIndexStatus({ bookId });
      setStatus(next);
    } catch {
      setStatus(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    setProgress(null);
    if (!activeBookId) {
      setStatus(null);
      return;
    }
    void loadStatus(activeBookId);
  }, [activeBookId, embeddingStatus?.binding?.providerId, embeddingStatus?.binding?.model, embeddingStatus?.effectiveMode, refreshSignal, loadStatus]);

  useEffect(() => {
    const api = getApi();
    if (!api.onVectorIndexProgress) {
      return;
    }
    return api.onVectorIndexProgress((evt) => {
      if (!activeBookId || evt.bookId !== activeBookId) {
        return;
      }
      setProgress(evt);
      if (evt.status !== 'running') {
        void loadStatus(activeBookId);
      }
    });
  }, [activeBookId, loadStatus]);

  const handleRebuild = async (mode: VectorIndexRebuildMode) => {
    if (!activeBookId) {
      return;
    }
    setIsStarting(true);
    try {
      const res = await getApi().rebuildVectorIndex({
        bookId: activeBookId,
        mode
      });
      await loadStatus(activeBookId);
      pushToast(
        res.status === 'completed'
          ? 'ok'
          : res.status === 'cancelled'
            ? 'info'
            : 'warn',
        res.message
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsStarting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeBookId) {
      return;
    }
    try {
      await getApi().cancelVectorIndexRebuild({ bookId: activeBookId });
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const isRunning = isStarting || Boolean(status?.isRebuilding) || progress?.status === 'running';
  const canRebuild = Boolean(activeBookId && status?.effectiveMode === 'hybrid' && !isRunning);
  const pendingCount = (status?.missingChunks ?? 0) + (status?.staleModelChunks ?? 0);
  const pct =
    progress && progress.totalChunks > 0
      ? Math.min(100, Math.round((progress.processedChunks / progress.totalChunks) * 100))
      : 0;

  return (
    <div
      className="space-y-2.5 rounded-md border p-3.5"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
      data-testid="vector-index-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Database size={13} style={{ color: 'var(--text-muted)' }} />
          <span className="text-[12px] font-medium">当前书籍向量索引</span>
          {status && (
            <Badge tone={status.effectiveMode === 'hybrid' ? 'ok' : 'neutral'}>
              {status.effectiveMode === 'hybrid' ? 'Mode A 混合检索' : 'Mode B FTS5'}
            </Badge>
          )}
          {status && status.effectiveMode === 'hybrid' && pendingCount > 0 && (
            <Badge tone="warn" dot>
              待补建 {pendingCount} 个切片
            </Badge>
          )}
        </div>
        {activeBookId && (
          <button
            type="button"
            disabled={isLoading || isRunning}
            onClick={() => void loadStatus(activeBookId)}
            className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
            data-testid="refresh-vector-status-btn"
          >
            <RefreshCw size={11} className={isLoading ? 'animate-spin' : undefined} />
            刷新
          </button>
        )}
      </div>

      {!activeBookId ? (
        <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          打开一本书籍后，可在此查看向量覆盖率并补建缺失或更换模型后过期的切片向量。
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono-data text-[11px]">
            <span style={{ color: 'var(--text-secondary)' }}>
              总切片：<strong style={{ color: 'var(--text-primary)' }}>{status?.totalChunks ?? 0}</strong>
            </span>
            <span style={{ color: 'var(--text-secondary)' }}>
              已匹配：<strong style={{ color: 'var(--status-ok)' }}>{status?.indexedChunks ?? 0}</strong>
            </span>
            <span style={{ color: 'var(--text-secondary)' }}>
              缺失：
              <strong
                style={{
                  color: (status?.missingChunks ?? 0) > 0 ? 'var(--status-warn)' : 'var(--text-primary)'
                }}
              >
                {status?.missingChunks ?? 0}
              </strong>
            </span>
            <span style={{ color: 'var(--text-secondary)' }}>
              旧模型：
              <strong
                style={{
                  color:
                    (status?.staleModelChunks ?? 0) > 0
                      ? 'var(--status-warn)'
                      : 'var(--text-primary)'
                }}
              >
                {status?.staleModelChunks ?? 0}
              </strong>
            </span>
            {status?.boundModel && (
              <span className="truncate text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                模型：{status.boundModel}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canRebuild || pendingCount === 0}
              onClick={() => void handleRebuild('missing_or_stale')}
              data-testid="rebuild-vectors-missing-btn"
              className="nf-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px]"
            >
              <RefreshCw size={11.5} className={isRunning ? 'animate-spin' : undefined} />
              补建缺失 / 过期向量
            </button>
            <button
              type="button"
              disabled={!canRebuild || (status?.totalChunks ?? 0) === 0}
              onClick={() => void handleRebuild('all')}
              data-testid="rebuild-vectors-all-btn"
              className="nf-btn-ghost inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px]"
            >
              重建全书向量索引
            </button>
            {isRunning && (
              <button
                type="button"
                onClick={() => void handleCancel()}
                data-testid="cancel-vector-rebuild-btn"
                className="nf-btn-danger inline-flex items-center gap-1 px-2.5 py-1 text-[11.5px]"
              >
                <Square size={10.5} />
                取消
              </button>
            )}
          </div>

          {status?.effectiveMode !== 'hybrid' && (
            <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              当前为 Mode B（本地 FTS5 检索），无需向量索引即可正常检索；启用上方有效 Embedding 模型后可一键重建。
            </p>
          )}

          {progress && (
            <div className="space-y-1 pt-0.5" data-testid="vector-rebuild-progress">
              <div
                className="h-[3px] w-full overflow-hidden rounded-full"
                style={{ background: 'var(--border-subtle)' }}
              >
                <div
                  className="h-full rounded-full transition-[width] duration-200"
                  style={{
                    width: `${progress.status === 'running' && pct === 0 ? 6 : pct}%`,
                    background:
                      progress.status === 'degraded' || progress.status === 'failed'
                        ? 'var(--status-warn)'
                        : progress.status === 'cancelled'
                          ? 'var(--text-muted)'
                          : 'var(--status-ok)'
                  }}
                />
              </div>
              <div className="flex items-center justify-between gap-2 font-mono-data text-[10.5px]">
                <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                  {progress.message ?? progress.status}
                </span>
                <span className="shrink-0" style={{ color: 'var(--text-muted)' }}>
                  {progress.processedChunks}/{progress.totalChunks} ({pct}%)
                </span>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
