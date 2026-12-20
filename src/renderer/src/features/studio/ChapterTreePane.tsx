import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  History,
  RotateCcw,
  Trash2
} from 'lucide-react';
import type { SceneBeat } from '@shared/contracts/pipeline';
import type { ChapterRecord, RollbackReport } from '@shared/types/domain';
import { ApprovalBadge, ChapterStatusBadge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

function parseBeats(beatsJson: string): SceneBeat[] {
  try {
    const parsed = JSON.parse(beatsJson);
    return Array.isArray(parsed) ? (parsed as SceneBeat[]) : [];
  } catch {
    return [];
  }
}

export function ChapterTreePane() {
  const { pushToast } = useAppStore();
  const {
    bookState,
    selectedChapterId,
    liveRun,
    selectChapter,
    refreshActiveBook,
    refreshChapterDetail
  } = useWorkspaceStore();

  const [collapsedVolumes, setCollapsedVolumes] = useState<Record<string, boolean>>({});
  const [expandedBeats, setExpandedBeats] = useState<Record<string, boolean>>({});
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    chapter: ChapterRecord;
  } | null>(null);
  const [rollbackTarget, setRollbackTarget] = useState<ChapterRecord | null>(null);
  const [resetChapters, setResetChapters] = useState(true);
  const [deleteFutureVersions, setDeleteFutureVersions] = useState(false);
  const [isRollingBack, setIsRollingBack] = useState(false);

  if (!bookState) {
    return null;
  }

  const handleConfirmRollback = async () => {
    if (!rollbackTarget) return;
    setIsRollingBack(true);
    try {
      const report: RollbackReport = await getApi().rollbackToChapter({
        bookId: bookState.book.id,
        targetChapterIndex: rollbackTarget.chapterIndex,
        resetChapters,
        deleteFutureVersions
      });
      await refreshActiveBook();
      if (selectedChapterId) {
        await refreshChapterDetail(selectedChapterId);
      }
      pushToast(
        'ok',
        `已回滚至第${report.targetChapterIndex}章前状态：清理快照 ${report.deletedSnapshots}、时间线 ${report.deletedTimelineEvents}、记忆切片 ${report.deletedMemoryChunks}`
      );
      setRollbackTarget(null);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsRollingBack(false);
    }
  };

  const isPipelineRunning = liveRun?.status === 'running';

  return (
    <div
      className="relative flex h-full w-48 shrink-0 flex-col border-r xl:w-64"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      onClick={() => contextMenu && setContextMenu(null)}
    >
      <div
        className="flex items-center justify-between border-b px-3.5 py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2 text-xs font-semibold">
          <GitBranch size={14} style={{ color: 'var(--accent)' }} />
          <span>卷章与节拍树</span>
        </div>
        <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {bookState.chapters.length} 章
        </span>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-2">
        {bookState.volumes.length === 0 ? (
          <p className="p-3 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            暂无卷纲，请先前往「策划向导」创建卷和章。
          </p>
        ) : (
          bookState.volumes.map((vol) => {
            const isCollapsed = collapsedVolumes[vol.id] === true;
            const chapters = bookState.chapters
              .filter((c) => c.volumeId === vol.id)
              .sort((a, b) => a.chapterIndex - b.chapterIndex);
            return (
              <div key={vol.id} className="space-y-1">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedVolumes((prev) => ({ ...prev, [vol.id]: !isCollapsed }))
                  }
                  className="flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-semibold hover:opacity-90"
                  style={{ color: 'var(--text-primary)', background: 'var(--bg-surface)' }}
                >
                  <span className="flex min-w-0 items-center gap-1">
                    {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    <span className="truncate">
                      第{vol.volumeIndex}卷 {vol.title}
                    </span>
                  </span>
                  <ApprovalBadge status={vol.outlineStatus} />
                </button>

                {!isCollapsed && (
                  <div className="ml-1.5 space-y-1 border-l pl-2" style={{ borderColor: 'var(--border-subtle)' }}>
                    {chapters.map((ch) => {
                      const active = ch.id === selectedChapterId;
                      const beats = parseBeats(ch.beatsJson);
                      const showBeats = expandedBeats[ch.id] === true;
                      return (
                        <div key={ch.id} className="space-y-1">
                          <div
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setContextMenu({ x: e.clientX, y: e.clientY, chapter: ch });
                            }}
                            onClick={() => void selectChapter(ch.id)}
                            data-testid={`studio-chapter-item-${ch.chapterIndex}`}
                            className="group cursor-pointer rounded-md border px-2 py-1.5 transition"
                            style={{
                              borderColor: active ? 'var(--accent-border)' : 'transparent',
                              background: active ? 'var(--accent-soft)' : 'transparent'
                            }}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="min-w-0 truncate text-xs font-medium">
                                <span
                                  className="font-mono-data mr-1 text-[10px]"
                                  style={{ color: 'var(--accent-text)' }}
                                >
                                  #{ch.chapterIndex}
                                </span>
                                {ch.title}
                              </span>
                              <button
                                type="button"
                                disabled={isPipelineRunning}
                                title={isPipelineRunning ? '流水线运行中，禁止回滚' : '回滚状态至此章之前'}
                                aria-label="回滚状态至此章之前"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setRollbackTarget(ch);
                                }}
                                className="opacity-0 transition group-hover:opacity-100 hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"
                                style={{ color: 'var(--status-danger)' }}
                              >
                                <RotateCcw size={12} />
                              </button>
                            </div>
                            <div className="mt-1 flex items-center justify-between gap-1">
                              <ChapterStatusBadge status={ch.status} />
                              <div className="flex items-center gap-1.5">
                                {beats.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setExpandedBeats((prev) => ({
                                        ...prev,
                                        [ch.id]: !showBeats
                                      }));
                                    }}
                                    className="font-mono-data text-[10px] underline"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    {beats.length}拍
                                  </button>
                                )}
                                <span
                                  className="font-mono-data text-[10px]"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {ch.wordCount}字
                                </span>
                              </div>
                            </div>
                          </div>

                          {showBeats && beats.length > 0 && (
                            <div className="ml-2 space-y-1 pb-1">
                              {beats.map((b) => (
                                <div
                                  key={b.beat_index}
                                  className="rounded border px-2 py-1 text-[10px]"
                                  style={{
                                    borderColor: 'var(--border-subtle)',
                                    background: 'var(--bg-input)',
                                    color: 'var(--text-secondary)'
                                  }}
                                >
                                  <div className="font-medium">
                                    拍{b.beat_index} · {b.scene_location} ({b.target_words}字)
                                  </div>
                                  <div className="truncate opacity-80">{b.goal_and_conflict}</div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <div
        className="border-t px-3 py-2 text-[10px]"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        右键任意章节可「分支回滚状态至此章」。
      </div>

      {/* Right-click context menu */}
      {contextMenu && (
        <div
          className="fixed z-50 w-52 overflow-hidden rounded-lg border py-1 text-xs"
          style={{
            left: Math.min(contextMenu.x, window.innerWidth - 220),
            top: Math.min(contextMenu.y, window.innerHeight - 120),
            background: 'var(--bg-surface-elevated)',
            borderColor: 'var(--border-strong)',
            boxShadow: 'var(--shadow-float)'
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="border-b px-3 py-1.5 text-[11px] font-medium"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            第{contextMenu.chapter.chapterIndex}章《{contextMenu.chapter.title}》
          </div>
          <button
            type="button"
            disabled={isPipelineRunning}
            data-testid="context-menu-rollback-btn"
            className="flex w-full items-center gap-2 px-3 py-2 text-left hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-45"
            style={{ color: 'var(--status-danger)' }}
            onClick={() => {
              setRollbackTarget(contextMenu.chapter);
              setContextMenu(null);
            }}
          >
            <History size={13} />
            {isPipelineRunning ? '流水线运行中（禁止回滚）' : '回滚状态至此章之前'}
          </button>
        </div>
      )}

      {/* Rollback Confirmation Dialog */}
      {rollbackTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0, 0, 0, 0.56)', backdropFilter: 'blur(3px)' }}
          role="dialog"
          aria-modal="true"
          aria-label="确认无损回滚状态"
        >
          <div
            className="nf-panel animate-nf-in w-full max-w-md space-y-4 p-5"
            style={{ boxShadow: 'var(--shadow-float)' }}
          >
            <div className="flex items-center gap-2" style={{ color: 'var(--status-danger)' }}>
              <Trash2 size={18} />
              <h3 className="text-base font-semibold">
                回滚至第 {rollbackTarget.chapterIndex} 章之前？
              </h3>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              将在单个 SQLite 事务内原子清理 ≥ 第 {rollbackTarget.chapterIndex} 章的所有角色动态快照、时间线事件、伏笔变动、记忆检索切片与中观摘要，确保重开写作不受未来剧情污染。
            </p>
            <div className="space-y-2 text-xs">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={resetChapters}
                  onChange={(e) => setResetChapters(e.target.checked)}
                />
                重置 ≥ 第 {rollbackTarget.chapterIndex} 章的状态为待写（planned）
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={deleteFutureVersions}
                  onChange={(e) => setDeleteFutureVersions(e.target.checked)}
                />
                同时删除未来章节的历史正文版本（慎选）
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                className="nf-btn-secondary px-3.5 py-1.5 text-xs"
                onClick={() => setRollbackTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={isRollingBack || isPipelineRunning}
                onClick={() => void handleConfirmRollback()}
                data-testid="confirm-rollback-btn"
                className="nf-btn-danger px-3.5 py-1.5 text-xs font-semibold"
              >
                {isRollingBack ? '事务回滚中...' : '确认执行原子回滚'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
