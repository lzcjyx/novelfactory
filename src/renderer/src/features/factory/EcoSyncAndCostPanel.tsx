import { useEffect, useState } from 'react';
import { Clock, Cloud, Database, FileJson2, RefreshCw, Trash2, Upload } from 'lucide-react';
import type {
  BatchJobRecord,
  GeminiContextCacheRecord,
  OffPeakWindowStatus,
  WebDavConfigMeta,
  WebDavSyncFileInfo
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

export function EcoSyncAndCostPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const volumes = useWorkspaceStore((s) => s.bookState?.volumes ?? []);

  const [offPeak, setOffPeak] = useState<OffPeakWindowStatus | null>(null);
  const [caches, setCaches] = useState<GeminiContextCacheRecord[]>([]);
  const [batchJobs, setBatchJobs] = useState<BatchJobRecord[]>([]);
  const [batchVolId, setBatchVolId] = useState('');
  const [batchProvider, setBatchProvider] = useState<'openai' | 'gemini'>('openai');
  const [webdav, setWebdav] = useState<WebDavConfigMeta>({
    endpointUrl: '',
    username: '',
    hasPassword: false,
    remoteDir: '/novel-factory',
    autoSyncEnabled: false
  });
  const [webdavPassword, setWebdavPassword] = useState('');
  const [remoteFiles, setRemoteFiles] = useState<WebDavSyncFileInfo[]>([]);
  const [isBusy, setIsBusy] = useState(false);

  const loadAll = async () => {
    try {
      const [op, c, bj, wd] = await Promise.all([
        getApi().getOffPeakStatus(),
        getApi().listGeminiCaches(bookId ? { bookId } : undefined),
        getApi().listBatchJobs(bookId ? { bookId } : undefined),
        getApi().getWebDavConfig()
      ]);
      setOffPeak(op);
      setCaches(c);
      setBatchJobs(bj);
      setWebdav(wd);
      if (!batchVolId && volumes[0]) setBatchVolId(volumes[0].id);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    void loadAll();
  }, [bookId, volumes.length]);

  const handleCleanupCaches = async () => {
    setIsBusy(true);
    try {
      const res = await getApi().cleanupExpiredGeminiCaches();
      await loadAll();
      pushToast('ok', `已清理 ${res.removedCount} 条过期 Gemini 上下文缓存记录`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportBatch = async () => {
    if (!bookId || !batchVolId) return;
    setIsBusy(true);
    try {
      const job = await getApi().exportVolumeBatchJsonl({
        bookId,
        volumeId: batchVolId,
        providerType: batchProvider
      });
      await loadAll();
      pushToast(
        'ok',
        `已导出 ${job.chapterCount} 章 Batch JSONL（预估 ~$${job.estimatedCostUsd.toFixed(4)}）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveWebDav = async () => {
    setIsBusy(true);
    try {
      const saved = await getApi().saveWebDavConfig({
        endpointUrl: webdav.endpointUrl,
        username: webdav.username,
        ...(webdavPassword ? { password: webdavPassword } : {}),
        remoteDir: webdav.remoteDir,
        autoSyncEnabled: webdav.autoSyncEnabled
      });
      setWebdav(saved);
      setWebdavPassword('');
      pushToast('ok', '已保存 WebDAV 配置（密码已由系统保险箱加密）');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleTestWebDav = async () => {
    setIsBusy(true);
    try {
      const res = await getApi().testWebDavConnection();
      pushToast(res.ok ? 'ok' : 'warn', res.message);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleUploadWebDav = async () => {
    if (!bookId) return;
    setIsBusy(true);
    try {
      const res = await getApi().uploadBookToWebDav({ bookId });
      pushToast('ok', `已上传明文镜像备份至 WebDAV（${Math.round(res.byteLength / 1024)} KB）`);
      const files = await getApi().listWebDavRemoteFiles();
      setRemoteFiles(files);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <section
      className="space-y-4 rounded-lg border p-4"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      data-testid="eco-sync-cost-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Clock size={15} style={{ color: 'var(--accent)' }} />
          <h3 className="text-[14px] font-semibold">错峰调度 · 异步 Batch · WebDAV 云同步</h3>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
        >
          <RefreshCw size={11.5} />
          刷新状态
        </button>
      </div>

      {/* Off-peak + Gemini cache */}
      <div className="grid gap-3 md:grid-cols-2">
        <div
          className="space-y-1.5 rounded-md border p-3 text-xs"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium">DeepSeek 错峰优惠窗口</span>
            <Badge tone={offPeak?.isOffPeak ? 'ok' : 'neutral'} dot>
              {offPeak?.isOffPeak ? '优惠时段' : '标准计费'}
            </Badge>
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {offPeak?.windowLabel ?? '加载中…'}
          </div>
          <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            {offPeak?.recommendation}
          </div>
        </div>

        <div
          className="space-y-1.5 rounded-md border p-3 text-xs"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
        >
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <Database size={12.5} />
              Gemini 显式缓存登记 ({caches.length})
            </span>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleCleanupCaches()}
              className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px]"
            >
              <Trash2 size={10.5} />
              清理过期
            </button>
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            记录 <code>cachedContents</code> 资源与 TTL 到期时间，防止孤儿缓存持续计费。
          </div>
        </div>
      </div>

      {/* Batch JSONL export */}
      <div
        className="space-y-2 rounded-md border p-3 text-xs"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <FileJson2 size={13} />
            异步 Batch API 队列导出（.jsonl · 隔夜半价批跑）
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={batchVolId}
              onChange={(e) => setBatchVolId(e.target.value)}
              className="nf-input px-2 py-1 text-[11px]"
              disabled={!bookId || volumes.length === 0}
            >
              {volumes.length === 0 ? (
                <option value="">（当前无分卷）</option>
              ) : (
                volumes.map((v) => (
                  <option key={v.id} value={v.id}>
                    第{v.volumeIndex}卷 {v.title}
                  </option>
                ))
              )}
            </select>
            <select
              value={batchProvider}
              onChange={(e) => setBatchProvider(e.target.value as 'openai' | 'gemini')}
              className="nf-input px-2 py-1 text-[11px]"
            >
              <option value="openai">OpenAI Batch</option>
              <option value="gemini">Gemini Batch</option>
            </select>
            <button
              type="button"
              disabled={isBusy || !bookId || !batchVolId}
              onClick={() => void handleExportBatch()}
              data-testid="export-batch-jsonl-btn"
              className="nf-btn-secondary px-2.5 py-1 text-[11px]"
            >
              生成 JSONL
            </button>
          </div>
        </div>
        {batchJobs.length > 0 && (
          <div className="space-y-1 pt-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            {batchJobs.slice(0, 3).map((j) => (
              <div key={j.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono-data truncate">
                  {j.id} · {j.providerType} · {j.chapterCount}章
                </span>
                <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                  预估 ${j.estimatedCostUsd.toFixed(4)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* WebDAV encrypted sync */}
      <div
        className="space-y-2.5 rounded-md border p-3 text-xs"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      >
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Cloud size={13} />
            WebDAV 加密同步（坚果云 / Nextcloud / 自建）
          </span>
          <Badge tone={webdav.hasPassword ? 'ok' : 'neutral'}>
            {webdav.hasPassword ? 'DPAPI 已加密保存凭据' : '未配置密码'}
          </Badge>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <input
            value={webdav.endpointUrl}
            onChange={(e) => setWebdav((p) => ({ ...p, endpointUrl: e.target.value }))}
            placeholder="https://dav.jianguoyun.com/dav/"
            className="nf-input px-2 py-1 text-[11.5px] sm:col-span-2"
            data-testid="webdav-endpoint-input"
          />
          <input
            value={webdav.username}
            onChange={(e) => setWebdav((p) => ({ ...p, username: e.target.value }))}
            placeholder="用户名 / 邮箱"
            className="nf-input px-2 py-1 text-[11.5px]"
          />
          <input
            type="password"
            value={webdavPassword}
            onChange={(e) => setWebdavPassword(e.target.value)}
            placeholder={webdav.hasPassword ? '留空保留已存密码' : '应用密码'}
            className="nf-input px-2 py-1 text-[11.5px]"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={webdav.remoteDir}
            onChange={(e) => setWebdav((p) => ({ ...p, remoteDir: e.target.value }))}
            placeholder="/novel-factory"
            className="nf-input w-44 px-2 py-1 text-[11.5px]"
          />
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleSaveWebDav()}
            className="nf-btn-secondary px-2.5 py-1 text-[11px]"
          >
            保存配置
          </button>
          <button
            type="button"
            disabled={isBusy || !webdav.endpointUrl}
            onClick={() => void handleTestWebDav()}
            className="nf-btn-secondary px-2.5 py-1 text-[11px]"
          >
            测试连接
          </button>
          <button
            type="button"
            disabled={isBusy || !webdav.endpointUrl || !bookId}
            onClick={() => void handleUploadWebDav()}
            className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          >
            <Upload size={11.5} />
            上传本书镜像
          </button>
        </div>
        {remoteFiles.length > 0 && (
          <div className="pt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            远端文件：{remoteFiles.slice(0, 5).map((f) => f.name).join('、')}
          </div>
        )}
      </div>
    </section>
  );
}
