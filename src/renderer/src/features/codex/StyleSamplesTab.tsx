import { useMemo, useState } from 'react';
import { Feather, Pin, Plus, Save, Trash2, X } from 'lucide-react';
import type { StyleSampleRecord, StyleSampleTag } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { EMPTY_STYLE_SAMPLES } from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import { StyleAuditV2Panel } from './StyleAuditV2Panel';
import { NarrativeDnaPanel } from './NarrativeDnaPanel';

export const STYLE_SAMPLE_TAG_META: Record<
  StyleSampleTag,
  { label: string; hint: string }
> = {
  general: { label: '通用', hint: '全场景兜底匹配' },
  dialogue: { label: '对话', hint: '潜台词 / 对峙 / 试探' },
  action: { label: '打斗', hint: '搏杀 / 追击 / 动作张力' },
  psychology: { label: '心理', hint: '权衡 / 回忆 / 情绪暗流' },
  environment: { label: '环境', hint: '光影 / 氛围 / 场景白描' },
  intrigue: { label: '权谋', hint: '布局 / 情报 / 契约算计' }
};

const ALL_TAGS: readonly StyleSampleTag[] = [
  'general',
  'dialogue',
  'action',
  'psychology',
  'environment',
  'intrigue'
];

export function StyleSamplesTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const samples = useWorkspaceStore((s) => s.bookState?.styleSamples ?? EMPTY_STYLE_SAMPLES);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [filterTag, setFilterTag] = useState<'all' | StyleSampleTag>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [sceneTag, setSceneTag] = useState<StyleSampleTag>('general');
  const [content, setContent] = useState('');
  const [pinned, setPinned] = useState(false);
  const [enabled, setEnabled] = useState(true);
  const [isBusy, setIsBusy] = useState(false);

  const filtered = useMemo(
    () =>
      filterTag === 'all'
        ? samples
        : samples.filter((s) => s.sceneTag === filterTag),
    [samples, filterTag]
  );

  if (!bookId) {
    return null;
  }

  const resetForm = () => {
    setEditingId(null);
    setTitle('');
    setSceneTag('general');
    setContent('');
    setPinned(false);
    setEnabled(true);
  };

  const handleEdit = (sample: StyleSampleRecord) => {
    setEditingId(sample.id);
    setTitle(sample.title);
    setSceneTag(sample.sceneTag);
    setContent(sample.content);
    setPinned(sample.pinned);
    setEnabled(sample.enabled);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      pushToast('warn', '请输入样章标题');
      return;
    }
    if (content.trim().length < 10) {
      pushToast('warn', '样章正文至少需 10 个字符');
      return;
    }
    setIsBusy(true);
    try {
      await getApi().upsertStyleSample({
        bookId,
        ...(editingId ? { id: editingId } : {}),
        title: title.trim(),
        sceneTag,
        content: content.trim(),
        pinned,
        enabled
      });
      await refreshActiveBook();
      pushToast('ok', editingId ? '已更新文风样章' : '已新增文风样章');
      resetForm();
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleTogglePin = async (sample: StyleSampleRecord) => {
    setIsBusy(true);
    try {
      await getApi().upsertStyleSample({
        bookId,
        id: sample.id,
        title: sample.title,
        sceneTag: sample.sceneTag,
        content: sample.content,
        sourceChapterIndex: sample.sourceChapterIndex,
        pinned: !sample.pinned,
        enabled: sample.enabled
      });
      await refreshActiveBook();
      pushToast(
        'info',
        !sample.pinned
          ? '已常驻固定至 systemPrompt（稳定前缀）'
          : '已切换为按场景标签动态匹配（userPrompt）'
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleToggleEnabled = async (sample: StyleSampleRecord) => {
    setIsBusy(true);
    try {
      await getApi().upsertStyleSample({
        bookId,
        id: sample.id,
        title: sample.title,
        sceneTag: sample.sceneTag,
        content: sample.content,
        sourceChapterIndex: sample.sourceChapterIndex,
        pinned: sample.pinned,
        enabled: !sample.enabled
      });
      await refreshActiveBook();
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDelete = async (sampleId: string) => {
    setIsBusy(true);
    try {
      await getApi().deleteStyleSample({ bookId, sampleId });
      await refreshActiveBook();
      if (editingId === sampleId) {
        resetForm();
      }
      pushToast('info', '已删除文风样章');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="style-samples-tab">
      <StyleAuditV2Panel />
      <div className="grid gap-6 lg:grid-cols-[1.2fr_1fr]">
      {/* Left: Sample list */}
      <section className="space-y-4">
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-b pb-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2">
            <Feather size={14} style={{ color: 'var(--text-muted)' }} />
            <h3 className="text-[14px] font-semibold">
              专属文风样本库 ({samples.length})
            </h3>
          </div>
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            常驻样章入 systemPrompt · 动态样章按节拍匹配
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setFilterTag('all')}
            className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
              filterTag === 'all' ? 'nf-btn-primary' : 'nf-btn-ghost'
            }`}
          >
            全部 ({samples.length})
          </button>
          {ALL_TAGS.map((tag) => {
            const count = samples.filter((s) => s.sceneTag === tag).length;
            return (
              <button
                key={tag}
                type="button"
                onClick={() => setFilterTag(tag)}
                data-testid={`style-filter-${tag}`}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  filterTag === tag ? 'nf-btn-primary' : 'nf-btn-ghost'
                }`}
              >
                {STYLE_SAMPLE_TAG_META[tag].label} ({count})
              </button>
            );
          })}
        </div>

        {filtered.length === 0 ? (
          <div
            className="rounded-lg border border-dashed px-4 py-10 text-center text-xs leading-relaxed"
            style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
          >
            暂无匹配的文风样本。可在右侧粘贴你满意的段落，或在「写作台」选中黄金前 3 章段落一键点击「存为样本」。
          </div>
        ) : (
          <div className="space-y-2.5">
            {filtered.map((sample) => (
              <div
                key={sample.id}
                data-testid={`style-sample-card-${sample.id}`}
                className="space-y-2 rounded-lg border p-3.5 transition-colors"
                style={{
                  borderColor: 'var(--border-subtle)',
                  background: 'var(--bg-rail)',
                  opacity: sample.enabled ? 1 : 0.6
                }}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-medium">{sample.title}</span>
                    <Badge tone="info">{STYLE_SAMPLE_TAG_META[sample.sceneTag].label}</Badge>
                    {sample.pinned && (
                      <Badge tone="ok" dot>
                        常驻前缀
                      </Badge>
                    )}
                    {!sample.enabled && <Badge tone="neutral">已停用</Badge>}
                    {sample.sourceChapterIndex !== null && (
                      <span
                        className="font-mono-data text-[10.5px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        源自第{sample.sourceChapterIndex}章
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleTogglePin(sample)}
                      className="nf-btn-ghost p-1"
                      title={sample.pinned ? '取消常驻（改为按场景动态匹配）' : '固定到 systemPrompt 稳定前缀'}
                      aria-label={sample.pinned ? '取消常驻' : '设为常驻'}
                    >
                      <Pin
                        size={12}
                        style={{
                          color: sample.pinned ? 'var(--status-ok)' : 'var(--text-muted)'
                        }}
                      />
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleToggleEnabled(sample)}
                      className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]"
                    >
                      {sample.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleEdit(sample)}
                      className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(sample.id)}
                      className="nf-btn-danger p-1"
                      aria-label={`删除样章 ${sample.title}`}
                    >
                      <Trash2 size={11.5} />
                    </button>
                  </div>
                </div>
                <p
                  className="line-clamp-3 whitespace-pre-wrap text-[12px] leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {sample.content}
                </p>
                <div className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                  {sample.content.length} 字符 · 约 {Math.ceil(sample.content.length * 0.72)} Tokens
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Right: Add / edit form */}
      <section className="space-y-4">
        <div
          className="flex items-center justify-between border-b pb-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <h3 className="text-[14px] font-semibold">
            {editingId ? '编辑文风样章' : '新增文风样章'}
          </h3>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
            >
              <X size={11} />
              取消编辑
            </button>
          )}
        </div>

        <form
          onSubmit={(e) => void handleSave(e)}
          className="space-y-3 rounded-lg border p-4"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="space-y-1">
            <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              样章标题
            </label>
            <input
              className="nf-input w-full px-2.5 py-1.5 text-xs"
              placeholder="如：冷冽对白节奏 / 雨夜搏杀白描"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="style-sample-title-input"
              required
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              适用场景标签
            </label>
            <select
              className="nf-input w-full px-2.5 py-1.5 text-xs"
              value={sceneTag}
              onChange={(e) => setSceneTag(e.target.value as StyleSampleTag)}
              data-testid="style-sample-tag-select"
            >
              {ALL_TAGS.map((tag) => (
                <option key={tag} value={tag}>
                  {STYLE_SAMPLE_TAG_META[tag].label} — {STYLE_SAMPLE_TAG_META[tag].hint}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11.5px]">
              <label style={{ color: 'var(--text-secondary)' }}>样章正文（10–4000 字）</label>
              <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                {content.trim().length} 字
              </span>
            </div>
            <textarea
              rows={8}
              className="nf-input w-full p-2.5 text-xs leading-relaxed"
              placeholder="粘贴你想让写手学习的句式节奏、对白颗粒度或环境描写样段（严禁照抄情节，仅作风格锚点）…"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              data-testid="style-sample-content-input"
              required
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 text-[11.5px]">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                data-testid="style-sample-pinned-checkbox"
              />
              <span>常驻系统前缀（利于 Prompt Caching）</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>启用</span>
            </label>
          </div>

          <button
            type="submit"
            disabled={isBusy}
            data-testid="save-style-sample-btn"
            className="nf-btn-primary inline-flex w-full items-center justify-center gap-1.5 py-2 text-xs"
          >
            {editingId ? <Save size={12.5} /> : <Plus size={12.5} />}
            {editingId ? '保存修改' : '添加至文风样本库'}
          </button>
        </form>
      </section>
      </div>
      <NarrativeDnaPanel />
    </div>
  );
}
