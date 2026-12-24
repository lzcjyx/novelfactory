import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Cpu,
  Download,
  KeyRound,
  ListFilter,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Save,
  Sparkles,
  Trash2,
  Wifi
} from 'lucide-react';
import { DEFAULT_PROVIDER_ENDPOINTS, supportsEmbeddings } from '@shared/contracts/ai';
import type { ResumePipelineAction } from '@shared/contracts/pipeline';
import type {
  AgentRole,
  AgentRouteConfig,
  ModelBinding,
  PipelineStage,
  ProviderType,
  ThinkingLevelOption,
  ThinkingOptions
} from '@shared/types/domain';
import {
  ApprovalBadge,
  Badge,
  RunStatusBadge
} from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const STAGES: ReadonlyArray<{ id: PipelineStage; label: string }> = [
  { id: 'beat', label: '1. 节拍编排' },
  { id: 'assemble', label: '2. 记忆装配' },
  { id: 'write', label: '3. 流式写稿' },
  { id: 'critic', label: '4. 质检门禁' },
  { id: 'extract', label: '5. 状态落库' }
];

const AGENT_ROLES: ReadonlyArray<{ role: AgentRole; label: string; hint: string }> = [
  { role: 'architect', label: 'Architect 策划师', hint: '世界观/总纲/卷纲' },
  { role: 'planner', label: 'Planner 分镜师', hint: '细纲拆节拍' },
  { role: 'writer', label: 'Writer 写手', hint: '流式正文生成' },
  { role: 'critic', label: 'Critic 审计官', hint: '逻辑/OOC/文风质检' },
  { role: 'extractor', label: 'Extractor 档案员', hint: '增量状态与摘要' }
];

type ThinkingModeValue = '' | 'off' | 'on' | ThinkingLevelOption;

interface RouteDraftEntry {
  primaryProviderId: string;
  primaryModel: string;
  primaryThinkingMode: ThinkingModeValue;
  primaryTemperature?: number;
  primaryMaxOutputTokens?: number;
  primaryThinking?: ThinkingOptions;
  fallbackProviderId: string;
  fallbackModel: string;
  fallbackTemperature?: number;
  fallbackMaxOutputTokens?: number;
  fallbackThinking?: ThinkingOptions;
}

function thinkingToMode(thinking?: ThinkingOptions): ThinkingModeValue {
  if (!thinking) return '';
  if (thinking.enabled === false) return 'off';
  if (thinking.level) return thinking.level;
  if (thinking.enabled === true || thinking.budgetTokens !== undefined) return 'on';
  return '';
}

function modeToThinking(
  mode: ThinkingModeValue,
  existing?: ThinkingOptions
): ThinkingOptions | undefined {
  if (mode === '') return undefined;
  if (mode === 'off') return { enabled: false };
  if (mode === 'on') {
    return {
      enabled: true,
      ...(existing?.budgetTokens !== undefined ? { budgetTokens: existing.budgetTokens } : {})
    };
  }
  return {
    enabled: true,
    level: mode,
    ...(existing?.budgetTokens !== undefined ? { budgetTokens: existing.budgetTokens } : {})
  };
}

function formatDurationCompact(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '-';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function FactoryView() {
  const { pushToast, setShowExportModal } = useAppStore();
  const {
    bookState,
    providers,
    modelsByProvider,
    loadingModelsByProvider,
    modelFetchErrorByProvider,
    routes,
    pricing,
    embeddingStatus,
    runtimeSettings,
    todayUsage,
    totalUsage,
    usageLogs,
    liveRun,
    liveStage,
    reasoningLogs,
    eventLogs,
    refreshActiveBook,
    refreshAiConfig,
    fetchProviderModels,
    clearProviderModels,
    refreshUsage,
    clearStreamingLogs
  } = useWorkspaceStore();

  // Batch runner state
  const [selectedVolId, setSelectedVolId] = useState('');
  const [startCh, setStartCh] = useState(1);
  const [endCh, setEndCh] = useState(2);
  const [passThreshold, setPassThreshold] = useState(75);
  const [maxRetries, setMaxRetries] = useState(1);
  const [inputBudgetTokens, setInputBudgetTokens] = useState(16000);
  const [newBudgetLimit, setNewBudgetLimit] = useState('');
  const [criticFeedback, setCriticFeedback] = useState('');
  const [isStarting, setIsStarting] = useState(false);
  const [isResuming, setIsResuming] = useState(false);

  // Provider form
  const [provId, setProvId] = useState('');
  const [provName, setProvName] = useState('');
  const [provType, setProvType] = useState<ProviderType>('deepseek');
  const [provBaseUrl, setProvBaseUrl] = useState<string>('https://api.deepseek.com');
  const [provApiKey, setProvApiKey] = useState('');
  const [provTimeoutMs, setProvTimeoutMs] = useState(180000);
  const [provEnabled, setProvEnabled] = useState(true);

  // Route draft map
  const [routeDrafts, setRouteDrafts] = useState<Record<AgentRole, RouteDraftEntry>>({
    architect: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: '', fallbackProviderId: '', fallbackModel: '' },
    planner: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: 'off', fallbackProviderId: '', fallbackModel: '' },
    writer: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: '', fallbackProviderId: '', fallbackModel: '' },
    critic: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: 'low', fallbackProviderId: '', fallbackModel: '' },
    extractor: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: 'off', fallbackProviderId: '', fallbackModel: '' }
  });
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [manualPrimary, setManualPrimary] = useState<Partial<Record<AgentRole, boolean>>>({});
  const [manualFallback, setManualFallback] = useState<Partial<Record<AgentRole, boolean>>>({});
  const [manualEmbedding, setManualEmbedding] = useState(false);
  const [isFetchingAllModels, setIsFetchingAllModels] = useState(false);

  // Embedding binding draft
  const [embProviderId, setEmbProviderId] = useState('');
  const [embModel, setEmbModel] = useState('BAAI/bge-m3');

  // Runtime cooldown / throttling draft
  const [sessionLimitCooldownDraft, setSessionLimitCooldownDraft] = useState('5000');
  const [interStageDelayDraft, setInterStageDelayDraft] = useState('0');
  const [isSavingRuntimeSettings, setIsSavingRuntimeSettings] = useState(false);

  // Pricing draft
  const [priceProvType, setPriceProvType] = useState<ProviderType>('deepseek');
  const [pricePattern, setPricePattern] = useState('');
  const [priceIn, setPriceIn] = useState(0.3);
  const [priceCachedIn, setPriceCachedIn] = useState(0.006);
  const [priceOut, setPriceOut] = useState(1.2);

  useEffect(() => {
    if (!bookState || bookState.volumes.length === 0) {
      if (selectedVolId) setSelectedVolId('');
      return;
    }
    if (!bookState.volumes.some((v) => v.id === selectedVolId)) {
      const vol = bookState.volumes[0]!;
      setSelectedVolId(vol.id);
      const chs = bookState.chapters
        .filter((c) => c.volumeId === vol.id)
        .sort((a, b) => a.chapterIndex - b.chapterIndex);
      if (chs.length > 0) {
        setStartCh(chs[0]!.chapterIndex);
        setEndCh(chs[chs.length - 1]!.chapterIndex);
      }
    }
  }, [bookState, selectedVolId]);

  const embeddingProviders = useMemo(
    () => providers.filter((p) => supportsEmbeddings(p.providerType)),
    [providers]
  );

  useEffect(() => {
    const providerIdSet = new Set(providers.map((p) => p.id));
    setRouteDrafts((prev) => {
      const next = { ...prev };
      for (const r of routes) {
        next[r.role] = {
          primaryProviderId: providerIdSet.has(r.primary.providerId) ? r.primary.providerId : '',
          primaryModel: r.primary.model,
          primaryThinkingMode: thinkingToMode(r.primary.thinking),
          primaryTemperature: r.primary.temperature,
          primaryMaxOutputTokens: r.primary.maxOutputTokens,
          primaryThinking: r.primary.thinking,
          fallbackProviderId:
            r.fallback && providerIdSet.has(r.fallback.providerId) ? r.fallback.providerId : '',
          fallbackModel: r.fallback?.model ?? '',
          fallbackTemperature: r.fallback?.temperature,
          fallbackMaxOutputTokens: r.fallback?.maxOutputTokens,
          fallbackThinking: r.fallback?.thinking
        };
      }
      const defaultPid = providers[0]?.id ?? '';
      for (const role of Object.keys(next) as AgentRole[]) {
        if (next[role].primaryProviderId && !providerIdSet.has(next[role].primaryProviderId)) {
          next[role] = { ...next[role], primaryProviderId: defaultPid };
        } else if (!next[role].primaryProviderId && defaultPid) {
          next[role] = { ...next[role], primaryProviderId: defaultPid };
        }
        if (next[role].fallbackProviderId && !providerIdSet.has(next[role].fallbackProviderId)) {
          next[role] = { ...next[role], fallbackProviderId: '' };
        }
      }
      return next;
    });
  }, [routes, providers]);

  useEffect(() => {
    if (
      embeddingStatus?.binding &&
      embeddingProviders.some((p) => p.id === embeddingStatus.binding?.providerId)
    ) {
      setEmbProviderId(embeddingStatus.binding.providerId);
      setEmbModel(embeddingStatus.binding.model);
    } else if (embProviderId && !embeddingProviders.some((p) => p.id === embProviderId)) {
      setEmbProviderId(embeddingProviders[0]?.id ?? '');
    } else if (!embProviderId && embeddingProviders.length > 0 && embeddingStatus?.binding === null) {
      setEmbProviderId(embeddingProviders[0]!.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embeddingStatus, embeddingProviders]);

  useEffect(() => {
    setSessionLimitCooldownDraft(String(runtimeSettings.sessionLimitCooldownMs));
    setInterStageDelayDraft(String(runtimeSettings.interStageDelayMs));
  }, [runtimeSettings.sessionLimitCooldownMs, runtimeSettings.interStageDelayMs]);

  const activeVolume = useMemo(
    () => bookState?.volumes.find((v) => v.id === selectedVolId) ?? null,
    [bookState?.volumes, selectedVolId]
  );

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = provId.trim() || `${provType}-${Date.now().toString(36)}`;
    if (!provName.trim()) {
      pushToast('warn', '请输入供应商名称');
      return;
    }
    try {
      await getApi().saveProvider({
        id,
        name: provName.trim(),
        providerType: provType,
        baseUrl: provBaseUrl.trim() || null,
        apiKey: provApiKey.trim() ? provApiKey.trim() : undefined,
        timeoutMs: Math.max(1000, Math.min(600_000, Math.trunc(provTimeoutMs) || 180000)),
        isEnabled: provEnabled
      });
      clearProviderModels(id);
      await refreshAiConfig();
      const savedName = provName.trim();
      setProvId('');
      setProvName('');
      setProvApiKey('');
      setProvTimeoutMs(180000);
      setProvEnabled(true);
      pushToast('ok', `已加密保存供应商「${savedName}」（Windows DPAPI safeStorage）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleDeleteProvider = async (providerId: string) => {
    try {
      await getApi().deleteProvider({ providerId });
      clearProviderModels(providerId);
      await refreshAiConfig();
      pushToast('info', '已删除供应商配置');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleFetchModels = async (
    providerId: string,
    target?:
      | { kind: 'primary'; role: AgentRole }
      | { kind: 'fallback'; role: AgentRole }
      | { kind: 'embedding' }
  ) => {
    if (!providerId) {
      pushToast('warn', '请先选择供应商');
      return;
    }
    const res = await fetchProviderModels(providerId);
    if (res.stale) {
      return;
    }
    if (!res.ok) {
      pushToast('danger', `获取模型失败：${res.errorMessage ?? res.errorCode ?? '未知错误'}`);
      return;
    }
    if (target?.kind === 'primary') {
      setManualPrimary((prev) => ({ ...prev, [target.role]: false }));
      if (res.models.length > 0) {
        const firstModelId = res.models[0]!.id;
        setRouteDrafts((prev) =>
          prev[target.role].primaryModel.trim()
            ? prev
            : {
                ...prev,
                [target.role]: { ...prev[target.role], primaryModel: firstModelId }
              }
        );
      }
    } else if (target?.kind === 'fallback') {
      setManualFallback((prev) => ({ ...prev, [target.role]: false }));
    } else if (target?.kind === 'embedding') {
      setManualEmbedding(false);
      const firstEmbed = res.models.find((m) => m.isEmbedding);
      if (firstEmbed) {
        setEmbModel((prev) => (prev.trim() ? prev : firstEmbed.id));
      }
    }
    if (res.models.length === 0) {
      pushToast('warn', '接口已响应，但未返回任何模型，可切换手动输入。');
    } else {
      pushToast('ok', `已获取 ${res.models.length} 个可用模型（${res.latencyMs}ms）`);
    }
  };

  const handleFetchAllModels = async () => {
    const enabled = providers.filter((p) => p.isEnabled);
    if (enabled.length === 0) {
      pushToast('warn', '暂无已启用的供应商');
      return;
    }
    setIsFetchingAllModels(true);
    try {
      const results = await Promise.all(
        enabled.map((p) => fetchProviderModels(p.id))
      );
      const freshResults = results.filter((r) => !r.stale);
      if (freshResults.length === 0) {
        return;
      }
      const okResults = freshResults.filter((r) => r.ok);
      const okProviderIds = new Set(okResults.map((r) => r.providerId));
      const failCount = freshResults.length - okResults.length;
      const totalModels = okResults.reduce((sum, r) => sum + r.models.length, 0);

      if (okProviderIds.size > 0) {
        setManualPrimary((prev) => {
          const next = { ...prev };
          for (const { role } of AGENT_ROLES) {
            if (okProviderIds.has(routeDrafts[role].primaryProviderId)) {
              next[role] = false;
            }
          }
          return next;
        });
        setManualFallback((prev) => {
          const next = { ...prev };
          for (const { role } of AGENT_ROLES) {
            if (okProviderIds.has(routeDrafts[role].fallbackProviderId)) {
              next[role] = false;
            }
          }
          return next;
        });
        if (embProviderId && okProviderIds.has(embProviderId)) {
          setManualEmbedding(false);
        }
      }

      if (failCount === 0) {
        pushToast('ok', `已为 ${okResults.length} 个供应商获取共 ${totalModels} 个模型`);
      } else {
        pushToast(
          'warn',
          `完成：成功 ${okResults.length} 个（共 ${totalModels} 个模型），失败 ${failCount} 个`
        );
      }
    } finally {
      setIsFetchingAllModels(false);
    }
  };

  const handleSaveRoute = async (role: AgentRole) => {
    const draft = routeDrafts[role];
    if (!draft.primaryProviderId || !draft.primaryModel.trim()) {
      pushToast('warn', `请为 ${role} 选择主供应商和模型名称`);
      return;
    }
    const primaryThinking = modeToThinking(draft.primaryThinkingMode, draft.primaryThinking);
    const route: AgentRouteConfig = {
      role,
      primary: {
        providerId: draft.primaryProviderId,
        model: draft.primaryModel.trim(),
        ...(draft.primaryTemperature !== undefined ? { temperature: draft.primaryTemperature } : {}),
        ...(draft.primaryMaxOutputTokens !== undefined
          ? { maxOutputTokens: draft.primaryMaxOutputTokens }
          : {}),
        ...(primaryThinking ? { thinking: primaryThinking } : {})
      },
      ...(draft.fallbackProviderId && draft.fallbackModel.trim()
        ? {
            fallback: {
              providerId: draft.fallbackProviderId,
              model: draft.fallbackModel.trim(),
              ...(draft.fallbackTemperature !== undefined
                ? { temperature: draft.fallbackTemperature }
                : {}),
              ...(draft.fallbackMaxOutputTokens !== undefined
                ? { maxOutputTokens: draft.fallbackMaxOutputTokens }
                : {}),
              ...(draft.fallbackThinking ? { thinking: draft.fallbackThinking } : {})
            }
          }
        : {})
    };
    try {
      await getApi().saveRoute(route);
      await refreshAiConfig();
      pushToast('ok', `已保存 ${role} 模型路由`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleTestRoute = async (role: AgentRole) => {
    const draft = routeDrafts[role];
    if (!draft.primaryProviderId || !draft.primaryModel.trim()) {
      pushToast('warn', '请先填写主供应商和模型名称');
      return;
    }
    const primaryThinking = modeToThinking(draft.primaryThinkingMode, draft.primaryThinking);
    try {
      const res = await getApi().testConnection({
        binding: {
          providerId: draft.primaryProviderId,
          model: draft.primaryModel.trim(),
          ...(primaryThinking ? { thinking: primaryThinking } : {})
        }
      });
      setTestResults((prev) => ({
        ...prev,
        [role]: {
          ok: res.ok,
          text: res.ok
            ? `OK · ${res.latencyMs}ms · ${res.replyPreview ?? ''}`
            : `失败 · ${res.errorMessage ?? res.errorCode ?? '未知错误'}`
        }
      }));
      void refreshUsage();
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [role]: { ok: false, text: error instanceof Error ? error.message : String(error) }
      }));
    }
  };

  const handleSaveEmbedding = async (binding: ModelBinding | null) => {
    try {
      const status = await getApi().saveEmbeddingBinding({ binding });
      await refreshAiConfig();
      pushToast(status.effectiveMode === 'hybrid' ? 'ok' : 'info', status.notice);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveRuntimeSettings = async () => {
    const cooldownText = sessionLimitCooldownDraft.trim();
    const stageDelayText = interStageDelayDraft.trim();
    if (!/^\d+$/.test(cooldownText)) {
      pushToast('warn', '429 并发会话冷却时间需为 0–120000 ms 的整数');
      return;
    }
    if (!/^\d+$/.test(stageDelayText)) {
      pushToast('warn', '阶段间冷却间隔需为 0–60000 ms 的整数');
      return;
    }
    const parsedCooldown = Number(cooldownText);
    const parsedStageDelay = Number(stageDelayText);
    if (!Number.isSafeInteger(parsedCooldown) || parsedCooldown < 0 || parsedCooldown > 120_000) {
      pushToast('warn', '429 并发会话冷却时间需为 0–120000 ms 的整数');
      return;
    }
    if (!Number.isSafeInteger(parsedStageDelay) || parsedStageDelay < 0 || parsedStageDelay > 60_000) {
      pushToast('warn', '阶段间冷却间隔需为 0–60000 ms 的整数');
      return;
    }
    setIsSavingRuntimeSettings(true);
    try {
      const saved = await getApi().saveRuntimeSettings({
        sessionLimitCooldownMs: parsedCooldown,
        interStageDelayMs: parsedStageDelay
      });
      setSessionLimitCooldownDraft(String(saved.sessionLimitCooldownMs));
      setInterStageDelayDraft(String(saved.interStageDelayMs));
      await refreshAiConfig();
      pushToast(
        'ok',
        `已保存冷却策略：429 会话冷却 ${saved.sessionLimitCooldownMs}ms · 阶段间隔 ${saved.interStageDelayMs}ms`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsSavingRuntimeSettings(false);
    }
  };

  const handleSavePricing = async () => {
    if (!pricePattern.trim()) {
      pushToast('warn', '请输入模型匹配名');
      return;
    }
    try {
      await getApi().savePricing({
        providerType: priceProvType,
        modelPattern: pricePattern.trim(),
        pricing: {
          inputPerMillionUsd: Math.max(0, priceIn),
          cachedInputPerMillionUsd: Math.max(0, priceCachedIn),
          outputPerMillionUsd: Math.max(0, priceOut)
        }
      });
      await refreshAiConfig();
      setPricePattern('');
      pushToast('ok', '自定义模型单价已保存');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleStartBatch = async () => {
    if (!bookState || !activeVolume) {
      pushToast('warn', '请先打开书籍并选择目标卷');
      return;
    }
    setIsStarting(true);
    try {
      const run = await getApi().startPipeline({
        bookId: bookState.book.id,
        volumeId: activeVolume.id,
        startChapterIndex: startCh,
        endChapterIndex: endCh,
        options: {
          passThreshold,
          maxCriticRetries: maxRetries,
          inputBudgetTokens
        }
      });
      await refreshActiveBook();
      if (run.status === 'completed') {
        pushToast('ok', `批量流水线完成（第${startCh}–${endCh}章）`);
      } else if (run.status === 'failed') {
        pushToast('danger', `批量流水线异常终止：${run.pauseReason ?? run.status}`);
      } else {
        pushToast('warn', `批量流水线已暂停（${run.status}）：${run.pauseReason ?? '等待人工处理'}`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsStarting(false);
    }
  };

  const handlePauseBatch = async () => {
    if (!bookState || !liveRun) return;
    try {
      await getApi().pausePipeline({
        bookId: bookState.book.id,
        runId: liveRun.id
      });
      pushToast('info', '已发送安全暂停信号，当前步骤结束后将停驻断点');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleResumeBatch = async (action: ResumePipelineAction) => {
    if (!bookState || !liveRun) return;
    let parsedBudget: number | undefined;
    if (action === 'continue' && newBudgetLimit.trim() !== '') {
      const val = Number(newBudgetLimit);
      if (!Number.isFinite(val) || val < 0) {
        pushToast('warn', '新预算上限必须为大于或等于 0 的数字');
        return;
      }
      parsedBudget = val;
    }
    setIsResuming(true);
    try {
      const run = await getApi().resumePipeline({
        bookId: bookState.book.id,
        runId: liveRun.id,
        action,
        ...(action === 'retry_write' && criticFeedback.trim()
          ? { humanFeedback: criticFeedback.trim() }
          : {}),
        ...(parsedBudget !== undefined ? { newBudgetLimitUsd: parsedBudget } : {})
      });
      await refreshActiveBook();
      if (action === 'retry_write') {
        setCriticFeedback('');
      }
      if (run.status === 'completed') {
        pushToast('ok', `已按 [${action}] 恢复并完成流水线运行`);
      } else if (run.status === 'failed') {
        pushToast('danger', `恢复后运行异常：${run.pauseReason ?? run.status}`);
      } else {
        pushToast('warn', `恢复后已暂停（${run.status}）：${run.pauseReason ?? '等待人工处理'}`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsResuming(false);
    }
  };

  const stageIdx = liveStage ? STAGES.findIndex((s) => s.id === liveStage) : -1;

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6 pb-16 animate-nf-in">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif-prose text-2xl font-bold tracking-tight">
            工厂监控、模型路由与导出
          </h1>
          <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
            卷内半自动五步批跑控制台 · DPAPI 加密供应商管理 · 5 角色主备路由 · Mode A/B 混合检索切换
          </p>
        </div>
        <button
          type="button"
          disabled={!bookState}
          onClick={() => setShowExportModal(true)}
          data-testid="open-export-modal-btn"
          className="nf-btn-primary inline-flex items-center gap-2 px-4 py-2 text-xs"
        >
          <Download size={14} />
          导出全书书稿 (MD / TXT / EPUB)
        </button>
      </header>

      {/* Batch Pipeline Monitor */}
      <section className="nf-panel space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity size={16} style={{ color: 'var(--accent)' }} />
            <h2 className="font-serif-prose text-base font-semibold">卷内五步闭环批跑控制台</h2>
            {liveRun && <RunStatusBadge status={liveRun.status} />}
          </div>
          {liveRun && (
            <span className="font-mono-data text-xs" style={{ color: 'var(--text-secondary)' }}>
              当前：第{liveRun.currentChapterIndex}章 · 已耗 ${liveRun.spentUsd.toFixed(4)}
            </span>
          )}
        </div>

        {!bookState ? (
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            请先创建或打开书籍以启动批跑任务；下方供应商与路由设置可随时提前配置。
          </p>
        ) : (
          <>
            <div className="grid gap-3 md:grid-cols-6">
              <div className="space-y-1 md:col-span-2">
                <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>目标卷</label>
                <div className="flex items-center gap-2">
                  <select
                    className="nf-input min-w-0 flex-1 px-2.5 py-1.5 text-xs"
                    value={selectedVolId}
                    onChange={(e) => {
                      const vid = e.target.value;
                      setSelectedVolId(vid);
                      const chs = bookState.chapters
                        .filter((c) => c.volumeId === vid)
                        .sort((a, b) => a.chapterIndex - b.chapterIndex);
                      if (chs.length > 0) {
                        setStartCh(chs[0]!.chapterIndex);
                        setEndCh(chs[chs.length - 1]!.chapterIndex);
                      }
                    }}
                  >
                    {bookState.volumes.map((v) => (
                      <option key={v.id} value={v.id}>
                        第{v.volumeIndex}卷 {v.title}
                      </option>
                    ))}
                  </select>
                  {activeVolume && <ApprovalBadge status={activeVolume.outlineStatus} />}
                </div>
              </div>
              <div className="space-y-1">
                <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>起始章</label>
                <input
                  type="number"
                  min={1}
                  className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                  value={startCh}
                  onChange={(e) => setStartCh(Number(e.target.value) || 1)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>结束章</label>
                <input
                  type="number"
                  min={1}
                  className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                  value={endCh}
                  onChange={(e) => setEndCh(Number(e.target.value) || 1)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>质检阈值</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                  value={passThreshold}
                  onChange={(e) => {
                    const num = Number(e.target.value);
                    if (e.target.value === '') {
                      setPassThreshold(0);
                    } else if (Number.isFinite(num)) {
                      setPassThreshold(Math.max(0, Math.min(100, num)));
                    }
                  }}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>输入预算</label>
                <input
                  type="number"
                  min={1000}
                  step={1000}
                  className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                  value={inputBudgetTokens}
                  onChange={(e) => setInputBudgetTokens(Number(e.target.value) || 16000)}
                />
              </div>
            </div>

            {/* 5-Stage Progress Stepper */}
            <div className="grid grid-cols-5 gap-2">
              {STAGES.map((st, idx) => {
                const isActive = liveRun?.status === 'running' && idx === stageIdx;
                const isPausedHere =
                  liveRun &&
                  (liveRun.status === 'paused_critic' ||
                    liveRun.status === 'paused_budget' ||
                    liveRun.status === 'paused_user' ||
                    liveRun.status === 'failed') &&
                  idx === stageIdx;
                const isPassed = idx < stageIdx || liveRun?.status === 'completed';
                const pausedTone =
                  liveRun?.status === 'paused_critic' || liveRun?.status === 'failed'
                    ? 'danger'
                    : 'warn';
                return (
                  <div
                    key={st.id}
                    className="rounded-md border px-2 py-2 text-center text-[11px] font-medium transition"
                    style={{
                      borderColor: isActive
                        ? 'var(--status-info)'
                        : isPausedHere
                          ? `var(--status-${pausedTone})`
                          : isPassed
                            ? 'var(--status-ok)'
                            : 'var(--border-subtle)',
                      background: isActive
                        ? 'var(--status-info-soft)'
                        : isPausedHere
                          ? `var(--status-${pausedTone}-soft)`
                          : isPassed
                            ? 'var(--status-ok-soft)'
                            : 'var(--bg-input)',
                      color: isActive
                        ? 'var(--status-info)'
                        : isPausedHere
                          ? `var(--status-${pausedTone})`
                          : isPassed
                            ? 'var(--status-ok)'
                            : 'var(--text-muted)'
                    }}
                  >
                    {st.label}
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isStarting || isResuming || liveRun?.status === 'running'}
                onClick={() => void handleStartBatch()}
                data-testid="start-batch-pipeline-btn"
                className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-2 text-xs"
              >
                <Play size={13} />
                {isStarting ? '批量运行中...' : '启动卷内批量生成'}
              </button>
              <button
                type="button"
                disabled={!liveRun || liveRun.status !== 'running'}
                onClick={() => void handlePauseBatch()}
                className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs"
              >
                <Pause size={13} />
                暂停
              </button>
              {liveRun && liveRun.status === 'paused_critic' && (
                <>
                  <input
                    type="text"
                    placeholder="重写修改意见（可选）"
                    value={criticFeedback}
                    onChange={(e) => setCriticFeedback(e.target.value)}
                    data-testid="critic-resume-feedback-input"
                    className="nf-input w-48 px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    disabled={isResuming}
                    onClick={() => void handleResumeBatch('retry_critic')}
                    data-testid="resume-retry-critic-btn"
                    className="nf-btn-secondary inline-flex items-center gap-1 px-3 py-2 text-xs"
                  >
                    <RotateCw size={13} />
                    重新质检
                  </button>
                  <button
                    type="button"
                    disabled={isResuming}
                    onClick={() => void handleResumeBatch('retry_write')}
                    data-testid="resume-retry-write-btn"
                    className="nf-btn-primary inline-flex items-center gap-1 px-3 py-2 text-xs"
                  >
                    <Sparkles size={13} />
                    带意见重写
                  </button>
                  <button
                    type="button"
                    disabled={isResuming}
                    onClick={() => void handleResumeBatch('force_approve')}
                    data-testid="resume-force-approve-btn"
                    className="nf-btn-ok px-3 py-2 text-xs"
                  >
                    强行放行本段
                  </button>
                </>
              )}
              {liveRun &&
                (liveRun.status === 'paused_budget' ||
                  liveRun.status === 'paused_user' ||
                  liveRun.status === 'failed') && (
                  <>
                    <button
                      type="button"
                      disabled={isResuming}
                      onClick={() => void handleResumeBatch('continue')}
                      data-testid="resume-continue-btn"
                      className="nf-btn-ok inline-flex items-center gap-1 px-3 py-2 text-xs"
                    >
                      <RotateCw size={13} />
                      断点续跑
                    </button>
                    {liveRun.status === 'paused_budget' && (
                      <input
                        type="number"
                        step="0.5"
                        placeholder="新预算 USD"
                        value={newBudgetLimit}
                        onChange={(e) => setNewBudgetLimit(e.target.value)}
                        className="nf-input font-mono-data w-28 px-2 py-1.5 text-xs"
                      />
                    )}
                  </>
                )}
              <label className="ml-auto flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                返修重试上限
                <input
                  type="number"
                  min={0}
                  max={5}
                  value={maxRetries}
                  onChange={(e) => setMaxRetries(Number(e.target.value) || 0)}
                  className="nf-input font-mono-data w-14 px-2 py-1 text-xs"
                />
              </label>
            </div>

            {liveRun?.pauseReason && (
              <div
                className="rounded-lg border px-3 py-2 text-xs"
                style={{
                  borderColor: 'var(--status-warn)',
                  background: 'var(--status-warn-soft)',
                  color: 'var(--status-warn)'
                }}
              >
                暂停原因：{liveRun.pauseReason}
              </div>
            )}

            {/* Collapsible Reasoning Content & Event Log */}
            <div className="grid gap-3 md:grid-cols-2">
              <div
                className="rounded-lg border p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
              >
                <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                  <span>可折叠思考链日志 (reasoning_content)</span>
                  <button
                    type="button"
                    className="text-[11px] underline"
                    style={{ color: 'var(--text-muted)' }}
                    onClick={clearStreamingLogs}
                  >
                    清空
                  </button>
                </div>
                <div className="max-h-44 space-y-1.5 overflow-y-auto">
                  {reasoningLogs.length === 0 ? (
                    <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      暂无推理思考流（使用 deepseek-flash 开启思考、deepseek-reasoner、Gemini 思考模式或 OpenAI 兼容推理模型时自动捕获）。
                    </p>
                  ) : (
                    reasoningLogs.map((log) => (
                      <details
                        key={log.id}
                        className="rounded border px-2.5 py-1.5 text-xs"
                        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                      >
                        <summary className="cursor-pointer font-medium">
                          第{log.chapterIndex}章 · 思考链 ({log.text.length} 字符)
                        </summary>
                        <pre className="font-mono-data mt-2 whitespace-pre-wrap text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                          {log.text}
                        </pre>
                      </details>
                    ))
                  )}
                </div>
              </div>

              <div
                className="rounded-lg border p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
              >
                <div className="mb-2 text-xs font-semibold">流水线实时事件流</div>
                <div className="font-mono-data max-h-44 space-y-1 overflow-y-auto text-[11px]">
                  {eventLogs.length === 0 ? (
                    <p style={{ color: 'var(--text-muted)' }}>等待事件...</p>
                  ) : (
                    [...eventLogs].reverse().map((ev) => (
                      <div key={ev.id} style={{ color: 'var(--text-secondary)' }}>
                        <span style={{ color: 'var(--text-muted)' }}>
                          {new Date(ev.timestamp).toLocaleTimeString()}
                        </span>{' '}
                        {ev.message}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </section>

      {/* Providers & API Keys (DPAPI) */}
      <section className="nf-panel space-y-4 p-5">
        <div className="flex items-center gap-2">
          <KeyRound size={16} style={{ color: 'var(--accent)' }} />
          <h2 className="font-serif-prose text-base font-semibold">
            供应商配置与 Windows DPAPI 密钥库
          </h2>
        </div>

        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {providers.map((p) => {
            const fetchedModels = modelsByProvider[p.id];
            const isLoadingModels = Boolean(loadingModelsByProvider[p.id]);
            const fetchError = modelFetchErrorByProvider[p.id];
            return (
              <div
                key={p.id}
                className="flex flex-col justify-between space-y-2 rounded-lg border p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
                data-testid={`provider-card-${p.id}`}
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold">{p.name}</span>
                    <Badge tone={p.isEnabled ? 'ok' : 'warn'}>
                      {p.isEnabled ? p.providerType : `${p.providerType} · 已禁用`}
                    </Badge>
                  </div>
                  <div className="font-mono-data truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    ID: {p.id} · 超时 {(p.timeoutMs / 1000).toFixed(0)}s
                  </div>
                  <div className="font-mono-data truncate text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {p.baseUrl || 'SDK 默认端点'}
                  </div>
                  <div className="font-mono-data text-[11px]" style={{ color: 'var(--accent-text)' }}>
                    密钥：{p.hasApiKey ? (p.apiKeyMasked ?? '已加密保存') : '未设置'}
                  </div>
                  {fetchedModels !== undefined && (
                    <div
                      className="font-mono-data text-[11px]"
                      style={{
                        color: fetchError
                          ? 'var(--status-warn)'
                          : fetchedModels.length > 0
                            ? 'var(--status-ok)'
                            : 'var(--status-warn)'
                      }}
                      data-testid={`provider-models-count-${p.id}`}
                    >
                      {fetchError
                        ? `已缓存 ${fetchedModels.length} 个模型（刷新失败）`
                        : `已获取 ${fetchedModels.length} 个模型`}
                    </div>
                  )}
                  {fetchError && (
                    <div
                      className="font-mono-data truncate text-[11px]"
                      style={{ color: 'var(--status-danger)' }}
                      title={fetchError}
                    >
                      获取失败：{fetchError}
                    </div>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                    data-testid={`fetch-models-${p.id}`}
                    disabled={!p.isEnabled || isLoadingModels}
                    onClick={() => void handleFetchModels(p.id)}
                  >
                    <RotateCw size={11} className={isLoadingModels ? 'animate-spin' : undefined} />
                    {isLoadingModels ? '获取中...' : '获取模型'}
                  </button>
                  <button
                    type="button"
                    className="nf-btn-secondary px-2 py-1 text-[11px]"
                    data-testid={`edit-provider-${p.id}`}
                    onClick={() => {
                      setProvId(p.id);
                      setProvName(p.name);
                      setProvType(p.providerType);
                      setProvBaseUrl(p.baseUrl ?? '');
                      setProvTimeoutMs(p.timeoutMs);
                      setProvEnabled(p.isEnabled);
                      setProvApiKey('');
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="nf-btn-danger px-2 py-1 text-[11px]"
                    onClick={() => void handleDeleteProvider(p.id)}
                    aria-label={`删除供应商 ${p.name}`}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <form
          onSubmit={(e) => void handleSaveProvider(e)}
          className="grid gap-3 rounded-lg border p-4 md:grid-cols-6"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
        >
          <input
            className="nf-input px-2.5 py-1.5 text-xs"
            placeholder="供应商 ID（可选）"
            value={provId}
            onChange={(e) => setProvId(e.target.value)}
            data-testid="provider-id-input"
          />
          <input
            className="nf-input px-2.5 py-1.5 text-xs"
            placeholder="显示名称 *"
            value={provName}
            onChange={(e) => setProvName(e.target.value)}
            data-testid="provider-name-input"
            required
          />
          <select
            className="nf-input px-2.5 py-1.5 text-xs"
            value={provType}
            onChange={(e) => {
              const t = e.target.value as ProviderType;
              setProvType(t);
              setProvBaseUrl(DEFAULT_PROVIDER_ENDPOINTS[t] ?? '');
            }}
            data-testid="provider-type-select"
          >
            <option value="deepseek">DeepSeek</option>
            <option value="gemini">Google Gemini (@google/genai)</option>
            <option value="openai">OpenAI</option>
            <option value="siliconflow">SiliconFlow 硅基流动</option>
            <option value="openrouter">OpenRouter</option>
            <option value="ollama">Ollama 本地</option>
            <option value="openai_compatible">自定义 OpenAI 兼容</option>
          </select>
          <input
            className="nf-input font-mono-data px-2.5 py-1.5 text-xs md:col-span-2"
            placeholder="Base URL（Gemini 可留空）"
            value={provBaseUrl}
            onChange={(e) => setProvBaseUrl(e.target.value)}
            data-testid="provider-baseurl-input"
          />
          <input
            type="password"
            className="nf-input font-mono-data px-2.5 py-1.5 text-xs"
            placeholder="API Key（留空则保留原密钥）"
            value={provApiKey}
            onChange={(e) => setProvApiKey(e.target.value)}
            data-testid="provider-apikey-input"
          />
          <div className="flex flex-wrap items-center justify-between gap-3 md:col-span-6">
            <div className="flex flex-wrap items-center gap-4 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              <label className="flex items-center gap-1.5">
                超时 (ms)
                <input
                  type="number"
                  min={1000}
                  max={600000}
                  step={1000}
                  className="nf-input font-mono-data w-24 px-2 py-1 text-xs"
                  value={provTimeoutMs}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (Number.isFinite(val)) setProvTimeoutMs(val);
                  }}
                  data-testid="provider-timeout-input"
                />
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={provEnabled}
                  onChange={(e) => setProvEnabled(e.target.checked)}
                  data-testid="provider-enabled-checkbox"
                />
                启用该供应商
              </label>
              <span style={{ color: 'var(--text-muted)' }}>
                建议：深度思考/审计模型设 120000–240000ms，关闭思考可设 60000ms；密钥经 safeStorage 加密存盘。
              </span>
            </div>
            <button
              type="submit"
              data-testid="save-provider-btn"
              className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs"
            >
              <Plus size={13} />
              保存供应商
            </button>
          </div>
        </form>
      </section>

      {/* Embedding Mode A / B Configuration */}
      <section className="nf-panel space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles size={16} style={{ color: 'var(--accent)' }} />
            <h2 className="font-serif-prose text-base font-semibold">
              混合检索 Embedding 绑定（Mode A / Mode B 自动切换）
            </h2>
          </div>
          <Badge tone={embeddingStatus?.effectiveMode === 'hybrid' ? 'ok' : 'warn'} >
            <span data-testid="embedding-mode-badge">
              {embeddingStatus?.effectiveMode === 'hybrid'
                ? 'Mode A · 混合向量 + FTS5'
                : 'Mode B · FTS5 本地降级'}
            </span>
          </Badge>
        </div>

        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
          {embeddingStatus?.notice ?? '未配置 Embedding 时系统零死锁自动降级为 FTS5 中文分词 + 实体共现检索。'}
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <select
            className="nf-input max-w-xs px-3 py-1.5 text-xs"
            value={embProviderId}
            onChange={(e) => {
              setEmbProviderId(e.target.value);
              setManualEmbedding(false);
            }}
            data-testid="embedding-provider-select"
          >
            <option value="">-- 选择 Embedding 供应商 --</option>
            {embeddingProviders.map((p) => (
              <option key={p.id} value={p.id}>{p.name} ({p.providerType})</option>
            ))}
          </select>
          <button
            type="button"
            disabled={
              !embProviderId ||
              Boolean(loadingModelsByProvider[embProviderId]) ||
              !embeddingProviders.some((p) => p.id === embProviderId && p.isEnabled)
            }
            onClick={() => void handleFetchModels(embProviderId, { kind: 'embedding' })}
            data-testid="fetch-embedding-models-btn"
            className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2.5 py-1.5 text-xs"
          >
            <RotateCw
              size={12}
              className={loadingModelsByProvider[embProviderId] ? 'animate-spin' : undefined}
            />
            {loadingModelsByProvider[embProviderId] ? '获取中...' : '获取模型'}
          </button>
          {(() => {
            const embModels = embProviderId ? (modelsByProvider[embProviderId] ?? []) : [];
            const showSelect = embModels.length > 0 && !manualEmbedding;
            const embRecommended = embModels.filter((m) => m.isEmbedding);
            const embOthers = embModels.filter((m) => !m.isEmbedding);
            const hasCurrentInList = embModels.some((m) => m.id === embModel);
            return (
              <>
                {showSelect ? (
                  <select
                    className="nf-input font-mono-data min-w-[14rem] max-w-md flex-1 px-3 py-1.5 text-xs"
                    title={embModel || '选择 Embedding 模型'}
                    value={embModel}
                    onChange={(e) => setEmbModel(e.target.value)}
                    data-testid="embedding-model-select"
                  >
                    <option value="">-- 选择 Embedding 模型 --</option>
                    {embModel && !hasCurrentInList && (
                      <option value={embModel}>{embModel}（未在列表）</option>
                    )}
                    {embRecommended.length > 0 ? (
                      <>
                        <optgroup label="推荐 Embedding 模型">
                          {embRecommended.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.displayName && m.displayName !== m.id
                                ? `${m.id} (${m.displayName})`
                                : m.id}
                            </option>
                          ))}
                        </optgroup>
                        {embOthers.length > 0 && (
                          <optgroup label="其他模型">
                            {embOthers.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName && m.displayName !== m.id
                                  ? `${m.id} (${m.displayName})`
                                  : m.id}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </>
                    ) : (
                      embModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName && m.displayName !== m.id
                            ? `${m.id} (${m.displayName})`
                            : m.id}
                        </option>
                      ))
                    )}
                  </select>
                ) : (
                  <input
                    className="nf-input font-mono-data min-w-[14rem] max-w-md flex-1 px-3 py-1.5 text-xs"
                    placeholder="例如：BAAI/bge-m3 / gemini-embedding-001 / text-embedding-3-small"
                    value={embModel}
                    onChange={(e) => setEmbModel(e.target.value)}
                    data-testid="embedding-model-input"
                  />
                )}
                {embModels.length > 0 && (
                  <button
                    type="button"
                    data-testid="toggle-embedding-model-manual"
                    className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2 py-1.5 text-xs"
                    title={manualEmbedding ? '切换回下拉列表选择' : '切换为手动输入'}
                    onClick={() => setManualEmbedding((prev) => !prev)}
                  >
                    {manualEmbedding ? <ListFilter size={12} /> : <Pencil size={12} />}
                    {manualEmbedding ? '列表选择' : '手动输入'}
                  </button>
                )}
              </>
            );
          })()}
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={!embProviderId || !embModel.trim()}
              onClick={() =>
                void handleSaveEmbedding({
                  providerId: embProviderId,
                  model: embModel.trim()
                })
              }
              data-testid="save-embedding-btn"
              className="nf-btn-primary px-3.5 py-1.5 text-xs"
            >
              启用 Mode A 混合检索
            </button>
            <button
              type="button"
              onClick={() => void handleSaveEmbedding(null)}
              data-testid="clear-embedding-btn"
              className="nf-btn-secondary px-3.5 py-1.5 text-xs"
            >
              清除并降级 Mode B
            </button>
          </div>
        </div>
        {embeddingProviders.length === 0 && (
          <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            当前暂无支持 Embedding 的供应商（DeepSeek 不提供 Embedding 接口）；请先添加 SiliconFlow / OpenAI / Gemini / Ollama，或保持 Mode B。
          </p>
        )}
      </section>

      {/* 5-Role Routing */}
      <section className="nf-panel space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu size={16} style={{ color: 'var(--accent)' }} />
            <h2 className="font-serif-prose text-base font-semibold">
              五大 Agent 角色模型路由（主备自动降级）
            </h2>
          </div>
          <button
            type="button"
            data-testid="fetch-all-models-btn"
            disabled={isFetchingAllModels || !providers.some((p) => p.isEnabled)}
            onClick={() => void handleFetchAllModels()}
            className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
          >
            <RotateCw size={12} className={isFetchingAllModels ? 'animate-spin' : undefined} />
            {isFetchingAllModels ? '正在获取模型...' : '获取全部模型'}
          </button>
        </div>

        <div className="space-y-2.5">
          {AGENT_ROLES.map(({ role, label, hint }) => {
            const draft = routeDrafts[role];
            const testRes = testResults[role];
            const primaryModels = draft.primaryProviderId
              ? (modelsByProvider[draft.primaryProviderId] ?? [])
              : [];
            const fallbackModels = draft.fallbackProviderId
              ? (modelsByProvider[draft.fallbackProviderId] ?? [])
              : [];
            const primaryProvEnabled = providers.some(
              (p) => p.id === draft.primaryProviderId && p.isEnabled
            );
            const fallbackProvEnabled = providers.some(
              (p) => p.id === draft.fallbackProviderId && p.isEnabled
            );
            const isPrimaryLoading = Boolean(loadingModelsByProvider[draft.primaryProviderId]);
            const isFallbackLoading = Boolean(loadingModelsByProvider[draft.fallbackProviderId]);
            const showPrimarySelect = primaryModels.length > 0 && !manualPrimary[role];
            const showFallbackSelect =
              Boolean(draft.fallbackProviderId) &&
              fallbackModels.length > 0 &&
              !manualFallback[role];
            const primaryInList = primaryModels.some((m) => m.id === draft.primaryModel);
            const fallbackInList = fallbackModels.some((m) => m.id === draft.fallbackModel);
            const primaryProvider = providers.find((p) => p.id === draft.primaryProviderId);
            const thinkingTooltip =
              primaryProvider?.providerType === 'openai_compatible'
                ? 'OpenAI 兼容透传：关闭→reasoning_effort:"none"，开启→不传 thinking 使用上游默认，minimal..xhigh→reasoning_effort（注意部分模型如 gpt-6.1-sol 不支持 minimal）'
                : primaryProvider?.providerType === 'deepseek'
                  ? 'DeepSeek：关闭→thinking:{type:"disabled"}，开启→thinking:{type:"enabled"}，等级→reasoning_effort'
                  : '思考强度（按供应商适配器映射；openai / ollama / siliconflow 等标准接口默认忽略）';
            return (
              <div
                key={role}
                className="grid gap-2.5 rounded-lg border p-3 xl:grid-cols-[9.5rem_minmax(0,1fr)_auto] xl:items-center"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
              >
                <div>
                  <div className="text-xs font-semibold">{label}</div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{hint}</div>
                </div>
                <div className="min-w-0 space-y-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="w-4 shrink-0 text-center text-[10px] font-semibold"
                      style={{ color: 'var(--accent-text)' }}
                    >
                      主
                    </span>
                    <select
                      data-testid={`route-primary-provider-${role}`}
                      title={
                        providers.find((p) => p.id === draft.primaryProviderId)?.name ?? '主供应商'
                      }
                      className="nf-input w-44 shrink-0 px-2 py-1 text-xs"
                      value={draft.primaryProviderId}
                      onChange={(e) => {
                        const nextProviderId = e.target.value;
                        setManualPrimary((prev) => ({ ...prev, [role]: false }));
                        setRouteDrafts((p) => ({
                          ...p,
                          [role]: { ...p[role], primaryProviderId: nextProviderId }
                        }));
                      }}
                    >
                      <option value="">主供应商</option>
                      {providers.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                    {showPrimarySelect ? (
                      <select
                        aria-label={`${role} 主模型`}
                        title={draft.primaryModel || '选择主模型'}
                        data-testid={`route-primary-model-select-${role}`}
                        className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                        value={draft.primaryModel}
                        onChange={(e) =>
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], primaryModel: e.target.value }
                          }))
                        }
                      >
                        {!draft.primaryModel && <option value="">-- 选择模型 --</option>}
                        {draft.primaryModel && !primaryInList && (
                          <option value={draft.primaryModel}>
                            {draft.primaryModel}（未在列表）
                          </option>
                        )}
                        {primaryModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName && m.displayName !== m.id
                              ? `${m.id} (${m.displayName})`
                              : m.id}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        data-testid={`route-primary-model-input-${role}`}
                        className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                        placeholder="点击右侧按钮获取模型或手动输入"
                        value={draft.primaryModel}
                        onChange={(e) =>
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], primaryModel: e.target.value }
                          }))
                        }
                      />
                    )}
                    <button
                      type="button"
                      data-testid={`fetch-primary-models-${role}`}
                      title="从主供应商获取模型列表"
                      aria-label={`获取 ${role} 主供应商模型`}
                      disabled={!draft.primaryProviderId || !primaryProvEnabled || isPrimaryLoading}
                      className="nf-btn-secondary shrink-0 p-1.5"
                      onClick={() =>
                        void handleFetchModels(draft.primaryProviderId, { kind: 'primary', role })
                      }
                    >
                      <RotateCw size={12} className={isPrimaryLoading ? 'animate-spin' : undefined} />
                    </button>
                    {primaryModels.length > 0 && (
                      <button
                        type="button"
                        data-testid={`toggle-primary-manual-${role}`}
                        title={manualPrimary[role] ? '切换为下拉列表选择' : '切换为手动输入'}
                        aria-label={`切换 ${role} 主模型输入模式`}
                        className="nf-btn-secondary shrink-0 p-1.5"
                        onClick={() =>
                          setManualPrimary((prev) => ({ ...prev, [role]: !prev[role] }))
                        }
                      >
                        {manualPrimary[role] ? <ListFilter size={12} /> : <Pencil size={12} />}
                      </button>
                    )}
                  </div>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="w-4 shrink-0 text-center text-[10px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      备
                    </span>
                    <select
                      data-testid={`route-fallback-provider-${role}`}
                      title={
                        providers.find((p) => p.id === draft.fallbackProviderId)?.name ?? '备选供应商'
                      }
                      className="nf-input w-44 shrink-0 px-2 py-1 text-xs"
                      value={draft.fallbackProviderId}
                      onChange={(e) => {
                        const nextProviderId = e.target.value;
                        setManualFallback((prev) => ({ ...prev, [role]: false }));
                        setRouteDrafts((p) => ({
                          ...p,
                          [role]: {
                            ...p[role],
                            fallbackProviderId: nextProviderId,
                            ...(nextProviderId === '' ? { fallbackModel: '' } : {})
                          }
                        }));
                      }}
                    >
                      <option value="">备选 (无)</option>
                      {providers.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                    {showFallbackSelect ? (
                      <select
                        aria-label={`${role} 备选模型`}
                        title={draft.fallbackModel || '选择备选模型'}
                        data-testid={`route-fallback-model-select-${role}`}
                        className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                        value={draft.fallbackModel}
                        onChange={(e) =>
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], fallbackModel: e.target.value }
                          }))
                        }
                      >
                        <option value="">-- 不设置备选模型 --</option>
                        {draft.fallbackModel && !fallbackInList && (
                          <option value={draft.fallbackModel}>
                            {draft.fallbackModel}（未在列表）
                          </option>
                        )}
                        {fallbackModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.displayName && m.displayName !== m.id
                              ? `${m.id} (${m.displayName})`
                              : m.id}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        data-testid={`route-fallback-model-input-${role}`}
                        className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                        placeholder={draft.fallbackProviderId ? '获取模型或手动输入' : '备选模型名（可选）'}
                        value={draft.fallbackModel}
                        onChange={(e) =>
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], fallbackModel: e.target.value }
                          }))
                        }
                      />
                    )}
                    {draft.fallbackProviderId && (
                      <button
                        type="button"
                        data-testid={`fetch-fallback-models-${role}`}
                        title="从备选供应商获取模型列表"
                        aria-label={`获取 ${role} 备选供应商模型`}
                        disabled={!fallbackProvEnabled || isFallbackLoading}
                        className="nf-btn-secondary shrink-0 p-1.5"
                        onClick={() =>
                          void handleFetchModels(draft.fallbackProviderId, { kind: 'fallback', role })
                        }
                      >
                        <RotateCw size={12} className={isFallbackLoading ? 'animate-spin' : undefined} />
                      </button>
                    )}
                    {draft.fallbackProviderId && fallbackModels.length > 0 && (
                      <button
                        type="button"
                        data-testid={`toggle-fallback-manual-${role}`}
                        title={manualFallback[role] ? '切换为下拉列表选择' : '切换为手动输入'}
                        aria-label={`切换 ${role} 备选模型输入模式`}
                        className="nf-btn-secondary shrink-0 p-1.5"
                        onClick={() =>
                          setManualFallback((prev) => ({ ...prev, [role]: !prev[role] }))
                        }
                      >
                        {manualFallback[role] ? <ListFilter size={12} /> : <Pencil size={12} />}
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-1.5 xl:w-36 xl:flex-col xl:items-stretch">
                  <select
                    aria-label={`${role} 思考强度`}
                    title={thinkingTooltip}
                    data-testid={`route-thinking-${role}`}
                    className="nf-input px-2 py-1 text-xs"
                    value={draft.primaryThinkingMode}
                    onChange={(e) =>
                      setRouteDrafts((p) => ({
                        ...p,
                        [role]: {
                          ...p[role],
                          primaryThinkingMode: e.target.value as ThinkingModeValue
                        }
                      }))
                    }
                  >
                    <option value="">思考: 默认</option>
                    <option value="off">思考: 关闭</option>
                    <option value="on">思考: 开启</option>
                    <option value="minimal">minimal</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                    <option value="xhigh">xhigh</option>
                  </select>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`test-route-${role}`}
                      className="nf-btn-secondary inline-flex flex-1 items-center justify-center gap-1 px-2.5 py-1 text-xs"
                      onClick={() => void handleTestRoute(role)}
                    >
                      <Wifi size={12} />
                      测试
                    </button>
                    <button
                      type="button"
                      data-testid={`save-route-${role}`}
                      className="nf-btn-primary inline-flex flex-1 items-center justify-center gap-1 px-2.5 py-1 text-xs"
                      onClick={() => void handleSaveRoute(role)}
                    >
                      <Save size={12} />
                      保存
                    </button>
                  </div>
                </div>
                {testRes && (
                  <div
                    data-testid={`test-route-result-${role}`}
                    className="font-mono-data text-[11px] xl:col-span-3"
                    style={{ color: testRes.ok ? 'var(--status-ok)' : 'var(--status-danger)' }}
                  >
                    {testRes.text}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Runtime 429 session-limit cooldown & inter-stage delay */}
        <div
          className="space-y-2.5 rounded-lg border p-3"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
        >
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-end gap-4">
              <label className="space-y-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                <span className="block">429 并发会话重试冷却 (ms)</span>
                <input
                  type="number"
                  min={0}
                  max={120000}
                  step={1000}
                  data-testid="runtime-session-limit-cooldown-input"
                  className="nf-input font-mono-data w-32 px-2.5 py-1 text-xs"
                  value={sessionLimitCooldownDraft}
                  onChange={(e) => setSessionLimitCooldownDraft(e.target.value)}
                />
              </label>
              <label className="space-y-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                <span className="block">流水线阶段间隔 (ms)</span>
                <input
                  type="number"
                  min={0}
                  max={60000}
                  step={500}
                  data-testid="runtime-inter-stage-delay-input"
                  className="nf-input font-mono-data w-32 px-2.5 py-1 text-xs"
                  value={interStageDelayDraft}
                  onChange={(e) => setInterStageDelayDraft(e.target.value)}
                />
              </label>
            </div>
            <button
              type="button"
              disabled={isSavingRuntimeSettings}
              data-testid="save-runtime-settings-btn"
              onClick={() => void handleSaveRuntimeSettings()}
              className="nf-btn-secondary inline-flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <Save size={12} />
              {isSavingRuntimeSettings ? '保存中...' : '保存冷却策略'}
            </button>
          </div>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            命中 <code className="font-mono-data">user_session_limit</code> / 并发会话上限时按 1×/2×/3× 冷却重试（设 0 回退常规退避）。阶段间隔仅在相邻 LLM 调用/阶段之间生效，普通云端 API 保持 0 即可，受限代理建议设 3000–6000ms。
          </p>
        </div>
      </section>

      {/* Budget & Usage Statistics + Custom Pricing */}
      <section className="grid grid-cols-1 gap-5 xl:grid-cols-[1.35fr_1fr]">
        <div className="nf-panel space-y-4 p-5">
          <h2 className="font-serif-prose text-base font-semibold">费用统计与调用日志</h2>
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>今日花费</div>
              <div className="font-mono-data mt-0.5 text-xl font-bold" style={{ color: 'var(--accent-text)' }}>
                ${todayUsage.totalCostUsd.toFixed(4)}
              </div>
              <div className="font-mono-data text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {todayUsage.totalCalls} 次 · {todayUsage.totalTokens.toLocaleString()} t
              </div>
            </div>
            <div className="rounded-lg border p-3" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>累计总花费</div>
              <div className="font-mono-data mt-0.5 text-xl font-bold">
                ${totalUsage.totalCostUsd.toFixed(4)}
              </div>
              <div className="font-mono-data text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {totalUsage.totalCalls} 次 · {totalUsage.totalTokens.toLocaleString()} t
              </div>
            </div>
          </div>

          <div className="max-h-56 overflow-auto rounded-lg border" style={{ borderColor: 'var(--border-subtle)' }}>
            <table className="w-full text-left text-[11px]" data-testid="usage-logs-table">
              <thead style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}>
                <tr>
                  <th className="px-2 py-1.5">角色</th>
                  <th className="px-2 py-1.5">模型</th>
                  <th className="px-2 py-1.5">状态</th>
                  <th className="px-2 py-1.5 text-right">耗时</th>
                  <th className="px-2 py-1.5 text-right">Tokens</th>
                  <th className="px-2 py-1.5 text-right">思考</th>
                  <th className="px-2 py-1.5 text-right">USD</th>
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
                    <tr key={log.id} className="border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                      <td className="px-2 py-1.5">{log.agentRole}</td>
                      <td className="max-w-[9rem] truncate px-2 py-1.5" title={log.model}>{log.model}</td>
                      <td
                        className="whitespace-nowrap px-2 py-1.5"
                        style={{ color: log.success ? 'var(--status-ok)' : 'var(--status-danger)' }}
                        title={log.errorCode ?? 'OK'}
                      >
                        {log.success ? 'OK' : log.errorCode || 'ERR'}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1.5 text-right">{formatDurationCompact(log.durationMs)}</td>
                      <td className="px-2 py-1.5 text-right">{log.totalTokens}</td>
                      <td className="px-2 py-1.5 text-right" style={{ color: log.reasoningTokens > 0 ? 'var(--accent-text)' : 'var(--text-muted)' }}>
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
          <h2 className="font-serif-prose text-base font-semibold">自定义模型单价（每百万 Token / USD）</h2>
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

          <div className="max-h-44 overflow-y-auto rounded-lg border" style={{ borderColor: 'var(--border-subtle)' }}>
            <table className="w-full text-left text-[11px]">
              <thead style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}>
                <tr>
                  <th className="px-2.5 py-1.5">供应商</th>
                  <th className="px-2.5 py-1.5">模式</th>
                  <th className="px-2.5 py-1.5 text-right">入 / 缓 / 出 ($)</th>
                </tr>
              </thead>
              <tbody className="font-mono-data">
                {pricing.map((p) => (
                  <tr key={`${p.providerType}-${p.modelPattern}`} className="border-t" style={{ borderColor: 'var(--border-subtle)' }}>
                    <td className="px-2.5 py-1">{p.providerType}</td>
                    <td className="px-2.5 py-1">{p.modelPattern}</td>
                    <td className="px-2.5 py-1 text-right">
                      {p.pricing.inputPerMillionUsd} / {p.pricing.cachedInputPerMillionUsd ?? 0} / {p.pricing.outputPerMillionUsd}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
