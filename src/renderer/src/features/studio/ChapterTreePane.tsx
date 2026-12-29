import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronDown,
  ChevronRight,
  Compass,
  History,
  RotateCcw,
  Trash2
} from 'lucide-react';
import type { SceneBeat } from '@shared/contracts/pipeline';
import type { ChapterRecord, RollbackReport } from '@shared/types/domain';
import {
  computeVolumeLifecycleGuidance,
  parseVolumeEstimatedChapters
} from '@shared/utils/volumeSizing';
import { ApprovalBadge, ChapterStatusBadge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { EMPTY_CHAPTERS, EMPTY_VOLUMES } from '@renderer/lib/emptyBookArrays';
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
  const pushToast = useAppStore((s) => s.pushToast);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);

  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const volumes = useWorkspaceStore((s) => s.bookState?.volumes ?? EMPTY_VOLUMES);
  const allChapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const selectedChapterId = useWorkspaceStore((s) => s.selectedChapterId);
  const isPipelineRunning = useWorkspaceStore((s) => s.liveRun?.status === 'running');
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);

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

  const chaptersByVolume = useMemo(() => {
    const map = new Map<string, ChapterRecord[]>();
    for (const ch of allChapters) {
      const list = map.get(ch.volumeId);
      if (list) list.push(ch);
      else map.set(ch.volumeId, [ch]);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.chapterIndex - b.chapterIndex);
    }
    return map;
  }, [allChapters]);

  const activeLowBufferGuidance = useMemo(() => {
    const activeCh = allChapters.find((c) => c.id === selectedChapterId);
    const activeVol =
      (activeCh ? volumes.find((v) => v.id === activeCh.volumeId) : null) ??
      volumes[volumes.length - 1] ??
      null;
    if (!activeVol) return null;
    const volChapters = chaptersByVolume.get(activeVol.id) ?? [];
    const est = parseVolumeEstimatedChapters(activeVol.outlineJson);
    const g = computeVolumeLifecycleGuidance({
      volume: activeVol,
      volumeChapters: volChapters,
      allVolumes: volumes,
      estimatedVolumeChapters: est
    });
    return g?.kind === 'mid_volume_low_buffer' ? g : null;
  }, [allChapters, selectedChapterId, volumes, chaptersByVolume]);

  if (!bookId) {
    return null;
  }

  const handleConfirmRollback = async () => {
    if (!rollbackTarget) return;
    setIsRollingBack(true);
    try {
      const report: RollbackReport = await getApi().rollbackToChapter({
        bookId,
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

  return (
    <div
      className="animate-nf-in relative flex h-full w-[184px] shrink-0 flex-col border-r xl:w-[228px]"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      onClick={() => contextMenu && setContextMenu(null)}
    >
      <div
        className="flex h-11 shrink-0 items-center justify-between border-b px-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
          卷章目录
        </span>
        <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
          {allChapters.length}
        </span>
      </div>

      <div className="pane-scroll flex-1 space-y-2.5 overflow-y-auto px-1.5 py-2">
        {volumes.length === 0 ? (
          <p className="px-3 py-6 text-center text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            暂无卷纲，请前往「策划向导」创建
          </p>
        ) : (
          volumes.map((vol) => {
            const isCollapsed = collapsedVolumes[vol.id] === true;
            const chapters = chaptersByVolume.get(vol.id) ?? [];
            return (
              <div key={vol.id} className="space-y-0.5">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedVolumes((prev) => ({ ...prev, [vol.id]: !isCollapsed }))
                  }
                  className="flex w-full items-center justify-between gap-1 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-surface-hover)]"
                >
                  <span className="flex min-w-0 items-center gap-1 text-[11.5px] font-semibold">
                    {isCollapsed ? (
                      <ChevronRight size={12} style={{ color: 'var(--text-muted)' }} />
                    ) : (
                      <ChevronDown size={12} style={{ color: 'var(--text-muted)' }} />
                    )}
                    <span className="truncate">
                      第{vol.volumeIndex}卷 {vol.title}
                    </span>
                  </span>
                  <span className="shrink-0">
                    <ApprovalBadge status={vol.outlineStatus} compact />
                  </span>
                </button>

                {!isCollapsed && (
                  <div className="space-y-[2px] pl-2">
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
                            className="group relative cursor-pointer rounded-md px-2 py-1.5 transition-colors duration-150 hover:bg-[var(--bg-surface-hover)]"
                            style={{
                              background: active ? 'var(--bg-surface-active)' : undefined
                            }}
                          >
                            {active && (
                              <span
                                className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-full"
                                style={{ background: 'var(--mark-warm)' }}
                              />
                            )}
                            <div className="flex items-center justify-between gap-1">
                              <span className="min-w-0 truncate text-[12px] leading-snug">
                                <span
                                  className="font-mono-data mr-1 text-[10.5px]"
                                  style={{ color: active ? 'var(--mark-warm)' : 'var(--text-muted)' }}
                                >
                                  #{ch.chapterIndex}
                                </span>
                                <span
                                  style={{
                                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                                    fontWeight: active ? 500 : 400
                                  }}
                                >
                                  {ch.title}
                                </span>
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
                                className="shrink-0 opacity-0 transition group-hover:opacity-80 hover:!opacity-100 disabled:cursor-not-allowed disabled:opacity-20"
                                style={{ color: 'var(--status-danger)' }}
                              >
                                <RotateCcw size={11} />
                              </button>
                            </div>
                            <div className="mt-0.5 flex items-center justify-between gap-1 pl-0.5">
                              <ChapterStatusBadge status={ch.status} compact />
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
                                    className="font-mono-data text-[10px] transition hover:underline"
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
                            <div
                              className="ml-3 space-y-1 border-l pl-2 pb-1"
                              style={{ borderColor: 'var(--border-subtle)' }}
                            >
                              {beats.map((b) => (
                                <div
                                  key={b.beat_index}
                                  className="py-0.5 text-[10.5px] leading-snug"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  <div style={{ color: 'var(--text-secondary)' }}>
                                    拍{b.beat_index} · {b.scene_location}
                                  </div>
                                  <div className="truncate">{b.goal_and_conflict}</div>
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

      {activeLowBufferGuidance && (
        <div
          className="border-t px-2.5 py-2"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
          data-testid="studio-low-buffer-banner"
        >
          <button
            type="button"
            onClick={() => {
              selectVolume(activeLowBufferGuidance.volumeId);
              setActiveView('architect');
            }}
            className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[10.5px] transition-colors hover:bg-[var(--bg-surface-hover)]"
            style={{ color: 'var(--mark-warm)' }}
          >
            <Compass size={11.5} className="shrink-0" />
            <span className="truncate">
              第{activeLowBufferGuidance.volumeIndex}卷余 {activeLowBufferGuidance.unwrittenPlannedCount} 章 · 续拆细纲
            </span>
          </button>
        </div>
      )}
      <div
        className="border-t px-3 py-1.5 text-[10px]"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
      >
        右键章节可分支回滚
      </div>

      {/* Right-click context menu */}
      {contextMenu &&
        createPortal(
          <div
            className="animate-nf-pop fixed z-50 w-52 overflow-hidden rounded-lg py-1 text-xs"
            style={{
              left: Math.min(contextMenu.x, window.innerWidth - 220),
              top: Math.min(contextMenu.y, window.innerHeight - 120),
              background: 'var(--bg-surface-elevated)',
              boxShadow: 'var(--shadow-popover)'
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
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[var(--bg-surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              style={{ color: 'var(--status-danger)' }}
              onClick={() => {
                setRollbackTarget(contextMenu.chapter);
                setContextMenu(null);
              }}
            >
              <History size={13} />
              {isPipelineRunning ? '流水线运行中（禁止回滚）' : '回滚状态至此章之前'}
            </button>
          </div>,
          document.body
        )}

      {/* Rollback Confirmation Dialog */}
      {rollbackTarget &&
        createPortal(
          <div
            className="animate-nf-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ background: 'var(--backdrop-scrim)', backdropFilter: 'blur(4px)' }}
            role="dialog"
            aria-modal="true"
            aria-label="确认无损回滚状态"
          >
            <div
              className="nf-panel animate-nf-modal w-full max-w-md space-y-4 p-5"
              style={{
                background: 'var(--bg-surface-elevated)',
                boxShadow: 'var(--shadow-float)'
              }}
            >
              <div className="flex items-center gap-2" style={{ color: 'var(--status-danger)' }}>
                <Trash2 size={16} />
                <h3 className="text-[14.5px] font-semibold">
                  回滚至第 {rollbackTarget.chapterIndex} 章之前？
                </h3>
              </div>
              <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                将在单个 SQLite 事务内原子清理 ≥ 第 {rollbackTarget.chapterIndex} 章的所有角色动态快照、时间线事件、伏笔变动、记忆检索切片与中观摘要，确保重开写作不受未来剧情污染。
              </p>
              <div className="space-y-2 text-[12px]">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={resetChapters}
                    onChange={(e) => setResetChapters(e.target.checked)}
                    className="nf-checkbox"
                  />
                  重置 ≥ 第 {rollbackTarget.chapterIndex} 章的状态为待写（planned）
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={deleteFutureVersions}
                    onChange={(e) => setDeleteFutureVersions(e.target.checked)}
                    className="nf-checkbox"
                  />
                  同时删除未来章节的历史正文版本（慎选）
                </label>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  className="nf-btn-secondary px-3 py-1.5 text-xs"
                  onClick={() => setRollbackTarget(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={isRollingBack || isPipelineRunning}
                  onClick={() => void handleConfirmRollback()}
                  data-testid="confirm-rollback-btn"
                  className="nf-btn-danger px-3 py-1.5 text-xs"
                >
                  {isRollingBack ? '事务回滚中…' : '确认执行原子回滚'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
