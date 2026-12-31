import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowDownCircle, Clock, Cloud, Database, Download, ExternalLink, RefreshCw, Trash2, Upload } from 'lucide-react';
import type {
  AppUpdateStatus,
  BatchJobRecord,
  GeminiContextCacheRecord,
  OffPeakScheduleStatus,
  OffPeakWindowStatus,
  ProviderProfileMeta,
  UsageLogRecord,
  WebDavConfigMeta,
  WebDavSyncFileInfo
} from '@shared/types/domain';
import { EMPTY_CHAPTERS, EMPTY_VOLUMES } from '@renderer/lib/emptyBookArrays';
import { detectProxyZeroCacheWarnings } from '@shared/utils/proxyCacheHealth';
import { GITHUB_RELEASES_LATEST_URL } from '@shared/utils/updateFormatting';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { BatchJsonlWizard } from './BatchJsonlWizard';

export function EcoSyncAndCostPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const volumes = useWorkspaceStore((s) => s.bookState?.volumes ?? EMPTY_VOLUMES);
  const chapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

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
  const [confirmImportFile, setConfirmImportFile] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const [offPeakSchedule, setOffPeakSchedule] = useState<OffPeakScheduleStatus | null>(null);
  const [providers, setProviders] = useState<ProviderProfileMeta[]>([]);
  const [usageLogs, setUsageLogs] = useState<UsageLogRecord[]>([]);
  const [enableExplicitGeminiCache, setEnableExplicitGeminiCache] = useState(false);
  const [isBusy, setIsBusy] = useState(false);

  const proxyZeroCacheWarnings = useMemo(
    () => detectProxyZeroCacheWarnings(providers, usageLogs),
    [providers, usageLogs]
  );

  const loadAll = async () => {
    try {
      const [op, c, bj, wd, upd, sched, provs, logs, runtime] = await Promise.all([
        getApi().getOffPeakStatus(),
        getApi().listGeminiCaches(bookId ? { bookId } : undefined),
        getApi().listBatchJobs(bookId ? { bookId } : undefined),
        getApi().getWebDavConfig(),
        getApi().getUpdateStatus(),
        getApi().getOffPeakSchedule(),
        getApi().listProviders(),
        getApi().listUsageLogs({ limit: 80 }),
        getApi().getRuntimeSettings()
      ]);
      setOffPeak(op);
      setCaches(c);
      setBatchJobs(bj);
      setWebdav(wd);
      setUpdateStatus(upd);
      setOffPeakSchedule(sched);
      setProviders(provs);
      setUsageLogs(logs);
      setEnableExplicitGeminiCache(Boolean(runtime.enableExplicitGeminiCache));
      if (!batchVolId && volumes[0]) setBatchVolId(volumes[0].id);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleScheduleOffPeak = async () => {
    if (!bookId || !batchVolId) {
      pushToast('warn', '请先打开书籍并选择要排队的分卷');
      return;
    }
    setIsBusy(true);
    try {
      const sched = await getApi().scheduleOffPeakRun({ bookId, volumeId: batchVolId });
      setOffPeakSchedule(sched);
      pushToast('ok', sched.message);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleCancelOffPeak = async () => {
    setIsBusy(true);
    try {
      const sched = await getApi().cancelOffPeakRun();
      setOffPeakSchedule(sched);
      pushToast('info', sched.message);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleImportBatchResult = async (rawJsonl: string, jobId?: string) => {
    if (!bookId) return;
    setIsBusy(true);
    try {
      const res = await getApi().importBatchResultJsonl({
        bookId,
        rawJsonl,
        jobId
      });
      await Promise.all([loadAll(), refreshActiveBook()]);
      const paused = res.plantPausedChapters;
      pushToast(
        res.importedCount > 0 && !paused.length ? 'ok' : 'warn',
        `回填完成：导入 ${res.importedCount} 章，跳过 ${res.skippedCount} 行` +
          (paused.length ? `。${paused.length} 章缺少伏笔原词，已保留草稿，请查看质检报告。` : '')
      );
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleCheckUpdate = async () => {
    setIsBusy(true);
    try {
      const next = await getApi().checkForUpdates();
      setUpdateStatus(next);
      pushToast(next.state === 'error' ? 'warn' : 'info', next.message);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleInstallUpdate = async () => {
    try {
      const res = await getApi().installUpdateNow();
      pushToast(res.ok ? 'ok' : 'warn', res.message);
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

  const handleUploadWebDav = async (format: 'mirror' | 'anfbook' = 'mirror') => {
    if (!bookId) return;
    setIsBusy(true);
    try {
      const res = await getApi().uploadBookToWebDav({ bookId, format });
      pushToast(
        'ok',
        format === 'anfbook'
          ? `已上传 .anfbook 全库归档至 WebDAV（${Math.round(res.byteLength / 1024)} KB）`
          : `已上传明文镜像备份至 WebDAV（${Math.round(res.byteLength / 1024)} KB）`
      );
      const files = await getApi().listWebDavRemoteFiles();
      setRemoteFiles(files);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleRefreshWebDavFiles = async () => {
    setIsBusy(true);
    try {
      const files = await getApi().listWebDavRemoteFiles();
      setRemoteFiles(files);
      pushToast('ok', `已刷新远端列表（${files.length} 个文件）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDownloadWebDavFile = async (fileName: string, importIfArchive: boolean) => {
    setIsBusy(true);
    try {
      const res = await getApi().downloadWebDavFile({ fileName, importIfArchive });
      setConfirmImportFile(null);
      if (res.importedBookId) {
        await refreshActiveBook();
        pushToast('ok', `已拉取并导入书籍「${res.importedTitle ?? res.fileName}」`);
      } else {
        pushToast('ok', `已拉取保存至：${res.savedPath}（${Math.round(res.byteLength / 1024)} KB）`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleToggleExplicitGeminiCache = async (checked: boolean) => {
    setIsBusy(true);
    try {
      const current = await getApi().getRuntimeSettings();
      const saved = await getApi().saveRuntimeSettings({
        ...current,
        enableExplicitGeminiCache: checked
      });
      setEnableExplicitGeminiCache(Boolean(saved.enableExplicitGeminiCache));
      pushToast(
        'ok',
        checked
          ? '已开启直连 Gemini 显式缓存（仅 ≥4,096t 且 ≥5 章批跑生效）'
          : '已关闭显式缓存，默认使用零存储费隐式前缀缓存'
      );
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
          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
            <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }} data-testid="offpeak-schedule-msg">
              {offPeakSchedule?.message ?? '未排队'}
            </span>
            {offPeakSchedule?.status === 'waiting' ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleCancelOffPeak()}
                data-testid="offpeak-cancel-btn"
                className="nf-btn-ghost px-2 py-0.5 text-[10.5px]"
              >
                取消排队
              </button>
            ) : (
              <button
                type="button"
                disabled={isBusy || !bookId || !batchVolId}
                onClick={() => void handleScheduleOffPeak()}
                data-testid="offpeak-schedule-btn"
                className="nf-btn-secondary px-2 py-0.5 text-[10.5px]"
              >
                等待错峰自动启动
              </button>
            )}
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
          <label className="inline-flex cursor-pointer items-center gap-1.5 pt-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            <input
              type="checkbox"
              checked={enableExplicitGeminiCache}
              disabled={isBusy}
              onChange={(e) => void handleToggleExplicitGeminiCache(e.target.checked)}
              data-testid="explicit-gemini-cache-checkbox"
              className="nf-checkbox h-3.5 w-3.5"
            />
            批量连跑启用显式缓存（默认关闭，仅直连 Gemini ≥4,096t & ≥5 章生效）
          </label>
          {proxyZeroCacheWarnings.length > 0 && (
            <div
              className="mt-1.5 flex items-start gap-1.5 rounded border px-2 py-1.5 text-[11px] leading-relaxed"
              style={{
                borderColor: 'var(--mark-warm)',
                background: 'var(--bg-canvas)',
                color: 'var(--text-secondary)'
              }}
              data-testid="proxy-zero-cache-warning"
            >
              <AlertTriangle size={12.5} className="mt-0.5 shrink-0" style={{ color: 'var(--mark-warm)' }} />
              <div className="min-w-0">
                {proxyZeroCacheWarnings.map((w) => (
                  <div key={w.providerId}>
                    检测到兼容代理「{w.providerName}」（<code className="font-mono-data">{w.latestModel}</code>）连续{' '}
                    <strong className="font-mono-data">{w.consecutiveZeroCacheCalls}</strong> 次返回{' '}
                    <code className="font-mono-data">cachedTokens=0</code>；建议直连官方端点或启用 Gemini 显式{' '}
                    <code className="font-mono-data">cachedContents</code>，避免误以为前缀缓存已生效。
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Batch JSONL visual wizard */}
      <BatchJsonlWizard
        bookId={bookId}
        volumes={volumes}
        chapters={chapters}
        batchJobs={batchJobs}
        batchVolId={batchVolId}
        setBatchVolId={setBatchVolId}
        batchProvider={batchProvider}
        setBatchProvider={setBatchProvider}
        isBusy={isBusy}
        onExportBatch={() => void handleExportBatch()}
        onConfirmImport={handleImportBatchResult}
      />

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
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            <input
              type="checkbox"
              checked={webdav.autoSyncEnabled}
              onChange={(e) => setWebdav((p) => ({ ...p, autoSyncEnabled: e.target.checked }))}
              data-testid="webdav-autosync-checkbox"
              className="nf-checkbox h-3.5 w-3.5"
            />
            保存后自动防抖同步
          </label>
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
            disabled={isBusy || !webdav.endpointUrl}
            onClick={() => void handleRefreshWebDavFiles()}
            data-testid="webdav-list-files-btn"
            className="nf-btn-secondary px-2.5 py-1 text-[11px]"
          >
            拉取列表
          </button>
          <button
            type="button"
            disabled={isBusy || !webdav.endpointUrl || !bookId}
            onClick={() => void handleUploadWebDav('mirror')}
            className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          >
            <Upload size={11.5} />
            上传本书镜像
          </button>
          <button
            type="button"
            disabled={isBusy || !webdav.endpointUrl || !bookId}
            onClick={() => void handleUploadWebDav('anfbook')}
            data-testid="webdav-upload-anfbook-btn"
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          >
            <Upload size={11.5} />
            上传 .anfbook 归档
          </button>
        </div>
        {remoteFiles.length > 0 && (
          <div className="space-y-1.5 pt-1" data-testid="webdav-remote-files">
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              远端文件（{remoteFiles.length}）
            </div>
            <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
              {remoteFiles.slice(0, 10).map((f) => {
                const isArchive = f.name.toLowerCase().endsWith('.anfbook');
                const confirming = confirmImportFile === f.name;
                return (
                  <div
                    key={f.href || f.name}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1 text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
                  >
                    <span className="min-w-0 truncate font-mono-data" style={{ color: 'var(--text-secondary)' }}>
                      {f.name}
                      {f.sizeBytes > 0 ? ` · ${Math.round(f.sizeBytes / 1024)} KB` : ''}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDownloadWebDavFile(f.name, false)}
                        className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px]"
                      >
                        <Download size={10.5} />
                        下载
                      </button>
                      {isArchive && (
                        confirming ? (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDownloadWebDavFile(f.name, true)}
                              data-testid="webdav-confirm-import-btn"
                              className="nf-btn-ok px-1.5 py-0.5 text-[10.5px]"
                            >
                              确认导入
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmImportFile(null)}
                              className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmImportFile(f.name)}
                            data-testid="webdav-pull-import-btn"
                            className="nf-btn-secondary px-1.5 py-0.5 text-[10.5px]"
                          >
                            拉取并导入
                          </button>
                        )
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Windows x64 auto-updater */}
      <div
        className="space-y-2 rounded-md border p-3 text-xs"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
        data-testid="windows-updater-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 font-medium">
              <ArrowDownCircle size={13} />
              <span>Windows 客户端更新（v{updateStatus?.currentVersion ?? '0.9.0'}）</span>
              <Badge
                tone={
                  updateStatus?.state === 'available' || updateStatus?.state === 'downloaded'
                    ? 'accent'
                    : 'neutral'
                }
              >
                {updateStatus?.state === 'downloaded'
                  ? '待重启安装'
                  : updateStatus?.state === 'available'
                    ? '有新版本'
                    : updateStatus?.state === 'up_to_date'
                      ? '已是最新'
                      : updateStatus?.state === 'dev_disabled'
                        ? '开发模式'
                        : '就绪'}
              </Badge>
            </div>
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {updateStatus?.message ?? '仅维护 Windows x64 安装版，更新源指向 GitHub Releases。'}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <a
              href={updateStatus?.releaseUrl || GITHUB_RELEASES_LATEST_URL}
              target="_blank"
              rel="noreferrer"
              data-testid="updater-manual-download-link"
              className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            >
              <ExternalLink size={11} />
              前往 GitHub Release 手动下载
            </a>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleCheckUpdate()}
              data-testid="check-update-btn"
              className="nf-btn-secondary px-2.5 py-1 text-[11px]"
            >
              检查更新
            </button>
            {updateStatus?.state === 'downloaded' && (
              <button
                type="button"
                onClick={() => void handleInstallUpdate()}
                className="nf-btn-primary px-2.5 py-1 text-[11px]"
              >
                立即重启安装
              </button>
            )}
          </div>
        </div>
        {updateStatus?.releaseNotes && (
          <div
            className="whitespace-pre-wrap rounded border px-2.5 py-2 text-[11px] leading-relaxed"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--bg-canvas)',
              color: 'var(--text-secondary)'
            }}
            data-testid="updater-release-notes"
          >
            {updateStatus.releaseNotes}
          </div>
        )}
        <div
          className="font-mono-data text-[10.5px]"
          style={{ color: 'var(--text-muted)' }}
          data-testid="updater-checksum-hint"
        >
          {updateStatus?.checksumHint ?? '完整性校验：下载后可对照 Release 附带的 latest.yml 核验 SHA256/SHA512'}
        </div>
      </div>
    </section>
  );
}
