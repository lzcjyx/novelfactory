import { useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, RefreshCw } from 'lucide-react';
import type { VolumePacingReport } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { StoryCanvasPanel } from './StoryCanvasPanel';

type MetricMode = 'total' | 'beta' | 'world' | 'character' | 'pacing' | 'style';

const METRIC_META: Record<MetricMode, { label: string; max: number; color: string }> = {
  total: { label: '总分', max: 100, color: 'var(--status-ok)' },
  beta: { label: '追读力', max: 100, color: 'var(--accent)' },
  world: { label: '世界一致', max: 30, color: 'var(--status-info)' },
  character: { label: '人设声线', max: 25, color: 'var(--mark-warm)' },
  pacing: { label: '衔接节奏', max: 25, color: 'var(--status-ok)' },
  style: { label: '文风视角', max: 20, color: 'var(--status-warn)' }
};

export function VolumePacingPanel({
  bookId,
  volumeId
}: {
  bookId: string;
  volumeId: string;
}) {
  const setActiveView = useAppStore((s) => s.setActiveView);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const allChapters = useWorkspaceStore((s) => s.bookState?.chapters);
  const povMode = useWorkspaceStore((s) => s.bookState?.book.povMode ?? 'third_limited');
  const chapterMetaById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof allChapters>[number]>();
    if (!allChapters) return map;
    for (const c of allChapters) {
      if (c.volumeId === volumeId) {
        map.set(c.id, c);
      }
    }
    return map;
  }, [allChapters, volumeId]);
  const chaptersVersionKey = useWorkspaceStore(
    (s) =>
      `${s.bookState?.chapters.length ?? 0}:${s.bookState?.foreshadowing.length ?? 0}:${
        s.bookState?.chapters
          .filter((c) => c.volumeId === volumeId)
          .map((c) => `${c.id}:${c.wordCount}:${c.activeVersionId ?? ''}`)
          .join(',') ?? ''
      }`
  );

  const [report, setReport] = useState<VolumePacingReport | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [metric, setMetric] = useState<MetricMode>('total');

  const loadPacing = async () => {
    setIsLoading(true);
    try {
      const res = await getApi().getVolumePacing({ bookId, volumeId });
      setReport(res);
    } catch {
      setReport(null);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    void loadPacing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, volumeId, chaptersVersionKey]);

  const jumpToChapter = async (chapterId: string) => {
    selectVolume(volumeId);
    await selectChapter(chapterId);
    setActiveView('studio');
  };

  if (isLoading && !report) {
    return (
      <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
        正在计算卷级节奏与质检趋势…
      </div>
    );
  }

  if (!report || report.points.length === 0) {
    return (
      <div
        className="rounded-lg border border-dashed py-10 text-center text-xs"
        style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
        data-testid="volume-pacing-empty"
      >
        当前卷暂无章节，先添加或生成细纲后再查看节奏看板。
      </div>
    );
  }

  const pts = report.points;
  const svgW = Math.max(540, pts.length * 42 + 96);
  const chartH = 152;
  const padL = 48;
  const padR = 24;
  const padT = 18;
  const padB = 26;
  const plotPadX = 20;
  const innerW = svgW - padL - padR;
  const usableW = Math.max(0, innerW - plotPadX * 2);
  const innerH = chartH - padT - padB;

  const maxWords = Math.max(
    report.targetChapterWords * 1.2,
    ...pts.map((p) => p.wordCount),
    1000
  );
  const xFor = (idx: number) =>
    pts.length === 1
      ? padL + innerW / 2
      : padL + plotPadX + (idx / (pts.length - 1)) * usableW;
  const barW = Math.max(10, Math.min(28, usableW / Math.max(pts.length, 1) - 8));

  const targetLineY = padT + innerH * (1 - report.targetChapterWords / maxWords);

  const meta = METRIC_META[metric];
  const scorePoints = pts
    .map((p, idx) => {
      const value =
        metric === 'total'
          ? p.criticScore
          : metric === 'beta'
            ? (p.betaReaderScore ?? null)
            : p.dimensions
              ? p.dimensions[metric]
              : null;
      if (value === null) return null;
      return {
        p,
        idx,
        value,
        x: xFor(idx),
        y: padT + innerH * (1 - Math.max(0, Math.min(meta.max, value)) / meta.max)
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const linePath = scorePoints
    .map((item, i) => `${i === 0 ? 'M' : 'L'} ${item.x.toFixed(1)} ${item.y.toFixed(1)}`)
    .join(' ');
  const passLineY =
    metric === 'total' ? padT + innerH * (1 - 75 / 100) : null;

  const anomalyPoints = pts.filter((p) => p.isWordDip || p.isScoreDip);

  return (
    <div className="space-y-4" data-testid="volume-pacing-panel">
      {/* KPI strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div
          className="rounded-md border px-3 py-2.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            已写 / 总章
          </div>
          <div className="font-mono-data mt-0.5 text-[16px] font-semibold">
            {report.totalWrittenChapters} / {pts.length}
          </div>
        </div>
        <div
          className="rounded-md border px-3 py-2.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            章均字数
          </div>
          <div className="font-mono-data mt-0.5 text-[16px] font-semibold">
            {report.avgWords.toLocaleString()}
          </div>
        </div>
        <div
          className="rounded-md border px-3 py-2.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            平均质检 / 追读力
          </div>
          <div
            className="font-mono-data mt-0.5 text-[16px] font-semibold"
            style={{
              color:
                report.avgCriticScore === null
                  ? 'var(--text-muted)'
                  : report.avgCriticScore >= 75
                    ? 'var(--status-ok)'
                    : 'var(--status-warn)'
            }}
          >
            {report.avgCriticScore !== null ? report.avgCriticScore.toFixed(1) : '—'}
            <span className="ml-1 text-[11px] font-normal" style={{ color: 'var(--text-muted)' }}>
              / {report.avgBetaReaderScore !== null && report.avgBetaReaderScore !== undefined
                ? report.avgBetaReaderScore.toFixed(1)
                : '—'}
            </span>
          </div>
        </div>
        <div
          className="rounded-md border px-3 py-2.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            超期伏笔 / 最长间隔
          </div>
          <div
            className="font-mono-data mt-0.5 text-[16px] font-semibold"
            style={{
              color:
                report.overdueForeshadowingCount > 0
                  ? 'var(--status-warn)'
                  : 'var(--text-primary)'
            }}
          >
            {report.overdueForeshadowingCount} / {report.longestUnresolvedGap}章
          </div>
        </div>
      </div>

      {/* Word count chart */}
      <div
        className="space-y-2 rounded-lg border p-3.5"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      >
        <div className="flex items-center justify-between text-[11.5px]">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Activity size={13} style={{ color: 'var(--text-muted)' }} />
            章节字数分布（虚线为目标 {report.targetChapterWords.toLocaleString()} 字，点击柱体跳写作台）
          </span>
          <button
            type="button"
            onClick={() => void loadPacing()}
            className="nf-btn-ghost p-1"
            title="刷新看板"
            aria-label="刷新看板"
          >
            <RefreshCw size={11.5} className={isLoading ? 'animate-spin' : undefined} />
          </button>
        </div>

        <div className="pane-scroll overflow-x-auto">
          <svg
            viewBox={`0 0 ${svgW} ${chartH}`}
            className="block h-[152px] w-full min-w-[540px]"
            data-testid="pacing-word-chart"
          >
            <line
              x1={padL}
              y1={padT + innerH}
              x2={svgW - padR}
              y2={padT + innerH}
              stroke="var(--border-subtle)"
              strokeWidth={1}
            />
            <line
              x1={padL}
              y1={targetLineY}
              x2={svgW - padR}
              y2={targetLineY}
              stroke="var(--mark-warm)"
              strokeWidth={1}
              strokeDasharray="4 4"
            />
            <text
              x={padL - 8}
              y={targetLineY + 3}
              textAnchor="end"
              fontSize={9}
              fill="var(--mark-warm)"
            >
              目标
            </text>
            {pts.map((p, idx) => {
              const cx = xFor(idx);
              const barH = Math.max(p.wordCount > 0 ? 3 : 1, (p.wordCount / maxWords) * innerH);
              const y = padT + innerH - barH;
              const fill =
                p.wordCount === 0
                  ? 'var(--border-subtle)'
                  : p.isWordDip
                    ? 'var(--status-warn)'
                    : 'var(--status-info)';
              return (
                <g
                  key={p.chapterId}
                  onClick={() => void jumpToChapter(p.chapterId)}
                  style={{ cursor: 'pointer' }}
                >
                  <title>
                    {`第${p.chapterIndex}章《${p.title}》：${p.wordCount} 字` +
                      (p.foreshadowingPlanted > 0 ? ` · 埋伏笔 ${p.foreshadowingPlanted}` : '') +
                      (p.foreshadowingResolved > 0 ? ` · 收伏笔 ${p.foreshadowingResolved}` : '')}
                  </title>
                  <rect
                    x={cx - barW / 2}
                    y={y}
                    width={barW}
                    height={barH}
                    rx={2.5}
                    fill={fill}
                    opacity={p.wordCount === 0 ? 0.45 : 0.85}
                  />
                  {p.foreshadowingPlanted > 0 && (
                    <circle cx={cx - 3} cy={Math.max(7, y - 6)} r={2.5} fill="var(--mark-warm)" />
                  )}
                  {p.foreshadowingResolved > 0 && (
                    <circle cx={cx + 3} cy={Math.max(7, y - 6)} r={2.5} fill="var(--status-ok)" />
                  )}
                  <text
                    x={cx}
                    y={chartH - 8}
                    textAnchor="middle"
                    fontSize={9}
                    fill="var(--text-muted)"
                  >
                    #{p.chapterIndex}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full" style={{ background: 'var(--mark-warm)' }} />
            埋设伏笔
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-full" style={{ background: 'var(--status-ok)' }} />
            回收伏笔
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm" style={{ background: 'var(--status-warn)' }} />
            低于目标 78%
          </span>
        </div>
      </div>

      {/* Critic score trend chart */}
      <div
        className="space-y-2 rounded-lg border p-3.5"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <span className="font-medium">Critic 质检趋势（满分 {meta.max} 分）</span>
          <div className="flex flex-wrap gap-0.5 rounded-md p-0.5" style={{ background: 'var(--bg-canvas)' }}>
            {(Object.keys(METRIC_META) as MetricMode[]).map((m) => (
              <button
                key={m}
                type="button"
                data-testid={`pacing-metric-${m}`}
                onClick={() => setMetric(m)}
                className="rounded px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                style={{
                  background: metric === m ? 'var(--bg-surface-elevated)' : 'transparent',
                  color: metric === m ? 'var(--text-primary)' : 'var(--text-muted)'
                }}
              >
                {METRIC_META[m].label}
              </button>
            ))}
          </div>
        </div>

        {scorePoints.length === 0 ? (
          <p className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            当前卷暂无带质检评分的章节（运行单章或批量流水线后自动采集）。
          </p>
        ) : (
          <div className="pane-scroll overflow-x-auto">
            <svg
              viewBox={`0 0 ${svgW} ${chartH}`}
              className="block h-[152px] w-full min-w-[540px]"
              data-testid="pacing-critic-chart"
            >
              <line
                x1={padL}
                y1={padT + innerH}
                x2={svgW - padR}
                y2={padT + innerH}
                stroke="var(--border-subtle)"
                strokeWidth={1}
              />
              {passLineY !== null && (
                <>
                  <line
                    x1={padL}
                    y1={passLineY}
                    x2={svgW - padR}
                    y2={passLineY}
                    stroke="var(--status-warn)"
                    strokeWidth={1}
                    strokeDasharray="4 4"
                  />
                  <text
                    x={padL - 8}
                    y={passLineY + 3}
                    textAnchor="end"
                    fontSize={9}
                    fill="var(--status-warn)"
                  >
                    75
                  </text>
                </>
              )}
              <text x={padL - 8} y={padT + 4} textAnchor="end" fontSize={9} fill="var(--text-muted)">
                {meta.max}
              </text>
              {scorePoints.length >= 2 && (
                <path
                  d={linePath}
                  fill="none"
                  stroke={meta.color}
                  strokeWidth={2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {scorePoints.map(({ p, value, x, y }) => (
                <g
                  key={p.chapterId}
                  onClick={() => void jumpToChapter(p.chapterId)}
                  style={{ cursor: 'pointer' }}
                >
                  <title>{`第${p.chapterIndex}章《${p.title}》：${meta.label} ${value}/${meta.max}`}</title>
                  <circle
                    cx={x}
                    cy={y}
                    r={4}
                    fill={p.isScoreDip && metric === 'total' ? 'var(--status-danger)' : meta.color}
                    stroke="var(--bg-surface)"
                    strokeWidth={1.5}
                  />
                  <text x={x} y={Math.max(10, y - 8)} textAnchor="middle" fontSize={9} fill="var(--text-secondary)">
                    {value}
                  </text>
                  <text x={x} y={chartH - 8} textAnchor="middle" fontSize={9} fill="var(--text-muted)">
                    #{p.chapterIndex}
                  </text>
                </g>
              ))}
            </svg>
          </div>
        )}
      </div>

      {/* Anomaly quick jump */}
      {anomalyPoints.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-[11.5px]"
          style={{
            borderColor: 'color-mix(in srgb, var(--status-warn) 35%, transparent)',
            background: 'var(--status-warn-soft)'
          }}
        >
          <span className="inline-flex items-center gap-1 font-medium" style={{ color: 'var(--status-warn)' }}>
            <AlertTriangle size={12} />
            需关注章节：
          </span>
          {anomalyPoints.map((p) => (
            <button
              key={p.chapterId}
              type="button"
              onClick={() => void jumpToChapter(p.chapterId)}
              className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
            >
              第{p.chapterIndex}章
              {p.isWordDip && <Badge tone="warn">偏短</Badge>}
              {p.isScoreDip && <Badge tone="danger">低分</Badge>}
            </button>
          ))}
        </div>
      )}

      {/* 2D Chapter × Character / Foreshadowing / Beta Heatmap Matrix */}
      <div
        className="space-y-2 rounded-lg border p-3.5"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        data-testid="pacing-matrix-grid"
      >
        <div className="flex items-center justify-between text-[11.5px]">
          <span className="font-medium">二维规划矩阵（章节 × 字数 / 伏笔 / 追读力热力图）</span>
          <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            悬停格子查看详情，点击章号直跳写作台
          </span>
        </div>
        <div className="pane-scroll overflow-x-auto">
          <table className="w-full min-w-[480px] border-collapse text-[10.5px]">
            <thead>
              <tr style={{ color: 'var(--text-muted)' }}>
                <th className="py-1 pr-2 text-left font-medium">维度</th>
                {pts.map((p) => (
                  <th key={p.chapterId} className="px-0.5 py-1 text-center font-mono-data font-normal">
                    <button
                      type="button"
                      onClick={() => void jumpToChapter(p.chapterId)}
                      className="hover:underline"
                    >
                      {p.chapterIndex}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="py-1 pr-2 font-medium" style={{ color: 'var(--text-secondary)' }}>字数</td>
                {pts.map((p) => {
                  const alpha = Math.min(0.85, Math.max(0.08, p.wordRatio * 0.65));
                  return (
                    <td key={p.chapterId} className="px-0.5 py-1 text-center">
                      <span
                        title={`第${p.chapterIndex}章 ${p.wordCount}字`}
                        className="inline-block h-4 w-5 rounded-sm"
                        style={{
                          background: p.wordCount > 0 ? `color-mix(in srgb, var(--accent) ${Math.round(alpha * 100)}%, transparent)` : 'var(--bg-surface-active)'
                        }}
                      />
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="py-1 pr-2 font-medium" style={{ color: 'var(--text-secondary)' }}>质检</td>
                {pts.map((p) => {
                  const bg =
                    p.criticScore === null
                      ? 'var(--bg-surface-active)'
                      : p.criticScore >= 85
                        ? 'var(--status-ok)'
                        : p.criticScore >= 75
                          ? 'var(--status-info)'
                          : 'var(--status-warn)';
                  return (
                    <td key={p.chapterId} className="px-0.5 py-1 text-center">
                      <span
                        title={`第${p.chapterIndex}章 质检 ${p.criticScore ?? '—'}`}
                        className="inline-block h-4 w-5 rounded-sm"
                        style={{ background: bg, opacity: p.criticScore === null ? 0.5 : 0.8 }}
                      />
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="py-1 pr-2 font-medium" style={{ color: 'var(--text-secondary)' }}>追读</td>
                {pts.map((p) => {
                  const s = p.betaReaderScore ?? null;
                  const bg =
                    s === null
                      ? 'var(--bg-surface-active)'
                      : s >= 80
                        ? 'var(--status-ok)'
                        : s >= 65
                          ? 'var(--status-warn)'
                          : 'var(--status-danger)';
                  return (
                    <td key={p.chapterId} className="px-0.5 py-1 text-center">
                      <span
                        title={`第${p.chapterIndex}章 Beta追读 ${s ?? '—'}`}
                        className="inline-block h-4 w-5 rounded-sm"
                        style={{ background: bg, opacity: s === null ? 0.5 : 0.8 }}
                      />
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="py-1 pr-2 font-medium" style={{ color: 'var(--text-secondary)' }}>伏笔</td>
                {pts.map((p) => {
                  const total = p.foreshadowingPlanted + p.foreshadowingResolved;
                  return (
                    <td key={p.chapterId} className="px-0.5 py-1 text-center font-mono-data">
                      <span
                        title={`埋 ${p.foreshadowingPlanted} / 收 ${p.foreshadowingResolved}`}
                        className="inline-flex h-4 w-5 items-center justify-center rounded-sm text-[9px]"
                        style={{
                          background: total > 0 ? 'var(--mark-warm-soft)' : 'var(--bg-surface-active)',
                          color: total > 0 ? 'var(--mark-warm)' : 'var(--text-muted)'
                        }}
                      >
                        {total > 0 ? total : '·'}
                      </span>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="py-1 pr-2 font-medium" style={{ color: 'var(--text-secondary)' }}>角色</td>
                {pts.map((p) => {
                  const ch = chapterMetaById.get(p.chapterId);
                  let names: string[] = [];
                  try {
                    const parsed = JSON.parse(ch?.featuredCharactersJson ?? '[]');
                    if (Array.isArray(parsed)) names = parsed.filter((s): s is string => typeof s === 'string');
                  } catch {
                    names = [];
                  }
                  return (
                    <td key={p.chapterId} className="px-0.5 py-1 text-center font-mono-data">
                      <span
                        title={names.length > 0 ? `出场：${names.join('、')}` : '未登记出场角色'}
                        className="inline-flex h-4 w-5 items-center justify-center rounded-sm text-[9px]"
                        style={{
                          background: names.length > 0 ? 'var(--status-info-soft, var(--bg-surface-active))' : 'var(--bg-surface-active)',
                          color: names.length > 0 ? 'var(--status-info)' : 'var(--text-muted)'
                        }}
                      >
                        {names.length > 0 ? names.length : '·'}
                      </span>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td className="py-1 pr-2 font-medium" style={{ color: 'var(--text-secondary)' }}>视角</td>
                {pts.map((p) => {
                  const povShort =
                    povMode === 'first_person' ? '一' : povMode === 'third_omniscient' ? '全' : '限';
                  return (
                    <td key={p.chapterId} className="px-0.5 py-1 text-center">
                      <span
                        title={`视角模式：${povMode}`}
                        className="inline-flex h-4 w-5 items-center justify-center rounded-sm text-[9px]"
                        style={{
                          background: 'var(--bg-surface-active)',
                          color: 'var(--text-secondary)'
                        }}
                      >
                        {povShort}
                      </span>
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <StoryCanvasPanel volumeId={volumeId} />
    </div>
  );
}
