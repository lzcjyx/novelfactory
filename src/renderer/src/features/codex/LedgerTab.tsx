import { useMemo, useState } from 'react';
import { AlertTriangle, CalendarClock, Plus } from 'lucide-react';
import type {
  ForeshadowingImportance,
  ForeshadowingStatus
} from '@shared/types/domain';
import { Badge, ForeshadowingStatusBadge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import {
  EMPTY_CHAPTERS,
  EMPTY_FORESHADOWING,
  EMPTY_TIMELINE_EVENTS,
  EMPTY_VOLUMES
} from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { UniqueItemsPanel } from './UniqueItemsPanel';

export function LedgerTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const volumes = useWorkspaceStore((s) => s.bookState?.volumes ?? EMPTY_VOLUMES);
  const chapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const foreshadowing = useWorkspaceStore((s) => s.bookState?.foreshadowing ?? EMPTY_FORESHADOWING);
  const timelineEvents = useWorkspaceStore((s) => s.bookState?.timelineEvents ?? EMPTY_TIMELINE_EVENTS);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [importance, setImportance] = useState<ForeshadowingImportance>('sub_plot');
  const [plantedChapterIndex, setPlantedChapterIndex] = useState(1);
  const [targetResolveVolume, setTargetResolveVolume] = useState(1);

  const latestChapterIndex = useMemo(() => {
    const finalized = chapters.filter((c) => c.wordCount > 0);
    if (finalized.length > 0) {
      return Math.max(...finalized.map((c) => c.chapterIndex));
    }
    return chapters.length > 0
      ? Math.max(...chapters.map((c) => c.chapterIndex))
      : 1;
  }, [chapters]);

  const currentVolumeIndex = useMemo(() => {
    const volById = new Map(volumes.map((v) => [v.id, v.volumeIndex]));
    const matchingChapter = chapters.find(
      (c) => c.chapterIndex === latestChapterIndex
    );
    return (matchingChapter ? volById.get(matchingChapter.volumeId) : 1) ?? 1;
  }, [chapters, volumes, latestChapterIndex]);

  if (!bookId) return null;

  const handleAddForeshadowing = async () => {
    if (!title.trim() || !description.trim()) {
      pushToast('warn', '请填写伏笔标题和说明');
      return;
    }
    try {
      await getApi().upsertForeshadowing({
        bookId,
        title: title.trim(),
        description: description.trim(),
        importance,
        plantedChapterIndex,
        targetResolveVolume,
        resolvedChapterIndex: null,
        status: 'open',
        relatedCharacterIdsJson: '[]',
        lastReferencedChapter: plantedChapterIndex
      });
      setTitle('');
      setDescription('');
      await refreshActiveBook();
      pushToast('ok', '已登记新伏笔');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleStatusChange = async (
    itemId: string,
    nextStatus: ForeshadowingStatus
  ) => {
    const item = foreshadowing.find((f) => f.id === itemId);
    if (!item) return;
    try {
      await getApi().upsertForeshadowing({
        bookId,
        id: item.id,
        title: item.title,
        description: item.description,
        importance: item.importance,
        plantedChapterIndex: item.plantedChapterIndex,
        targetResolveVolume: item.targetResolveVolume,
        resolvedChapterIndex:
          nextStatus === 'resolved' ? latestChapterIndex : null,
        status: nextStatus,
        relatedCharacterIdsJson: item.relatedCharacterIdsJson,
        lastReferencedChapter: latestChapterIndex
      });
      await refreshActiveBook();
      pushToast('info', `伏笔${formatCornerQuotedTitle(item.title)}状态已更新为 ${nextStatus}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Foreshadowing Ledger */}
      <section className="flex flex-col space-y-4">
        <div
          className="flex items-center justify-between border-b pb-2.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <h3 className="text-[14px] font-semibold">
            伏笔生命周期 ({foreshadowing.length})
          </h3>
          <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
            第{currentVolumeIndex}卷 · 第{latestChapterIndex}章
          </span>
        </div>

        <div className="max-h-96 space-y-2 overflow-y-auto pr-0.5">
          {foreshadowing.length === 0 ? (
            <p className="py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              暂无伏笔记录，可在下方登记或等待流水线自动抽取
            </p>
          ) : (
            foreshadowing.map((item) => {
              const isOpen = item.status === 'open' || item.status === 'hinted';
              const staleChapters = Math.max(0, latestChapterIndex - item.lastReferencedChapter);
              const isOverdueByVolume =
                item.targetResolveVolume !== null &&
                currentVolumeIndex > item.targetResolveVolume;
              const isOverdue = isOpen && (isOverdueByVolume || staleChapters >= 10);
              return (
                <div
                  key={item.id}
                  className="space-y-2 rounded-lg border p-3"
                  style={{
                    borderColor: isOverdue
                      ? 'color-mix(in srgb, var(--status-danger) 45%, transparent)'
                      : 'var(--border-subtle)',
                    background: isOverdue ? 'var(--status-danger-soft)' : 'var(--bg-surface)'
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-medium">{item.title}</span>
                        <Badge tone={item.importance === 'main_arc' ? 'accent' : 'neutral'}>
                          {item.importance === 'main_arc'
                            ? '主线'
                            : item.importance === 'sub_plot'
                              ? '支线'
                              : '细节'}
                        </Badge>
                        {isOverdue && (
                          <Badge tone="danger">
                            <AlertTriangle size={10} />
                            {isOverdueByVolume && staleChapters < 10
                              ? '跨卷超期未回收'
                              : `超期未回收 (${staleChapters}章未提)`}
                          </Badge>
                        )}
                      </div>
                      <p
                        className="mt-1 text-[12px] leading-relaxed"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {item.description}
                      </p>
                    </div>
                    <ForeshadowingStatusBadge status={item.status} />
                  </div>

                  <div
                    className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span className="font-mono-data">
                      埋于#{item.plantedChapterIndex} · 上次#{item.lastReferencedChapter}
                      {item.targetResolveVolume ? ` · 第${item.targetResolveVolume}卷回收` : ''}
                    </span>
                    <select
                      className="nf-input px-2 py-0.5 text-[11px]"
                      value={item.status}
                      onChange={(e) =>
                        void handleStatusChange(
                          item.id,
                          e.target.value as ForeshadowingStatus
                        )
                      }
                    >
                      <option value="open">未回收 (open)</option>
                      <option value="hinted">推进中 (hinted)</option>
                      <option value="resolved">已回收 (resolved)</option>
                      <option value="abandoned">已弃用 (abandoned)</option>
                    </select>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Add Foreshadowing Form */}
        <div
          className="space-y-2 border-t pt-3.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="grid gap-2 sm:grid-cols-3">
            <input
              className="nf-input px-2.5 py-1.5 text-xs sm:col-span-2"
              placeholder="伏笔标题"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <select
              className="nf-input px-2 py-1.5 text-xs"
              value={importance}
              onChange={(e) => setImportance(e.target.value as ForeshadowingImportance)}
            >
              <option value="main_arc">主线伏笔</option>
              <option value="sub_plot">支线伏笔</option>
              <option value="flavor">风味细节</option>
            </select>
          </div>
          <input
            className="nf-input w-full px-2.5 py-1.5 text-xs"
            placeholder="具体埋点说明..."
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3 text-xs" style={{ color: 'var(--text-muted)' }}>
              <label className="flex items-center gap-1">
                埋设章
                <input
                  type="number"
                  min={1}
                  className="nf-input font-mono-data w-14 px-1.5 py-1 text-xs"
                  value={plantedChapterIndex}
                  onChange={(e) => setPlantedChapterIndex(Number(e.target.value) || 1)}
                />
              </label>
              <label className="flex items-center gap-1">
                预期卷
                <input
                  type="number"
                  min={1}
                  className="nf-input font-mono-data w-14 px-1.5 py-1 text-xs"
                  value={targetResolveVolume}
                  onChange={(e) => setTargetResolveVolume(Number(e.target.value) || 1)}
                />
              </label>
            </div>
            <button
              type="button"
              onClick={() => void handleAddForeshadowing()}
              className="nf-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
            >
              <Plus size={12} />
              登记伏笔
            </button>
          </div>
        </div>
      </section>

      {/* Timeline Events */}
      <section
        className="flex flex-col space-y-4 border-t pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div
          className="flex items-center gap-2 border-b pb-2.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <CalendarClock size={14} style={{ color: 'var(--text-muted)' }} />
          <h3 className="text-[14px] font-semibold">
            故事内时间线 ({timelineEvents.length})
          </h3>
        </div>

        <div className="max-h-[34rem] space-y-3 overflow-y-auto pr-1">
          {timelineEvents.length === 0 ? (
            <p className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              暂无时间线事件。每完成一章流水线抽取后会自动写入一条编年史实
            </p>
          ) : (
            timelineEvents.map((evt) => (
              <div
                key={evt.id}
                className="relative border-l pb-2 pl-4"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                <span
                  className="absolute -left-[3.5px] top-1.5 h-1.5 w-1.5 rounded-full"
                  style={{ background: 'var(--mark-warm)' }}
                />
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className="font-mono-data font-medium"
                    style={{ color: 'var(--mark-warm)' }}
                  >
                    第{evt.chapterIndex}章
                  </span>
                  <Badge tone="neutral">{evt.storyTimeLabel}</Badge>
                  {evt.location && (
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      @{evt.location}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                  {evt.eventSummary}
                </p>
              </div>
            ))
          )}
        </div>
      </section>
      <div className="lg:col-span-2">
        <UniqueItemsPanel />
      </div>
    </div>
  );
}
