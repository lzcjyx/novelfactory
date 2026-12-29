import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  GitFork,
  LayoutGrid,
  RotateCcw,
  Sparkles,
  X
} from 'lucide-react';
import type { ChapterSwipeCandidate, ChapterVersionRecord } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const ACT_LANES = [
  { id: 'opening', label: '开局立人设', ratio: 0.2 },
  { id: 'rising', label: '推进蓄势', ratio: 0.45 },
  { id: 'twist', label: '转折升级', ratio: 0.7 },
  { id: 'climax', label: '高潮兑现', ratio: 0.9 },
  { id: 'ending', label: '收束抛钩', ratio: 1.01 }
] as const;

type ActLaneId = (typeof ACT_LANES)[number]['id'];

function loadLaneOverrides(volumeId: string): Record<string, ActLaneId> {
  try {
    const raw = window.localStorage.getItem(`nf.storyCanvas.v1.${volumeId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const valid = new Set<string>(ACT_LANES.map((l) => l.id));
    const out: Record<string, ActLaneId> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && valid.has(v)) {
        out[k] = v as ActLaneId;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function StoryCanvasPanel({ volumeId }: { volumeId: string }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const allChapters = useWorkspaceStore((s) => s.bookState?.chapters);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [viewMode, setViewMode] = useState<'lanes' | 'reorder'>('lanes');
  const [laneOverrides, setLaneOverrides] = useState<Record<string, ActLaneId>>(() =>
    loadLaneOverrides(volumeId)
  );
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverLane, setDragOverLane] = useState<ActLaneId | null>(null);
  const [isSwapping, setIsSwapping] = useState(false);

  const [branchChapterId, setBranchChapterId] = useState<string | null>(null);
  const [branchVersions, setBranchVersions] = useState<ChapterVersionRecord[]>([]);
  const [swipeCandidates, setSwipeCandidates] = useState<ChapterSwipeCandidate[]>([]);
  const [isLoadingBranch, setIsLoadingBranch] = useState(false);

  const saveOverrides = (next: Record<string, ActLaneId>) => {
    setLaneOverrides(next);
    try {
      window.localStorage.setItem(`nf.storyCanvas.v1.${volumeId}`, JSON.stringify(next));
    } catch {
      // ignore storage quota failures
    }
  };

  const { volChapters, grouped, maxIdx } = useMemo(() => {
    const sorted = (allChapters ?? [])
      .filter((c) => c.volumeId === volumeId)
      .slice()
      .sort((a, b) => a.chapterIndex - b.chapterIndex);
    const total = Math.max(1, sorted.length);
    const buckets: Record<ActLaneId, typeof sorted> = {
      opening: [],
      rising: [],
      twist: [],
      climax: [],
      ending: []
    };
    sorted.forEach((ch, idx) => {
      const override = laneOverrides[ch.id];
      const pos = (idx + 1) / total;
      const laneId =
        override ??
        (ACT_LANES.find((l) => pos <= l.ratio) ?? ACT_LANES[ACT_LANES.length - 1]!).id;
      buckets[laneId].push(ch);
    });
    return {
      volChapters: sorted,
      grouped: buckets,
      maxIdx: sorted[sorted.length - 1]?.chapterIndex ?? 0
    };
  }, [allChapters, volumeId, laneOverrides]);

  const jump = async (chapterId: string) => {
    selectVolume(volumeId);
    await selectChapter(chapterId);
    setActiveView('studio');
  };

  const handleDropOnLane = (laneId: ActLaneId) => {
    if (!draggingId) return;
    saveOverrides({ ...laneOverrides, [draggingId]: laneId });
    setDraggingId(null);
    setDragOverLane(null);
  };

  const handleSwap = async (sourceId: string, targetId: string) => {
    if (!bookId || sourceId === targetId || isSwapping) return;
    setIsSwapping(true);
    try {
      await getApi().swapChapterOrder({
        bookId,
        volumeId,
        sourceChapterId: sourceId,
        targetChapterId: targetId
      });
      await refreshActiveBook();
      pushToast('ok', '已交换同卷内章节顺序');
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsSwapping(false);
    }
  };

  const openBranchTree = async (chapterId: string) => {
    if (!bookId) return;
    setBranchChapterId(chapterId);
    setSwipeCandidates([]);
    setIsLoadingBranch(true);
    try {
      const detail = await getApi().getChapterDetail({ bookId, chapterId });
      setBranchVersions(detail.versions ?? []);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoadingBranch(false);
    }
  };

  const handleGenerateSwipes = async () => {
    if (!bookId || !branchChapterId) return;
    setIsLoadingBranch(true);
    try {
      const ch = volChapters.find((c) => c.id === branchChapterId);
      const nodeType =
        ch && ch.chapterIndex <= 3
          ? 'golden_opening'
          : ch && ch.chapterIndex === maxIdx
            ? 'volume_hook'
            : 'critic_repair';
      const candidates = await getApi().generateChapterSwipes({
        bookId,
        chapterId: branchChapterId,
        nodeType,
        count: 2
      });
      setSwipeCandidates(candidates);
      pushToast('ok', `已生成 ${candidates.length} 条分支候选`);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoadingBranch(false);
    }
  };

  const handleAdoptSwipe = async (contentMd: string, modelUsed: string) => {
    if (!bookId || !branchChapterId) return;
    setIsLoadingBranch(true);
    try {
      await getApi().adoptChapterSwipe({
        bookId,
        chapterId: branchChapterId,
        contentMd,
        modelUsed
      });
      await refreshActiveBook();
      const detail = await getApi().getChapterDetail({ bookId, chapterId: branchChapterId });
      setBranchVersions(detail.versions ?? []);
      setSwipeCandidates([]);
      pushToast('ok', '已采纳该 Swipes 分支为新版本');
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoadingBranch(false);
    }
  };

  const hasOverrides = Object.keys(laneOverrides).length > 0;
  const branchChapter = branchChapterId
    ? volChapters.find((c) => c.id === branchChapterId) ?? null
    : null;

  return (
    <div
      className="space-y-2.5 rounded-lg border p-3.5"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      data-testid="story-canvas-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <LayoutGrid size={13} style={{ color: 'var(--accent)' }} />
          剧情白板（五段式节拍 · 同卷重排 · 分支树）
        </span>
        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
          <button
            type="button"
            onClick={() => setViewMode('lanes')}
            className={
              viewMode === 'lanes'
                ? 'nf-btn-primary px-2 py-0.5 text-[10.5px] !transition-none'
                : 'nf-btn-ghost px-2 py-0.5 text-[10.5px]'
            }
          >
            幕板分组
          </button>
          <button
            type="button"
            onClick={() => setViewMode('reorder')}
            data-testid="canvas-mode-reorder-btn"
            className={
              viewMode === 'reorder'
                ? 'nf-btn-primary px-2 py-0.5 text-[10.5px] !transition-none'
                : 'nf-btn-ghost px-2 py-0.5 text-[10.5px]'
            }
          >
            同卷重排
          </button>
          {viewMode === 'lanes' && hasOverrides && (
            <button
              type="button"
              onClick={() => saveOverrides({})}
              className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px]"
              data-testid="canvas-reset-lanes-btn"
            >
              <RotateCcw size={10} />
              重置分组
            </button>
          )}
        </div>
      </div>

      {viewMode === 'reorder' ? (
        <div className="space-y-1.5" data-testid="canvas-reorder-list">
          {volChapters.map((ch, idx) => (
            <div
              key={ch.id}
              draggable
              onDragStart={() => setDraggingId(ch.id)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (draggingId && draggingId !== ch.id) {
                  void handleSwap(draggingId, ch.id);
                }
                setDraggingId(null);
              }}
              className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11.5px]"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--bg-surface)'
              }}
            >
              <button
                type="button"
                onClick={() => void jump(ch.id)}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <span className="font-mono-data shrink-0" style={{ color: 'var(--mark-warm)' }}>
                  #{ch.chapterIndex}
                </span>
                <span className="truncate font-medium">{ch.title}</span>
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => void openBranchTree(ch.id)}
                  className="nf-btn-ghost inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px]"
                  title="查看 Swipes 分支树"
                  data-testid={`canvas-branch-btn-${ch.chapterIndex}`}
                >
                  <GitFork size={10} />
                  分支
                </button>
                <button
                  type="button"
                  disabled={isSwapping || idx === 0}
                  onClick={() => {
                    const prev = volChapters[idx - 1];
                    if (prev) void handleSwap(ch.id, prev.id);
                  }}
                  className="nf-btn-ghost p-1 disabled:opacity-30"
                  aria-label="上移章节"
                  data-testid={`canvas-move-up-${ch.chapterIndex}`}
                >
                  <ArrowUp size={11} />
                </button>
                <button
                  type="button"
                  disabled={isSwapping || idx === volChapters.length - 1}
                  onClick={() => {
                    const next = volChapters[idx + 1];
                    if (next) void handleSwap(ch.id, next.id);
                  }}
                  className="nf-btn-ghost p-1 disabled:opacity-30"
                  aria-label="下移章节"
                  data-testid={`canvas-move-down-${ch.chapterIndex}`}
                >
                  <ArrowDown size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="pane-scroll grid grid-cols-1 gap-2 overflow-x-auto md:grid-cols-5">
          {ACT_LANES.map((lane) => {
            const cards = grouped[lane.id];
            const isOver = dragOverLane === lane.id;
            return (
              <div
                key={lane.id}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverLane !== lane.id) setDragOverLane(lane.id);
                }}
                onDragLeave={() => {
                  if (dragOverLane === lane.id) setDragOverLane(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropOnLane(lane.id);
                }}
                data-testid={`story-canvas-lane-${lane.id}`}
                className="min-w-[140px] space-y-1.5 rounded-md border p-2 transition-colors"
                style={{
                  borderColor: isOver ? 'var(--accent)' : 'var(--border-subtle)',
                  background: isOver ? 'var(--bg-surface-active)' : 'var(--bg-surface)'
                }}
              >
                <div className="flex items-center justify-between text-[10.5px] font-medium">
                  <span>{lane.label}</span>
                  <Badge tone="neutral">{cards.length}</Badge>
                </div>
                {cards.length === 0 ? (
                  <div className="py-3 text-center text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    拖入卡片
                  </div>
                ) : (
                  cards.slice(0, 10).map((ch) => {
                    const isPivot = ch.chapterIndex <= 3 || ch.chapterIndex === maxIdx;
                    return (
                      <div
                        key={ch.id}
                        draggable
                        onDragStart={() => setDraggingId(ch.id)}
                        onDragEnd={() => {
                          setDraggingId(null);
                          setDragOverLane(null);
                        }}
                        data-testid={`story-canvas-card-${ch.chapterIndex}`}
                        className="cursor-grab rounded border px-2 py-1.5 transition-colors hover:border-[var(--accent-border)] active:cursor-grabbing"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          background: 'var(--bg-rail)',
                          opacity: draggingId === ch.id ? 0.55 : 1
                        }}
                      >
                        <div className="flex items-center justify-between gap-1 text-[10.5px] font-medium">
                          <button
                            type="button"
                            onClick={() => void jump(ch.id)}
                            className="inline-flex items-center gap-1 font-mono-data"
                          >
                            #{ch.chapterIndex}
                          </button>
                          <div className="flex items-center gap-1">
                            {isPivot && (
                              <button
                                type="button"
                                onClick={() => void openBranchTree(ch.id)}
                                className="nf-btn-ghost p-0.5"
                                title="展开 Swipes 分支树"
                              >
                                <GitFork size={9.5} style={{ color: 'var(--mark-warm)' }} />
                              </button>
                            )}
                            <span
                              className="truncate text-[10px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {ch.wordCount > 0 ? `${ch.wordCount}字` : '待写'}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void jump(ch.id)}
                          className="mt-0.5 block w-full truncate text-left text-[11px]"
                        >
                          {ch.title}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            );
          })}
        </div>
      )}

      {branchChapter && (
        <div
          className="space-y-2 rounded-md border p-3 text-xs"
          style={{ borderColor: 'var(--accent-border)', background: 'var(--bg-surface)' }}
          data-testid="story-swipes-tree"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <GitFork size={12.5} style={{ color: 'var(--mark-warm)' }} />
              分支树 · 第{branchChapter.chapterIndex}章《{branchChapter.title}》
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={isLoadingBranch}
                onClick={() => void handleGenerateSwipes()}
                className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
              >
                <Sparkles size={11} />
                生成多线分支
              </button>
              <button
                type="button"
                onClick={() => setBranchChapterId(null)}
                className="nf-btn-ghost p-0.5"
                aria-label="关闭分支树"
              >
                <X size={12} />
              </button>
            </div>
          </div>
          {branchVersions.length === 0 ? (
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              暂无已保存版本分支，可点击上方「生成多线分支」或先撰写初稿。
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {branchVersions.map((v) => (
                <div
                  key={v.id}
                  className="inline-flex items-center gap-1 rounded border px-2 py-1 text-[10.5px]"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
                >
                  <span className="font-mono-data">v{v.versionNo}</span>
                  <span>{v.source}</span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    ({v.contentMd.replace(/\s+/g, '').length}字)
                  </span>
                </div>
              ))}
            </div>
          )}
          {swipeCandidates.length > 0 && (
            <div className="grid gap-2 pt-1 md:grid-cols-2">
              {swipeCandidates.map((cand) => (
                <div
                  key={cand.id}
                  className="space-y-1.5 rounded border p-2 text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
                >
                  <div className="flex items-center justify-between font-medium">
                    <span>{cand.label}</span>
                    <button
                      type="button"
                      disabled={isLoadingBranch}
                      onClick={() => void handleAdoptSwipe(cand.contentMd, cand.modelUsed)}
                      className="nf-btn-primary px-2 py-0.5 text-[10px]"
                    >
                      采纳此分支
                    </button>
                  </div>
                  <p className="line-clamp-3 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    {cand.contentMd}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
