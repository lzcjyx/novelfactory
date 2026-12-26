import { useEffect, useMemo, useState } from 'react';
import { RotateCw } from 'lucide-react';
import type { UsageRoleBreakdown, UsageRoleKey, UsageSummary } from '@shared/types/domain';
import {
  CORE_USAGE_ROLES,
  USAGE_ROLE_META,
  compareUsageRoles,
  createEmptyUsageSummary,
  formatCacheHitRate
} from '@shared/utils/usageMetrics';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';

type BreakdownScope = 'total' | 'today' | 'book';

function buildEmptyRoleRow(role: UsageRoleKey): UsageRoleBreakdown {
  return {
    role,
    totalCalls: 0,
    failedCalls: 0,
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    cacheHitRate: null
  };
}

function getRoleLabel(role: string): string {
  const meta = USAGE_ROLE_META[role as UsageRoleKey];
  return meta ? meta.label : role;
}

function formatCostCompact(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd === 0) return '$0.0000';
  if (costUsd < 0.0001) return `$${costUsd.toFixed(6)}`;
  return `$${costUsd.toFixed(4)}`;
}

function formatShare(part: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(part) || part <= 0) {
    return '—';
  }
  return `${((part / total) * 100).toFixed(1)}%`;
}

export function UsageBreakdownPanel() {
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const activeBookTitle = useWorkspaceStore((s) => s.bookState?.book.title ?? null);
  const todayUsage = useWorkspaceStore((s) => s.todayUsage);
  const totalUsage = useWorkspaceStore((s) => s.totalUsage);
  const bookUsage = useWorkspaceStore((s) => s.bookUsage);
  const refreshUsage = useWorkspaceStore((s) => s.refreshUsage);

  const [scope, setScope] = useState<BreakdownScope>('total');
  const [isRefreshing, setIsRefreshing] = useState(false);

  useEffect(() => {
    if (scope === 'book' && !activeBookId) {
      setScope('total');
    }
  }, [scope, activeBookId]);

  const activeSummary: UsageSummary =
    scope === 'today'
      ? todayUsage
      : scope === 'book'
        ? (bookUsage ?? createEmptyUsageSummary())
        : totalUsage;

  const rows = useMemo(() => {
    const byRole = new Map<string, UsageRoleBreakdown>();
    for (const coreRole of CORE_USAGE_ROLES) {
      byRole.set(coreRole, buildEmptyRoleRow(coreRole));
    }
    for (const item of activeSummary.byRole) {
      if (byRole.has(item.role) || item.totalCalls > 0) {
        byRole.set(item.role, item);
      }
    }
    return [...byRole.values()].sort((a, b) => compareUsageRoles(a.role, b.role));
  }, [activeSummary.byRole]);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await refreshUsage();
    } finally {
      setIsRefreshing(false);
    }
  };

  return (
    <div className="space-y-2.5" data-testid="usage-role-breakdown-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            按角色拆分与缓存命中率
          </span>
          {scope === 'book' && activeBookTitle && (
            <span
              className="max-w-[10rem] truncate text-[10.5px]"
              style={{ color: 'var(--text-muted)' }}
              title={activeBookTitle}
            >
              《{activeBookTitle}》
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div
            className="flex items-center gap-0.5 rounded-md p-0.5"
            style={{ background: 'var(--bg-canvas)' }}
          >
            {(
              [
                { id: 'total', label: '累计', disabled: false },
                { id: 'today', label: '今日', disabled: false },
                { id: 'book', label: '当前书', disabled: !activeBookId }
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={opt.disabled}
                data-testid={`usage-scope-${opt.id}`}
                onClick={() => setScope(opt.id)}
                className="rounded-[4px] px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-40"
                style={{
                  background:
                    scope === opt.id ? 'var(--bg-surface-elevated)' : 'transparent',
                  color:
                    scope === opt.id ? 'var(--text-primary)' : 'var(--text-muted)'
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={isRefreshing}
            onClick={() => void handleRefresh()}
            data-testid="refresh-usage-btn"
            className="nf-btn-ghost inline-flex h-6 w-6 items-center justify-center"
            title="刷新费用统计"
            aria-label="刷新费用统计"
          >
            <RotateCw size={11} className={isRefreshing ? 'animate-spin' : undefined} />
          </button>
        </div>
      </div>

      <div
        className="pane-scroll overflow-x-auto rounded-md border"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <table
          className="w-full text-left text-[11px]"
          data-testid="usage-role-breakdown-table"
        >
          <thead style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}>
            <tr>
              <th className="px-2.5 py-1.5 font-medium">角色</th>
              <th className="px-2 py-1.5 text-right font-medium">调用</th>
              <th className="px-2 py-1.5 text-right font-medium">Tokens</th>
              <th className="px-2 py-1.5 text-right font-medium">缓存命中</th>
              <th className="px-2 py-1.5 text-right font-medium">花费</th>
              <th className="px-2.5 py-1.5 text-right font-medium">占比</th>
            </tr>
          </thead>
          <tbody className="font-mono-data">
            {rows.map((row) => {
              const ratePct =
                row.cacheHitRate !== null
                  ? Math.max(0, Math.min(100, row.cacheHitRate * 100))
                  : 0;
              const isOverReported = row.cachedTokens > row.promptTokens;
              const cacheTooltip =
                row.promptTokens > 0
                  ? `输入 ${row.promptTokens.toLocaleString()} t · 缓存命中 ${row.cachedTokens.toLocaleString()} t${
                      isOverReported ? '（原始缓存值高于输入，命中率已封顶 100%）' : ''
                    }`
                  : '无输入 Token 记录';
              const tokenTooltip = `输入 ${row.promptTokens.toLocaleString()} · 缓存 ${row.cachedTokens.toLocaleString()} · 输出 ${row.completionTokens.toLocaleString()} · 思考 ${row.reasoningTokens.toLocaleString()}`;
              const isMuted = row.totalCalls === 0;
              return (
                <tr
                  key={row.role}
                  data-testid={`usage-role-row-${row.role}`}
                  className="border-t"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    color: isMuted ? 'var(--text-muted)' : 'var(--text-primary)'
                  }}
                >
                  <td className="whitespace-nowrap px-2.5 py-1.5 font-sans text-[11px]">
                    {getRoleLabel(row.role)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right">
                    <span>{row.totalCalls}</span>
                    {row.failedCalls > 0 && (
                      <span
                        className="ml-1 text-[10px]"
                        style={{ color: 'var(--status-danger)' }}
                        title={`失败 ${row.failedCalls} 次`}
                      >
                        ({row.failedCalls}败)
                      </span>
                    )}
                  </td>
                  <td
                    className="whitespace-nowrap px-2 py-1.5 text-right"
                    title={tokenTooltip}
                  >
                    {row.totalTokens.toLocaleString()}
                  </td>
                  <td
                    className="whitespace-nowrap px-2 py-1.5 text-right"
                    title={cacheTooltip}
                  >
                    <div className="inline-flex items-center justify-end gap-1.5">
                      <span
                        className="hidden h-[3px] w-10 overflow-hidden rounded-full sm:inline-block"
                        style={{ background: 'var(--border-subtle)' }}
                      >
                        {row.cacheHitRate !== null && (
                          <span
                            className="block h-full rounded-full transition-[width] duration-200"
                            style={{
                              width: `${ratePct}%`,
                              background:
                                ratePct >= 50 ? 'var(--status-ok)' : 'var(--status-info)'
                            }}
                          />
                        )}
                      </span>
                      <span
                        className="inline-block min-w-[3.1rem]"
                        data-testid={`usage-role-cache-${row.role}`}
                        style={{
                          color:
                            row.cacheHitRate === null
                              ? 'var(--text-muted)'
                              : ratePct >= 50
                                ? 'var(--status-ok)'
                                : 'var(--text-secondary)'
                        }}
                      >
                        {formatCacheHitRate(row.cacheHitRate)}
                      </span>
                    </div>
                  </td>
                  <td
                    className="whitespace-nowrap px-2 py-1.5 text-right"
                    data-testid={`usage-role-cost-${row.role}`}
                    title={`$${row.totalCostUsd.toFixed(8)}`}
                  >
                    {formatCostCompact(row.totalCostUsd)}
                  </td>
                  <td
                    className="whitespace-nowrap px-2.5 py-1.5 text-right"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {formatShare(row.totalCostUsd, activeSummary.totalCostUsd)}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot
            className="font-mono-data border-t font-medium"
            style={{
              borderColor: 'var(--border-strong)',
              background: 'var(--bg-rail)',
              color: 'var(--text-primary)'
            }}
          >
            <tr data-testid="usage-role-total-row">
              <td className="px-2.5 py-1.5 font-sans text-[11px]">合计</td>
              <td className="whitespace-nowrap px-2 py-1.5 text-right">
                {activeSummary.totalCalls}
                {activeSummary.failedCalls > 0 && (
                  <span
                    className="ml-1 text-[10px] font-normal"
                    style={{ color: 'var(--status-danger)' }}
                  >
                    ({activeSummary.failedCalls}败)
                  </span>
                )}
              </td>
              <td
                className="whitespace-nowrap px-2 py-1.5 text-right"
                title={`输入 ${activeSummary.promptTokens.toLocaleString()} · 缓存 ${activeSummary.cachedTokens.toLocaleString()} · 输出 ${activeSummary.completionTokens.toLocaleString()} · 思考 ${activeSummary.reasoningTokens.toLocaleString()}`}
              >
                {activeSummary.totalTokens.toLocaleString()}
              </td>
              <td
                className="whitespace-nowrap px-2 py-1.5 text-right"
                data-testid="usage-role-total-cache"
                title={
                  activeSummary.promptTokens > 0
                    ? `总输入 ${activeSummary.promptTokens.toLocaleString()} t · 总缓存 ${activeSummary.cachedTokens.toLocaleString()} t`
                    : '无输入 Token 记录'
                }
                style={{
                  color:
                    activeSummary.cacheHitRate === null
                      ? 'var(--text-muted)'
                      : activeSummary.cacheHitRate >= 0.5
                        ? 'var(--status-ok)'
                        : 'var(--text-secondary)'
                }}
              >
                {formatCacheHitRate(activeSummary.cacheHitRate)}
              </td>
              <td
                className="whitespace-nowrap px-2 py-1.5 text-right"
                data-testid="usage-role-total-cost"
              >
                {formatCostCompact(activeSummary.totalCostUsd)}
              </td>
              <td className="whitespace-nowrap px-2.5 py-1.5 text-right">
                {activeSummary.totalCostUsd > 0 ? '100.0%' : '—'}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
