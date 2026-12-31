import { useEffect } from 'react';
import {
  Activity,
  BookMarked,
  BookOpen,
  ChevronsUpDown,
  Compass,
  Download,
  FolderOpen,
  Moon,
  PanelLeft,
  PanelRight,
  PenTool,
  Search,
  Sun,
  X
} from 'lucide-react';
import { useAppStore, type WorkbenchView } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { BookManagerModal } from '@renderer/components/BookManagerModal';
import { CommandPaletteModal } from '@renderer/components/CommandPaletteModal';
import { ImportBookModal } from '@renderer/components/ImportBookModal';
import { ExportModal } from '@renderer/components/ExportModal';
import { ArchitectView } from '@renderer/features/architect/ArchitectView';
import { StudioView } from '@renderer/features/studio/StudioView';
import { CodexView } from '@renderer/features/codex/CodexView';
import { FactoryView } from '@renderer/features/factory/FactoryView';
import { getApi } from '@renderer/lib/ipc';

const NAV_ITEMS: ReadonlyArray<{
  id: WorkbenchView;
  label: string;
  icon: typeof Compass;
}> = [
  { id: 'architect', label: '策划向导', icon: Compass },
  { id: 'studio', label: '写作台', icon: PenTool },
  { id: 'codex', label: '设定与角色', icon: BookMarked },
  { id: 'factory', label: '工厂与设置', icon: Activity }
];

const VIEW_LABELS: Record<WorkbenchView, string> = {
  architect: '策划向导',
  studio: '写作台',
  codex: '设定与角色',
  factory: '工厂与设置'
};

export function App() {
  const activeView = useAppStore((s) => s.activeView);
  const theme = useAppStore((s) => s.theme);
  const health = useAppStore((s) => s.health);
  const appInfo = useAppStore((s) => s.appInfo);
  const ipcError = useAppStore((s) => s.ipcError);
  const toasts = useAppStore((s) => s.toasts);
  const studioShowTree = useAppStore((s) => s.studioShowTree);
  const studioShowInspector = useAppStore((s) => s.studioShowInspector);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const toggleStudioTree = useAppStore((s) => s.toggleStudioTree);
  const toggleStudioInspector = useAppStore((s) => s.toggleStudioInspector);
  const setShowBookModal = useAppStore((s) => s.setShowBookModal);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);
  const openCommandPalette = useAppStore((s) => s.openCommandPalette);
  const dismissToast = useAppStore((s) => s.dismissToast);
  const pushToast = useAppStore((s) => s.pushToast);
  const checkIpcHealth = useAppStore((s) => s.checkIpcHealth);

  // Fine-grained selectors so streaming writer_text deltas never re-render the shell
  const bookTitle = useWorkspaceStore((s) => s.bookState?.book.title ?? null);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const activeBookDbPath = useWorkspaceStore((s) =>
    s.activeBookId ? s.books.find((b) => b.id === s.activeBookId)?.dbPath ?? null : null
  );
  const volumeCount = useWorkspaceStore((s) => s.bookState?.volumes.length ?? 0);
  const chapterCount = useWorkspaceStore((s) => s.bookState?.chapters.length ?? 0);
  const todayCostUsd = useWorkspaceStore((s) => s.todayUsage.totalCostUsd);
  const liveRunStatus = useWorkspaceStore((s) => s.liveRun?.status ?? null);
  const liveRunChapterIndex = useWorkspaceStore(
    (s) => s.liveRun?.currentChapterIndex ?? null
  );
  const liveStage = useWorkspaceStore((s) => s.liveStage);
  const effectiveRetrievalMode = useWorkspaceStore(
    (s) => s.embeddingStatus?.effectiveMode ?? 'fts_fallback'
  );
  const pendingCodexCount = useWorkspaceStore((s) => {
    const drafts = s.bookState?.characters.filter((c) => c.isDraft).length ?? 0;
    const pendingLore =
      s.bookState?.loreCandidates.filter((c) => c.status === 'pending').length ?? 0;
    return drafts + pendingLore;
  });
  const pendingReplanCount = useWorkspaceStore(
    (s) =>
      s.bookState?.replanProposals.filter((p) => p.status === 'pending').length ?? 0
  );
  const bootstrap = useWorkspaceStore((s) => s.bootstrap);
  const subscribePipelineEvents = useWorkspaceStore((s) => s.subscribePipelineEvents);

  useEffect(() => getApi().onLocalMirrorStatus((event) => {
    if (event.phase !== 'conflict' && event.phase !== 'error') return;
    const name = useWorkspaceStore.getState().books.find((book) => book.id === event.bookId)?.title;
    const reason = event.phase === 'conflict' ? '检测到外部改动，已保留冲突文件' : '本地镜像同步失败';
    pushToast('warn', `${name ? `《${name}》` : ''}${reason}。请在「工厂与设置 → 本地存储」查看。`);
  }), [pushToast]);

  useEffect(() => {
    void checkIpcHealth();
    void bootstrap();
    const unsubscribe = subscribePipelineEvents();
    return () => {
      unsubscribe();
    };
  }, [checkIpcHealth, bootstrap, subscribePipelineEvents]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === 'k' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        const st = useAppStore.getState();
        if (st.showCommandPalette && st.commandPaletteMode === 'jump') {
          st.setShowCommandPalette(false);
        } else {
          st.openCommandPalette('jump');
        }
      } else if (key === 'h' && e.shiftKey && !e.altKey) {
        if (!useWorkspaceStore.getState().activeBookId) return;
        e.preventDefault();
        useAppStore.getState().openCommandPalette('replace');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleRevealActiveBook = async () => {
    if (!activeBookDbPath) {
      return;
    }
    try {
      await getApi().revealPath({ path: activeBookDbPath });
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const runCapsuleColor =
    liveRunStatus === 'running'
      ? 'var(--status-info)'
      : liveRunStatus === 'paused_critic' || liveRunStatus === 'failed'
        ? 'var(--status-danger)'
        : liveRunStatus === 'paused_budget'
          ? 'var(--status-warn)'
          : liveRunStatus === 'completed'
            ? 'var(--status-ok)'
            : 'var(--text-muted)';

  const runCapsuleLabel =
    liveRunStatus === 'running'
      ? `批跑中 · #${liveRunChapterIndex ?? '—'} (${liveStage ?? '—'})`
      : liveRunStatus === 'paused_critic'
        ? `质检暂停 · #${liveRunChapterIndex ?? '—'}`
        : liveRunStatus === 'paused_budget'
          ? '预算熔断暂停'
          : liveRunStatus === 'paused_user'
            ? `已暂停 · #${liveRunChapterIndex ?? '—'}`
            : liveRunStatus === 'failed'
              ? '运行异常'
              : liveRunStatus === 'completed'
                ? '本轮批跑完成'
                : '流水线待机';

  const isWinOverlay =
    typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');

  return (
    <div
      className="flex h-screen w-screen flex-col overflow-hidden"
      style={{ background: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Unified Frameless Desktop Title Bar (Codex Desktop / Obsidian style) */}
      <header
        className={`app-drag flex h-9 shrink-0 items-center justify-between border-b px-3 ${
          isWinOverlay ? 'pr-[142px]' : ''
        }`}
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--bg-titlebar)'
        }}
      >
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span
            className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[4px] text-[10px] font-bold tracking-tight"
            style={{ background: 'var(--accent)', color: 'var(--accent-ink)' }}
          >
            墨
          </span>
          <span className="font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-primary)' }}>
            AI小说工厂
          </span>
          {bookTitle && (
            <>
              <span style={{ color: 'var(--text-muted)' }}>/</span>
              <span className="max-w-[180px] truncate" style={{ color: 'var(--text-secondary)' }}>
                {bookTitle}
              </span>
            </>
          )}
          <span style={{ color: 'var(--text-muted)' }}>/</span>
          <span style={{ color: 'var(--text-muted)' }}>{VIEW_LABELS[activeView]}</span>
        </div>

        <div className="app-no-drag flex items-center gap-1">
          {activeView === 'studio' && activeBookId && (
            <>
              <button
                type="button"
                onClick={toggleStudioTree}
                title={studioShowTree ? '收起章节目录' : '展开章节目录'}
                aria-label="切换章节目录"
                className="nf-btn-ghost inline-flex h-6 w-6 items-center justify-center"
                style={{ color: studioShowTree ? 'var(--text-primary)' : 'var(--text-muted)' }}
              >
                <PanelLeft size={14} strokeWidth={1.6} />
              </button>
              <button
                type="button"
                onClick={toggleStudioInspector}
                title={studioShowInspector ? '收起透视与质检抽屉' : '展开透视与质检抽屉'}
                aria-label="切换透视抽屉"
                className="nf-btn-ghost inline-flex h-6 w-6 items-center justify-center"
                style={{
                  color: studioShowInspector ? 'var(--text-primary)' : 'var(--text-muted)'
                }}
              >
                <PanelRight size={14} strokeWidth={1.6} />
              </button>
              <span
                className="mx-1 h-3.5 w-px"
                style={{ background: 'var(--border-subtle)' }}
              />
            </>
          )}
          <button
            type="button"
            onClick={() => openCommandPalette('jump')}
            title="打开命令面板与跨章查找替换 (Ctrl+K)"
            aria-label="打开命令面板"
            data-testid="open-command-palette-btn"
            className="nf-btn-ghost inline-flex h-6 items-center gap-1.5 px-2 text-[11px]"
          >
            <Search size={12.5} strokeWidth={1.6} />
            <span className="hidden sm:inline">命令</span>
            <kbd
              className="font-mono-data hidden rounded px-1 text-[9.5px] leading-tight sm:inline"
              style={{
                background: 'var(--bg-surface-active)',
                color: 'var(--text-muted)'
              }}
            >
              Ctrl+K
            </kbd>
          </button>
          <span
            className="mx-0.5 h-3.5 w-px"
            style={{ background: 'var(--border-subtle)' }}
          />
          <button
            type="button"
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换浅色纸感主题' : '切换深色石墨主题'}
            aria-label="切换明暗主题"
            data-testid="theme-toggle-btn"
            className="nf-btn-ghost inline-flex h-6 w-6 items-center justify-center"
          >
            {theme === 'dark' ? (
              <Sun size={14} strokeWidth={1.6} />
            ) : (
              <Moon size={14} strokeWidth={1.6} />
            )}
          </button>
        </div>
      </header>

      {/* Main Workspace Frame */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Slim Left Navigation Rail */}
        <aside
          className="flex w-[184px] shrink-0 flex-col justify-between border-r px-2.5 py-3 xl:w-[208px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="space-y-4">
            {/* Active Book Switcher */}
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setShowBookModal(true)}
                data-testid="open-book-manager-btn"
                title={activeBookDbPath ? `项目位置：${activeBookDbPath}` : '选择或新建书籍'}
                className="group flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors duration-150 hover:bg-[var(--bg-surface-hover)]"
                style={{
                  background: activeBookId ? 'var(--bg-surface-hover)' : 'transparent'
                }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <BookOpen
                    size={14}
                    strokeWidth={1.6}
                    className="shrink-0"
                    style={{ color: activeBookId ? 'var(--mark-warm)' : 'var(--text-muted)' }}
                  />
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-medium leading-snug">
                      {bookTitle ?? '选择或新建书籍'}
                    </div>
                    <div className="truncate text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                      {activeBookId
                        ? `${volumeCount} 卷 · ${chapterCount} 章`
                        : '点击管理书库'}
                    </div>
                  </div>
                </div>
                <ChevronsUpDown
                  size={12}
                  className="shrink-0 opacity-50 transition group-hover:opacity-90"
                />
              </button>

              {activeBookDbPath && (
                <button
                  type="button"
                  onClick={() => void handleRevealActiveBook()}
                  title={`在资源管理器中打开：${activeBookDbPath}`}
                  data-testid="sidebar-reveal-book-btn"
                  className="nf-btn-ghost flex w-full items-center gap-1.5 px-2.5 py-1 text-[10.5px]"
                >
                  <FolderOpen size={11} strokeWidth={1.6} />
                  <span className="truncate">打开项目文件夹</span>
                </button>
              )}
            </div>

            {/* Primary Navigation — clean monochrome active pill */}
            <nav className="space-y-0.5" aria-label="主工作区导航">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeView === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveView(item.id)}
                    data-testid={`nav-${item.id}`}
                    className="relative flex w-full items-center gap-2.5 rounded-md px-2.5 py-[7px] text-left text-[12.5px] transition-colors duration-150"
                    style={{
                      background: active ? 'var(--bg-surface-active)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      fontWeight: active ? 500 : 400
                    }}
                  >
                    {active && (
                      <span
                        className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full"
                        style={{ background: 'var(--mark-warm)' }}
                      />
                    )}
                    <Icon
                      size={14.5}
                      strokeWidth={active ? 1.9 : 1.6}
                      style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                    />
                    <span className="flex-1 truncate">{item.label}</span>
                    {item.id === 'codex' && pendingCodexCount > 0 && (
                      <span
                        data-testid="nav-badge-codex"
                        className="font-mono-data rounded px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                        style={{
                          background: 'var(--status-warn-soft)',
                          color: 'var(--status-warn)'
                        }}
                      >
                        {pendingCodexCount}
                      </span>
                    )}
                    {item.id === 'architect' && pendingReplanCount > 0 && (
                      <span
                        data-testid="nav-badge-architect"
                        className="font-mono-data rounded px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                        style={{
                          background: 'var(--status-info-soft)',
                          color: 'var(--status-info)'
                        }}
                      >
                        {pendingReplanCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            {activeBookId && (
              <div className="border-t pt-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
                <button
                  type="button"
                  onClick={() => setShowExportModal(true)}
                  data-testid="sidebar-export-btn"
                  className="nf-btn-ghost flex w-full items-center gap-2.5 px-2.5 py-[6px] text-[12px]"
                >
                  <Download size={13.5} strokeWidth={1.6} />
                  <span>导出书稿</span>
                </button>
              </div>
            )}
          </div>

          {/* Whisper-quiet bottom status strip */}
          <div
            className="space-y-2 border-t px-2 pt-3 text-[11px]"
            style={{ borderColor: 'var(--border-subtle)' }}
            data-testid="bottom-status-capsule"
          >
            <button
              type="button"
              onClick={() => setActiveView('factory')}
              className="flex w-full items-center gap-1.5 text-left transition hover:opacity-80"
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  liveRunStatus === 'running' ? 'animate-nf-pulse' : ''
                }`}
                style={{ background: runCapsuleColor }}
              />
              <span className="truncate text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {runCapsuleLabel}
              </span>
            </button>

            <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-[10.5px]">
              <span style={{ color: 'var(--text-muted)' }}>今日</span>
              <span className="font-mono-data text-right" style={{ color: 'var(--text-secondary)' }}>
                ${todayCostUsd.toFixed(4)}
              </span>

              <span style={{ color: 'var(--text-muted)' }}>检索</span>
              <span
                className="font-mono-data text-right"
                style={{
                  color:
                    effectiveRetrievalMode === 'hybrid'
                      ? 'var(--status-ok)'
                      : 'var(--text-secondary)'
                }}
              >
                {effectiveRetrievalMode === 'hybrid' ? 'Hybrid' : 'FTS5'}
              </span>

              <span style={{ color: 'var(--text-muted)' }}>主进程</span>
              <span
                className="text-right"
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

            <div
              className="font-mono-data flex items-center justify-between border-t pt-2 text-[10px]"
              style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
            >
              <span>{appInfo ? `v${appInfo.version}` : 'v—'}</span>
              <span>SQLite</span>
            </div>
          </div>
        </aside>

        {/* Main View Canvas */}
        <main
          className={`min-w-0 flex-1 ${
            activeView === 'studio' ? 'overflow-hidden' : 'pane-scroll overflow-y-auto'
          }`}
        >
          <div
            key={activeView}
            className={`animate-nf-view ${activeView === 'studio' ? 'h-full' : 'min-h-full'}`}
          >
            {activeView === 'architect' && <ArchitectView />}
            {activeView === 'studio' && <StudioView />}
            {activeView === 'codex' && <CodexView />}
            {activeView === 'factory' && <FactoryView />}
          </div>
        </main>
      </div>

      {/* Global Modals */}
      <BookManagerModal />
      <ImportBookModal />
      <ExportModal />
      <CommandPaletteModal />

      {/* Compact Non-Blocking Toast Stack (bottom-right above footer strip, never blocks headers/tabs) */}
      {toasts.length > 0 && (
        <div
          className="pointer-events-none fixed bottom-9 right-4 z-50 flex max-w-sm flex-col items-end gap-1.5"
          aria-live="polite"
        >
          {toasts.map((toast) => {
            const dotColor =
              toast.tone === 'ok'
                ? 'var(--status-ok)'
                : toast.tone === 'warn'
                  ? 'var(--status-warn)'
                  : toast.tone === 'danger'
                    ? 'var(--status-danger)'
                    : 'var(--status-info)';
            return (
              <div
                key={toast.id}
                className="pointer-events-auto animate-nf-toast flex items-center gap-2 rounded-lg px-3 py-1.5 text-[11.5px] leading-snug"
                style={{
                  background: 'var(--bg-surface-elevated)',
                  boxShadow: 'var(--shadow-popover)',
                  color: 'var(--text-primary)'
                }}
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{ background: dotColor }}
                />
                <span>{toast.message}</span>
                <button
                  type="button"
                  onClick={() => dismissToast(toast.id)}
                  className="shrink-0 opacity-50 transition hover:opacity-100"
                  aria-label="关闭通知"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
