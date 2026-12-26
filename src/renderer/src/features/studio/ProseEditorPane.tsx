import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Columns2,
  Minus,
  Play,
  Plus,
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
  const pushToast = useAppStore((s) => s.pushToast);
  const editorFont = useAppStore((s) => s.editorFont);
  const editorFontSize = useAppStore((s) => s.editorFontSize);
  const toggleEditorFont = useAppStore((s) => s.toggleEditorFont);
  const setEditorFontSize = useAppStore((s) => s.setEditorFontSize);
  const setStudioEditorDirty = useAppStore((s) => s.setStudioEditorDirty);

  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const targetChapterWords = useWorkspaceStore(
    (s) => s.bookState?.book.targetChapterWords ?? 5500
  );
  const povMode = useWorkspaceStore((s) => s.bookState?.book.povMode ?? 'third_limited');
  const chapterDetail = useWorkspaceStore((s) => s.chapterDetail);
  const isLoadingChapter = useWorkspaceStore((s) => s.isLoadingChapter);
  const activeChapterId = chapterDetail?.chapter.id ?? null;
  const streamingBuffer = useWorkspaceStore((s) =>
    activeChapterId ? s.streamingTextByChapter[activeChapterId] : undefined
  );
  const streamingProgress = useWorkspaceStore((s) =>
    activeChapterId ? s.streamingProgressByChapter[activeChapterId] : undefined
  );
  const styleWarnings = useWorkspaceStore((s) =>
    activeChapterId ? s.styleWarningsByChapter[activeChapterId] : undefined
  );
  const isPipelineRunning = useWorkspaceStore((s) => s.liveRun?.status === 'running');
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);

  const [draft, setDraft] = useState('');
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [showBrief, setShowBrief] = useState(true);

  const [diffMode, setDiffMode] = useState(false);
  const [compareVersionId, setCompareVersionId] = useState<string>('');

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

  const isStreaming =
    streamingBuffer !== undefined && (isPipelineRunning || isGenerating);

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChapter?.id, activeVersion?.id]);

  useEffect(() => {
    setStudioEditorDirty(isDirty);
    return () => {
      setStudioEditorDirty(false);
    };
  }, [isDirty, setStudioEditorDirty]);

  useEffect(() => {
    if (isStreaming && textareaRef.current) {
      textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
    }
  }, [isStreaming, streamingBuffer]);

  const isStreamingRepairWait = Boolean(
    isStreaming && streamingProgress?.isRepairPass && !streamingBuffer
  );
  const displayedText =
    isStreaming && !isStreamingRepairWait ? (streamingBuffer ?? '') : draft;
  const wordCount = useMemo(
    () => displayedText.replace(/\s+/g, '').length,
    [displayedText]
  );

  const compareVersion = useMemo(
    () => versions.find((v) => v.id === compareVersionId) ?? null,
    [versions, compareVersionId]
  );

  if (!bookId) {
    return null;
  }

  if (!activeChapter) {
    return (
      <div
        className="paper-surface flex flex-1 items-center justify-center p-8 text-[13px]"
        style={{ color: 'var(--text-muted)' }}
      >
        请在左侧目录中选择一章开始阅读、修订或启动流式生成
      </div>
    );
  }

  const handleSave = async (
    nextText = draft,
    source: 'human_edit' | 'partial_regen' = 'human_edit',
    provenance?: { modelUsed: string; usage: TokenUsage } | null
  ): Promise<boolean> => {
    setIsSaving(true);
    try {
      await getApi().saveHumanEdit({
        bookId,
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
        bookId,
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
        bookId,
        chapterId: activeChapter.id
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      if (res.status === 'finalized') {
        pushToast(
          'ok',
          `第${activeChapter.chapterIndex}章已生成并定稿（花费 $${res.spentUsd.toFixed(4)}）`
        );
      } else {
        pushToast(
          'warn',
          `第${activeChapter.chapterIndex}章暂停：${res.pauseReason ?? res.status}`
        );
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
        bookId,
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
      pushToast(
        'info',
        `已生成局部${rewriteMode === 'polish' ? '润色' : rewriteMode === 'expand' ? '扩写' : '重写'}建议（$${res.costUsd.toFixed(4)}）`
      );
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

  const warnings = styleWarnings ?? [];
  const isRetryingBeat = Boolean(
    isStreaming && streamingProgress && streamingProgress.retryAttempt > 0
  );
  const streamingBeatLabel = streamingProgress?.beatIndex
    ? `第 ${streamingProgress.beatIndex}${
        streamingProgress.totalBeats ? `/${streamingProgress.totalBeats}` : ''
      } 拍`
    : streamingProgress?.isRepairPass
      ? '返修生成中'
      : '单次直写';
  const streamingWordCount = streamingProgress?.wordCount ?? wordCount;

  return (
    <div className="paper-surface relative flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Crisp Single-Row Studio Toolbar */}
      <header
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-4"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="font-mono-data shrink-0 text-[11px] font-medium"
            style={{ color: 'var(--mark-warm)' }}
          >
            第{activeChapter.chapterIndex}章
          </span>
          <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.01em]">
            {activeChapter.title}
          </h2>
          <span className="hidden sm:inline-flex">
            <ChapterStatusBadge status={isStreaming ? 'generating' : activeChapter.status} compact />
          </span>
          {isDirty && <Badge tone="warn">未保存</Badge>}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {versions.length > 0 && (
            <select
              className="nf-input font-mono-data h-7 max-w-[172px] px-1.5 text-[11px]"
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
              className={`inline-flex h-7 items-center gap-1 px-2 text-[11.5px] ${
                diffMode ? 'nf-btn-primary' : 'nf-btn-ghost'
              }`}
              data-testid="toggle-diff-btn"
              title="版本 Diff 对比"
            >
              <Columns2 size={13} />
              <span className="hidden xl:inline">Diff 对比</span>
            </button>
          )}

          <button
            type="button"
            disabled={isSaving || isStreaming || isPipelineRunning}
            onClick={() => void handleSave()}
            className="nf-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11.5px]"
            data-testid="save-chapter-btn"
          >
            <Save size={12.5} />
            <span>{isSaving ? '保存中' : '保存修订'}</span>
          </button>

          <button
            type="button"
            disabled={isGenerating || isPipelineRunning}
            onClick={() => void handleRunSingle()}
            className="nf-btn-primary inline-flex h-7 items-center gap-1 px-2.5 text-[11.5px]"
            data-testid="run-single-chapter-btn"
          >
            <Play size={12} />
            <span>{isGenerating ? '生成中' : '单章运行'}</span>
          </button>
        </div>
      </header>

      {/* Whisper-quiet Brief / Live Progress / Style Warning Strip */}
      {(isStreaming || (activeChapter.outlineBrief && showBrief) || warnings.length > 0) && (
        <div
          className="flex items-center justify-between gap-3 border-b px-4 py-1.5 text-[11.5px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            {isStreaming && (
              <div
                className="flex flex-wrap items-center gap-2 text-[11px]"
                data-testid="studio-streaming-progress"
              >
                <span
                  className="inline-flex items-center gap-1.5 font-medium"
                  style={{
                    color: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full animate-nf-pulse"
                    style={{
                      background: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
                    }}
                  />
                  {streamingBeatLabel}
                </span>
                <span
                  className="font-mono-data"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {isStreamingRepairWait
                    ? '定向修补 / 准备输出中'
                    : `已生成 ${streamingWordCount.toLocaleString()} 字`}
                </span>
                {isRetryingBeat && streamingProgress && (
                  <span
                    data-testid="studio-streaming-retry"
                    className="min-w-0 max-w-full truncate rounded px-1.5 py-0.5 font-mono-data text-[10.5px]"
                    style={{
                      color: 'var(--status-warn)',
                      background: 'var(--status-warn-soft)'
                    }}
                    title={streamingProgress.retryReason ?? ''}
                  >
                    重试 {streamingProgress.retryAttempt}/{streamingProgress.maxRetryAttempts}
                    {streamingProgress.retryReason ? ` · ${streamingProgress.retryReason}` : ''}
                  </span>
                )}
              </div>
            )}
            {activeChapter.outlineBrief && showBrief && (
              <p className="truncate" style={{ color: 'var(--text-secondary)' }}>
                <span style={{ color: 'var(--text-muted)' }}>细纲 · </span>
                {activeChapter.outlineBrief}
              </p>
            )}
            {warnings.length > 0 && (
              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: 'var(--status-warn)' }}
              >
                <AlertTriangle size={11} />
                <span className="truncate">{warnings[warnings.length - 1]}</span>
              </div>
            )}
          </div>
          {activeChapter.outlineBrief && showBrief && (
            <button
              type="button"
              onClick={() => setShowBrief(false)}
              className="nf-btn-ghost shrink-0 p-0.5"
              aria-label="收起细纲提示"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Main Writing Canvas */}
      <div className="relative flex-1 overflow-hidden">
        {isLoadingChapter ? (
          <div
            className="flex h-full items-center justify-center text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            正在载入章节…
          </div>
        ) : diffMode && activeVersion ? (
          <div className="flex h-full flex-col gap-2.5 p-4">
            <div
              className="flex items-center gap-2 text-xs"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>对比基准：</span>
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
          <div className="mx-auto flex h-full w-full max-w-[720px] flex-col px-6 py-7 lg:px-10">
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
                '在此直接撰写正文，或点击右上角「单章运行」启动流式创作。\n\n选中任意段落可唤起「划词局部 AI 润色 / 扩写 / 重写」。'
              }
              data-testid="studio-prose-textarea"
              className={`${
                editorFont === 'serif' ? 'font-serif-prose' : 'font-sans-prose'
              } pane-scroll h-full w-full resize-none bg-transparent leading-[1.92] tracking-[0.01em] focus:outline-none`}
              style={{
                color: 'var(--text-primary)',
                fontSize: `${editorFontSize}px`
              }}
            />
          </div>
        )}

        {/* Floating Partial AI Rewrite Popover */}
        {selection && !diffMode && !isStreaming && (
          <div
            className="animate-nf-pop absolute bottom-5 right-5 z-20 w-80 max-w-[calc(100%-2.5rem)] space-y-2.5 rounded-xl p-3.5 xl:w-[360px]"
            style={{
              background: 'var(--bg-surface-elevated)',
              boxShadow: 'var(--shadow-float)'
            }}
            data-testid="partial-rewrite-popover"
          >
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                <Sparkles size={13} style={{ color: 'var(--mark-warm)' }} />
                划词重写（已选 {selection.text.length} 字）
              </span>
              <button
                type="button"
                className="nf-btn-ghost p-1"
                onClick={() => {
                  setSelection(null);
                  setRewriteResult(null);
                  setRewriteMeta(null);
                }}
                aria-label="关闭局部重写浮窗"
              >
                <X size={13} />
              </button>
            </div>

            <div className="flex gap-1 rounded-md p-0.5" style={{ background: 'var(--bg-input)' }}>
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
                  className={`flex-1 rounded-[5px] px-2 py-1 text-[11.5px] transition-colors ${
                    rewriteMode === m.id ? 'nf-btn-primary' : 'nf-btn-ghost'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            <input
              className="nf-input w-full px-2.5 py-1.5 text-xs"
              placeholder="补充指令（如：加强环境白描，削弱心理直叙）"
              value={rewriteInstruction}
              onChange={(e) => setRewriteInstruction(e.target.value)}
            />

            {rewriteResult !== null && (
              <div
                className={`${
                  editorFont === 'serif' ? 'font-serif-prose' : 'font-sans-prose'
                } max-h-36 overflow-y-auto rounded-md border p-2.5 text-[12.5px] leading-relaxed`}
                style={{
                  borderColor: 'color-mix(in srgb, var(--status-ok) 35%, transparent)',
                  background: 'var(--bg-input)'
                }}
              >
                {rewriteResult}
              </div>
            )}

            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                disabled={isRewriting}
                onClick={() => void handlePartialRewrite()}
                data-testid="partial-rewrite-generate-btn"
                className="nf-btn-secondary px-3 py-1 text-[11.5px]"
              >
                {isRewriting ? '生成中…' : rewriteResult !== null ? '重新生成' : '生成建议'}
              </button>
              {rewriteResult !== null && (
                <button
                  type="button"
                  disabled={isSaving || isPipelineRunning}
                  onClick={() => void handleApplyRewrite()}
                  data-testid="partial-rewrite-apply-btn"
                  className="nf-btn-primary px-3 py-1 text-[11.5px]"
                >
                  应用并存为新版本
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Minimal Status & Reading Controls Footer */}
      <footer
        className="flex h-8 shrink-0 items-center justify-between gap-2 border-t px-4 text-[10.5px]"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--bg-editor)',
          color: 'var(--text-muted)'
        }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="font-mono-data shrink-0">
            {wordCount} / {targetChapterWords} 字
          </span>
          {activeVersion && (
            <span className="font-mono-data truncate">模型：{activeVersion.modelUsed}</span>
          )}
          {activeChapter.outlineBrief && !showBrief && (
            <button
              type="button"
              onClick={() => setShowBrief(true)}
              className="nf-btn-ghost px-1.5 py-0.5 text-[10px]"
            >
              显示细纲
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isStreaming && (
            <span
              className="inline-flex items-center gap-1.5"
              style={{
                color: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full animate-nf-pulse"
                style={{
                  background: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
                }}
              />
              {isRetryingBeat ? '重试中' : '流式接收中'}
            </span>
          )}

          {/* Reader Typography Switch (Obsidian-style) */}
          <div className="hidden items-center gap-0.5 sm:flex">
            <button
              type="button"
              onClick={toggleEditorFont}
              className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]"
              title="切换正文字体（黑体 / 宋体）"
            >
              {editorFont === 'serif' ? '宋体' : '黑体'}
            </button>
            <button
              type="button"
              onClick={() => setEditorFontSize(editorFontSize - 0.5)}
              className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center"
              aria-label="减小字号"
            >
              <Minus size={10} />
            </button>
            <span className="font-mono-data w-7 text-center text-[10px]">
              {editorFontSize.toFixed(0)}
            </span>
            <button
              type="button"
              onClick={() => setEditorFontSize(editorFontSize + 0.5)}
              className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center"
              aria-label="增大字号"
            >
              <Plus size={10} />
            </button>
          </div>

          <span className="hidden md:inline">视角：{povMode}</span>
        </div>
      </footer>
    </div>
  );
}
