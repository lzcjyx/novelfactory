import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { Cpu, ListFilter, Pencil, RotateCw, Save, Wifi } from 'lucide-react';
import { RECOMMENDED_ROUTE_PRESETS, type RoutePresetDefinition } from '@shared/contracts/ai';
import type {
  AgentRole,
  BetaReaderSettings,
  ExportPlatformPreset,
  ProviderProfileMeta,
  ProviderModelInfo
} from '@shared/types/domain';
import {
  AGENT_ROLES,
  SectionHeading,
  type RouteDraftEntry,
  type ThinkingModeValue
} from './factoryShared';

interface AgentRoutesPanelProps {
  providers: ProviderProfileMeta[];
  modelsByProvider: Record<string, ProviderModelInfo[]>;
  loadingModelsByProvider: Record<string, boolean>;
  routeDrafts: Record<AgentRole, RouteDraftEntry>;
  setRouteDrafts: Dispatch<SetStateAction<Record<AgentRole, RouteDraftEntry>>>;
  dirtyRolesRef: MutableRefObject<Set<AgentRole>>;
  manualPrimary: Partial<Record<AgentRole, boolean>>;
  setManualPrimary: Dispatch<SetStateAction<Partial<Record<AgentRole, boolean>>>>;
  manualFallback: Partial<Record<AgentRole, boolean>>;
  setManualFallback: Dispatch<SetStateAction<Partial<Record<AgentRole, boolean>>>>;
  activePresetId: RoutePresetDefinition['id'] | null;
  activePreset: RoutePresetDefinition | null;
  isFetchingAllModels: boolean;
  isSavingAllRoutes: boolean;
  testResults: Record<string, { ok: boolean; text: string }>;
  sessionLimitCooldownDraft: string;
  setSessionLimitCooldownDraft: (v: string) => void;
  interStageDelayDraft: string;
  setInterStageDelayDraft: (v: string) => void;
  betaReaderDraft: BetaReaderSettings;
  setBetaReaderDraft: Dispatch<SetStateAction<BetaReaderSettings>>;
  betaThresholdDraft: string;
  setBetaThresholdDraft: (v: string) => void;
  isSavingRuntimeSettings: boolean;
  onFetchModels: (
    providerId: string,
    target?: { kind: 'primary'; role: AgentRole } | { kind: 'fallback'; role: AgentRole }
  ) => void;
  onFetchAllModels: () => void;
  onApplyPreset: (preset: RoutePresetDefinition) => void;
  onSaveAllRoutes: () => void;
  onSaveRoute: (role: AgentRole) => void;
  onTestRoute: (role: AgentRole) => void;
  onSaveRuntimeSettings: () => void;
}

export function AgentRoutesPanel(props: AgentRoutesPanelProps) {
  const {
    providers, modelsByProvider, loadingModelsByProvider,
    routeDrafts, setRouteDrafts, dirtyRolesRef,
    manualPrimary, setManualPrimary, manualFallback, setManualFallback,
    activePresetId, activePreset, isFetchingAllModels, isSavingAllRoutes, testResults,
    sessionLimitCooldownDraft, setSessionLimitCooldownDraft,
    interStageDelayDraft, setInterStageDelayDraft,
    betaReaderDraft, setBetaReaderDraft, betaThresholdDraft, setBetaThresholdDraft,
    isSavingRuntimeSettings,
    onFetchModels, onFetchAllModels, onApplyPreset, onSaveAllRoutes,
    onSaveRoute, onTestRoute, onSaveRuntimeSettings
  } = props;

  return (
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
            onClick={onFetchAllModels}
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
            <span className="mr-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>一键预设：</span>
            {RECOMMENDED_ROUTE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                data-testid={`route-preset-${preset.id}`}
                title={preset.summary}
                onClick={() => onApplyPreset(preset)}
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
            onClick={onSaveAllRoutes}
            className="nf-btn-primary inline-flex shrink-0 items-center gap-1 px-3 py-1 text-[11px]"
          >
            <Save size={11.5} />
            {isSavingAllRoutes ? '保存中…' : '保存全部'}
          </button>
        </div>
        {activePreset?.recommendationNote && (
          <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }} data-testid="route-preset-note">
            {activePreset.recommendationNote}
          </p>
        )}
      </div>

      <div className="rounded-md border" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}>
        {AGENT_ROLES.map(({ role, label, hint }, idx) => {
          const draft = routeDrafts[role];
          const testRes = testResults[role];
          const primaryModels = draft.primaryProviderId ? (modelsByProvider[draft.primaryProviderId] ?? []) : [];
          const fallbackModels = draft.fallbackProviderId ? (modelsByProvider[draft.fallbackProviderId] ?? []) : [];
          const primaryProvEnabled = providers.some((p) => p.id === draft.primaryProviderId && p.isEnabled);
          const fallbackProvEnabled = providers.some((p) => p.id === draft.fallbackProviderId && p.isEnabled);
          const isPrimaryLoading = Boolean(loadingModelsByProvider[draft.primaryProviderId]);
          const isFallbackLoading = Boolean(loadingModelsByProvider[draft.fallbackProviderId]);
          const showPrimarySelect = primaryModels.length > 0 && !manualPrimary[role];
          const showFallbackSelect = Boolean(draft.fallbackProviderId) && fallbackModels.length > 0 && !manualFallback[role];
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
              className={`grid gap-2.5 p-3 xl:grid-cols-[9.5rem_minmax(0,1fr)_auto] xl:items-center ${idx > 0 ? 'border-t' : ''}`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium">{label}</div>
                <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>{hint}</div>
                {activePreset?.roleModelHints?.[role] && (
                  <div className="mt-0.5 text-[10px]" style={{ color: 'var(--mark-warm)' }} data-testid={`route-role-hint-${role}`}>
                    {activePreset.roleModelHints[role]}
                  </div>
                )}
              </div>
              <div className="min-w-0 space-y-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="w-4 shrink-0 text-center text-[10px] font-semibold" style={{ color: 'var(--mark-warm)' }}>主</span>
                  <select
                    data-testid={`route-primary-provider-${role}`}
                    title={providers.find((p) => p.id === draft.primaryProviderId)?.name ?? '主供应商'}
                    className="nf-input w-40 shrink-0 px-2 py-1 text-xs"
                    value={draft.primaryProviderId}
                    onChange={(e) => {
                      const nextProviderId = e.target.value;
                      dirtyRolesRef.current.add(role);
                      setManualPrimary((prev) => ({ ...prev, [role]: false }));
                      setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], primaryProviderId: nextProviderId } }));
                    }}
                  >
                    <option value="">主供应商</option>
                    {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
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
                        setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], primaryModel: e.target.value } }));
                      }}
                    >
                      {!draft.primaryModel && <option value="">-- 选择模型 --</option>}
                      {draft.primaryModel && !primaryInList && <option value={draft.primaryModel}>{draft.primaryModel}（未在列表）</option>}
                      {primaryModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName && m.displayName !== m.id ? `${m.id} (${m.displayName})` : m.id}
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
                        setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], primaryModel: e.target.value } }));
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
                    onClick={() => onFetchModels(draft.primaryProviderId, { kind: 'primary', role })}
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
                      onClick={() => setManualPrimary((prev) => ({ ...prev, [role]: !prev[role] }))}
                    >
                      {manualPrimary[role] ? <ListFilter size={12} /> : <Pencil size={12} />}
                    </button>
                  )}
                </div>
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="w-4 shrink-0 text-center text-[10px]" style={{ color: 'var(--text-muted)' }}>备</span>
                  <select
                    data-testid={`route-fallback-provider-${role}`}
                    title={providers.find((p) => p.id === draft.fallbackProviderId)?.name ?? '备选供应商'}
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
                          ...(nextProviderId === '' ? { fallbackModel: '', fallbackMaxOutputTokensDraft: '' } : {})
                        }
                      }));
                    }}
                  >
                    <option value="">备选 (无)</option>
                    {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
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
                        setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], fallbackModel: e.target.value } }));
                      }}
                    >
                      <option value="">-- 不设置备选模型 --</option>
                      {draft.fallbackModel && !fallbackInList && <option value={draft.fallbackModel}>{draft.fallbackModel}（未在列表）</option>}
                      {fallbackModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName && m.displayName !== m.id ? `${m.id} (${m.displayName})` : m.id}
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
                        setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], fallbackModel: e.target.value } }));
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
                          setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], fallbackMaxOutputTokensDraft: e.target.value } }));
                        }}
                      />
                      <button
                        type="button"
                        data-testid={`fetch-fallback-models-${role}`}
                        title="从备选供应商获取模型列表"
                        aria-label={`获取 ${role} 备选供应商模型`}
                        disabled={!fallbackProvEnabled || isFallbackLoading}
                        className="nf-btn-secondary shrink-0 p-1.5"
                        onClick={() => onFetchModels(draft.fallbackProviderId, { kind: 'fallback', role })}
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
                      onClick={() => setManualFallback((prev) => ({ ...prev, [role]: !prev[role] }))}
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
                          ? { ...prevEntry.primaryThinking, budgetTokens: undefined, level: nextMode === 'off' ? undefined : nextMode }
                          : prevEntry.primaryThinking;
                      return { ...p, [role]: { ...prevEntry, primaryThinkingMode: nextMode, primaryThinking: clearedBudget } };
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
                <label className="flex items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--text-muted)' }} title="主模型 maxOutputTokens（1–1000000，留空使用模型默认）">
                  <span className="shrink-0">上限</span>
                  <input
                    type="number" min={1} max={1000000} step={1}
                    aria-label={`${role} 主模型最大输出 Token`}
                    data-testid={`route-primary-max-tokens-${role}`}
                    className="nf-input font-mono-data min-w-0 flex-1 px-2 py-1 text-xs"
                    placeholder="模型默认"
                    value={draft.primaryMaxOutputTokensDraft}
                    onChange={(e) => {
                      dirtyRolesRef.current.add(role);
                      setRouteDrafts((p) => ({ ...p, [role]: { ...p[role], primaryMaxOutputTokensDraft: e.target.value } }));
                    }}
                  />
                </label>
                <div className="flex items-center gap-1.5">
                  <button type="button" data-testid={`test-route-${role}`} className="nf-btn-secondary inline-flex flex-1 items-center justify-center gap-1 px-2.5 py-1 text-xs" onClick={() => onTestRoute(role)}>
                    <Wifi size={12} /> 测试
                  </button>
                  <button type="button" data-testid={`save-route-${role}`} className="nf-btn-primary inline-flex flex-1 items-center justify-center gap-1 px-2.5 py-1 text-xs" onClick={() => onSaveRoute(role)}>
                    <Save size={12} /> 保存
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

      <div className="space-y-2 rounded-md border p-3.5" style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-end gap-4">
            <label className="space-y-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              <span className="block">429 并发会话重试冷却 (ms)</span>
              <input
                type="number" min={0} max={120000} step={1000}
                data-testid="runtime-session-limit-cooldown-input"
                className="nf-input font-mono-data w-32 px-2.5 py-1 text-xs"
                value={sessionLimitCooldownDraft}
                onChange={(e) => setSessionLimitCooldownDraft(e.target.value)}
              />
            </label>
            <label className="space-y-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              <span className="block">流水线阶段间隔 (ms)</span>
              <input
                type="number" min={0} max={60000} step={500}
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
            onClick={onSaveRuntimeSettings}
            className="nf-btn-secondary inline-flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-xs"
          >
            <Save size={12} />
            {isSavingRuntimeSettings ? '保存中…' : '保存冷却策略'}
          </button>
        </div>
        <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          命中 <code className="font-mono-data">user_session_limit</code> 时按 1×/2×/3× 冷却重试（设 0 回退常规退避）。阶段间隔仅在相邻阶段间生效，普通云端 API 保持 0 即可。
        </p>

        <div
          className="flex flex-wrap items-center gap-3 border-t pt-2.5 text-[11.5px]"
          style={{ borderColor: 'var(--border-subtle)' }}
          data-testid="beta-reader-settings-row"
        >
          <label className="inline-flex cursor-pointer items-center gap-1.5 font-medium">
            <input
              type="checkbox"
              checked={betaReaderDraft.enabled}
              onChange={(e) => setBetaReaderDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
              data-testid="beta-reader-enabled-checkbox"
            />
            <span>启用 Beta Reader 追读力试读</span>
          </label>
          <select
            className="nf-input px-2 py-1 text-xs"
            aria-label="Beta Reader 平台口味"
            value={betaReaderDraft.platformTaste}
            onChange={(e) => setBetaReaderDraft((prev) => ({ ...prev, platformTaste: e.target.value as ExportPlatformPreset }))}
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
            onChange={(e) => setBetaReaderDraft((prev) => ({ ...prev, role: e.target.value as BetaReaderSettings['role'] }))}
          >
            <option value="extractor">模型：复用 Extractor（省钱）</option>
            <option value="planner">模型：复用 Planner</option>
            <option value="critic">模型：复用 Critic</option>
          </select>
          <label className="inline-flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
            <span>拦截线</span>
            <input
              type="number" min={1} max={100} placeholder="仅软提示"
              className="nf-input font-mono-data w-20 px-2 py-1 text-xs"
              value={betaThresholdDraft}
              onChange={(e) => setBetaThresholdDraft(e.target.value)}
            />
          </label>
        </div>
      </div>
    </section>
  );
}
