import { useEffect, useMemo, useState } from 'react';
import type { CharacterRelationship } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

interface GraphEdge {
  fromId: string;
  toId: string;
  score: number;
  label: string;
}

export function RelationshipGraphTab() {
  const { bookState } = useWorkspaceStore();
  const characters = bookState?.characters ?? [];

  const maxChapter = useMemo(() => {
    const chs = bookState?.chapters ?? [];
    return Math.max(1, ...(chs.length > 0 ? chs.map((c) => c.chapterIndex) : [1]));
  }, [bookState?.chapters]);

  const [asOfChapter, setAsOfChapter] = useState(maxChapter);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setAsOfChapter(maxChapter);
  }, [maxChapter]);

  useEffect(() => {
    if (!bookState || characters.length === 0) {
      setEdges([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const nextEdges: GraphEdge[] = [];
      for (const ch of characters) {
        try {
          const snaps = await getApi().getCharacterSnapshots({
            bookId: bookState.book.id,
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
  }, [bookState?.book.id, characters, asOfChapter]);

  const width = 760;
  const height = 420;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.34;

  const nodes = useMemo(() => {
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
  }, [characters, cx, cy, radius]);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  if (!bookState) return null;

  return (
    <div className="nf-panel space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-serif-prose text-base font-semibold">
            轻量只读人物关系图（截至第 {asOfChapter} 章）
          </h3>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            点击节点可高亮其关联边；颜色表示态度分值（青绿=盟友友好，朱红=敌对猜忌）。
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <span>章号：</span>
          <input
            type="range"
            min={0}
            max={maxChapter}
            value={asOfChapter}
            onChange={(e) => setAsOfChapter(Number(e.target.value))}
            className="w-40 accent-[#c99a4b]"
          />
          <span className="font-mono-data w-10 text-right">#{asOfChapter}</span>
        </div>
      </div>

      {nodes.length === 0 ? (
        <div className="py-16 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
          暂无角色节点，请先在「角色卡」标签页创建或导入角色。
        </div>
      ) : (
        <div
          className="overflow-auto rounded-lg border"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
        >
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="mx-auto block w-full max-w-4xl"
            role="img"
            aria-label="人物关系图"
            data-testid="relationship-graph-svg"
          >
            {/* Edges */}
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
                <g key={`${edge.fromId}-${edge.toId}-${idx}`} opacity={isHighlighted ? 0.92 : 0.18}>
                  <line
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    stroke={stroke}
                    strokeWidth={isHighlighted ? 2 : 1.2}
                    strokeDasharray={edge.score < 0 ? '5,4' : undefined}
                  />
                  <rect
                    x={midX - 28}
                    y={midY - 9}
                    width={56}
                    height={18}
                    rx={9}
                    fill="var(--bg-surface-elevated)"
                    stroke={stroke}
                    strokeWidth={0.8}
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

            {/* Nodes */}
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
                  onClick={() => setSelectedId((prev) => (prev === node.id ? null : node.id))}
                  style={{ cursor: 'pointer' }}
                >
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={active ? 30 : 25}
                    fill={fill}
                    stroke={active ? 'var(--text-primary)' : 'var(--border-strong)'}
                    strokeWidth={active ? 2.5 : 1.5}
                  />
                  <text
                    x={node.x}
                    y={node.y + 4}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={600}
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
        <Badge tone="ok">友好/盟友 (≥ +20)</Badge>
        <Badge tone="neutral">中立 (−19 ~ +19)</Badge>
        <Badge tone="danger">敌对/猜忌 (≤ −20)</Badge>
        <span className="ml-auto font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {nodes.length} 角色 · {edges.length} 条快照关系
        </span>
      </div>
    </div>
  );
}
