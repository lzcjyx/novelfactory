import { useEffect, useMemo, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import {
  DEFAULT_BETA_READER_SETTINGS,
  RECOMMENDED_ROUTE_PRESETS,
  supportsEmbeddings,
  type RoutePresetDefinition
} from '@shared/contracts/ai';
import { isDeepSeekOffPeakUtc } from '@shared/utils/offPeak';
import type { ResumePipelineAction } from '@shared/contracts/pipeline';
import type {
  AgentRole,
  AgentRouteConfig,
  BetaReaderSettings,
  ModelBinding
} from '@shared/types/domain';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { AgentRoutesPanel } from './AgentRoutesPanel';
import { BatchPipelinePanel } from './BatchPipelinePanel';
import { BudgetPricingPanel } from './BudgetPricingPanel';
import { EcoSyncAndCostPanel } from './EcoSyncAndCostPanel';
import { EmbeddingPanel } from './EmbeddingPanel';
import {
  AGENT_ROLES,
  modeToThinking,
  parseMaxOutputTokensDraft,
  thinkingToMode,
  type RouteDraftEntry
} from './factoryShared';
import { LocalStoragePanel } from './LocalStoragePanel';
import { McpServerPanel } from './McpServerPanel';
import { PromptLibraryPanel } from './PromptLibraryPanel';
import { ProvidersPanel } from './ProvidersPanel';

export function FactoryView() {
  const pushToast = useAppStore((s) => s.pushToast);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);

  const bookState = useWorkspaceStore((s) => s.bookState);
  const providers = useWorkspaceStore((s) => s.providers);
  const modelsByProvider = useWorkspaceStore((s) => s.modelsByProvider);
  const loadingModelsByProvider = useWorkspaceStore((s) => s.loadingModelsByProvider);
  const routes = useWorkspaceStore((s) => s.routes);
  const embeddingStatus = useWorkspaceStore((s) => s.embeddingStatus);
  const runtimeSettings = useWorkspaceStore((s) => s.runtimeSettings);
  const liveRun = useWorkspaceStore((s) => s.liveRun);
  const liveStage = useWorkspaceStore((s) => s.liveStage);
  const reasoningLogs = useWorkspaceStore((s) => s.reasoningLogs);
  const eventLogs = useWorkspaceStore((s) => s.eventLogs);

  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshAiConfig = useWorkspaceStore((s) => s.refreshAiConfig);
  const fetchProviderModels = useWorkspaceStore((s) => s.fetchProviderModels);
  const refreshUsage = useWorkspaceStore((s) => s.refreshUsage);
  const clearStreamingLogs = useWorkspaceStore((s) => s.clearStreamingLogs);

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

  const [routeDrafts, setRouteDrafts] = useState<Record<AgentRole, RouteDraftEntry>>({
    architect: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: '', primaryMaxOutputTokensDraft: '', fallbackProviderId: '', fallbackModel: '', fallbackMaxOutputTokensDraft: '' },
    planner: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: 'off', primaryMaxOutputTokensDraft: '', fallbackProviderId: '', fallbackModel: '', fallbackMaxOutputTokensDraft: '' },
    writer: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: '', primaryMaxOutputTokensDraft: '', fallbackProviderId: '', fallbackModel: '', fallbackMaxOutputTokensDraft: '' },
    critic: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: 'low', primaryMaxOutputTokensDraft: '', fallbackProviderId: '', fallbackModel: '', fallbackMaxOutputTokensDraft: '' },
    extractor: { primaryProviderId: '', primaryModel: 'deepseek-flash', primaryThinkingMode: 'off', primaryMaxOutputTokensDraft: '', fallbackProviderId: '', fallbackModel: '', fallbackMaxOutputTokensDraft: '' }
  });
  const dirtyRolesRef = useRef<Set<AgentRole>>(new Set());
  const [isSavingAllRoutes, setIsSavingAllRoutes] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [manualPrimary, setManualPrimary] = useState<Partial<Record<AgentRole, boolean>>>({});
  const [manualFallback, setManualFallback] = useState<Partial<Record<AgentRole, boolean>>>({});
  const [manualEmbedding, setManualEmbedding] = useState(false);
  const [isFetchingAllModels, setIsFetchingAllModels] = useState(false);

  const [embProviderId, setEmbProviderId] = useState('');
  const [embModel, setEmbModel] = useState('BAAI/bge-m3');

  const [sessionLimitCooldownDraft, setSessionLimitCooldownDraft] = useState('5000');
  const [interStageDelayDraft, setInterStageDelayDraft] = useState('0');
  const [betaReaderDraft, setBetaReaderDraft] = useState<BetaReaderSettings>({
    ...DEFAULT_BETA_READER_SETTINGS
  });
  const [betaThresholdDraft, setBetaThresholdDraft] = useState('');
  const [isSavingRuntimeSettings, setIsSavingRuntimeSettings] = useState(false);
  const offPeakInfo = useMemo(() => isDeepSeekOffPeakUtc(), []);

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
        if (dirtyRolesRef.current.has(r.role)) continue;
        next[r.role] = {
          primaryProviderId: providerIdSet.has(r.primary.providerId) ? r.primary.providerId : '',
          primaryModel: r.primary.model,
          primaryThinkingMode: thinkingToMode(r.primary.thinking),
          primaryTemperature: r.primary.temperature,
          primaryMaxOutputTokensDraft: r.primary.maxOutputTokens !== undefined ? String(r.primary.maxOutputTokens) : '',
          primaryThinking: r.primary.thinking,
          fallbackProviderId: r.fallback && providerIdSet.has(r.fallback.providerId) ? r.fallback.providerId : '',
          fallbackModel: r.fallback?.model ?? '',
          fallbackTemperature: r.fallback?.temperature,
          fallbackMaxOutputTokensDraft: r.fallback?.maxOutputTokens !== undefined ? String(r.fallback.maxOutputTokens) : '',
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
          next[role] = { ...next[role], fallbackProviderId: '', fallbackModel: '', fallbackMaxOutputTokensDraft: '' };
        }
      }
      return next;
    });
  }, [routes, providers]);

  useEffect(() => {
    if (embeddingStatus?.binding && embeddingProviders.some((p) => p.id === embeddingStatus.binding?.providerId)) {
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
    const br = runtimeSettings.betaReader ?? DEFAULT_BETA_READER_SETTINGS;
    setBetaReaderDraft(br);
    setBetaThresholdDraft(br.blockingThreshold !== null ? String(br.blockingThreshold) : '');
  }, [runtimeSettings.sessionLimitCooldownMs, runtimeSettings.interStageDelayMs, runtimeSettings.betaReader]);

  const activeVolume = useMemo(
    () => bookState?.volumes.find((v) => v.id === selectedVolId) ?? null,
    [bookState?.volumes, selectedVolId]
  );

  const handleFetchModels = async (
    providerId: string,
    target?:
      | { kind: 'primary'; role: AgentRole }
      | { kind: 'fallback'; role: AgentRole }
      | { kind: 'embedding' }
      | { kind?: 'chat' | 'embedding' }
  ) => {
    if (!providerId) { pushToast('warn', '请先选择供应商'); return; }
    const res = await fetchProviderModels(providerId);
    if (res.stale) return;
    if (!res.ok) { pushToast('danger', `获取模型失败：${res.errorMessage ?? res.errorCode ?? '未知错误'}`); return; }
    if (target?.kind === 'primary') {
      setManualPrimary((prev) => ({ ...prev, [target.role]: false }));
      if (res.models.length > 0) {
        const firstModelId = res.models[0]!.id;
        setRouteDrafts((prev) =>
          prev[target.role].primaryModel.trim()
            ? prev
            : { ...prev, [target.role]: { ...prev[target.role], primaryModel: firstModelId } }
        );
      }
    } else if (target?.kind === 'fallback') {
      setManualFallback((prev) => ({ ...prev, [target.role]: false }));
    } else if (target?.kind === 'embedding') {
      setManualEmbedding(false);
      const firstEmbed = res.models.find((m) => m.isEmbedding);
      if (firstEmbed) setEmbModel((prev) => (prev.trim() ? prev : firstEmbed.id));
    }
    pushToast(res.models.length === 0 ? 'warn' : 'ok', res.models.length === 0 ? '接口已响应，但未返回任何模型，可切换手动输入。' : `已获取 ${res.models.length} 个可用模型（${res.latencyMs}ms）`);
  };

  const handleFetchAllModels = async () => {
    const enabled = providers.filter((p) => p.isEnabled);
    if (enabled.length === 0) { pushToast('warn', '暂无已启用的供应商'); return; }
    setIsFetchingAllModels(true);
    try {
      const results = await Promise.all(enabled.map((p) => fetchProviderModels(p.id)));
      const freshResults = results.filter((r) => !r.stale);
      if (freshResults.length === 0) return;
      const okResults = freshResults.filter((r) => r.ok);
      const okProviderIds = new Set(okResults.map((r) => r.providerId));
      const failCount = freshResults.length - okResults.length;
      const totalModels = okResults.reduce((sum, r) => sum + r.models.length, 0);
      if (okProviderIds.size > 0) {
        setManualPrimary((prev) => {
          const next = { ...prev };
          for (const { role } of AGENT_ROLES) if (okProviderIds.has(routeDrafts[role].primaryProviderId)) next[role] = false;
          return next;
        });
        setManualFallback((prev) => {
          const next = { ...prev };
          for (const { role } of AGENT_ROLES) if (okProviderIds.has(routeDrafts[role].fallbackProviderId)) next[role] = false;
          return next;
        });
        if (embProviderId && okProviderIds.has(embProviderId)) setManualEmbedding(false);
      }
      pushToast(failCount === 0 ? 'ok' : 'warn', failCount === 0 ? `已为 ${okResults.length} 个供应商获取共 ${totalModels} 个模型` : `完成：成功 ${okResults.length} 个（共 ${totalModels} 个模型），失败 ${failCount} 个`);
    } finally {
      setIsFetchingAllModels(false);
    }
  };

  const buildRouteFromDraft = (role: AgentRole): { ok: true; route: AgentRouteConfig } | { ok: false; error: string } => {
    const draft = routeDrafts[role];
    if (!draft.primaryProviderId || !draft.primaryModel.trim()) {
      return { ok: false, error: `请为 ${role} 选择主供应商和模型名称` };
    }
    const primaryMaxRes = parseMaxOutputTokensDraft(draft.primaryMaxOutputTokensDraft, `${role} 主模型 maxOutputTokens`);
    if (!primaryMaxRes.ok) return primaryMaxRes;
    const hasFallback = Boolean(draft.fallbackProviderId && draft.fallbackModel.trim());
    let fallbackMaxTokens: number | undefined;
    if (hasFallback) {
      const fbMaxRes = parseMaxOutputTokensDraft(draft.fallbackMaxOutputTokensDraft, `${role} 备选模型 maxOutputTokens`);
      if (!fbMaxRes.ok) return fbMaxRes;
      fallbackMaxTokens = fbMaxRes.value;
    }
    const primaryThinking = modeToThinking(draft.primaryThinkingMode, draft.primaryThinking);
    // Preserve advanced options when editing the same model, but never copy them to a new endpoint.
    const saved = routes.find((r) => r.role === role);
    const extras = (binding: AgentRouteConfig['primary'] | undefined, provider: string, model: string) =>
      binding && binding.providerId === provider && binding.model === model.trim()
        ? { samplingOptions: binding.samplingOptions, cacheControl: binding.cacheControl }
        : {};
    return {
      ok: true,
      route: {
        role,
        primary: {
          providerId: draft.primaryProviderId,
          model: draft.primaryModel.trim(),
          ...extras(saved?.primary, draft.primaryProviderId, draft.primaryModel),
          ...(draft.primaryTemperature !== undefined ? { temperature: draft.primaryTemperature } : {}),
          ...(primaryMaxRes.value !== undefined ? { maxOutputTokens: primaryMaxRes.value } : {}),
          ...(primaryThinking ? { thinking: primaryThinking } : {})
        },
        ...(hasFallback
          ? {
              fallback: {
                providerId: draft.fallbackProviderId,
                model: draft.fallbackModel.trim(),
                ...extras(saved?.fallback, draft.fallbackProviderId, draft.fallbackModel),
                ...(draft.fallbackTemperature !== undefined ? { temperature: draft.fallbackTemperature } : {}),
                ...(fallbackMaxTokens !== undefined ? { maxOutputTokens: fallbackMaxTokens } : {}),
                ...(draft.fallbackThinking ? { thinking: draft.fallbackThinking } : {})
              }
            }
          : {})
      }
    };
  };

  const activePresetId = useMemo<RoutePresetDefinition['id'] | null>(() => {
    for (const preset of RECOMMENDED_ROUTE_PRESETS) {
      const matched = AGENT_ROLES.every(({ role }) => {
        const draft = routeDrafts[role];
        const cfg = preset.roles[role];
        return draft.primaryThinkingMode === cfg.thinkingLevel && draft.primaryMaxOutputTokensDraft.trim() === String(cfg.maxOutputTokens);
      });
      if (matched) return preset.id;
    }
    return null;
  }, [routeDrafts]);

  const activePreset = useMemo<RoutePresetDefinition | null>(
    () => RECOMMENDED_ROUTE_PRESETS.find((p) => p.id === activePresetId) ?? null,
    [activePresetId]
  );

  const handleApplyRoutePreset = (preset: RoutePresetDefinition) => {
    setRouteDrafts((prev) => {
      const next = { ...prev };
      for (const { role } of AGENT_ROLES) {
        const cfg = preset.roles[role];
        dirtyRolesRef.current.add(role);
        next[role] = {
          ...prev[role],
          primaryThinkingMode: cfg.thinkingLevel,
          primaryThinking: cfg.thinkingLevel === 'off' ? { enabled: false } : { enabled: true, level: cfg.thinkingLevel },
          primaryMaxOutputTokensDraft: String(cfg.maxOutputTokens)
        };
      }
      return next;
    });
    pushToast('info', `已应用${formatCornerQuotedTitle(preset.label)}预设（${preset.summary}），点击「保存全部」或各角色「保存」生效`);
  };

  const handleSaveRoute = async (role: AgentRole) => {
    const built = buildRouteFromDraft(role);
    if (!built.ok) { pushToast('warn', built.error); return; }
    try {
      await getApi().saveRoute(built.route);
      dirtyRolesRef.current.delete(role);
      await refreshAiConfig();
      pushToast('ok', `已保存 ${role} 模型路由${built.route.primary.maxOutputTokens !== undefined ? `（上限 ${built.route.primary.maxOutputTokens}）` : ''}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveAllRoutes = async () => {
    const toSave: AgentRouteConfig[] = [];
    for (const { role } of AGENT_ROLES) {
      const draft = routeDrafts[role];
      if (!draft.primaryProviderId || !draft.primaryModel.trim()) continue;
      const built = buildRouteFromDraft(role);
      if (!built.ok) { pushToast('warn', built.error); return; }
      toSave.push(built.route);
    }
    if (toSave.length === 0) { pushToast('warn', '请先为至少一个角色配置主供应商和模型名称'); return; }
    setIsSavingAllRoutes(true);
    let savedAny = false;
    try {
      for (const route of toSave) {
        await getApi().saveRoute(route);
        savedAny = true;
        dirtyRolesRef.current.delete(route.role);
      }
      pushToast('ok', `已保存全部 ${toSave.length} 个角色模型路由`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      if (savedAny) await refreshAiConfig();
      setIsSavingAllRoutes(false);
    }
  };

  const handleTestRoute = async (role: AgentRole) => {
    const draft = routeDrafts[role];
    if (!draft.primaryProviderId || !draft.primaryModel.trim()) { pushToast('warn', '请先填写主供应商和模型名称'); return; }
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
        [role]: { ok: res.ok, text: res.ok ? `OK · ${res.latencyMs}ms · ${res.replyPreview ?? ''}` : `失败 · ${res.errorMessage ?? res.errorCode ?? '未知错误'}` }
      }));
      void refreshUsage();
    } catch (error) {
      setTestResults((prev) => ({ ...prev, [role]: { ok: false, text: error instanceof Error ? error.message : String(error) } }));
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
    if (!/^\d+$/.test(cooldownText)) { pushToast('warn', '429 并发会话冷却时间需为 0–120000 ms 的整数'); return; }
    if (!/^\d+$/.test(stageDelayText)) { pushToast('warn', '阶段间冷却间隔需为 0–60000 ms 的整数'); return; }
    const parsedCooldown = Number(cooldownText);
    const parsedStageDelay = Number(stageDelayText);
    if (!Number.isSafeInteger(parsedCooldown) || parsedCooldown < 0 || parsedCooldown > 120_000) { pushToast('warn', '429 并发会话冷却时间需为 0–120000 ms 的整数'); return; }
    if (!Number.isSafeInteger(parsedStageDelay) || parsedStageDelay < 0 || parsedStageDelay > 60_000) { pushToast('warn', '阶段间冷却间隔需为 0–60000 ms 的整数'); return; }
    const trimmedBetaThreshold = betaThresholdDraft.trim();
    let parsedBetaThreshold: number | null = null;
    if (trimmedBetaThreshold) {
      if (!/^\d+$/.test(trimmedBetaThreshold) || Number(trimmedBetaThreshold) < 1 || Number(trimmedBetaThreshold) > 100) {
        pushToast('warn', 'Beta Reader 拦截阈值需为 1–100 的整数（留空仅软告警）');
        return;
      }
      parsedBetaThreshold = Number(trimmedBetaThreshold);
    }
    setIsSavingRuntimeSettings(true);
    try {
      const saved = await getApi().saveRuntimeSettings({
        sessionLimitCooldownMs: parsedCooldown,
        interStageDelayMs: parsedStageDelay,
        betaReader: { ...betaReaderDraft, blockingThreshold: parsedBetaThreshold }
      });
      setSessionLimitCooldownDraft(String(saved.sessionLimitCooldownMs));
      setInterStageDelayDraft(String(saved.interStageDelayMs));
      await refreshAiConfig();
      pushToast('ok', `已保存冷却策略：429 会话冷却 ${saved.sessionLimitCooldownMs}ms · 阶段间隔 ${saved.interStageDelayMs}ms${saved.betaReader?.enabled ? ' · Beta Reader 已启用' : ''}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsSavingRuntimeSettings(false);
    }
  };

  const handleStartBatch = async () => {
    if (!bookState || !activeVolume) { pushToast('warn', '请先打开书籍并选择目标卷'); return; }
    setIsStarting(true);
    try {
      const run = await getApi().startPipeline({
        bookId: bookState.book.id, volumeId: activeVolume.id,
        startChapterIndex: startCh, endChapterIndex: endCh,
        options: { passThreshold, maxCriticRetries: maxRetries, inputBudgetTokens }
      });
      await refreshActiveBook();
      if (run.status === 'completed') pushToast('ok', `批量流水线完成（第${startCh}–${endCh}章）`);
      else if (run.status === 'failed') pushToast('danger', `批量流水线异常终止：${run.pauseReason ?? run.status}`);
      else pushToast('warn', `批量流水线已暂停（${run.status}）：${run.pauseReason ?? '等待人工处理'}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsStarting(false);
    }
  };

  const handlePauseBatch = async () => {
    if (!bookState || !liveRun) return;
    try {
      await getApi().pausePipeline({ bookId: bookState.book.id, runId: liveRun.id });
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
      if (!Number.isFinite(val) || val < 0) { pushToast('warn', '新预算上限必须为大于或等于 0 的数字'); return; }
      parsedBudget = val;
    }
    setIsResuming(true);
    try {
      const run = await getApi().resumePipeline({
        bookId: bookState.book.id, runId: liveRun.id, action,
        ...(action === 'retry_write' && criticFeedback.trim() ? { humanFeedback: criticFeedback.trim() } : {}),
        ...(parsedBudget !== undefined ? { newBudgetLimitUsd: parsedBudget } : {})
      });
      await refreshActiveBook();
      if (action === 'retry_write') setCriticFeedback('');
      if (run.status === 'completed') pushToast('ok', `已按 [${action}] 恢复并完成流水线运行`);
      else if (run.status === 'failed') pushToast('danger', `恢复后运行异常：${run.pauseReason ?? run.status}`);
      else pushToast('warn', `恢复后已暂停（${run.status}）：${run.pauseReason ?? '等待人工处理'}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsResuming(false);
    }
  };

  return (
    <div className="mx-auto max-w-[1040px] space-y-6 px-6 py-6 pb-16">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-[20px] font-semibold tracking-[-0.02em]">工厂与设置</h1>
          <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            批跑控制台 · 本地存储路径 · DPAPI 密钥库 · 角色模型路由与费用统计
          </p>
        </div>
        <button
          type="button"
          disabled={!bookState}
          onClick={() => setShowExportModal(true)}
          data-testid="open-export-modal-btn"
          className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-[12.5px]"
        >
          <Download size={13.5} strokeWidth={1.8} />
          导出书稿
        </button>
      </header>

      <BatchPipelinePanel
        bookState={bookState}
        activeVolume={activeVolume}
        offPeakInfo={offPeakInfo}
        liveRun={liveRun}
        liveStage={liveStage}
        selectedVolId={selectedVolId}
        onSelectVolume={(vid) => {
          setSelectedVolId(vid);
          const chs = (bookState?.chapters ?? [])
            .filter((c) => c.volumeId === vid)
            .sort((a, b) => a.chapterIndex - b.chapterIndex);
          if (chs.length > 0) { setStartCh(chs[0]!.chapterIndex); setEndCh(chs[chs.length - 1]!.chapterIndex); }
        }}
        startCh={startCh} setStartCh={setStartCh} endCh={endCh} setEndCh={setEndCh}
        passThreshold={passThreshold} setPassThreshold={setPassThreshold}
        maxRetries={maxRetries} setMaxRetries={setMaxRetries}
        inputBudgetTokens={inputBudgetTokens} setInputBudgetTokens={setInputBudgetTokens}
        newBudgetLimit={newBudgetLimit} setNewBudgetLimit={setNewBudgetLimit}
        criticFeedback={criticFeedback} setCriticFeedback={setCriticFeedback}
        isStarting={isStarting} isResuming={isResuming}
        reasoningLogs={reasoningLogs} eventLogs={eventLogs}
        onStartBatch={() => void handleStartBatch()}
        onPauseBatch={() => void handlePauseBatch()}
        onResumeBatch={(action) => void handleResumeBatch(action)}
        onClearLogs={clearStreamingLogs}
      />

      <LocalStoragePanel />
      <ProvidersPanel onFetchModels={handleFetchModels} />
      <EmbeddingPanel
        embeddingProviders={embeddingProviders}
        embProviderId={embProviderId} setEmbProviderId={setEmbProviderId}
        embModel={embModel} setEmbModel={setEmbModel}
        manualEmbedding={manualEmbedding} setManualEmbedding={setManualEmbedding}
        onFetchModels={handleFetchModels} onSaveEmbedding={handleSaveEmbedding}
      />

      <AgentRoutesPanel
        providers={providers}
        modelsByProvider={modelsByProvider}
        loadingModelsByProvider={loadingModelsByProvider}
        routeDrafts={routeDrafts} setRouteDrafts={setRouteDrafts}
        dirtyRolesRef={dirtyRolesRef}
        manualPrimary={manualPrimary} setManualPrimary={setManualPrimary}
        manualFallback={manualFallback} setManualFallback={setManualFallback}
        activePresetId={activePresetId} activePreset={activePreset}
        isFetchingAllModels={isFetchingAllModels} isSavingAllRoutes={isSavingAllRoutes}
        testResults={testResults}
        sessionLimitCooldownDraft={sessionLimitCooldownDraft} setSessionLimitCooldownDraft={setSessionLimitCooldownDraft}
        interStageDelayDraft={interStageDelayDraft} setInterStageDelayDraft={setInterStageDelayDraft}
        betaReaderDraft={betaReaderDraft} setBetaReaderDraft={setBetaReaderDraft}
        betaThresholdDraft={betaThresholdDraft} setBetaThresholdDraft={setBetaThresholdDraft}
        isSavingRuntimeSettings={isSavingRuntimeSettings}
        onFetchModels={(pid, target) => void handleFetchModels(pid, target)}
        onFetchAllModels={() => void handleFetchAllModels()}
        onApplyPreset={handleApplyRoutePreset}
        onSaveAllRoutes={() => void handleSaveAllRoutes()}
        onSaveRoute={(role) => void handleSaveRoute(role)}
        onTestRoute={(role) => void handleTestRoute(role)}
        onSaveRuntimeSettings={() => void handleSaveRuntimeSettings()}
      />

      <PromptLibraryPanel key={bookState?.book.id ?? 'global'} inputBudgetTokens={inputBudgetTokens} />
      <McpServerPanel />
      <EcoSyncAndCostPanel />
      <BudgetPricingPanel />
    </div>
  );
}
