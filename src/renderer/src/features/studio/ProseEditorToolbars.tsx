import {
  AlertTriangle,
  Columns2,
  GitBranch,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Volume2,
  VolumeX,
  X
} from 'lucide-react';
import type { ChapterRecord, ChapterVersionRecord, PovMode } from '@shared/types/domain';
import { Badge, ChapterStatusBadge } from '@renderer/components/Badge';
import { SOURCE_LABELS } from './proseEditorHelpers';

interface ProseEditorHeaderProps {
  activeChapter: ChapterRecord;
  activeVersion: ChapterVersionRecord | null;
  versions: ChapterVersionRecord[];
  isStreaming: boolean;
  isDirty: boolean;
  isPipelineRunning: boolean;
  diffMode: boolean;
  isSaving: boolean;
  isReextracting: boolean;
  isGenerating: boolean;
  editorMode: 'cm6' | 'plain';
  isGhostLoading: boolean;
  typewriterMode: boolean;
  zenMode: boolean;
  splitRefChapterId: string;
  bookChapters: ChapterRecord[] | undefined;
  isTtsPlaying: boolean;
  ttsParagraphIdx: number | null;
  ttsRate: number;
  setTtsRate: (v: number) => void;
  showWorkshopChat: boolean;
  onSwitchVersion: (versionId: string) => void;
  onToggleDiff: () => void;
  onSave: () => void;
  onRunSingle: () => void;
  onToggleEditorMode: () => void;
  onRequestGhostText: () => void;
  onToggleTypewriter: () => void;
  onToggleZen: () => void;
  onSelectSplitRef: (chapterId: string) => void;
  onReextractState: () => void;
  onToggleTts: () => void;
  onToggleWorkshopChat: () => void;
}

export function ProseEditorHeaders(props: ProseEditorHeaderProps) {
  const {
    activeChapter, activeVersion, versions, isStreaming, isDirty,
    isPipelineRunning, diffMode, isSaving, isReextracting, isGenerating,
    editorMode, isGhostLoading, typewriterMode, zenMode, splitRefChapterId,
    bookChapters, isTtsPlaying, ttsParagraphIdx, ttsRate, setTtsRate,
    showWorkshopChat, onSwitchVersion, onToggleDiff, onSave, onRunSingle,
    onToggleEditorMode, onRequestGhostText, onToggleTypewriter, onToggleZen,
    onSelectSplitRef, onReextractState, onToggleTts, onToggleWorkshopChat
  } = props;

  return (
    <>
      <header
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-4"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono-data shrink-0 text-[11px] font-medium" style={{ color: 'var(--mark-warm)' }}>
            第{activeChapter.chapterIndex}章
          </span>
          <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.01em]">{activeChapter.title}</h2>
          <span className="hidden shrink-0 sm:inline-flex">
            <ChapterStatusBadge status={isStreaming ? 'generating' : activeChapter.status} compact />
          </span>
          {isDirty && <Badge tone="warn">未保存</Badge>}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {versions.length > 0 && (
            <select
              className="nf-input font-mono-data h-7 max-w-[172px] px-1.5 text-[11px] xl:max-w-[200px]"
              value={activeVersion?.id ?? ''}
              disabled={isPipelineRunning || isStreaming}
              onChange={(e) => onSwitchVersion(e.target.value)}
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
              onClick={onToggleDiff}
              className={`inline-flex h-7 items-center gap-1 px-2 text-[11.5px] ${diffMode ? 'nf-btn-primary' : 'nf-btn-ghost'}`}
              data-testid="toggle-diff-btn"
              title="版本 Diff 对比"
            >
              <Columns2 size={13} />
              <span className="hidden xl:inline">Diff</span>
            </button>
          )}
          <button
            type="button"
            disabled={isSaving || isStreaming || isPipelineRunning || isReextracting}
            onClick={onSave}
            className="nf-btn-secondary inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
            data-testid="save-chapter-btn"
          >
            <Save size={12.5} />
            <span>{isSaving ? '保存中' : '保存修订'}</span>
          </button>
          <button
            type="button"
            disabled={isGenerating || isPipelineRunning}
            onClick={onRunSingle}
            className="nf-btn-primary inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
            data-testid="run-single-chapter-btn"
          >
            <Play size={12} />
            <span>{isGenerating ? '生成中' : '单章运行'}</span>
          </button>
        </div>
      </header>

      <div
        className="flex min-h-[34px] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b px-4 py-1"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
      >
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={onToggleEditorMode}
            className="nf-btn-ghost font-mono-data inline-flex h-6 items-center px-1.5 text-[10.5px]"
            data-testid="toggle-editor-mode-btn"
            title="切换 CodeMirror 6 富交互编辑器 / 经典纯文本"
          >
            {editorMode === 'cm6' ? 'CM6' : '纯文本'}
          </button>
          {editorMode === 'cm6' && (
            <>
              <button
                type="button"
                disabled={isGhostLoading || isStreaming}
                onClick={onRequestGhostText}
                className="nf-btn-ghost inline-flex h-6 items-center gap-1 px-1.5 text-[11px]"
                data-testid="ghost-complete-btn"
                title="光标级幽灵续写（快捷键 Ctrl+Space，Tab 采纳）"
              >
                <Sparkles size={11.5} className={isGhostLoading ? 'animate-pulse' : undefined} />
                <span>续写</span>
              </button>
              <button
                type="button"
                onClick={onToggleTypewriter}
                className={`inline-flex h-6 items-center px-1.5 text-[10.5px] ${typewriterMode ? 'nf-btn-primary' : 'nf-btn-ghost'}`}
                title="打字机居中滚动"
              >
                居中
              </button>
            </>
          )}
          <button
            type="button"
            onClick={onToggleZen}
            className={`inline-flex h-6 items-center gap-1 px-1.5 text-[10.5px] ${zenMode ? 'nf-btn-primary' : 'nf-btn-ghost'}`}
            data-testid="toggle-zen-btn"
            title="专注禅模式（收起目录与透视栏）"
          >
            {zenMode ? <Minimize2 size={11.5} /> : <Maximize2 size={11.5} />}
            <span>{zenMode ? '退出专注' : '专注'}</span>
          </button>
          <select
            value={splitRefChapterId}
            onChange={(e) => onSelectSplitRef(e.target.value)}
            className="nf-input h-6 max-w-[126px] px-1.5 text-[10.5px]"
            data-testid="split-ref-select"
            aria-label="双章对照参考章"
            title="双章对照（左侧只读钉住任意前章伏笔）"
          >
            <option value="">对照参考…</option>
            {(bookChapters ?? [])
              .filter((c) => c.id !== activeChapter.id)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.chapterIndex} {c.title}
                </option>
              ))}
          </select>
          <button
            type="button"
            disabled={isReextracting || isDirty || !activeVersion || isStreaming || isPipelineRunning}
            onClick={onReextractState}
            className="nf-btn-ghost inline-flex h-6 items-center gap-1 px-1.5 text-[11px]"
            data-testid="reextract-chapter-state-btn"
            aria-label="重抽本章状态"
            title={
              isDirty
                ? '请先保存修订后再重抽本章状态'
                : !activeVersion
                  ? '暂无已保存正文'
                  : '按当前已保存正文重抽摘要、快照、时间线与待审词条（保留已审核正式设定与审核备注）'
            }
          >
            <RefreshCw size={11.5} className={isReextracting ? 'animate-spin' : undefined} />
            <span>{isReextracting ? '抽取中' : '重抽状态'}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTts}
            className={`inline-flex h-6 items-center gap-1 px-1.5 text-[11px] ${isTtsPlaying ? 'nf-btn-primary' : 'nf-btn-ghost'}`}
            data-testid="toggle-tts-btn"
            title={isTtsPlaying ? `停止朗读（第 ${(ttsParagraphIdx ?? 0) + 1} 段 · ${ttsRate}x）` : 'TTS 听书审稿（逐段朗读检查别扭台词）'}
          >
            {isTtsPlaying ? <VolumeX size={12} /> : <Volume2 size={12} />}
            <span>{isTtsPlaying ? `停止(${(ttsParagraphIdx ?? 0) + 1})` : '听审'}</span>
          </button>
          {isTtsPlaying && (
            <select
              value={ttsRate}
              onChange={(e) => setTtsRate(Number(e.target.value))}
              className="nf-input h-6 px-1 text-[10.5px]"
              aria-label="朗读倍速"
            >
              <option value={0.9}>0.9x</option>
              <option value={1.0}>1.0x</option>
              <option value={1.1}>1.1x</option>
              <option value={1.3}>1.3x</option>
            </select>
          )}
        </div>
        <button
          type="button"
          onClick={onToggleWorkshopChat}
          className={`inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px] ${showWorkshopChat ? 'nf-btn-primary' : 'nf-btn-ghost'}`}
          data-testid="toggle-workshop-chat-btn"
          title="Workshop Chat 自由对话共创台（自动收起右侧透视栏）"
        >
          <MessageSquare size={11.5} />
          <span>共创</span>
        </button>
      </div>
    </>
  );
}

interface ProseEditorStatusStripProps {
  isTtsPlaying: boolean;
  ttsActiveSentence: string;
  ttsParagraphIdx: number | null;
  ttsTotalSentences: number;
  reextractSummary: { message: string; hasUnwrittenAhead: boolean; volumeId: string } | null;
  onGotoReplan: (volumeId: string) => void;
  onDismissReextract: () => void;
  isStreaming: boolean;
  isRetryingBeat: boolean;
  streamingBeatLabel: string;
  isStreamingRepairWait: boolean;
  streamingWordCount: number;
  retryAttempt?: number;
  maxRetryAttempts?: number;
  retryReason?: string | null;
  outlineBrief: string;
  showBrief: boolean;
  onHideBrief: () => void;
  warnings: string[];
}

export function ProseEditorStatusStrip(props: ProseEditorStatusStripProps) {
  const {
    isTtsPlaying, ttsActiveSentence, ttsParagraphIdx, ttsTotalSentences,
    reextractSummary, onGotoReplan, onDismissReextract,
    isStreaming, isRetryingBeat, streamingBeatLabel, isStreamingRepairWait,
    streamingWordCount, retryAttempt, maxRetryAttempts, retryReason,
    outlineBrief, showBrief, onHideBrief, warnings
  } = props;

  if (!(isTtsPlaying || isStreaming || reextractSummary || (outlineBrief && showBrief) || warnings.length > 0)) {
    return null;
  }

  return (
    <div
      className="flex items-center justify-between gap-3 border-b px-4 py-1.5 text-[11.5px]"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        {isTtsPlaying && ttsActiveSentence && (
          <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--accent)' }} data-testid="tts-sync-banner">
            <span className="font-mono-data shrink-0">朗读 {(ttsParagraphIdx ?? 0) + 1}/{ttsTotalSentences}</span>
            <span className="truncate">{ttsActiveSentence}</span>
          </div>
        )}
        {reextractSummary && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--status-ok)' }} data-testid="reextract-result-banner">
            <span className="min-w-0 truncate">{reextractSummary.message}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              {reextractSummary.hasUnwrittenAhead && (
                <button
                  type="button"
                  onClick={() => onGotoReplan(reextractSummary.volumeId)}
                  data-testid="reextract-goto-replan-btn"
                  className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px]"
                >
                  <GitBranch size={10.5} /> 前往滚动重规划
                </button>
              )}
              <button type="button" onClick={onDismissReextract} className="nf-btn-ghost p-0.5" aria-label="关闭同步提示">
                <X size={11} />
              </button>
            </div>
          </div>
        )}
        {isStreaming && (
          <div className="flex flex-wrap items-center gap-2 text-[11px]" data-testid="studio-streaming-progress">
            <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)' }}>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full animate-nf-pulse" style={{ background: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)' }} />
              {streamingBeatLabel}
            </span>
            <span className="font-mono-data" style={{ color: 'var(--text-secondary)' }}>
              {isStreamingRepairWait ? '定向修补 / 准备输出中' : `已生成 ${streamingWordCount.toLocaleString()} 字`}
            </span>
            {isRetryingBeat && retryAttempt !== undefined && (
              <span
                data-testid="studio-streaming-retry"
                className="min-w-0 max-w-full truncate rounded px-1.5 py-0.5 font-mono-data text-[10.5px]"
                style={{ color: 'var(--status-warn)', background: 'var(--status-warn-soft)' }}
                title={retryReason ?? ''}
              >
                重试 {retryAttempt}/{maxRetryAttempts}
                {retryReason ? ` · ${retryReason}` : ''}
              </span>
            )}
          </div>
        )}
        {outlineBrief && showBrief && (
          <p className="truncate" style={{ color: 'var(--text-secondary)' }}>
            <span style={{ color: 'var(--text-muted)' }}>细纲 · </span>
            {outlineBrief}
          </p>
        )}
        {warnings.length > 0 && (
          <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--status-warn)' }}>
            <AlertTriangle size={11} />
            <span className="truncate">{warnings[warnings.length - 1]}</span>
          </div>
        )}
      </div>
      {outlineBrief && showBrief && (
        <button type="button" onClick={onHideBrief} className="nf-btn-ghost shrink-0 p-0.5" aria-label="收起细纲提示">
          <X size={12} />
        </button>
      )}
    </div>
  );
}

interface ProseEditorFooterProps {
  wordCount: number;
  targetChapterWords: number;
  modelUsed: string | null;
  hasOutlineBrief: boolean;
  showBrief: boolean;
  onShowBrief: () => void;
  isStreaming: boolean;
  isRetryingBeat: boolean;
  editorFont: 'serif' | 'sans';
  editorFontSize: number;
  povMode: PovMode;
  onToggleFont: () => void;
  onSetFontSize: (size: number) => void;
}

export function ProseEditorFooter(props: ProseEditorFooterProps) {
  const {
    wordCount, targetChapterWords, modelUsed, hasOutlineBrief, showBrief,
    onShowBrief, isStreaming, isRetryingBeat, editorFont, editorFontSize,
    povMode, onToggleFont, onSetFontSize
  } = props;

  return (
    <footer
      className="flex h-8 shrink-0 items-center justify-between gap-2 border-t px-4 text-[10.5px]"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)', color: 'var(--text-muted)' }}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="font-mono-data shrink-0">{wordCount} / {targetChapterWords} 字</span>
        {modelUsed && <span className="font-mono-data truncate">模型：{modelUsed}</span>}
        {hasOutlineBrief && !showBrief && (
          <button type="button" onClick={onShowBrief} className="nf-btn-ghost px-1.5 py-0.5 text-[10px]">
            显示细纲
          </button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {isStreaming && (
          <span className="inline-flex items-center gap-1.5" style={{ color: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)' }}>
            <span className="h-1.5 w-1.5 rounded-full animate-nf-pulse" style={{ background: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)' }} />
            {isRetryingBeat ? '重试中' : '流式接收中'}
          </span>
        )}
        <div className="hidden items-center gap-0.5 sm:flex">
          <button type="button" onClick={onToggleFont} className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]" title="切换正文字体（黑体 / 宋体）">
            {editorFont === 'serif' ? '宋体' : '黑体'}
          </button>
          <button type="button" onClick={() => onSetFontSize(editorFontSize - 0.5)} className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center" aria-label="减小字号">
            <Minus size={10} />
          </button>
          <span className="font-mono-data w-7 text-center text-[10px]">{editorFontSize.toFixed(0)}</span>
          <button type="button" onClick={() => onSetFontSize(editorFontSize + 0.5)} className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center" aria-label="增大字号">
            <Plus size={10} />
          </button>
        </div>
        <span className="hidden md:inline">视角：{povMode}</span>
      </div>
    </footer>
  );
}
