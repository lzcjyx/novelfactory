import { useEffect, useState } from 'react';
import { ListFilter, Pencil, RotateCw, Sparkles } from 'lucide-react';
import type {
  ModelBinding,
  ProviderProfileMeta,
  RerankerBindingStatus
} from '@shared/types/domain';
import { isLikelyRerankModel } from '@shared/contracts/ai';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { VectorIndexPanel } from './VectorIndexPanel';
import { SectionHeading } from './factoryShared';

export function EmbeddingPanel({
  embeddingProviders,
  embProviderId,
  setEmbProviderId,
  embModel,
  setEmbModel,
  manualEmbedding,
  setManualEmbedding,
  onFetchModels,
  onSaveEmbedding
}: {
  embeddingProviders: ProviderProfileMeta[];
  embProviderId: string;
  setEmbProviderId: (id: string) => void;
  embModel: string;
  setEmbModel: (model: string) => void;
  manualEmbedding: boolean;
  setManualEmbedding: React.Dispatch<React.SetStateAction<boolean>>;
  onFetchModels: (providerId: string, opts?: { kind?: 'chat' | 'embedding' }) => Promise<void>;
  onSaveEmbedding: (binding: ModelBinding | null) => Promise<void>;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const embeddingStatus = useWorkspaceStore((s) => s.embeddingStatus);
  const modelsByProvider = useWorkspaceStore((s) => s.modelsByProvider);
  const loadingModelsByProvider = useWorkspaceStore((s) => s.loadingModelsByProvider);
  const [rerankerStatus, setRerankerStatus] = useState<RerankerBindingStatus | null>(null);
  const [rerankProviderId, setRerankProviderId] = useState('');
  const [rerankModel, setRerankModel] = useState('BAAI/bge-reranker-v2-m3');

  useEffect(() => {
    void getApi()
      .getRerankerBinding()
      .then((res) => {
        setRerankerStatus(res);
        if (res.binding) {
          setRerankProviderId(res.binding.providerId);
          setRerankModel(res.binding.model);
        }
      })
      .catch(() => {
        // ignore if unavailable
      });
  }, []);

  const handleSaveReranker = async (binding: ModelBinding | null) => {
    try {
      const next = await getApi().saveRerankerBinding({ binding });
      setRerankerStatus(next);
      pushToast(
        next.enabled ? 'ok' : 'info',
        next.enabled
          ? `已启用 Reranker 精排：${next.providerName ?? ''} / ${next.binding?.model ?? ''}`
          : '已清除 Reranker 精排绑定，默认使用 RRF 融合排序'
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  return (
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
          onClick={() => void onFetchModels(embProviderId, { kind: 'embedding' })}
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
              void onSaveEmbedding({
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
            onClick={() => void onSaveEmbedding(null)}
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

      {/* Optional Cross-Encoder Reranker */}
      <div
        className="space-y-2 border-t pt-3.5"
        style={{ borderColor: 'var(--border-subtle)' }}
        data-testid="reranker-binding-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[12px] font-medium">
            可选 Reranker 精排（RRF Top-20 → Top-K）
          </div>
          <Badge tone={rerankerStatus?.enabled ? 'ok' : 'neutral'} dot>
            {rerankerStatus?.enabled ? '已启用精排' : '未启用（RRF 默认）'}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="nf-input max-w-xs px-2.5 py-1.5 text-xs"
            value={rerankProviderId}
            onChange={(e) => setRerankProviderId(e.target.value)}
            data-testid="reranker-provider-select"
          >
            <option value="">-- 选择 Reranker 供应商 --</option>
            {embeddingProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.providerType})
              </option>
            ))}
          </select>
          <input
            className="nf-input font-mono-data min-w-[14rem] flex-1 px-2.5 py-1.5 text-xs"
            list="rerank-model-suggestions"
            placeholder="例如：BAAI/bge-reranker-v2-m3"
            value={rerankModel}
            onChange={(e) => setRerankModel(e.target.value)}
            data-testid="reranker-model-input"
          />
          <datalist id="rerank-model-suggestions">
            {(rerankProviderId ? modelsByProvider[rerankProviderId] ?? [] : [])
              .filter((m) => isLikelyRerankModel(m.id))
              .map((m) => (
                <option key={m.id} value={m.id} />
              ))}
          </datalist>
          <button
            type="button"
            disabled={!rerankProviderId || !rerankModel.trim()}
            onClick={() =>
              void handleSaveReranker({
                providerId: rerankProviderId,
                model: rerankModel.trim()
              })
            }
            data-testid="save-reranker-btn"
            className="nf-btn-secondary px-3 py-1.5 text-xs"
          >
            启用精排
          </button>
          <button
            type="button"
            onClick={() => void handleSaveReranker(null)}
            data-testid="clear-reranker-btn"
            className="nf-btn-ghost px-2.5 py-1.5 text-xs"
          >
            清除
          </button>
        </div>
        <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          调用兼容端点 <code className="font-mono-data">/rerank</code>（如 SiliconFlow / Jina / vLLM），失败时自动优雅降级回 RRF。
        </p>
      </div>
    </section>
  );
}
