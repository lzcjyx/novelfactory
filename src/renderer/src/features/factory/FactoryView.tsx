import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Copy,
  Cpu,
  Download,
  FolderOpen,
  FolderSearch,
  HardDrive,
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
import {
  DEFAULT_PROVIDER_ENDPOINTS,
  RECOMMENDED_ROUTE_PRESETS,
  supportsEmbeddings,
  type RoutePresetDefinition
} from '@shared/contracts/ai';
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
import { copyTextToClipboard } from '@renderer/lib/pathUtils';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { formatCacheHitRate } from '@shared/utils/usageMetrics';
import { BookBackupsPanel } from './BookBackupsPanel';
import { UsageBreakdownPanel } from './UsageBreakdownPanel';
import { VectorIndexPanel } from './VectorIndexPanel';

const STAGES: ReadonlyArray<{ id: PipelineStage; label: string; short: string }> = [
  { id: 'beat', label: '1. 节拍编排', short: '节拍' },
  { id: 'assemble', label: '2. 记忆装配', short: '记忆' },
  { id: 'write', label: '3. 流式写稿', short: '写稿' },
  { id: 'critic', label: '4. 质检门禁', short: '质检' },
  { id: 'extract', label: '5. 状态落库', short: '落库' }
];

const AGENT_ROLES: ReadonlyArray<{ role: AgentRole; label: string; hint: string }> = [
  { role: 'architect', label: 'Architect 策划师', hint: '世界观 / 总纲 / 卷纲' },
  { role: 'planner', label: 'Planner 分镜师', hint: '细纲拆节拍' },
  { role: 'writer', label: 'Writer 写手', hint: '流式正文生成' },
  { role: 'critic', label: 'Critic 审计官', hint: '逻辑 / OOC / 文风质检' },
  { role: 'extractor', label: 'Extractor 档案员', hint: '增量状态与摘要' }
];

type ThinkingModeValue = '' | 'off' | 'on' | ThinkingLevelOption;

interface RouteDraftEntry {
  primaryProviderId: string;
  primaryModel: string;
  primaryThinkingMode: ThinkingModeValue;
  primaryTemperature?: number;
  primaryMaxOutputTokensDraft: string;
  primaryThinking?: ThinkingOptions;
  fallbackProviderId: string;
  fallbackModel: string;
  fallbackTemperature?: number;
  fallbackMaxOutputTokensDraft: string;
  fallbackThinking?: ThinkingOptions;
}

function parseMaxOutputTokensDraft(
  raw: string,
  label: string
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `${label} 需为 1–1000000 的整数（留空使用模型默认）`
    };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > 1_000_000) {
    return {
      ok: false,
      error: `${label} 需为 1–1000000 的整数（留空使用模型默认）`
    };
  }
  return { ok: true, value: num };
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

function SectionHeading({
  icon: Icon,
  title,
  description,
  right
}: {
  icon: typeof Activity;
  title: string;
  description?: string;
  right?: React.ReactNode;
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b pb-3"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Icon size={14.5} strokeWidth={1.7} style={{ color: 'var(--text-muted)' }} />
          <h2 className="text-[14px] font-semibold tracking-[-0.01em]">{title}</h2>
        </div>
        {description && (
          <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {description}
          </p>
        )}
      </div>
      {right}
    </div>
  );
}

export function FactoryView() {
  const pushToast = useAppStore((s) => s.pushToast);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);

  // Fine-grained selectors so streaming writer_text deltas never re-render FactoryView
  const bookState = useWorkspaceStore((s) => s.bookState);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const activeBookDbPath = useWorkspaceStore((s) =>
    s.activeBookId ? s.books.find((b) => b.id === s.activeBookId)?.dbPath ?? null : null
  );
  const providers = useWorkspaceStore((s) => s.providers);
  const modelsByProvider = useWorkspaceStore((s) => s.modelsByProvider);
  const loadingModelsByProvider = useWorkspaceStore((s) => s.loadingModelsByProvider);
  const modelFetchErrorByProvider = useWorkspaceStore((s) => s.modelFetchErrorByProvider);
  const routes = useWorkspaceStore((s) => s.routes);
  const pricing = useWorkspaceStore((s) => s.pricing);
  const embeddingStatus = useWorkspaceStore((s) => s.embeddingStatus);
  const storageInfo = useWorkspaceStore((s) => s.storageInfo);
  const runtimeSettings = useWorkspaceStore((s) => s.runtimeSettings);
  const todayUsage = useWorkspaceStore((s) => s.todayUsage);
  const totalUsage = useWorkspaceStore((s) => s.totalUsage);
  const usageLogs = useWorkspaceStore((s) => s.usageLogs);
  const liveRun = useWorkspaceStore((s) => s.liveRun);
  const liveStage = useWorkspaceStore((s) => s.liveStage);
  const reasoningLogs = useWorkspaceStore((s) => s.reasoningLogs);
  const eventLogs = useWorkspaceStore((s) => s.eventLogs);

  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshAiConfig = useWorkspaceStore((s) => s.refreshAiConfig);
  const refreshStorageInfo = useWorkspaceStore((s) => s.refreshStorageInfo);
  const fetchProviderModels = useWorkspaceStore((s) => s.fetchProviderModels);
  const clearProviderModels = useWorkspaceStore((s) => s.clearProviderModels);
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

  // Storage state
  const [isUpdatingDir, setIsUpdatingDir] = useState(false);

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
    void refreshStorageInfo();
  }, [refreshStorageInfo]);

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
  }, [runtimeSettings.sessionLimitCooldownMs, runtimeSettings.interStageDelayMs]);

  const activeVolume = useMemo(
    () => bookState?.volumes.find((v) => v.id === selectedVolId) ?? null,
    [bookState?.volumes, selectedVolId]
  );

  const handleChangeDefaultDir = async () => {
    setIsUpdatingDir(true);
    try {
      const picked = await getApi().selectFolder({
        title: '选择默认新书保存目录',
        ...(storageInfo?.defaultBooksRootDir
          ? { defaultPath: storageInfo.defaultBooksRootDir }
          : {})
      });
      if (picked.canceled || !picked.path) {
        return;
      }
      await getApi().setDefaultBooksDir({ dirPath: picked.path });
      await refreshStorageInfo();
      pushToast('ok', '默认新书保存目录已更新');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsUpdatingDir(false);
    }
  };

  const handleRevealPath = async (targetPath: string) => {
    try {
      await getApi().revealPath({ path: targetPath });
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleCopyPath = async (targetPath: string, label: string) => {
    const ok = await copyTextToClipboard(targetPath);
    pushToast(ok ? 'ok' : 'warn', ok ? `已复制${label}` : '复制失败，请手动查看');
  };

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
      pushToast('ok', `已加密保存供应商${formatCornerQuotedTitle(savedName)}（Windows DPAPI safeStorage）`);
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
            <div className="flex items-center gap-2.5">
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

      {/* Local Storage & Default Save Path */}
      <section className="nf-panel space-y-3.5 p-5" data-testid="factory-storage-section">
        <SectionHeading
          icon={HardDrive}
          title="本地存储与默认保存路径"
          description="每本小说独立保存为文件夹与 novel.sqlite；修改默认目录仅影响后续新建项目，已有项目位置保持不变。"
        />

        <div
          className="rounded-md border"
          style={{
            borderColor: 'var(--border-subtle)',
            background: 'var(--bg-rail)'
          }}
        >
          {/* Default books root directory */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                默认新书保存目录
              </div>
              <div
                className="font-mono-data mt-0.5 truncate text-[11.5px]"
                style={{ color: 'var(--text-primary)' }}
                title={storageInfo?.defaultBooksRootDir ?? ''}
                data-testid="storage-default-dir"
              >
                {storageInfo?.defaultBooksRootDir ?? '加载中…'}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={isUpdatingDir}
                onClick={() => void handleChangeDefaultDir()}
                data-testid="change-default-dir-btn"
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11.5px]"
              >
                <FolderSearch size={12} />
                {isUpdatingDir ? '切换中…' : '更改目录…'}
              </button>
              <button
                type="button"
                disabled={!storageInfo?.defaultBooksRootDir}
                onClick={() =>
                  storageInfo?.defaultBooksRootDir &&
                  void handleCopyPath(storageInfo.defaultBooksRootDir, '默认保存目录')
                }
                data-testid="copy-default-dir-btn"
                className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
                title="复制默认保存目录"
                aria-label="复制默认保存目录"
              >
                <Copy size={12} />
              </button>
              <button
                type="button"
                disabled={!storageInfo?.defaultBooksRootDir}
                onClick={() =>
                  storageInfo?.defaultBooksRootDir &&
                  void handleRevealPath(storageInfo.defaultBooksRootDir)
                }
                data-testid="reveal-default-dir-btn"
                className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
              >
                <FolderOpen size={12} />
                打开
              </button>
            </div>
          </div>

          {/* Active book project DB */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="min-w-0 flex-1">
              <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                当前书籍项目文件
                {activeBookId && bookState ? `（《${bookState.book.title}》）` : ''}
              </div>
              <div
                className="font-mono-data mt-0.5 truncate text-[11.5px]"
                style={{ color: activeBookDbPath ? 'var(--text-primary)' : 'var(--text-muted)' }}
                title={activeBookDbPath ?? ''}
                data-testid="storage-active-book-path"
              >
                {activeBookDbPath ?? '当前未打开任何书籍'}
              </div>
            </div>
            {activeBookDbPath && (
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopyPath(activeBookDbPath, '项目文件路径')}
                  data-testid="copy-active-book-btn"
                  className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
                  title="复制当前项目路径"
                  aria-label="复制当前项目路径"
                >
                  <Copy size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => void handleRevealPath(activeBookDbPath)}
                  data-testid="reveal-active-book-btn"
                  className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
                >
                  <FolderOpen size={12} />
                  打开位置
                </button>
              </div>
            )}
          </div>

          <BookBackupsPanel />

          {/* Global config DB */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
            <div className="min-w-0 flex-1">
              <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                全局配置与密钥库（global.sqlite）
              </div>
              <div
                className="font-mono-data mt-0.5 truncate text-[11.5px]"
                style={{ color: 'var(--text-primary)' }}
                title={storageInfo?.globalDbPath ?? ''}
                data-testid="storage-global-db-path"
              >
                {storageInfo?.globalDbPath ?? '加载中…'}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={!storageInfo?.globalDbPath}
                onClick={() =>
                  storageInfo?.globalDbPath &&
                  void handleCopyPath(storageInfo.globalDbPath, '全局配置库路径')
                }
                data-testid="copy-global-db-btn"
                className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
                title="复制全局配置库路径"
                aria-label="复制全局配置库路径"
              >
                <Copy size={12} />
              </button>
              <button
                type="button"
                disabled={!storageInfo?.globalDbPath}
                onClick={() =>
                  storageInfo?.globalDbPath && void handleRevealPath(storageInfo.globalDbPath)
                }
                data-testid="reveal-global-db-btn"
                className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11.5px]"
              >
                <FolderOpen size={12} />
                打开位置
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Providers & API Keys (DPAPI) */}
      <section className="nf-panel space-y-4 p-5">
        <SectionHeading
          icon={KeyRound}
          title="供应商配置与 DPAPI 密钥库"
          description="密钥经 Windows safeStorage（DPAPI）加密存入本地 SQLite，界面与日志仅保留脱敏掩码。"
        />

        {providers.length > 0 && (
          <div className="grid gap-2.5 md:grid-cols-2 lg:grid-cols-3">
            {providers.map((p) => {
              const fetchedModels = modelsByProvider[p.id];
              const isLoadingModels = Boolean(loadingModelsByProvider[p.id]);
              const fetchError = modelFetchErrorByProvider[p.id];
              return (
                <div
                  key={p.id}
                  className="flex flex-col justify-between space-y-2.5 rounded-md border p-3 transition-colors duration-150"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
                  data-testid={`provider-card-${p.id}`}
                >
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium">{p.name}</span>
                      <Badge tone={p.isEnabled ? 'ok' : 'warn'}>
                        {p.isEnabled ? p.providerType : `${p.providerType} · 已禁用`}
                      </Badge>
                    </div>
                    <div
                      className="font-mono-data truncate text-[10.5px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      ID: {p.id} · 超时 {(p.timeoutMs / 1000).toFixed(0)}s
                    </div>
                    <div
                      className="font-mono-data truncate text-[10.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                      title={p.baseUrl || 'SDK 默认端点'}
                    >
                      {p.baseUrl || 'SDK 默认端点'}
                    </div>
                    <div
                      className="font-mono-data text-[10.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      密钥：{p.hasApiKey ? (p.apiKeyMasked ?? '已加密保存') : '未设置'}
                    </div>
                    {fetchedModels !== undefined && (
                      <div
                        className="font-mono-data text-[10.5px]"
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
                        className="font-mono-data truncate text-[10.5px]"
                        style={{ color: 'var(--status-danger)' }}
                        title={fetchError}
                      >
                        获取失败：{fetchError}
                      </div>
                    )}
                  </div>
                  <div className="flex justify-end gap-1.5 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                    <button
                      type="button"
                      className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                      data-testid={`fetch-models-${p.id}`}
                      disabled={!p.isEnabled || isLoadingModels}
                      onClick={() => void handleFetchModels(p.id)}
                    >
                      <RotateCw size={11} className={isLoadingModels ? 'animate-spin' : undefined} />
                      {isLoadingModels ? '获取中…' : '获取模型'}
                    </button>
                    <button
                      type="button"
                      className="nf-btn-ghost px-2 py-1 text-[11px]"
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
        )}

        <form
          onSubmit={(e) => void handleSaveProvider(e)}
          className="grid gap-2.5 rounded-md border p-3.5 md:grid-cols-6"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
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
            placeholder="API Key（留空保留原密钥）"
            value={provApiKey}
            onChange={(e) => setProvApiKey(e.target.value)}
            data-testid="provider-apikey-input"
          />
          <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5 md:col-span-6">
            <div
              className="flex flex-wrap items-center gap-4 text-[11px]"
              style={{ color: 'var(--text-secondary)' }}
            >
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
                  className="nf-checkbox"
                  checked={provEnabled}
                  onChange={(e) => setProvEnabled(e.target.checked)}
                  data-testid="provider-enabled-checkbox"
                />
                启用该供应商
              </label>
              <span style={{ color: 'var(--text-muted)' }}>
                思考/审计模型建议 120000–240000ms，常规模型 60000ms。
              </span>
            </div>
            <button
              type="submit"
              data-testid="save-provider-btn"
              className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs"
            >
              <Plus size={13} />
              保存供应商
            </button>
          </div>
        </form>
      </section>

      {/* Embedding Mode A / B Configuration */}
      <section className="nf-panel space-y-3.5 p-5">
        <SectionHeading
          icon={Sparkles}
          title="混合检索 Embedding 绑定"
          description={
            embeddingStatus?.notice ??
            '未配置 Embedding 时自动降级为 FTS5 中文分词 + 实体共现检索。'
          }
          right={
            <Badge tone={embeddingStatus?.effectiveMode === 'hybrid' ? 'ok' : 'warn'} dot>
              <span data-testid="embedding-mode-badge">
                {embeddingStatus?.effectiveMode === 'hybrid'
                  ? 'Mode A · 混合向量 + FTS5'
                  : 'Mode B · FTS5 本地降级'}
              </span>
            </Badge>
          }
        />

        <div className="flex flex-wrap items-center gap-2">
          <select
            className="nf-input max-w-xs px-2.5 py-1.5 text-xs"
            value={embProviderId}
            onChange={(e) => {
              setEmbProviderId(e.target.value);
              setManualEmbedding(false);
            }}
            data-testid="embedding-provider-select"
          >
            <option value="">-- 选择 Embedding 供应商 --</option>
            {embeddingProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.providerType})
              </option>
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
            {loadingModelsByProvider[embProviderId] ? '获取中…' : '获取模型'}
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
                    className="nf-input font-mono-data min-w-[14rem] max-w-md flex-1 px-2.5 py-1.5 text-xs"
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
                    className="nf-input font-mono-data min-w-[14rem] max-w-md flex-1 px-2.5 py-1.5 text-xs"
                    placeholder="例如：BAAI/bge-m3 / gemini-embedding-001"
                    value={embModel}
                    onChange={(e) => setEmbModel(e.target.value)}
                    data-testid="embedding-model-input"
                  />
                )}
                {embModels.length > 0 && (
                  <button
                    type="button"
                    data-testid="toggle-embedding-model-manual"
                    className="nf-btn-ghost inline-flex shrink-0 items-center gap-1 px-2 py-1.5 text-xs"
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
              className="nf-btn-primary px-3 py-1.5 text-xs"
            >
              启用 Mode A 混合检索
            </button>
            <button
              type="button"
              onClick={() => void handleSaveEmbedding(null)}
              data-testid="clear-embedding-btn"
              className="nf-btn-secondary px-3 py-1.5 text-xs"
            >
              清除并降级 Mode B
            </button>
          </div>
        </div>
        {embeddingProviders.length === 0 && (
          <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            当前暂无支持 Embedding 的供应商（DeepSeek 不提供 Embedding 接口）；可添加 SiliconFlow / OpenAI / Gemini / Ollama，或保持 Mode B。
          </p>
        )}
        <VectorIndexPanel />
      </section>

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
        </div>
      </section>

      {/* Budget & Usage Statistics + Custom Pricing */}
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
    </div>
  );
}
