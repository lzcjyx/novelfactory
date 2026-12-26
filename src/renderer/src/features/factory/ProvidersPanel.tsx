import { useState } from 'react';
import { KeyRound, Plus, RotateCw, Trash2 } from 'lucide-react';
import { DEFAULT_PROVIDER_ENDPOINTS } from '@shared/contracts/ai';
import type { ProviderType } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { SectionHeading } from './factoryShared';

export function ProvidersPanel({
  onFetchModels
}: {
  onFetchModels: (providerId: string, opts?: { kind?: 'chat' | 'embedding' }) => Promise<void>;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const providers = useWorkspaceStore((s) => s.providers);
  const modelsByProvider = useWorkspaceStore((s) => s.modelsByProvider);
  const loadingModelsByProvider = useWorkspaceStore((s) => s.loadingModelsByProvider);
  const modelFetchErrorByProvider = useWorkspaceStore((s) => s.modelFetchErrorByProvider);
  const refreshAiConfig = useWorkspaceStore((s) => s.refreshAiConfig);
  const clearProviderModels = useWorkspaceStore((s) => s.clearProviderModels);

  const [provId, setProvId] = useState('');
  const [provName, setProvName] = useState('');
  const [provType, setProvType] = useState<ProviderType>('deepseek');
  const [provBaseUrl, setProvBaseUrl] = useState<string>('https://api.deepseek.com');
  const [provApiKey, setProvApiKey] = useState('');
  const [provTimeoutMs, setProvTimeoutMs] = useState(180000);
  const [provEnabled, setProvEnabled] = useState(true);

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!provName.trim()) {
      pushToast('warn', '请输入供应商名称');
      return;
    }
    const id =
      provId.trim() ||
      `${provType}-${provName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    try {
      await getApi().saveProvider({
        id,
        name: provName.trim(),
        providerType: provType,
        baseUrl: provBaseUrl.trim() || null,
        apiKey: provApiKey.trim() ? provApiKey.trim() : undefined,
        timeoutMs: Math.max(1000, Math.min(600000, Math.round(provTimeoutMs || 180000))),
        isEnabled: provEnabled
      });
      await refreshAiConfig();
      clearProviderModels(id);
      setProvId('');
      setProvName('');
      setProvApiKey('');
      setProvTimeoutMs(180000);
      setProvEnabled(true);
      pushToast('ok', `已加密保存供应商：${provName.trim()}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleDeleteProvider = async (providerId: string) => {
    try {
      await getApi().deleteProvider({ providerId });
      clearProviderModels(providerId);
      await refreshAiConfig();
      pushToast('info', '已删除供应商');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <section className="nf-panel space-y-4 p-5">
      <SectionHeading
        icon={KeyRound}
        title="供应商配置与 DPAPI 密钥库"
        description="密钥经 Windows safeStorage（DPAPI）异步加密存入本地 SQLite，界面与日志仅保留脱敏掩码。"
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
                    onClick={() => void onFetchModels(p.id)}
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
  );
}
