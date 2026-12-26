import { useState } from 'react';
import type { ProviderType } from '@shared/types/domain';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { formatCacheHitRate } from '@shared/utils/usageMetrics';
import { UsageBreakdownPanel } from './UsageBreakdownPanel';
import { formatDurationCompact } from './factoryShared';

export function BudgetPricingPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const pricing = useWorkspaceStore((s) => s.pricing);
  const todayUsage = useWorkspaceStore((s) => s.todayUsage);
  const totalUsage = useWorkspaceStore((s) => s.totalUsage);
  const usageLogs = useWorkspaceStore((s) => s.usageLogs);
  const refreshAiConfig = useWorkspaceStore((s) => s.refreshAiConfig);

  const [priceProvType, setPriceProvType] = useState<ProviderType>('deepseek');
  const [pricePattern, setPricePattern] = useState('');
  const [priceIn, setPriceIn] = useState(0.3);
  const [priceCachedIn, setPriceCachedIn] = useState(0.006);
  const [priceOut, setPriceOut] = useState(1.2);

  const handleSavePricing = async () => {
    if (!pricePattern.trim()) {
      pushToast('warn', '请输入模型匹配名（例如 gemini-4-hydrogen）');
      return;
    }
    try {
      await getApi().savePricing({
        providerType: priceProvType,
        modelPattern: pricePattern.trim(),
        pricing: {
          inputPerMillionUsd: priceIn,
          cachedInputPerMillionUsd: priceCachedIn,
          outputPerMillionUsd: priceOut
        }
      });
      await refreshAiConfig();
      setPricePattern('');
      pushToast('ok', '自定义模型单价已保存');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <section className="grid grid-cols-1 gap-5 xl:grid-cols-[1.35fr_1fr]">
      <div className="nf-panel space-y-4 p-5">
        <div
          className="flex items-center justify-between border-b pb-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <h2 className="text-[14px] font-semibold tracking-[-0.01em]">费用统计与调用日志</h2>
          <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            最近 {usageLogs.length} 条
          </span>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div
            className="rounded-md border px-3.5 py-3"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
            data-testid="usage-kpi-today"
          >
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              今日花费
            </div>
            <div className="font-mono-data mt-1 text-[20px] font-semibold tracking-tight">
              ${todayUsage.totalCostUsd.toFixed(4)}
            </div>
            <div
              className="font-mono-data mt-0.5 text-[10.5px]"
              style={{ color: 'var(--text-muted)' }}
              title={
                todayUsage.promptTokens > 0
                  ? `输入 ${todayUsage.promptTokens.toLocaleString()} t · 缓存 ${todayUsage.cachedTokens.toLocaleString()} t`
                  : '暂无输入 Token 记录'
              }
            >
              {todayUsage.totalCalls} 次 · {todayUsage.totalTokens.toLocaleString()} t · 缓存{' '}
              {formatCacheHitRate(todayUsage.cacheHitRate)}
            </div>
          </div>
          <div
            className="rounded-md border px-3.5 py-3"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
            data-testid="usage-kpi-total"
          >
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              累计总花费
            </div>
            <div className="font-mono-data mt-1 text-[20px] font-semibold tracking-tight">
              ${totalUsage.totalCostUsd.toFixed(4)}
            </div>
            <div
              className="font-mono-data mt-0.5 text-[10.5px]"
              style={{ color: 'var(--text-muted)' }}
              title={
                totalUsage.promptTokens > 0
                  ? `输入 ${totalUsage.promptTokens.toLocaleString()} t · 缓存 ${totalUsage.cachedTokens.toLocaleString()} t`
                  : '暂无输入 Token 记录'
              }
            >
              {totalUsage.totalCalls} 次 · {totalUsage.totalTokens.toLocaleString()} t · 缓存{' '}
              {formatCacheHitRate(totalUsage.cacheHitRate)}
            </div>
          </div>
        </div>

        <UsageBreakdownPanel />

        <div
          className="pane-scroll max-h-56 overflow-auto rounded-md border"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <table className="w-full text-left text-[11px]" data-testid="usage-logs-table">
            <thead style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}>
              <tr>
                <th className="px-2 py-1.5 font-medium">角色</th>
                <th className="px-2 py-1.5 font-medium">模型</th>
                <th className="px-2 py-1.5 font-medium">状态</th>
                <th className="px-2 py-1.5 text-right font-medium">耗时</th>
                <th className="px-2 py-1.5 text-right font-medium">Tokens</th>
                <th className="px-2 py-1.5 text-right font-medium">思考</th>
                <th className="px-2 py-1.5 text-right font-medium">USD</th>
              </tr>
            </thead>
            <tbody className="font-mono-data">
              {usageLogs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="p-4 text-center" style={{ color: 'var(--text-muted)' }}>
                    暂无调用记录
                  </td>
                </tr>
              ) : (
                usageLogs.map((log) => (
                  <tr
                    key={log.id}
                    className="border-t"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <td className="px-2 py-1.5">{log.agentRole}</td>
                    <td className="max-w-[7.5rem] truncate px-2 py-1.5" title={log.model}>
                      {log.model}
                    </td>
                    <td
                      className="whitespace-nowrap px-2 py-1.5"
                      style={{ color: log.success ? 'var(--status-ok)' : 'var(--status-danger)' }}
                      title={log.errorCode ?? 'OK'}
                    >
                      {log.success ? 'OK' : log.errorCode || 'ERR'}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right">
                      {formatDurationCompact(log.durationMs)}
                    </td>
                    <td className="px-2 py-1.5 text-right">{log.totalTokens}</td>
                    <td
                      className="px-2 py-1.5 text-right"
                      style={{
                        color:
                          log.reasoningTokens > 0 ? 'var(--mark-warm)' : 'var(--text-muted)'
                      }}
                    >
                      {log.reasoningTokens}
                    </td>
                    <td className="px-2 py-1.5 text-right">${log.costUsd.toFixed(5)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="nf-panel space-y-4 p-5">
        <div className="border-b pb-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <h2 className="text-[14px] font-semibold tracking-[-0.01em]">
            自定义模型单价（USD / 百万 Token）
          </h2>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <select
            className="nf-input px-2.5 py-1.5 text-xs"
            value={priceProvType}
            onChange={(e) => setPriceProvType(e.target.value as ProviderType)}
          >
            <option value="deepseek">deepseek</option>
            <option value="gemini">gemini</option>
            <option value="openai">openai</option>
            <option value="openrouter">openrouter</option>
            <option value="siliconflow">siliconflow</option>
            <option value="ollama">ollama</option>
            <option value="openai_compatible">openai_compatible</option>
          </select>
          <input
            className="nf-input font-mono-data px-2.5 py-1.5 text-xs"
            placeholder="模型匹配名（如 my-model*）"
            value={pricePattern}
            onChange={(e) => setPricePattern(e.target.value)}
          />
          <input
            type="number"
            step="0.001"
            min={0}
            className="nf-input font-mono-data px-2.5 py-1.5 text-xs"
            placeholder="输入价 ($/M)"
            title="输入价（未命中缓存）USD / 1M Tokens"
            value={priceIn}
            onChange={(e) => setPriceIn(Number(e.target.value) || 0)}
          />
          <input
            type="number"
            step="0.001"
            min={0}
            className="nf-input font-mono-data px-2.5 py-1.5 text-xs"
            placeholder="缓存输入价 ($/M)"
            title="缓存命中输入价 USD / 1M Tokens"
            value={priceCachedIn}
            onChange={(e) => setPriceCachedIn(Number(e.target.value) || 0)}
          />
          <input
            type="number"
            step="0.001"
            min={0}
            className="nf-input font-mono-data col-span-2 px-2.5 py-1.5 text-xs"
            placeholder="输出价 ($/M)"
            title="输出价 USD / 1M Tokens"
            value={priceOut}
            onChange={(e) => setPriceOut(Number(e.target.value) || 0)}
          />
        </div>
        <button
          type="button"
          onClick={() => void handleSavePricing()}
          className="nf-btn-secondary w-full py-1.5 text-xs"
        >
          保存 / 覆盖单价
        </button>

        <div
          className="pane-scroll max-h-44 overflow-y-auto rounded-md border"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <table className="w-full text-left text-[11px]">
            <thead style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}>
              <tr>
                <th className="px-2.5 py-1.5 font-medium">供应商</th>
                <th className="px-2.5 py-1.5 font-medium">模式</th>
                <th className="px-2.5 py-1.5 text-right font-medium">入 / 缓 / 出 ($)</th>
              </tr>
            </thead>
            <tbody className="font-mono-data">
              {pricing.map((p) => (
                <tr
                  key={`${p.providerType}-${p.modelPattern}`}
                  className="border-t"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <td className="px-2.5 py-1">{p.providerType}</td>
                  <td className="px-2.5 py-1">{p.modelPattern}</td>
                  <td className="px-2.5 py-1 text-right">
                    {p.pricing.inputPerMillionUsd} / {p.pricing.cachedInputPerMillionUsd ?? 0} /{' '}
                    {p.pricing.outputPerMillionUsd}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
