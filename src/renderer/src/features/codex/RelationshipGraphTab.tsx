import { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, Save, X } from 'lucide-react';
import type { CharacterRelationship } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import {
  EMPTY_CHAPTERS,
  EMPTY_CHARACTERS
} from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';

interface GraphEdge {
  fromId: string;
  toId: string;
  score: number;
  label: string;
}

interface PlacedNode {
  id: string;
  name: string;
  tier: string;
  x: number;
  y: number;
}

function runForceLayout(
  chars: ReadonlyArray<{ id: string; name: string; roleTier: string }>,
  edges: ReadonlyArray<GraphEdge>,
  width: number,
  height: number
): PlacedNode[] {
  const cx = width / 2;
  const cy = height / 2;
  const n = chars.length;
  if (n === 0) return [];
  const initRadius = Math.min(width, height) * 0.3;
  const pos = chars.map((c, idx) => {
    const angle = (2 * Math.PI * idx) / n - Math.PI / 2;
    const r = c.roleTier === 'protagonist' ? 12 : initRadius;
    return {
      id: c.id,
      name: c.name,
      tier: c.roleTier,
      x: cx + (n === 1 ? 0 : r * Math.cos(angle)),
      y: cy + (n === 1 ? 0 : r * Math.sin(angle)),
      vx: 0,
      vy: 0
    };
  });
  const byId = new Map(pos.map((p) => [p.id, p]));
  const iterations = 110;
  for (let step = 0; step < iterations; step += 1) {
    // Repulsion between all node pairs (prevents overlap)
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const a = pos[i]!;
        const b = pos[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distSq = Math.max(160, dx * dx + dy * dy);
        const dist = Math.sqrt(distSq);
        const force = 5200 / distSq;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }
    // Spring attraction along relationship edges
    for (const e of edges) {
      const a = byId.get(e.fromId);
      const b = byId.get(e.toId);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const ideal = e.score >= 20 ? 115 : e.score <= -20 ? 175 : 145;
      const stretch = (dist - ideal) * 0.045;
      const fx = (dx / dist) * stretch;
      const fy = (dy / dist) * stretch;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
    // Gentle gravity toward center + damping + viewport clamping
    for (const p of pos) {
      p.vx += (cx - p.x) * 0.018;
      p.vy += (cy - p.y) * 0.018;
      p.vx *= 0.78;
      p.vy *= 0.78;
      p.x = Math.max(52, Math.min(width - 52, p.x + p.vx));
      p.y = Math.max(46, Math.min(height - 46, p.y + p.vy));
    }
  }
  return pos.map(({ id, name, tier, x, y }) => ({ id, name, tier, x, y }));
}

export function RelationshipGraphTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const characters = useWorkspaceStore((s) => s.bookState?.characters ?? EMPTY_CHARACTERS);
  const chapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);

  const maxChapter = useMemo(() => {
    return Math.max(1, ...(chapters.length > 0 ? chapters.map((c) => c.chapterIndex) : [1]));
  }, [chapters]);

  const [asOfChapter, setAsOfChapter] = useState(maxChapter);
  const [isPlayingTimeline, setIsPlayingTimeline] = useState(false);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingEdge, setEditingEdge] = useState<GraphEdge | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editScore, setEditScore] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const [layoutMode, setLayoutMode] = useState<'force' | 'ring' | 'cluster'>('force');

  useEffect(() => {
    setAsOfChapter(maxChapter);
  }, [maxChapter]);

  useEffect(() => {
    if (!isPlayingTimeline) return;
    const timer = window.setInterval(() => {
      setAsOfChapter((prev) => {
        if (prev >= maxChapter) {
          setIsPlayingTimeline(false);
          return maxChapter;
        }
        return prev + 1;
      });
    }, 900);
    return () => window.clearInterval(timer);
  }, [isPlayingTimeline, maxChapter]);

  useEffect(() => {
    if (!bookId || characters.length === 0) {
      setEdges([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const nextEdges: GraphEdge[] = [];
      for (const ch of characters) {
        try {
          const snaps = await getApi().getCharacterSnapshots({
            bookId,
            characterId: ch.id
          });
          const effective = snaps
            .filter((s) => s.effectiveChapterIndex <= asOfChapter)
            .sort((a, b) => b.effectiveChapterIndex - a.effectiveChapterIndex)[0];
          if (!effective) continue;
          const rels = JSON.parse(effective.relationshipsJson) as CharacterRelationship[];
          for (const rel of rels) {
            if (!characters.some((c) => c.id === rel.targetId)) continue;
            nextEdges.push({
              fromId: ch.id,
              toId: rel.targetId,
              score: rel.attitudeScore,
              label: rel.label || `${rel.attitudeScore}`
            });
          }
        } catch {
          // skip invalid snapshot JSON
        }
      }
      if (!cancelled) {
        setEdges(nextEdges);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, characters, asOfChapter, reloadNonce]);

  const width = 760;
  const height = 400;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.33;

  const nodes = useMemo<PlacedNode[]>(() => {
    if (layoutMode === 'force') {
      return runForceLayout(characters, edges, width, height);
    }
    if (layoutMode === 'cluster') {
      const tiers = ['protagonist', 'major', 'antagonist', 'supporting'] as const;
      const tierRadius: Record<string, number> = {
        protagonist: 0,
        major: radius * 0.56,
        antagonist: radius * 0.85,
        supporting: radius * 1.05
      };
      const placed: PlacedNode[] = [];
      for (const tier of tiers) {
        const group = characters.filter((c) => c.roleTier === tier);
        group.forEach((char, idx) => {
          const r = group.length === 1 && tier === 'protagonist' ? 0 : tierRadius[tier] ?? radius;
          const angle =
            (2 * Math.PI * idx) / Math.max(group.length, 1) -
            Math.PI / 2 +
            (tier === 'antagonist' ? 0.5 : 0);
          placed.push({
            id: char.id,
            name: char.name,
            tier: char.roleTier,
            x: cx + r * Math.cos(angle),
            y: cy + r * Math.sin(angle)
          });
        });
      }
      return placed;
    }
    return characters.map((char, idx) => {
      const angle = (2 * Math.PI * idx) / Math.max(characters.length, 1) - Math.PI / 2;
      return {
        id: char.id,
        name: char.name,
        tier: char.roleTier,
        x: characters.length === 1 ? cx : cx + radius * Math.cos(angle),
        y: characters.length === 1 ? cy : cy + radius * Math.sin(angle)
      };
    });
  }, [characters, edges, cx, cy, radius, layoutMode]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const handleSaveEdge = async () => {
    if (!bookId || !editingEdge || !editLabel.trim()) return;
    try {
      await getApi().updateCharacterRelationship({
        bookId,
        fromCharacterId: editingEdge.fromId,
        toCharacterId: editingEdge.toId,
        asOfChapterIndex: asOfChapter,
        label: editLabel.trim(),
        attitudeScore: editScore
      });
      setEditingEdge(null);
      setReloadNonce((n) => n + 1);
      pushToast('ok', '关系连线已更新并写入角色快照');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  if (!bookId) return null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[14px] font-semibold">
            人物关系图（截至第 {asOfChapter} 章）
          </h3>
          <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            力导向布局 · 拖拽空白平移 / 滚轮缩放 · 点击连线直接编辑关系标签与态度分
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
          <button
            type="button"
            onClick={() =>
              setLayoutMode((m) => (m === 'force' ? 'cluster' : m === 'cluster' ? 'ring' : 'force'))
            }
            data-testid="graph-layout-toggle-btn"
            className="nf-btn-secondary px-2 py-0.5 text-[11px]"
          >
            {layoutMode === 'force' ? '力导向' : layoutMode === 'cluster' ? '势力聚簇' : '环形布局'}
          </button>
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
              className="nf-btn-ghost px-1.5 py-0.5 text-[11px]"
              aria-label="缩小"
            >
              -
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className="nf-btn-ghost inline-flex items-center gap-0.5 font-mono-data px-1 text-[10.5px]"
              title="重置平移与缩放"
            >
              <RotateCcw size={10} />
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
              className="nf-btn-ghost px-1.5 py-0.5 text-[11px]"
              aria-label="放大"
            >
              +
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              if (!isPlayingTimeline && asOfChapter >= maxChapter) setAsOfChapter(0);
              setIsPlayingTimeline((v) => !v);
            }}
            className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px]"
            data-testid="graph-timeline-play-btn"
            title="播放时间轴演化"
          >
            {isPlayingTimeline ? <Pause size={11} /> : <Play size={11} />}
            <span>{isPlayingTimeline ? '暂停' : '演进'}</span>
          </button>
          <input
            type="range"
            min={0}
            max={maxChapter}
            value={asOfChapter}
            onChange={(e) => setAsOfChapter(Number(e.target.value))}
            className="nf-range w-24"
          />
          <span className="font-mono-data w-7 text-right">#{asOfChapter}</span>
        </div>
      </div>

      {editingEdge && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs"
          style={{ borderColor: 'var(--accent-border)', background: 'var(--bg-surface-active)' }}
          data-testid="graph-edge-editor"
        >
          <span className="font-medium">
            {nodeById.get(editingEdge.fromId)?.name} → {nodeById.get(editingEdge.toId)?.name}
          </span>
          <input
            value={editLabel}
            onChange={(e) => setEditLabel(e.target.value)}
            className="nf-input w-28 px-2 py-1 text-xs"
            placeholder="关系标签"
          />
          <input
            type="number"
            min={-100}
            max={100}
            value={editScore}
            onChange={(e) => setEditScore(Math.max(-100, Math.min(100, Number(e.target.value) || 0)))}
            className="nf-input font-mono-data w-20 px-2 py-1 text-xs"
          />
          <button
            type="button"
            onClick={() => void handleSaveEdge()}
            className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
          >
            <Save size={11} />
            保存
          </button>
          <button
            type="button"
            onClick={() => setEditingEdge(null)}
            className="nf-btn-ghost p-1"
            aria-label="取消"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {nodes.length === 0 ? (
        <div className="py-16 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
          暂无角色节点，请先在「角色卡」标签页创建或导入角色
        </div>
      ) : (
        <div
          className="overflow-hidden rounded-lg border select-none"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'var(--bg-rail)',
            cursor: dragRef.current ? 'grabbing' : 'grab'
          }}
          onPointerDown={(e) => {
            if ((e.target as Element).closest('[data-graph-interactive="true"]')) return;
            dragRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              origX: pan.x,
              origY: pan.y
            };
          }}
          onPointerMove={(e) => {
            if (!dragRef.current) return;
            setPan({
              x: dragRef.current.origX + (e.clientX - dragRef.current.startX),
              y: dragRef.current.origY + (e.clientY - dragRef.current.startY)
            });
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
          onWheel={(e) => {
            e.preventDefault();
            setZoom((z) =>
              Math.max(0.6, Math.min(2.2, Number((z + (e.deltaY < 0 ? 0.1 : -0.1)).toFixed(2))))
            );
          }}
        >
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="mx-auto block w-full max-w-4xl"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center'
            }}
            role="img"
            aria-label="人物关系图"
            data-testid="relationship-graph-svg"
          >
            {edges.map((edge, idx) => {
              const from = nodeById.get(edge.fromId);
              const to = nodeById.get(edge.toId);
              if (!from || !to) return null;
              const isHighlighted =
                !selectedId || edge.fromId === selectedId || edge.toId === selectedId;
              const stroke =
                edge.score >= 20
                  ? 'var(--status-ok)'
                  : edge.score <= -20
                    ? 'var(--status-danger)'
                    : 'var(--border-strong)';
              const midX = (from.x + to.x) / 2;
              const midY = (from.y + to.y) / 2;
              return (
                <g
                  key={`${edge.fromId}-${edge.toId}-${idx}`}
                  data-graph-interactive="true"
                  opacity={isHighlighted ? 0.94 : 0.16}
                  style={{ cursor: 'pointer', transition: 'opacity 180ms ease' }}
                  onClick={() => {
                    setEditingEdge(edge);
                    setEditLabel(edge.label);
                    setEditScore(edge.score);
                  }}
                >
                  <line
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    stroke={stroke}
                    strokeWidth={isHighlighted ? 1.8 : 1}
                    strokeDasharray={edge.score < 0 ? '4,4' : undefined}
                  />
                  <rect
                    x={midX - 30}
                    y={midY - 9}
                    width={60}
                    height={18}
                    rx={9}
                    fill="var(--bg-surface-elevated)"
                    stroke={stroke}
                    strokeWidth={0.9}
                  />
                  <text
                    x={midX}
                    y={midY + 3.5}
                    textAnchor="middle"
                    fontSize={10}
                    fill="var(--text-primary)"
                  >
                    {edge.label.slice(0, 6)}
                  </text>
                </g>
              );
            })}

            {nodes.map((node) => {
              const active = node.id === selectedId;
              const fill =
                node.tier === 'protagonist'
                  ? 'var(--accent)'
                  : node.tier === 'antagonist'
                    ? 'var(--status-danger)'
                    : node.tier === 'major'
                      ? 'var(--status-info)'
                      : 'var(--bg-surface-elevated)';
              const textColor =
                node.tier === 'protagonist' ? 'var(--accent-ink)' : 'var(--text-primary)';
              return (
                <g
                  key={node.id}
                  data-graph-interactive="true"
                  onClick={() => setSelectedId((prev) => (prev === node.id ? null : node.id))}
                  style={{ cursor: 'pointer' }}
                >
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={active ? 29 : 24}
                    fill={fill}
                    stroke={active ? 'var(--mark-warm)' : 'var(--border-strong)'}
                    strokeWidth={active ? 2 : 1.2}
                    style={{ transition: 'r 160ms ease, stroke 160ms ease' }}
                  />
                  <text
                    x={node.x}
                    y={node.y + 4}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={500}
                    fill={textColor}
                  >
                    {node.name.slice(0, 4)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone="ok" dot>友好/盟友 (≥ +20)</Badge>
        <Badge tone="neutral" dot>中立 (−19 ~ +19)</Badge>
        <Badge tone="danger" dot>敌对/猜忌 (≤ −20)</Badge>
        <span className="font-mono-data ml-auto text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {nodes.length} 角色 · {edges.length} 条快照关系
        </span>
      </div>
    </div>
  );
}
