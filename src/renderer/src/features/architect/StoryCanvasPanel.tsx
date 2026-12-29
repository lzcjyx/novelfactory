import { useMemo, useState } from 'react';
import { GitFork, LayoutGrid, RotateCcw } from 'lucide-react';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';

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
  const setActiveView = useAppStore((s) => s.setActiveView);
  const allChapters = useWorkspaceStore((s) => s.bookState?.chapters);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);

  const [laneOverrides, setLaneOverrides] = useState<Record<string, ActLaneId>>(() =>
    loadLaneOverrides(volumeId)
  );
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverLane, setDragOverLane] = useState<ActLaneId | null>(null);

  const saveOverrides = (next: Record<string, ActLaneId>) => {
    setLaneOverrides(next);
    try {
      window.localStorage.setItem(`nf.storyCanvas.v1.${volumeId}`, JSON.stringify(next));
    } catch {
      // ignore storage quota failures
    }
  };

  const { grouped, maxIdx } = useMemo(() => {
    const volChapters = (allChapters ?? [])
      .filter((c) => c.volumeId === volumeId)
      .slice()
      .sort((a, b) => a.chapterIndex - b.chapterIndex);
    const total = Math.max(1, volChapters.length);
    const buckets: Record<ActLaneId, typeof volChapters> = {
      opening: [],
      rising: [],
      twist: [],
      climax: [],
      ending: []
    };
    volChapters.forEach((ch, idx) => {
      const override = laneOverrides[ch.id];
      const pos = (idx + 1) / total;
      const laneId =
        override ??
        (ACT_LANES.find((l) => pos <= l.ratio) ?? ACT_LANES[ACT_LANES.length - 1]!).id;
      buckets[laneId].push(ch);
    });
    return {
      grouped: buckets,
      maxIdx: volChapters[volChapters.length - 1]?.chapterIndex ?? 0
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

  const hasOverrides = Object.keys(laneOverrides).length > 0;

  return (
    <div
      className="space-y-2.5 rounded-lg border p-3.5"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      data-testid="story-canvas-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <LayoutGrid size={13} style={{ color: 'var(--accent)' }} />
          剧情白板（五段式节拍卡片 · 可拖拽换幕）
        </span>
        <div className="flex items-center gap-2 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
          {hasOverrides && (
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
          <span>拖拽卡片跨幕调整 · 点击直跳写作台</span>
        </div>
      </div>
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
                    <button
                      key={ch.id}
                      type="button"
                      draggable
                      onDragStart={() => setDraggingId(ch.id)}
                      onDragEnd={() => {
                        setDraggingId(null);
                        setDragOverLane(null);
                      }}
                      onClick={() => void jump(ch.id)}
                      data-testid={`story-canvas-card-${ch.chapterIndex}`}
                      className="block w-full cursor-grab rounded border px-2 py-1.5 text-left transition-colors hover:border-[var(--accent-border)] active:cursor-grabbing"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--bg-rail)',
                        opacity: draggingId === ch.id ? 0.55 : 1
                      }}
                    >
                      <div className="flex items-center justify-between gap-1 text-[10.5px] font-medium">
                        <span className="inline-flex items-center gap-1 font-mono-data">
                          #{ch.chapterIndex}
                          {isPivot && (
                            <span title="关键节点（支持 Swipes 多线抽卡分支）">
                              <GitFork size={9.5} style={{ color: 'var(--mark-warm)' }} />
                            </span>
                          )}
                        </span>
                        <span
                          className="truncate text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {ch.wordCount > 0 ? `${ch.wordCount}字` : '待写'}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate text-[11px]">{ch.title}</div>
                    </button>
                  );
                })
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
