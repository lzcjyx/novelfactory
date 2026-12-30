import { useEffect, useMemo, useState } from 'react';
import { FlaskConical, Plus, Save } from 'lucide-react';
import type {
  LoreCategory,
  LoreEntryRecord,
  LoreTestMatchResult
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import {
  EMPTY_LORE_CANDIDATES,
  EMPTY_LORE_ENTRIES
} from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import {
  LORE_CATEGORY_LABELS,
  LoreCandidateReviewPanel,
  parseLoreKeys
} from './LoreCandidateReviewPanel';

export function LorebookTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const focusLoreId = useAppStore((s) => s.focusLoreId);
  const setFocusLoreId = useAppStore((s) => s.setFocusLoreId);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const loreEntries = useWorkspaceStore((s) => s.bookState?.loreEntries ?? EMPTY_LORE_ENTRIES);
  const loreCandidates = useWorkspaceStore((s) => s.bookState?.loreCandidates ?? EMPTY_LORE_CANDIDATES);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [categoryFilter, setCategoryFilter] = useState<'all' | LoreCategory>('all');
  const [editing, setEditing] = useState<LoreEntryRecord | null>(null);

  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<LoreCategory>('rule');
  const [keysText, setKeysText] = useState('');
  const [secondaryKeysText, setSecondaryKeysText] = useState('');
  const [content, setContent] = useState('');
  const [constant, setConstant] = useState(false);
  const [selective, setSelective] = useState(true);
  const [insertionOrder, setInsertionOrder] = useState(100);
  const [unlockedChapterIndex, setUnlockedChapterIndex] = useState(0);
  const [enabled, setEnabled] = useState(true);

  const [seedText, setSeedText] = useState('');
  const [simChapter, setSimChapter] = useState(1);
  const [simResult, setSimResult] = useState<LoreTestMatchResult | null>(null);

  const entries = useMemo(() => {
    return categoryFilter === 'all'
      ? loreEntries
      : loreEntries.filter((e) => e.category === categoryFilter);
  }, [loreEntries, categoryFilter]);

  useEffect(() => {
    if (!focusLoreId) return;
    const target = loreEntries.find((entry) => entry.id === focusLoreId);
    if (target) {
      setCategoryFilter('all');
      setEditing(target);
      setTitle(target.title);
      setCategory(target.category);
      setKeysText(parseLoreKeys(target.keysJson).join(', '));
      setSecondaryKeysText(parseLoreKeys(target.secondaryKeysJson).join(', '));
      setContent(target.content);
      setConstant(target.constant);
      setSelective(target.selective);
      setInsertionOrder(target.insertionOrder);
      setUnlockedChapterIndex(target.unlockedChapterIndex);
      setEnabled(target.enabled);
    }
    setFocusLoreId(null);
  }, [focusLoreId, loreEntries, setFocusLoreId]);

  const highlightedIds = useMemo(() => {
    const set = new Set<string>();
    if (!simResult) return set;
    for (const item of simResult.constantEntries) set.add(item.loreId);
    for (const item of simResult.dynamicEntries) set.add(item.loreId);
    return set;
  }, [simResult]);

  if (!bookId) return null;

  const loadEntry = (entry: LoreEntryRecord | null) => {
    setEditing(entry);
    if (!entry) {
      setTitle('');
      setCategory('rule');
      setKeysText('');
      setSecondaryKeysText('');
      setContent('');
      setConstant(false);
      setSelective(true);
      setInsertionOrder(100);
      setUnlockedChapterIndex(0);
      setEnabled(true);
      return;
    }
    setTitle(entry.title);
    setCategory(entry.category);
    setKeysText(parseLoreKeys(entry.keysJson).join(', '));
    setSecondaryKeysText(parseLoreKeys(entry.secondaryKeysJson).join(', '));
    setContent(entry.content);
    setConstant(entry.constant);
    setSelective(entry.selective);
    setInsertionOrder(entry.insertionOrder);
    setUnlockedChapterIndex(entry.unlockedChapterIndex);
    setEnabled(entry.enabled);
  };

  const handleSave = async () => {
    if (!title.trim() || !content.trim()) {
      pushToast('warn', '词条标题和正文均不能为空');
      return;
    }
    try {
      const saved = await getApi().upsertLoreEntry({
        bookId,
        id: editing?.id,
        title: title.trim(),
        category,
        keysJson: JSON.stringify(
          keysText
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean)
        ),
        secondaryKeysJson: JSON.stringify(
          secondaryKeysText
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean)
        ),
        content: content.trim(),
        constant,
        selective,
        insertionOrder,
        unlockedChapterIndex,
        enabled,
        ownerCharacterId: editing?.ownerCharacterId ?? null,
        v2MetaJson: editing?.v2MetaJson ?? '{}'
      });
      setEditing(saved);
      await refreshActiveBook();
      pushToast('ok', `已保存世界书词条${formatCornerQuotedTitle(saved.title)}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSimulate = async () => {
    try {
      const res = await getApi().testLoreMatch({
        bookId,
        seedText,
        currentChapterIndex: simChapter
      });
      setSimResult(res);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="space-y-6">
      <LoreCandidateReviewPanel
        bookId={bookId}
        loreEntries={loreEntries}
        loreCandidates={loreCandidates}
        refreshActiveBook={refreshActiveBook}
      />

      {/* Trigger Simulation Strip */}
      <section className="nf-section space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] font-semibold">
            <FlaskConical size={14} style={{ color: 'var(--text-muted)' }} />
            <span>Lorebook 2 层递归触发模拟</span>
          </div>
          <label className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
            章号
            <input
              type="number"
              min={1}
              className="nf-input font-mono-data w-14 px-2 py-1 text-xs"
              value={simChapter}
              onChange={(e) => setSimChapter(Number(e.target.value) || 1)}
            />
          </label>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            className="nf-input flex-1 px-3 py-1.5 text-[13px]"
            placeholder="输入测试文本（章纲 / 对白 / 场景描述），验证递归触发词条…"
            value={seedText}
            onChange={(e) => setSeedText(e.target.value)}
            data-testid="lore-sim-input"
          />
          <button
            type="button"
            onClick={() => void handleSimulate()}
            data-testid="lore-sim-btn"
            className="nf-btn-primary shrink-0 px-3.5 py-1.5 text-xs"
          >
            运行触发模拟
          </button>
        </div>

        {simResult && (
          <div
            className="grid gap-4 rounded-lg px-3.5 py-3 text-xs md:grid-cols-3"
            style={{ background: 'var(--bg-rail)' }}
            data-testid="lore-sim-result"
          >
            <div>
              <div className="mb-1.5 font-medium" style={{ color: 'var(--text-secondary)' }}>
                常驻命中 ({simResult.constantEntries.length})
              </div>
              <div className="flex flex-wrap gap-1">
                {simResult.constantEntries.map((e) => (
                  <Badge key={e.loreId} tone="accent">{e.title}</Badge>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-1.5 font-medium" style={{ color: 'var(--status-ok)' }}>
                动态/递归命中 ({simResult.dynamicEntries.length})
              </div>
              <div className="flex flex-wrap gap-1">
                {simResult.dynamicEntries.map((e) => (
                  <Badge key={e.loreId} tone="ok">
                    {e.title} · D{e.depth}
                  </Badge>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-1 font-medium" style={{ color: 'var(--status-warn)' }}>
                防剧透锁定 ({simResult.spoilerLockedIds.length}) · 角色命中 ({simResult.matchedCharacters.length})
              </div>
              <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {simResult.matchedCharacters.map((c) => c.name).join('、') || '未命中角色名'}
              </div>
            </div>
          </div>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-[296px_1fr]">
        {/* Entry list */}
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1">
            {(['all', 'faction', 'location', 'magic_tech', 'item', 'history', 'rule'] as const).map(
              (cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`px-2 py-1 text-[11px] ${
                    categoryFilter === cat ? 'nf-btn-primary' : 'nf-btn-ghost'
                  }`}
                >
                  {cat === 'all' ? '全部' : LORE_CATEGORY_LABELS[cat]}
                </button>
              )
            )}
          </div>

          <button
            type="button"
            onClick={() => loadEntry(null)}
            className="nf-btn-secondary inline-flex w-full items-center justify-center gap-1 py-1.5 text-xs"
          >
            <Plus size={13} />
            新建世界书词条
          </button>

          <div className="max-h-[26rem] space-y-0.5 overflow-y-auto pr-0.5">
            {entries.map((entry) => {
              const matched = highlightedIds.has(entry.id);
              const active = editing?.id === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => loadEntry(entry)}
                  className="w-full rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-surface-hover)]"
                  style={{
                    background: matched
                      ? 'var(--status-ok-soft)'
                      : active
                        ? 'var(--bg-surface-active)'
                        : undefined
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[12.5px] font-medium">{entry.title}</span>
                    <div className="flex shrink-0 items-center gap-1">
                      {entry.constant && <Badge tone="accent">常驻</Badge>}
                      {!entry.enabled && <Badge tone="neutral">禁用</Badge>}
                      <Badge tone="neutral">{LORE_CATEGORY_LABELS[entry.category]}</Badge>
                    </div>
                  </div>
                  <div
                    className="mt-1 flex items-center justify-between text-[10.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span className="truncate">词：{parseLoreKeys(entry.keysJson).join(', ') || '—'}</span>
                    <span className="font-mono-data shrink-0">≥#{entry.unlockedChapterIndex}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Editor */}
        <div
          className="space-y-3.5 border-t pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <h3 className="text-[14px] font-semibold tracking-[-0.01em]">
            {editing ? `编辑词条：${editing.title}` : '新建世界书词条'}
          </h3>

          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1 md:col-span-2">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>标题</label>
              <input
                className="nf-input w-full px-3 py-1.5 text-[13px]"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>分类</label>
              <select
                className="nf-input w-full px-2.5 py-1.5 text-[13px]"
                value={category}
                onChange={(e) => setCategory(e.target.value as LoreCategory)}
              >
                {Object.entries(LORE_CATEGORY_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                主触发关键词（逗号分隔）
              </label>
              <input
                className="nf-input w-full px-3 py-1.5 text-xs"
                value={keysText}
                onChange={(e) => setKeysText(e.target.value)}
                placeholder="青铜秤, 执秤司"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                辅助关键词（selective AND 条件）
              </label>
              <input
                className="nf-input w-full px-3 py-1.5 text-xs"
                value={secondaryKeysText}
                onChange={(e) => setSecondaryKeysText(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>设定内容</label>
            <textarea
              rows={6}
              className="nf-input w-full p-3 text-[13px] leading-relaxed"
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs" style={{ color: 'var(--text-secondary)' }}>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={constant}
                onChange={(e) => setConstant(e.target.checked)}
                className="nf-checkbox"
              />
              常驻核心规则
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={selective}
                onChange={(e) => setSelective(e.target.checked)}
                className="nf-checkbox"
              />
              Selective 辅助过滤
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="nf-checkbox"
              />
              启用
            </label>
            <label className="flex items-center gap-1.5">
              权重
              <input
                type="number"
                className="nf-input font-mono-data w-16 px-2 py-1 text-xs"
                value={insertionOrder}
                onChange={(e) => {
                  const raw = e.target.value;
                  if (raw === '') {
                    setInsertionOrder(0);
                    return;
                  }
                  const num = Number(raw);
                  if (Number.isFinite(num)) {
                    setInsertionOrder(Math.trunc(num));
                  }
                }}
              />
            </label>
            <label className="flex items-center gap-1.5">
              解锁章号
              <input
                type="number"
                min={0}
                className="nf-input font-mono-data w-16 px-2 py-1 text-xs"
                value={unlockedChapterIndex}
                onChange={(e) => setUnlockedChapterIndex(Number(e.target.value) || 0)}
              />
            </label>
          </div>

          <div className="flex justify-end pt-1">
            <button
              type="button"
              onClick={() => void handleSave()}
              className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-[12.5px]"
            >
              <Save size={13} />
              保存词条
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
