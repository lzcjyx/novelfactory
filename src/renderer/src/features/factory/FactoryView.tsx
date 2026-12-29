import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Cpu,
  Download,
  ListFilter,
  Pause,
  Pencil,
  Play,
  RotateCw,
  Save,
  Sparkles,
  Wifi
} from 'lucide-react';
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
  ExportPlatformPreset,
  ModelBinding
} from '@shared/types/domain';
import {
  ApprovalBadge,
  Badge,
  RunStatusBadge
} from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { BudgetPricingPanel } from './BudgetPricingPanel';
import { EcoSyncAndCostPanel } from './EcoSyncAndCostPanel';
import { EmbeddingPanel } from './EmbeddingPanel';
import {
  AGENT_ROLES,
  STAGES,
  SectionHeading,
  modeToThinking,
  parseMaxOutputTokensDraft,
  thinkingToMode,
  type RouteDraftEntry,
  type ThinkingModeValue
} from './factoryShared';
import { LocalStoragePanel } from './LocalStoragePanel';
import { McpServerPanel } from './McpServerPanel';
import { PromptLibraryPanel } from './PromptLibraryPanel';
import { ProvidersPanel } from './ProvidersPanel';

export function FactoryView() {
  const pushToast = useAppStore((s) => s.pushToast);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);

  // Fine-grained selectors so streaming writer_text deltas never re-render FactoryView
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

  // Route draft map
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

  // Embedding binding draft
  const [embProviderId, setEmbProviderId] = useState('');
  const [embModel, setEmbModel] = useState('BAAI/bge-m3');

  // Runtime cooldown / throttling & Beta Reader draft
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
        if (dirtyRolesRef.current.has(r.role)) {
          continue;
        }
        next[r.role] = {
          primaryProviderId: providerIdSet.has(r.primary.providerId) ? r.primary.providerId : '',
          primaryModel: r.primary.model,
          primaryThinkingMode: thinkingToMode(r.primary.thinking),
          primaryTemperature: r.primary.temperature,
          primaryMaxOutputTokensDraft:
            r.primary.maxOutputTokens !== undefined ? String(r.primary.maxOutputTokens) : '',
          primaryThinking: r.primary.thinking,
          fallbackProviderId:
            r.fallback && providerIdSet.has(r.fallback.providerId) ? r.fallback.providerId : '',
          fallbackModel: r.fallback?.model ?? '',
          fallbackTemperature: r.fallback?.temperature,
          fallbackMaxOutputTokensDraft:
            r.fallback?.maxOutputTokens !== undefined ? String(r.fallback.maxOutputTokens) : '',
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
          next[role] = {
            ...next[role],
            fallbackProviderId: '',
            fallbackModel: '',
            fallbackMaxOutputTokensDraft: ''
          };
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
    const br = runtimeSettings.betaReader ?? DEFAULT_BETA_READER_SETTINGS;
    setBetaReaderDraft(br);
    setBetaThresholdDraft(br.blockingThreshold !== null ? String(br.blockingThreshold) : '');
  }, [
    runtimeSettings.sessionLimitCooldownMs,
    runtimeSettings.interStageDelayMs,
    runtimeSettings.betaReader
  ]);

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
      const results = await Promise.all(enabled.map((p) => fetchProviderModels(p.id)));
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

  const buildRouteFromDraft = (
    role: AgentRole
  ): { ok: true; route: AgentRouteConfig } | { ok: false; error: string } => {
    const draft = routeDrafts[role];
    if (!draft.primaryProviderId || !draft.primaryModel.trim()) {
      return { ok: false, error: `请为 ${role} 选择主供应商和模型名称` };
    }
    const primaryMaxRes = parseMaxOutputTokensDraft(
      draft.primaryMaxOutputTokensDraft,
      `${role} 主模型 maxOutputTokens`
    );
    if (!primaryMaxRes.ok) {
      return primaryMaxRes;
    }
    const hasFallback = Boolean(draft.fallbackProviderId && draft.fallbackModel.trim());
    let fallbackMaxTokens: number | undefined;
    if (hasFallback) {
      const fbMaxRes = parseMaxOutputTokensDraft(
        draft.fallbackMaxOutputTokensDraft,
        `${role} 备选模型 maxOutputTokens`
      );
      if (!fbMaxRes.ok) {
        return fbMaxRes;
      }
      fallbackMaxTokens = fbMaxRes.value;
    }
    const primaryThinking = modeToThinking(draft.primaryThinkingMode, draft.primaryThinking);
    const route: AgentRouteConfig = {
      role,
      primary: {
        providerId: draft.primaryProviderId,
        model: draft.primaryModel.trim(),
        ...(draft.primaryTemperature !== undefined ? { temperature: draft.primaryTemperature } : {}),
        ...(primaryMaxRes.value !== undefined ? { maxOutputTokens: primaryMaxRes.value } : {}),
        ...(primaryThinking ? { thinking: primaryThinking } : {})
      },
      ...(hasFallback
        ? {
            fallback: {
              providerId: draft.fallbackProviderId,
              model: draft.fallbackModel.trim(),
              ...(draft.fallbackTemperature !== undefined
                ? { temperature: draft.fallbackTemperature }
                : {}),
              ...(fallbackMaxTokens !== undefined ? { maxOutputTokens: fallbackMaxTokens } : {}),
              ...(draft.fallbackThinking ? { thinking: draft.fallbackThinking } : {})
            }
          }
        : {})
    };
    return { ok: true, route };
  };

  const activePresetId = useMemo<RoutePresetDefinition['id'] | null>(() => {
    for (const preset of RECOMMENDED_ROUTE_PRESETS) {
      const matched = AGENT_ROLES.every(({ role }) => {
        const draft = routeDrafts[role];
        const cfg = preset.roles[role];
        return (
          draft.primaryThinkingMode === cfg.thinkingLevel &&
          draft.primaryMaxOutputTokensDraft.trim() === String(cfg.maxOutputTokens)
        );
      });
      if (matched) {
        return preset.id;
      }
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
          primaryThinking:
            cfg.thinkingLevel === 'off'
              ? { enabled: false }
              : { enabled: true, level: cfg.thinkingLevel },
          primaryMaxOutputTokensDraft: String(cfg.maxOutputTokens)
        };
      }
      return next;
    });
    pushToast(
      'info',
      `已应用${formatCornerQuotedTitle(preset.label)}预设（${preset.summary}），点击「保存全部」或各角色「保存」生效`
    );
  };

  const handleSaveRoute = async (role: AgentRole) => {
    const built = buildRouteFromDraft(role);
    if (!built.ok) {
      pushToast('warn', built.error);
      return;
    }
    try {
      await getApi().saveRoute(built.route);
      dirtyRolesRef.current.delete(role);
      await refreshAiConfig();
      pushToast(
        'ok',
        `已保存 ${role} 模型路由${
          built.route.primary.maxOutputTokens !== undefined
            ? `（上限 ${built.route.primary.maxOutputTokens}）`
            : ''
        }`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveAllRoutes = async () => {
    const toSave: AgentRouteConfig[] = [];
    for (const { role } of AGENT_ROLES) {
      const draft = routeDrafts[role];
      if (!draft.primaryProviderId || !draft.primaryModel.trim()) {
        continue;
      }
      const built = buildRouteFromDraft(role);
      if (!built.ok) {
        pushToast('warn', built.error);
        return;
      }
      toSave.push(built.route);
    }
    if (toSave.length === 0) {
      pushToast('warn', '请先为至少一个角色配置主供应商和模型名称');
      return;
    }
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
      if (savedAny) {
        await refreshAiConfig();
      }
      setIsSavingAllRoutes(false);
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
    const trimmedBetaThreshold = betaThresholdDraft.trim();
    let parsedBetaThreshold: number | null = null;
    if (trimmedBetaThreshold) {
      if (!/^\d+$/.test(trimmedBetaThreshold)) {
        pushToast('warn', 'Beta Reader 拦截阈值需为 1–100 的整数（留空仅软告警）');
        return;
      }
      const n = Number(trimmedBetaThreshold);
      if (n < 1 || n > 100) {
        pushToast('warn', 'Beta Reader 拦截阈值需为 1–100 的整数（留空仅软告警）');
        return;
      }
      parsedBetaThreshold = n;
    }
    setIsSavingRuntimeSettings(true);
    try {
      const saved = await getApi().saveRuntimeSettings({
        sessionLimitCooldownMs: parsedCooldown,
        interStageDelayMs: parsedStageDelay,
        betaReader: {
          ...betaReaderDraft,
          blockingThreshold: parsedBetaThreshold
        }
      });
      setSessionLimitCooldownDraft(String(saved.sessionLimitCooldownMs));
      setInterStageDelayDraft(String(saved.interStageDelayMs));
      await refreshAiConfig();
      pushToast(
        'ok',
        `已保存冷却策略：429 会话冷却 ${saved.sessionLimitCooldownMs}ms · 阶段间隔 ${saved.interStageDelayMs}ms${saved.betaReader?.enabled ? ' · Beta Reader 已启用' : ''}`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsSavingRuntimeSettings(false);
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

      {/* Batch Pipeline Monitor */}
      <section className="nf-panel space-y-4 p-5">
        <SectionHeading
          icon={Activity}
          title="卷内五步批跑控制台"
          right={
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                tone={offPeakInfo.isOffPeak ? 'ok' : 'neutral'}
                dot
              >
                <span data-testid="deepseek-offpeak-badge" title={offPeakInfo.windowDesc}>
                  {offPeakInfo.label}
                </span>
              </Badge>
              {liveRun && (
                <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  #{liveRun.currentChapterIndex} · ${liveRun.spentUsd.toFixed(4)}
                </span>
              )}
              {liveRun && <RunStatusBadge status={liveRun.status} />}
            </div>
          }
        />

        {!bookState ? (
          <p className="py-2 text-xs" style={{ color: 'var(--text-muted)' }}>
            尚未打开书籍；下方存储路径、供应商与路由配置可随时提前设置。
          </p>
        ) : (
          <>
            <div className="grid gap-3 md:grid-cols-6">
              <div className="space-y-1 md:col-span-2">
                <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  目标卷
                </label>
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
                <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  起始章
                </label>
                <input
                  type="number"
                  min={1}
                  className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                  value={startCh}
                  onChange={(e) => setStartCh(Number(e.target.value) || 1)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  结束章
                </label>
                <input
                  type="number"
                  min={1}
                  className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                  value={endCh}
                  onChange={(e) => setEndCh(Number(e.target.value) || 1)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  质检阈值
                </label>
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
                <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                  输入预算
                </label>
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

            {/* Minimal hairline 5-stage progress rail */}
            <div className="space-y-1.5">
              <div
                className="grid grid-cols-5 overflow-hidden rounded-md border"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
              >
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
                  const dotColor = isActive
                    ? 'var(--status-info)'
                    : isPausedHere
                      ? liveRun?.status === 'paused_critic' || liveRun?.status === 'failed'
                        ? 'var(--status-danger)'
                        : 'var(--status-warn)'
                      : isPassed
                        ? 'var(--status-ok)'
                        : 'var(--border-strong)';
                  return (
                    <div
                      key={st.id}
                      className={`flex items-center justify-center gap-1.5 px-2 py-2 text-[11px] font-medium transition-colors duration-200 ${
                        idx > 0 ? 'border-l' : ''
                      }`}
                      style={{
                        borderColor: 'var(--border-subtle)',
                        background: isActive
                          ? 'var(--status-info-soft)'
                          : isPausedHere
                            ? liveRun?.status === 'paused_critic' || liveRun?.status === 'failed'
                              ? 'var(--status-danger-soft)'
                              : 'var(--status-warn-soft)'
                            : isPassed
                              ? 'var(--status-ok-soft)'
                              : 'transparent',
                        color:
                          isActive || isPausedHere || isPassed
                            ? 'var(--text-primary)'
                            : 'var(--text-muted)'
                      }}
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          isActive ? 'animate-nf-pulse' : ''
                        }`}
                        style={{ background: dotColor }}
                      />
                      <span className="truncate">{st.label}</span>
                    </div>
                  );
                })}
              </div>
              {liveRun?.status === 'running' && (
                <div
                  className="nf-progress-indeterminate h-[2px] w-full rounded-full"
                  style={{ background: 'var(--border-subtle)' }}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isStarting || isResuming || liveRun?.status === 'running'}
                onClick={() => void handleStartBatch()}
                data-testid="start-batch-pipeline-btn"
                className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs"
              >
                <Play size={12.5} />
                {isStarting ? '批量运行中…' : '启动卷内批量生成'}
              </button>
              <button
                type="button"
                disabled={!liveRun || liveRun.status !== 'running'}
                onClick={() => void handlePauseBatch()}
                className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
              >
                <Pause size={12.5} />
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
                    className="nf-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                  >
                    <RotateCw size={12} />
                    重新质检
                  </button>
                  <button
                    type="button"
                    disabled={isResuming}
                    onClick={() => void handleResumeBatch('retry_write')}
                    data-testid="resume-retry-write-btn"
                    className="nf-btn-primary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                  >
                    <Sparkles size={12} />
                    带意见重写
                  </button>
                  <button
                    type="button"
                    disabled={isResuming}
                    onClick={() => void handleResumeBatch('force_approve')}
                    data-testid="resume-force-approve-btn"
                    className="nf-btn-ok px-3 py-1.5 text-xs"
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
                      className="nf-btn-ok inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                    >
                      <RotateCw size={12} />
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
              <label
                className="ml-auto flex items-center gap-1.5 text-[11.5px]"
                style={{ color: 'var(--text-secondary)' }}
              >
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
                className="rounded-md border px-3 py-2 text-xs"
                style={{
                  borderColor: 'color-mix(in srgb, var(--status-warn) 35%, transparent)',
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
                className="rounded-md border p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
              >
                <div className="mb-2 flex items-center justify-between text-[11.5px] font-medium">
                  <span style={{ color: 'var(--text-secondary)' }}>
                    可折叠思考链日志 (reasoning_content)
                  </span>
                  <button
                    type="button"
                    className="nf-btn-ghost px-1.5 py-0.5 text-[11px]"
                    onClick={clearStreamingLogs}
                  >
                    清空
                  </button>
                </div>
                <div className="pane-scroll max-h-40 space-y-1.5 overflow-y-auto">
                  {reasoningLogs.length === 0 ? (
                    <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      暂无推理思考流（开启思考模式后自动捕获）。
                    </p>
                  ) : (
                    reasoningLogs.map((log) => (
                      <details
                        key={log.id}
                        className="rounded border px-2.5 py-1.5 text-xs"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          background: 'var(--bg-surface)'
                        }}
                      >
                        <summary className="cursor-pointer font-medium">
                          第{log.chapterIndex}章 · 思考链 ({log.text.length} 字符)
                        </summary>
                        <pre
                          className="font-mono-data mt-2 whitespace-pre-wrap text-[11px]"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {log.text}
                        </pre>
                      </details>
                    ))
                  )}
                </div>
              </div>

              <div
                className="rounded-md border p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
              >
                <div
                  className="mb-2 text-[11.5px] font-medium"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  流水线实时事件流
                </div>
                <div className="pane-scroll font-mono-data max-h-40 space-y-1 overflow-y-auto text-[11px]">
                  {eventLogs.length === 0 ? (
                    <p style={{ color: 'var(--text-muted)' }}>等待事件…</p>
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

      <LocalStoragePanel />

      <ProvidersPanel onFetchModels={handleFetchModels} />

      <EmbeddingPanel
        embeddingProviders={embeddingProviders}
        embProviderId={embProviderId}
        setEmbProviderId={setEmbProviderId}
        embModel={embModel}
        setEmbModel={setEmbModel}
        manualEmbedding={manualEmbedding}
        setManualEmbedding={setManualEmbedding}
        onFetchModels={handleFetchModels}
        onSaveEmbedding={handleSaveEmbedding}
      />

      {/* 5-Role Routing */}
      <section className="nf-panel space-y-4 p-5">
        <SectionHeading
          icon={Cpu}
          title="五大 Agent 角色模型路由"
          description="主备模型自动故障转移，按角色独立控制思考强度与 maxOutputTokens（留空使用模型默认；长章思考建议 8192–32768）。"
          right={
            <button
              type="button"
              data-testid="fetch-all-models-btn"
              disabled={isFetchingAllModels || !providers.some((p) => p.isEnabled)}
              onClick={() => void handleFetchAllModels()}
              className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <RotateCw size={12} className={isFetchingAllModels ? 'animate-spin' : undefined} />
              {isFetchingAllModels ? '获取中…' : '获取全部模型'}
            </button>
          }
        />

        <div
          className="space-y-2 rounded-md border px-3 py-2"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                一键预设：
              </span>
              {RECOMMENDED_ROUTE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`route-preset-${preset.id}`}
                  title={preset.summary}
                  onClick={() => handleApplyRoutePreset(preset)}
                  className={`px-2.5 py-1 text-[11px] ${
                    activePresetId === preset.id ? 'nf-btn-primary' : 'nf-btn-secondary'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={isSavingAllRoutes}
              data-testid="save-all-routes-btn"
              onClick={() => void handleSaveAllRoutes()}
              className="nf-btn-primary inline-flex shrink-0 items-center gap-1 px-3 py-1 text-[11px]"
            >
              <Save size={11.5} />
              {isSavingAllRoutes ? '保存中…' : '保存全部'}
            </button>
          </div>
          {activePreset?.recommendationNote && (
            <p
              className="text-[11px] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
              data-testid="route-preset-note"
            >
              {activePreset.recommendationNote}
            </p>
          )}
        </div>

        <div
          className="rounded-md border"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          {AGENT_ROLES.map(({ role, label, hint }, idx) => {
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
                ? 'OpenAI 兼容透传：关闭→reasoning_effort:"none"，开启→使用上游默认，minimal..xhigh→reasoning_effort'
                : primaryProvider?.providerType === 'deepseek'
                  ? 'DeepSeek：关闭→thinking:{type:"disabled"}，开启→thinking:{type:"enabled"}，等级→reasoning_effort'
                  : '思考强度（按供应商适配器映射）';
            return (
              <div
                key={role}
                className={`grid gap-2.5 p-3 xl:grid-cols-[9.5rem_minmax(0,1fr)_auto] xl:items-center ${
                  idx > 0 ? 'border-t' : ''
                }`}
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium">{label}</div>
                  <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    {hint}
                  </div>
                  {activePreset?.roleModelHints?.[role] && (
                    <div
                      className="mt-0.5 text-[10px]"
                      style={{ color: 'var(--mark-warm)' }}
                      data-testid={`route-role-hint-${role}`}
                    >
                      {activePreset.roleModelHints[role]}
                    </div>
                  )}
                </div>
                <div className="min-w-0 space-y-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="w-4 shrink-0 text-center text-[10px] font-semibold"
                      style={{ color: 'var(--mark-warm)' }}
                    >
                      主
                    </span>
                    <select
                      data-testid={`route-primary-provider-${role}`}
                      title={
                        providers.find((p) => p.id === draft.primaryProviderId)?.name ?? '主供应商'
                      }
                      className="nf-input w-40 shrink-0 px-2 py-1 text-xs"
                      value={draft.primaryProviderId}
                      onChange={(e) => {
                        const nextProviderId = e.target.value;
                        dirtyRolesRef.current.add(role);
                        setManualPrimary((prev) => ({ ...prev, [role]: false }));
                        setRouteDrafts((p) => ({
                          ...p,
                          [role]: { ...p[role], primaryProviderId: nextProviderId }
                        }));
                      }}
                    >
                      <option value="">主供应商</option>
                      {providers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    {showPrimarySelect ? (
                      <select
                        aria-label={`${role} 主模型`}
                        title={draft.primaryModel || '选择主模型'}
                        data-testid={`route-primary-model-select-${role}`}
                        className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                        value={draft.primaryModel}
                        onChange={(e) => {
                          dirtyRolesRef.current.add(role);
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], primaryModel: e.target.value }
                          }));
                        }}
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
                        placeholder="点击右侧获取模型或手动输入"
                        value={draft.primaryModel}
                        onChange={(e) => {
                          dirtyRolesRef.current.add(role);
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], primaryModel: e.target.value }
                          }));
                        }}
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
                        className="nf-btn-ghost shrink-0 p-1.5"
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
                      className="nf-input w-40 shrink-0 px-2 py-1 text-xs"
                      value={draft.fallbackProviderId}
                      onChange={(e) => {
                        const nextProviderId = e.target.value;
                        dirtyRolesRef.current.add(role);
                        setManualFallback((prev) => ({ ...prev, [role]: false }));
                        setRouteDrafts((p) => ({
                          ...p,
                          [role]: {
                            ...p[role],
                            fallbackProviderId: nextProviderId,
                            ...(nextProviderId === ''
                              ? { fallbackModel: '', fallbackMaxOutputTokensDraft: '' }
                              : {})
                          }
                        }));
                      }}
                    >
                      <option value="">备选 (无)</option>
                      {providers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    {showFallbackSelect ? (
                      <select
                        aria-label={`${role} 备选模型`}
                        title={draft.fallbackModel || '选择备选模型'}
                        data-testid={`route-fallback-model-select-${role}`}
                        className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                        value={draft.fallbackModel}
                        onChange={(e) => {
                          dirtyRolesRef.current.add(role);
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], fallbackModel: e.target.value }
                          }));
                        }}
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
                        onChange={(e) => {
                          dirtyRolesRef.current.add(role);
                          setRouteDrafts((p) => ({
                            ...p,
                            [role]: { ...p[role], fallbackModel: e.target.value }
                          }));
                        }}
                      />
                    )}
                    {draft.fallbackProviderId && (
                      <>
                        <input
                          type="number"
                          min={1}
                          max={1000000}
                          step={1}
                          aria-label={`${role} 备选最大输出 Token`}
                          title="备选模型 maxOutputTokens（留空使用模型默认）"
                          data-testid={`route-fallback-max-tokens-${role}`}
                          className="nf-input font-mono-data w-24 shrink-0 px-2 py-1 text-xs"
                          placeholder="输出上限"
                          value={draft.fallbackMaxOutputTokensDraft}
                          onChange={(e) => {
                            dirtyRolesRef.current.add(role);
                            setRouteDrafts((p) => ({
                              ...p,
                              [role]: {
                                ...p[role],
                                fallbackMaxOutputTokensDraft: e.target.value
                              }
                            }));
                          }}
                        />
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
                      </>
                    )}
                    {draft.fallbackProviderId && fallbackModels.length > 0 && (
                      <button
                        type="button"
                        data-testid={`toggle-fallback-manual-${role}`}
                        title={manualFallback[role] ? '切换为下拉列表选择' : '切换为手动输入'}
                        aria-label={`切换 ${role} 备选模型输入模式`}
                        className="nf-btn-ghost shrink-0 p-1.5"
                        onClick={() =>
                          setManualFallback((prev) => ({ ...prev, [role]: !prev[role] }))
                        }
                      >
                        {manualFallback[role] ? <ListFilter size={12} /> : <Pencil size={12} />}
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-1.5 xl:w-44 xl:flex-col xl:items-stretch">
                  <select
                    aria-label={`${role} 思考强度`}
                    title={thinkingTooltip}
                    data-testid={`route-thinking-${role}`}
                    className="nf-input px-2 py-1 text-xs"
                    value={draft.primaryThinkingMode}
                    onChange={(e) => {
                      const nextMode = e.target.value as ThinkingModeValue;
                      dirtyRolesRef.current.add(role);
                      setRouteDrafts((p) => {
                        const prevEntry = p[role];
                        const clearedBudget =
                          prevEntry.primaryThinking &&
                          nextMode !== 'on' &&
                          nextMode !== '' &&
                          prevEntry.primaryThinking.level !== nextMode
                            ? {
                                ...prevEntry.primaryThinking,
                                budgetTokens: undefined,
                                level: nextMode === 'off' ? undefined : nextMode
                              }
                            : prevEntry.primaryThinking;
                        return {
                          ...p,
                          [role]: {
                            ...prevEntry,
                            primaryThinkingMode: nextMode,
                            primaryThinking: clearedBudget
                          }
                        };
                      });
                    }}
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
                  <label
                    className="flex items-center gap-1.5 text-[10.5px]"
                    style={{ color: 'var(--text-muted)' }}
                    title="主模型 maxOutputTokens（1–1000000，留空使用模型默认）"
                  >
                    <span className="shrink-0">上限</span>
                    <input
                      type="number"
                      min={1}
                      max={1000000}
                      step={1}
                      aria-label={`${role} 主模型最大输出 Token`}
                      data-testid={`route-primary-max-tokens-${role}`}
                      className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                      placeholder="模型默认"
                      value={draft.primaryMaxOutputTokensDraft}
                      onChange={(e) => {
                        dirtyRolesRef.current.add(role);
                        setRouteDrafts((p) => ({
                          ...p,
                          [role]: {
                            ...p[role],
                            primaryMaxOutputTokensDraft: e.target.value
                          }
                        }));
                      }}
                    />
                  </label>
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
          className="space-y-2 rounded-md border p-3.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
        >
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex flex-wrap items-end gap-4">
              <label className="space-y-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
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
              <label className="space-y-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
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
              {isSavingRuntimeSettings ? '保存中…' : '保存冷却策略'}
            </button>
          </div>
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            命中 <code className="font-mono-data">user_session_limit</code> 时按 1×/2×/3× 冷却重试（设 0 回退常规退避）。阶段间隔仅在相邻阶段间生效，普通云端 API 保持 0 即可。
          </p>

          {/* Beta Reader commercial retention gate */}
          <div
            className="flex flex-wrap items-center gap-3 border-t pt-2.5 text-[11.5px]"
            style={{ borderColor: 'var(--border-subtle)' }}
            data-testid="beta-reader-settings-row"
          >
            <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium">
              <input
                type="checkbox"
                checked={betaReaderDraft.enabled}
                onChange={(e) =>
                  setBetaReaderDraft((prev) => ({ ...prev, enabled: e.target.checked }))
                }
                data-testid="beta-reader-enabled-checkbox"
              />
              <span>启用 Beta Reader 追读力试读</span>
            </label>
            <select
              className="nf-input px-2 py-1 text-xs"
              aria-label="Beta Reader 平台口味"
              value={betaReaderDraft.platformTaste}
              onChange={(e) =>
                setBetaReaderDraft((prev) => ({
                  ...prev,
                  platformTaste: e.target.value as ExportPlatformPreset
                }))
              }
            >
              <option value="standard">口味：通用商业</option>
              <option value="qidian">口味：起点厚重</option>
              <option value="fanqie">口味：番茄爽文</option>
              <option value="jinjiang">口味：晋江情感</option>
            </select>
            <select
              className="nf-input px-2 py-1 text-xs"
              aria-label="Beta Reader 复用角色"
              value={betaReaderDraft.role}
              onChange={(e) =>
                setBetaReaderDraft((prev) => ({
                  ...prev,
                  role: e.target.value as BetaReaderSettings['role']
                }))
              }
            >
              <option value="extractor">模型：复用 Extractor（省钱）</option>
              <option value="planner">模型：复用 Planner</option>
              <option value="critic">模型：复用 Critic</option>
            </select>
            <label className="inline-flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
              <span>拦截线</span>
              <input
                type="number"
                min={1}
                max={100}
                placeholder="仅软提示"
                className="nf-input font-mono-data w-20 px-2 py-1 text-xs"
                value={betaThresholdDraft}
                onChange={(e) => setBetaThresholdDraft(e.target.value)}
              />
            </label>
          </div>
        </div>
      </section>

      <PromptLibraryPanel />

      <McpServerPanel />

      <EcoSyncAndCostPanel />

      <BudgetPricingPanel />
    </div>
  );
}
