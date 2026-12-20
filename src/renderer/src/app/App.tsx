import { useEffect } from 'react';
import {
  Activity,
  BookMarked,
  BookOpen,
  Compass,
  Download,
  Moon,
  PenTool,
  Sun,
  X
} from 'lucide-react';
import { useAppStore, type WorkbenchView } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { BookManagerModal } from '@renderer/components/BookManagerModal';
import { ExportModal } from '@renderer/components/ExportModal';
import { ArchitectView } from '@renderer/features/architect/ArchitectView';
import { StudioView } from '@renderer/features/studio/StudioView';
import { CodexView } from '@renderer/features/codex/CodexView';
import { FactoryView } from '@renderer/features/factory/FactoryView';

const NAV_ITEMS: ReadonlyArray<{
  id: WorkbenchView;
  label: string;
  tag: string;
  icon: typeof Compass;
}> = [
  { id: 'architect', label: '策划向导', tag: 'Architect', icon: Compass },
  { id: 'studio', label: '写作台', tag: 'Studio', icon: PenTool },
  { id: 'codex', label: '设定与角色', tag: 'Codex', icon: BookMarked },
  { id: 'factory', label: '工厂与设置', tag: 'Factory', icon: Activity }
];

export function App() {
  const {
    activeView,
    theme,
    health,
    appInfo,
    ipcError,
    toasts,
    setActiveView,
    toggleTheme,
    setShowBookModal,
    setShowExportModal,
    dismissToast,
    checkIpcHealth
  } = useAppStore();

  const {
    bookState,
    todayUsage,
    liveRun,
    liveStage,
    embeddingStatus,
    bootstrap,
    subscribePipelineEvents
  } = useWorkspaceStore();

  useEffect(() => {
    void checkIpcHealth();
    void bootstrap();
    const unsubscribe = subscribePipelineEvents();
    return () => {
      unsubscribe();
    };
  }, [checkIpcHealth, bootstrap, subscribePipelineEvents]);

  const runCapsuleColor =
    liveRun?.status === 'running'
      ? 'var(--status-info)'
      : liveRun?.status === 'paused_critic' || liveRun?.status === 'failed'
        ? 'var(--status-danger)'
        : liveRun?.status === 'paused_budget'
          ? 'var(--status-warn)'
          : liveRun?.status === 'completed'
            ? 'var(--status-ok)'
            : 'var(--text-muted)';

  const runCapsuleLabel =
    liveRun?.status === 'running'
      ? `批跑中 · #${liveRun.currentChapterIndex} (${liveStage ?? '—'})`
      : liveRun?.status === 'paused_critic'
        ? `质检暂停 · #${liveRun.currentChapterIndex}`
        : liveRun?.status === 'paused_budget'
          ? '预算熔断暂停'
          : liveRun?.status === 'paused_user'
            ? `已暂停 · #${liveRun.currentChapterIndex}`
            : liveRun?.status === 'failed'
              ? '运行异常'
              : liveRun?.status === 'completed'
                ? '本轮批跑完成'
                : '流水线待机';

  return (
    <div
      className="flex h-screen w-screen overflow-hidden"
      style={{ background: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Left Navigation Rail */}
      <aside
        className="flex w-48 shrink-0 flex-col justify-between border-r p-3 xl:w-60 xl:p-3.5"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      >
        <div className="space-y-4">
          {/* Masthead */}
          <div className="flex items-center justify-between px-1.5 pt-0.5">
            <div>
              <div className="flex items-center gap-2">
                <span
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-xs font-bold"
                  style={{ background: 'var(--accent)', color: 'var(--accent-ink)' }}
                >
                  墨
                </span>
                <h1 className="font-serif-prose text-[15px] font-bold tracking-tight">
                  AI小说工厂
                </h1>
              </div>
              <p className="font-mono-data mt-0.5 whitespace-nowrap pl-8 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {appInfo ? `v${appInfo.version}` : 'Novel Factory'} · SQLite
              </p>
            </div>
            <button
              type="button"
              onClick={toggleTheme}
              title={theme === 'dark' ? '切换宣纸护眼亮色主题' : '切换深夜墨韵暗色主题'}
              aria-label="切换明暗主题"
              data-testid="theme-toggle-btn"
              className="rounded-md border p-1.5 transition hover:opacity-85"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--bg-surface)',
                color: 'var(--accent-text)'
              }}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          </div>

          {/* Active Book Switcher */}
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            data-testid="open-book-manager-btn"
            className="flex w-full items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition"
            style={{
              borderColor: bookState ? 'var(--accent-border)' : 'var(--border-strong)',
              background: 'var(--bg-surface)'
            }}
          >
            <BookOpen size={15} className="shrink-0" style={{ color: 'var(--accent-text)' }} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold">
                {bookState ? bookState.book.title : '选择或新建书籍'}
              </div>
              <div className="truncate text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {bookState
                  ? `${bookState.volumes.length} 卷 · ${bookState.chapters.length} 章 · ${bookState.characters.length} 角色`
                  : '一书一库 · 物理隔离'}
              </div>
            </div>
          </button>

          {/* Primary Navigation */}
          <nav className="space-y-1" aria-label="主工作区导航">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveView(item.id)}
                  data-testid={`nav-${item.id}`}
                  className="flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition"
                  style={{
                    borderColor: active ? 'var(--accent-border)' : 'transparent',
                    background: active ? 'var(--accent-soft)' : 'transparent',
                    color: active ? 'var(--accent-text)' : 'var(--text-secondary)',
                    fontWeight: active ? 600 : 500
                  }}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon size={15} />
                    <span>{item.label}</span>
                  </span>
                  <span className="font-mono-data text-[10px] opacity-60">{item.tag}</span>
                </button>
              );
            })}
          </nav>

          {bookState && (
            <button
              type="button"
              onClick={() => setShowExportModal(true)}
              data-testid="sidebar-export-btn"
              className="nf-btn-secondary flex w-full items-center justify-center gap-1.5 py-1.5 text-xs"
            >
              <Download size={13} />
              导出书稿
            </button>
          )}
        </div>

        {/* Bottom Persistent Capsule: Pipeline Run Status + Today's Cost + IPC */}
        <div
          className="space-y-2.5 rounded-xl border p-3 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
          data-testid="bottom-status-capsule"
        >
          <button
            type="button"
            onClick={() => setActiveView('factory')}
            className="flex w-full items-center justify-between gap-2 text-left hover:opacity-85"
          >
            <span className="flex min-w-0 items-center gap-1.5 font-medium">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${liveRun?.status === 'running' ? 'animate-nf-pulse' : ''}`}
                style={{ background: runCapsuleColor }}
              />
              <span className="truncate">{runCapsuleLabel}</span>
            </span>
          </button>

          <div
            className="flex items-center justify-between border-t pt-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <span style={{ color: 'var(--text-muted)' }}>今日费用</span>
            <span className="font-mono-data font-semibold" style={{ color: 'var(--accent-text)' }}>
              ${todayUsage.totalCostUsd.toFixed(4)}
            </span>
          </div>

          <div className="flex items-center justify-between text-[10px]" style={{ color: 'var(--text-muted)' }}>
            <span>检索模式</span>
            <span
              className="font-mono-data"
              style={{
                color:
                  embeddingStatus?.effectiveMode === 'hybrid'
                    ? 'var(--status-ok)'
                    : 'var(--text-secondary)'
              }}
            >
              {embeddingStatus?.effectiveMode === 'hybrid' ? 'Mode A 混合' : 'Mode B FTS5'}
            </span>
          </div>

          <div className="flex items-center justify-between text-[10px]" style={{ color: 'var(--text-muted)' }}>
            <span>IPC 主进程</span>
            <span
              style={{
                color: health?.ok
                  ? 'var(--status-ok)'
                  : ipcError
                    ? 'var(--status-danger)'
                    : 'var(--text-muted)'
              }}
            >
              {health?.ok ? '已连接' : ipcError ? '异常' : '连接中'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main
        className={`min-w-0 flex-1 ${
          activeView === 'studio' ? 'overflow-hidden' : 'overflow-y-auto'
        }`}
      >
        {activeView === 'architect' && <ArchitectView />}
        {activeView === 'studio' && <StudioView />}
        {activeView === 'codex' && <CodexView />}
        {activeView === 'factory' && <FactoryView />}
      </main>

      {/* Global Modals */}
      <BookManagerModal />
      <ExportModal />

      {/* Toast Stack */}
      {toasts.length > 0 && (
        <div
          className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-72 flex-col gap-1.5"
          aria-live="polite"
        >
          {toasts.map((toast) => {
            const border =
              toast.tone === 'ok'
                ? 'var(--status-ok)'
                : toast.tone === 'warn'
                  ? 'var(--status-warn)'
                  : toast.tone === 'danger'
                    ? 'var(--status-danger)'
                    : 'var(--accent-border)';
            return (
              <div
                key={toast.id}
                className="pointer-events-auto animate-nf-in flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-[11px]"
                style={{
                  background: 'var(--bg-surface-elevated)',
                  borderColor: border,
                  boxShadow: 'var(--shadow-float)'
                }}
              >
                <span className="leading-relaxed">{toast.message}</span>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  className="shrink-0 opacity-60 hover:opacity-100"
                  aria-label="关闭通知"
                >
                  <X size={13} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
