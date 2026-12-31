import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Columns2, History, RotateCcw, Save, Sparkles, Split } from 'lucide-react';
import type { TrialTemplate } from '@shared/contracts/promptTrial';
import { PromptTrialPanel } from './PromptTrialPanel';
import type {
  PromptLibraryEntryView,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { DiffViewer } from '@renderer/components/DiffViewer';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { SectionHeading } from './factoryShared';

const PRESET_OPTIONS: ReadonlyArray<{ id: PromptPresetId; label: string }> = [
  { id: 'baseline', label: '通用均衡（内置）' },
  { id: 'qidian_heavy', label: '起点厚重 / 慢热' },
  { id: 'fanqie_fast', label: '番茄爽文 / 快节奏' },
  { id: 'jinjiang_emotion', label: '晋江群像 / 情感拉扯' }
];

export function PromptLibraryPanel({ inputBudgetTokens }: { inputBudgetTokens: number }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const bookTitle = useWorkspaceStore((s) => s.bookState?.book.title ?? null);

  const [scope, setScope] = useState<'global' | 'book'>('global');
  const [entries, setEntries] = useState<PromptLibraryEntryView[]>([]);
  const [selectedKey, setSelectedKey] = useState<PromptTemplateKey>('prose_scene_writer');
  const [systemDraft, setSystemDraft] = useState('');
  const [userDraft, setUserDraft] = useState('');
  const [presetDraft, setPresetDraft] = useState<PromptPresetId>('baseline');
  const [noteDraft, setNoteDraft] = useState('');
  const [showDiff, setShowDiff] = useState(false);
  const [trialDraft, setTrialDraft] = useState<TrialTemplate | null>(null);
  const [history, setHistory] = useState<PromptTemplateHistoryRecord[]>([]);
  const [isBusy, setIsBusy] = useState(false);

  const activeEntry = useMemo(
    () => entries.find((e) => e.promptKey === selectedKey) ?? entries[0] ?? null,
    [entries, selectedKey]
  );

  const loadEntries = async (nextScope = scope) => {
    try {
      const list = await getApi().listPromptTemplates({
        bookId: nextScope === 'book' ? bookId : null
      });
      setEntries(list);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    }
  };

  const loadHistory = async (promptKey: PromptTemplateKey, nextScope = scope) => {
    if (nextScope === 'book' && !bookId) {
      setHistory([]);
      return;
    }
    try {
      const rows = await getApi().listPromptHistory({
        scope: nextScope,
        bookId: nextScope === 'book' ? bookId : null,
        promptKey
      });
      setHistory(rows);
    } catch {
      setHistory([]);
    }
  };

  useEffect(() => {
    if (scope === 'book' && !bookId) {
      setScope('global');
      return;
    }
    void loadEntries(scope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, bookId]);

  useEffect(() => {
    if (!activeEntry) return;
    setSystemDraft(activeEntry.active.systemTemplate);
    setUserDraft(activeEntry.active.userTemplate);
    setPresetDraft(activeEntry.active.presetId);
    setNoteDraft('');
    setShowDiff(false);
    void loadHistory(activeEntry.promptKey, scope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEntry?.promptKey, activeEntry?.active.versionNo, activeEntry?.active.scope, scope]);

  const handleSave = async () => {
    if (!activeEntry) return;
    setIsBusy(true);
    try {
      await getApi().savePromptTemplate({
        scope,
        bookId: scope === 'book' ? bookId : null,
        promptKey: activeEntry.promptKey,
        presetId: presetDraft,
        systemTemplate: systemDraft,
        userTemplate: userDraft,
        note: noteDraft.trim() || undefined
      });
      await loadEntries(scope);
      await loadHistory(activeEntry.promptKey, scope);
      setNoteDraft('');
      pushToast('ok', `已保存「${activeEntry.title}」（${scope === 'book' ? '本书覆写' : '全局'}）`);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleReset = async () => {
    if (!activeEntry) return;
    setIsBusy(true);
    try {
      await getApi().resetPromptTemplate({
        scope,
        bookId: scope === 'book' ? bookId : null,
        promptKey: activeEntry.promptKey
      });
      await loadEntries(scope);
      await loadHistory(activeEntry.promptKey, scope);
      pushToast('info', `已恢复「${activeEntry.title}」的${scope === 'book' ? '本书覆写' : '全局'}默认`);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleApplyPreset = async (presetId: PromptPresetId) => {
    setIsBusy(true);
    try {
      await getApi().applyPromptPreset({
        scope,
        bookId: scope === 'book' ? bookId : null,
        presetId
      });
      await loadEntries(scope);
      if (activeEntry) await loadHistory(activeEntry.promptKey, scope);
      pushToast(
        'ok',
        `已应用预设「${PRESET_OPTIONS.find((o) => o.id === presetId)?.label ?? presetId}」`
      );
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleRollback = async (historyId: string, versionNo: number) => {
    if (!activeEntry) return;
    setIsBusy(true);
    try {
      await getApi().rollbackPromptTemplate({
        scope,
        bookId: scope === 'book' ? bookId : null,
        promptKey: activeEntry.promptKey,
        historyId
      });
      await loadEntries(scope);
      await loadHistory(activeEntry.promptKey, scope);
      pushToast('ok', `已回滚至 v${versionNo}`);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  if (trialDraft && bookId) {
    return (
      <PromptTrialPanel
        bookId={bookId}
        bookTitle={bookTitle ?? ''}
        inputBudgetTokens={inputBudgetTokens}
        draft={trialDraft}
        presets={PRESET_OPTIONS}
        onClose={() => setTrialDraft(null)}
        onAdopt={async (versionNo) => {
          await loadEntries('book');
          setScope('book');
          setTrialDraft(null);
          pushToast('ok', `已保存本书写手模板 v${versionNo}，未修改章节正文。`);
        }}
      />
    );
  }

  return (
    <section
      className="nf-panel space-y-4 p-5"
      data-testid="prompt-library-panel"
    >
      <SectionHeading
        icon={BookOpen}
        title="Prompt 模板库与题材预设"
        description="支持全局预设与单书覆写；System 稳定前缀与 User 动态变量分栏编辑，防止误破坏 Prompt Caching。"
        right={
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setScope('global')}
              data-testid="prompt-scope-global"
              className={scope === 'global' ? 'nf-btn-primary px-2.5 py-1 text-xs' : 'nf-btn-secondary px-2.5 py-1 text-xs'}
            >
              全局预设
            </button>
            <button
              type="button"
              disabled={!bookId}
              onClick={() => setScope('book')}
              data-testid="prompt-scope-book"
              className={scope === 'book' ? 'nf-btn-primary px-2.5 py-1 text-xs' : 'nf-btn-secondary px-2.5 py-1 text-xs'}
              title={bookTitle ? `覆写《${bookTitle}》` : '请先打开一本书'}
            >
              单书覆写
            </button>
          </div>
        }
      />

      {/* Preset strip */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
          <Sparkles size={12} />
          一键应用题材预设：
        </span>
        {PRESET_OPTIONS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            disabled={isBusy}
            onClick={() => void handleApplyPreset(opt.id)}
            data-testid={`apply-prompt-preset-${opt.id}`}
            className="nf-btn-secondary px-2.5 py-1 text-[11.5px]"
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Selector + editor */}
      <div className="grid gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        <div className="space-y-1">
          {entries.map((entry) => {
            const active = entry.promptKey === activeEntry?.promptKey;
            return (
              <button
                key={entry.promptKey}
                type="button"
                onClick={() => setSelectedKey(entry.promptKey)}
                data-testid={`prompt-item-${entry.promptKey}`}
                className="flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors"
                style={{
                  borderColor: active ? 'var(--accent)' : 'var(--border-subtle)',
                  background: active ? 'var(--bg-surface-elevated)' : 'var(--bg-canvas)'
                }}
              >
                <span className="truncate font-medium">{entry.title}</span>
                <Badge
                  tone={
                    entry.hasBookOverride
                      ? 'warn'
                      : entry.hasGlobalOverride
                        ? 'info'
                        : 'neutral'
                  }
                >
                  {entry.hasBookOverride
                    ? '书'
                    : entry.hasGlobalOverride
                      ? '全'
                      : '默'}
                </Badge>
              </button>
            );
          })}
        </div>

        {activeEntry && (
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
                  <span>{activeEntry.title}</span>
                  <Badge tone="neutral">
                    {activeEntry.active.scope === 'book'
                      ? `本书 v${activeEntry.active.versionNo}`
                      : activeEntry.active.scope === 'global'
                        ? `全局 v${activeEntry.active.versionNo}`
                        : '内置基线'}
                  </Badge>
                </div>
                <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {activeEntry.description}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {activeEntry.promptKey === 'prose_scene_writer' && (
                  <button
                    type="button"
                    disabled={!bookId || isBusy}
                    title={bookId ? '使用同一章上下文对比两套写手模板' : '请先打开一本书'}
                    onClick={() => setTrialDraft({ presetId: presetDraft, systemTemplate: systemDraft, userTemplate: userDraft })}
                    data-testid="open-prompt-trial"
                    className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
                  >
                    <Split size={12} />同章 A/B 试跑
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowDiff((prev) => !prev)}
                  className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
                >
                  <Columns2 size={12} />
                  {showDiff ? '返回编辑' : '对比基线'}
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleReset()}
                  data-testid="reset-prompt-template-btn"
                  className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
                >
                  <RotateCcw size={12} />
                  恢复默认
                </button>
              </div>
            </div>

            {showDiff ? (
              <div className="space-y-2">
                <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                  System 稳定前缀差异（左：内置基线 · 右：当前草稿）
                </div>
                <DiffViewer
                  beforeLabel="内置基线"
                  afterLabel="当前草稿"
                  beforeText={activeEntry.builtin.systemTemplate}
                  afterText={systemDraft}
                />
                <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                  User 动态模板差异
                </div>
                <DiffViewer
                  beforeLabel="内置基线"
                  afterLabel="当前草稿"
                  beforeText={activeEntry.builtin.userTemplate}
                  afterText={userDraft}
                />
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="font-medium">
                      System 稳定前缀（跨章 / 扩写 / 局部修补复用缓存）
                    </span>
                    <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                      允许变量：
                      {activeEntry.stableSystemVariables.length > 0
                        ? activeEntry.stableSystemVariables.map((v) => `{{${v}}}`).join(' ')
                        : '无'}
                    </span>
                  </div>
                  <textarea
                    rows={6}
                    className="nf-input font-mono-data w-full p-2.5 text-[11.5px] leading-relaxed"
                    value={systemDraft}
                    onChange={(e) => setSystemDraft(e.target.value)}
                    data-testid="prompt-system-textarea"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="font-medium">User 动态变量区</span>
                    <span className="font-mono-data truncate" style={{ color: 'var(--text-muted)' }}>
                      可用：
                      {activeEntry.variables.map((v) => `{{${v}}}`).join(' ')}
                    </span>
                  </div>
                  <textarea
                    rows={6}
                    className="nf-input font-mono-data w-full p-2.5 text-[11.5px] leading-relaxed"
                    value={userDraft}
                    onChange={(e) => setUserDraft(e.target.value)}
                    data-testid="prompt-user-textarea"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    className="nf-input min-w-[12rem] flex-1 px-2.5 py-1.5 text-xs"
                    placeholder="版本备注（可选，例如：缩短铺垫强化开篇冲突）"
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleSave()}
                    data-testid="save-prompt-template-btn"
                    className="nf-btn-primary inline-flex shrink-0 items-center gap-1.5 px-3.5 py-1.5 text-xs"
                  >
                    <Save size={12} />
                    保存模板版本
                  </button>
                </div>
              </>
            )}

            {history.length > 0 && (
              <div
                className="space-y-1.5 border-t pt-3"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div
                  className="flex items-center gap-1 text-[11px] font-medium"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <History size={12} />
                  历史版本 · {history.length}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {history.slice(0, 6).map((h) => (
                    <button
                      key={h.id}
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRollback(h.id, h.versionNo)}
                      className="nf-btn-ghost rounded border px-2 py-0.5 text-[11px]"
                      style={{ borderColor: 'var(--border-subtle)' }}
                      title={h.note || `回滚到 v${h.versionNo}`}
                    >
                      v{h.versionNo} · {h.presetId}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
