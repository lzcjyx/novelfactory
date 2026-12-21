import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Columns2,
  Play,
  Save,
  Sparkles,
  X
} from 'lucide-react';
import type { ChapterVersionSource, TokenUsage } from '@shared/types/domain';
import { Badge, ChapterStatusBadge } from '@renderer/components/Badge';
import { DiffViewer } from '@renderer/components/DiffViewer';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const SOURCE_LABELS: Record<ChapterVersionSource, string> = {
  ai_initial: 'AI 初稿',
  critic_rewrite: 'Critic 返修',
  human_edit: '人工修订',
  partial_regen: '划词重写'
};

export function ProseEditorPane() {
  const { pushToast } = useAppStore();
  const {
    bookState,
    chapterDetail,
    isLoadingChapter,
    streamingTextByChapter,
    styleWarningsByChapter,
    liveRun,
    refreshActiveBook,
    refreshChapterDetail
  } = useWorkspaceStore();

  const [draft, setDraft] = useState('');
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);

  // Diff viewer state
  const [diffMode, setDiffMode] = useState(false);
  const [compareVersionId, setCompareVersionId] = useState<string>('');

  // Floating selection rewrite state
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [selection, setSelection] = useState<{
    start: number;
    end: number;
    text: string;
  } | null>(null);
  const [rewriteMode, setRewriteMode] = useState<'polish' | 'expand' | 'rewrite'>('polish');
  const [rewriteInstruction, setRewriteInstruction] = useState('');
  const [rewriteResult, setRewriteResult] = useState<string | null>(null);
  const [rewriteMeta, setRewriteMeta] = useState<{
    modelUsed: string;
    usage: TokenUsage;
  } | null>(null);
  const [isRewriting, setIsRewriting] = useState(false);

  const activeChapter = chapterDetail?.chapter ?? null;
  const activeVersion = chapterDetail?.activeVersion ?? null;
  const versions = chapterDetail?.versions ?? [];

  const streamingBuffer = activeChapter
    ? streamingTextByChapter[activeChapter.id]
    : undefined;
  const isStreaming =
    streamingBuffer !== undefined &&
    (liveRun?.status === 'running' || isGenerating);
  const styleWarnings = activeChapter
    ? styleWarningsByChapter[activeChapter.id] ?? []
    : [];

  useEffect(() => {
    setDraft(activeVersion?.contentMd ?? '');
    setIsDirty(false);
    setSelection(null);
    setRewriteResult(null);
    setRewriteMeta(null);
    setDiffMode(false);
    if (versions.length >= 2 && activeVersion) {
      const other =
        versions.find((v) => v.id !== activeVersion.id && v.versionNo < activeVersion.versionNo) ??
        versions.find((v) => v.id !== activeVersion.id);
      setCompareVersionId(other?.id ?? '');
    } else {
      setCompareVersionId('');
    }
  }, [activeChapter?.id, activeVersion?.id]);

  // Smooth typewriter scroll during streaming
  useEffect(() => {
    if (isStreaming && textareaRef.current) {
      textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
    }
  }, [isStreaming, streamingBuffer]);

  const displayedText = isStreaming ? (streamingBuffer ?? '') : draft;
  const wordCount = useMemo(
    () => displayedText.replace(/\s+/g, '').length,
    [displayedText]
  );

  const compareVersion = useMemo(
    () => versions.find((v) => v.id === compareVersionId) ?? null,
    [versions, compareVersionId]
  );

  if (!bookState) {
    return null;
  }

  if (!activeChapter) {
    return (
      <div className="paper-surface flex flex-1 items-center justify-center p-8 text-sm" style={{ color: 'var(--text-muted)' }}>
        请在左侧卷章树中选择一章开始阅读、修订或启动流式生成。
      </div>
    );
  }

  const isPipelineRunning = liveRun?.status === 'running';

  const handleSave = async (
    nextText = draft,
    source: 'human_edit' | 'partial_regen' = 'human_edit',
    provenance?: { modelUsed: string; usage: TokenUsage } | null
  ): Promise<boolean> => {
    setIsSaving(true);
    try {
      await getApi().saveHumanEdit({
        bookId: bookState.book.id,
        chapterId: activeChapter.id,
        contentMd: nextText,
        source,
        ...(source === 'partial_regen' && provenance
          ? { modelUsed: provenance.modelUsed, tokenUsage: provenance.usage }
          : {})
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      setIsDirty(false);
      pushToast(
        'ok',
        source === 'partial_regen' ? '已应用局部重写并保存为新版本' : '正文已保存为人工修订版本'
      );
      return true;
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSwitchVersion = async (versionId: string) => {
    try {
      await getApi().switchChapterVersion({
        bookId: bookState.book.id,
        chapterId: activeChapter.id,
        versionId
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      pushToast('info', '已切换当前采纳版本');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleRunSingle = async () => {
    setIsGenerating(true);
    try {
      const res = await getApi().runSingleChapter({
        bookId: bookState.book.id,
        chapterId: activeChapter.id
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      if (res.status === 'finalized') {
        pushToast('ok', `第${activeChapter.chapterIndex}章已生成并定稿（花费 $${res.spentUsd.toFixed(4)}）`);
      } else {
        pushToast('warn', `第${activeChapter.chapterIndex}章暂停：${res.pauseReason ?? res.status}`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSelectionCheck = () => {
    const el = textareaRef.current;
    if (!el || isStreaming || diffMode) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (end > start) {
      const text = draft.slice(start, end);
      if (text.trim().length >= 2) {
        setSelection({ start, end, text });
        return;
      }
    }
  };

  const handlePartialRewrite = async () => {
    if (!selection) return;
    if (draft.slice(selection.start, selection.end) !== selection.text) {
      setSelection(null);
      setRewriteResult(null);
      setRewriteMeta(null);
      pushToast('warn', '正文已变化，请重新选中需要改写的片段');
      return;
    }
    setIsRewriting(true);
    setRewriteResult(null);
    setRewriteMeta(null);
    try {
      const res = await getApi().partialRewrite({
        bookId: bookState.book.id,
        chapterId: activeChapter.id,
        fullContentMd: draft,
        selectedText: selection.text,
        selectionStart: selection.start,
        selectionEnd: selection.end,
        mode: rewriteMode,
        instruction: rewriteInstruction
      });
      setRewriteResult(res.rewrittenText);
      setRewriteMeta({ modelUsed: res.modelUsed, usage: res.usage });
      pushToast('info', `已生成局部${rewriteMode === 'polish' ? '润色' : rewriteMode === 'expand' ? '扩写' : '重写'}建议（$${res.costUsd.toFixed(4)}）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsRewriting(false);
    }
  };

  const handleApplyRewrite = async () => {
    if (!selection || rewriteResult === null) return;
    if (draft.slice(selection.start, selection.end) !== selection.text) {
      setSelection(null);
      setRewriteResult(null);
      setRewriteMeta(null);
      pushToast('warn', '正文已变化，请重新选中需要改写的片段');
      return;
    }
    const updated =
      draft.slice(0, selection.start) + rewriteResult + draft.slice(selection.end);
    const saved = await handleSave(updated, 'partial_regen', rewriteMeta);
    if (saved) {
      setDraft(updated);
      setSelection(null);
      setRewriteResult(null);
      setRewriteMeta(null);
      setRewriteInstruction('');
    }
  };

  return (
    <div className="paper-surface relative flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Chapter Header & Controls */}
      <header
        className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="font-mono-data text-xs font-semibold" style={{ color: 'var(--accent-text)' }}>
            第{activeChapter.chapterIndex}章
          </span>
          <h2 className="font-serif-prose truncate text-base font-semibold">
            {activeChapter.title}
          </h2>
          <ChapterStatusBadge status={isStreaming ? 'generating' : activeChapter.status} />
          {isDirty && <Badge tone="warn">未保存</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {versions.length > 0 && (
            <select
              className="nf-input font-mono-data px-2 py-1 text-xs"
              value={activeVersion?.id ?? ''}
              disabled={isPipelineRunning || isStreaming}
              onChange={(e) => void handleSwitchVersion(e.target.value)}
              aria-label="切换章节版本"
              data-testid="version-switcher-select"
            >
              {versions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.versionNo} · {SOURCE_LABELS[v.source]} ({v.contentMd.replace(/\s+/g, '').length}字)
                </option>
              ))}
            </select>
          )}

          {versions.length >= 2 && (
            <button
              type="button"
              onClick={() => setDiffMode((m) => !m)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs ${
                diffMode ? 'nf-btn-primary' : 'nf-btn-secondary'
              }`}
              data-testid="toggle-diff-btn"
            >
              <Columns2 size={13} />
              Diff 对比
            </button>
          )}

          <button
            type="button"
            disabled={isSaving || isStreaming || isPipelineRunning}
            onClick={() => void handleSave()}
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
            data-testid="save-chapter-btn"
          >
            <Save size={13} />
            {isSaving ? '保存中...' : '保存修订'}
          </button>

          <button
            type="button"
            disabled={isGenerating || liveRun?.status === 'running'}
            onClick={() => void handleRunSingle()}
            className="nf-btn-primary inline-flex items-center gap-1 px-3 py-1 text-xs"
            data-testid="run-single-chapter-btn"
          >
            <Play size={13} />
            {isGenerating ? '流式生成中...' : '单章运行'}
          </button>
        </div>
      </header>

      {/* Brief & Style warnings ribbon */}
      {(activeChapter.outlineBrief || styleWarnings.length > 0) && (
        <div
          className="space-y-1 border-b px-5 py-2 text-xs"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          {activeChapter.outlineBrief && (
            <p className="truncate" style={{ color: 'var(--text-secondary)' }}>
              <span className="font-semibold" style={{ color: 'var(--accent-text)' }}>细纲：</span>
              {activeChapter.outlineBrief}
            </p>
          )}
          {styleWarnings.length > 0 && (
            <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--status-warn)' }}>
              <AlertTriangle size={12} />
              <span className="truncate">{styleWarnings[styleWarnings.length - 1]}</span>
            </div>
          )}
        </div>
      )}

      {/* Diff Mode OR Literary Markdown Editor */}
      <div className="relative flex-1 overflow-hidden p-4">
        {isLoadingChapter ? (
          <div className="flex h-full items-center justify-center text-xs" style={{ color: 'var(--text-muted)' }}>
            正在载入章节版本...
          </div>
        ) : diffMode && activeVersion ? (
          <div className="flex h-full flex-col gap-2">
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <span>对比基准版本：</span>
              <select
                className="nf-input font-mono-data px-2 py-1 text-xs"
                value={compareVersionId}
                onChange={(e) => setCompareVersionId(e.target.value)}
              >
                {versions
                  .filter((v) => v.id !== activeVersion.id)
                  .map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.versionNo} · {SOURCE_LABELS[v.source]} ({v.modelUsed})
                    </option>
                  ))}
              </select>
            </div>
            <div className="min-h-0 flex-1">
              {compareVersion ? (
                <DiffViewer
                  beforeLabel={`v${compareVersion.versionNo} (${SOURCE_LABELS[compareVersion.source]})`}
                  afterLabel={`v${activeVersion.versionNo} (${SOURCE_LABELS[activeVersion.source]})`}
                  beforeText={compareVersion.contentMd}
                  afterText={draft}
                />
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  请选择对比版本
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="mx-auto flex h-full max-w-3xl flex-col">
            <textarea
              ref={textareaRef}
              value={displayedText}
              readOnly={isStreaming}
              onSelect={handleSelectionCheck}
              onMouseUp={handleSelectionCheck}
              onKeyUp={handleSelectionCheck}
              onChange={(e) => {
                setDraft(e.target.value);
                setIsDirty(true);
                if (selection) {
                  setSelection(null);
                  setRewriteResult(null);
                  setRewriteMeta(null);
                }
              }}
              placeholder={
                '在此直接撰写章节 Markdown 正文，或点击右上角「单章运行」启动五步闭环流式创作。\n\n提示：选中任意段落可唤起「划词局部 AI 润色 / 扩写 / 重写」浮窗。'
              }
              data-testid="studio-prose-textarea"
              className="font-serif-prose h-full w-full resize-none bg-transparent text-[15.5px] leading-[1.95] tracking-[0.01em] focus:outline-none"
              style={{ color: 'var(--text-primary)' }}
            />
          </div>
        )}

        {/* Floating Partial AI Rewrite Popover */}
        {selection && !diffMode && !isStreaming && (
          <div
            className="animate-nf-in absolute bottom-6 right-6 z-20 w-80 max-w-[calc(100%-2rem)] space-y-3 rounded-xl border p-4 xl:w-96"
            style={{
              background: 'var(--bg-surface-elevated)',
              borderColor: 'var(--accent-border)',
              boxShadow: 'var(--shadow-float)'
            }}
            data-testid="partial-rewrite-popover"
          >
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--accent-text)' }}>
                <Sparkles size={13} />
                划词局部 AI 重写（已选 {selection.text.length} 字）
              </span>
              <button
                type="button"
                onClick={() => {
                  setSelection(null);
                  setRewriteResult(null);
                  setRewriteMeta(null);
                }}
                aria-label="关闭局部重写浮窗"
              >
                <X size={14} />
              </button>
            </div>

            <div className="flex gap-1.5">
              {(
                [
                  { id: 'polish', label: '润色' },
                  { id: 'expand', label: '扩写' },
                  { id: 'rewrite', label: '定向重写' }
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setRewriteMode(m.id)}
                  className={`flex-1 px-2 py-1 text-xs ${
                    rewriteMode === m.id ? 'nf-btn-primary' : 'nf-btn-secondary'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <input
              className="nf-input w-full px-2.5 py-1.5 text-xs"
              placeholder="补充指令（例如：加强冷峻环境白描，削弱心理直叙）"
              value={rewriteInstruction}
              onChange={(e) => setRewriteInstruction(e.target.value)}
            />

            {rewriteResult !== null && (
              <div
                className="font-serif-prose max-h-36 overflow-y-auto rounded border p-2.5 text-xs leading-relaxed"
                style={{ borderColor: 'var(--status-ok)', background: 'var(--bg-input)' }}
              >
                {rewriteResult}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={isRewriting}
                onClick={() => void handlePartialRewrite()}
                data-testid="partial-rewrite-generate-btn"
                className="nf-btn-secondary px-3 py-1 text-xs"
              >
                {isRewriting ? '生成中...' : rewriteResult !== null ? '重新生成' : '生成建议'}
              </button>
              {rewriteResult !== null && (
                <button
                  type="button"
                  disabled={isSaving || isPipelineRunning}
                  onClick={() => void handleApplyRewrite()}
                  data-testid="partial-rewrite-apply-btn"
                  className="nf-btn-primary px-3 py-1 text-xs"
                >
                  应用并存为新版本
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Footer Telemetry */}
      <footer
        className="flex items-center justify-between border-t px-5 py-1.5 text-[11px]"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--bg-surface)',
          color: 'var(--text-muted)'
        }}
      >
        <div className="flex items-center gap-3">
          <span className="font-mono-data">
            {wordCount} / {bookState.book.targetChapterWords} 字
          </span>
          {activeVersion && (
            <span className="font-mono-data">模型：{activeVersion.modelUsed}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {isStreaming && (
            <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--status-info)' }}>
              <span className="h-1.5 w-1.5 rounded-full animate-nf-pulse" style={{ background: 'var(--status-info)' }} />
              流式接收中
            </span>
          )}
          <span>视角锁定：{bookState.book.povMode}</span>
        </div>
      </footer>
    </div>
  );
}
