import type { RefObject } from 'react';
import { Feather, Sparkles, X } from 'lucide-react';
import type { PartialRewriteMode } from '@shared/types/domain';
import { DiffViewer } from '@renderer/components/DiffViewer';
import {
  REWRITE_MODE_OPTIONS,
  type ProseSelectionState
} from './proseEditorHelpers';

interface ProseSelectionPopoversProps {
  selection: ProseSelectionState;
  rewritePopoverOpen: boolean;
  diffMode: boolean;
  isStreaming: boolean;
  rewriteMode: PartialRewriteMode;
  setRewriteMode: (m: PartialRewriteMode) => void;
  rewriteInstruction: string;
  setRewriteInstruction: (v: string) => void;
  rewriteResult: string | null;
  isRewriting: boolean;
  isSaving: boolean;
  isPipelineRunning: boolean;
  instructionInputRef: RefObject<HTMLInputElement | null>;
  onOpenCustomRewrite: () => void;
  onPartialRewrite: (modeOverride?: PartialRewriteMode) => void;
  onSaveAsStyleSample: () => void;
  onApplyRewrite: () => void;
  onClearSelection: () => void;
}

export function ProseSelectionPopovers(props: ProseSelectionPopoversProps) {
  const {
    selection, rewritePopoverOpen, diffMode, isStreaming,
    rewriteMode, setRewriteMode, rewriteInstruction, setRewriteInstruction,
    rewriteResult, isRewriting, isSaving, isPipelineRunning,
    instructionInputRef, onOpenCustomRewrite, onPartialRewrite,
    onSaveAsStyleSample, onApplyRewrite, onClearSelection
  } = props;

  if (diffMode || isStreaming) {
    return null;
  }

  if (!rewritePopoverOpen) {
    return (
      <div
        className="animate-nf-pop absolute z-20 flex flex-wrap items-center gap-0.5 rounded-lg border p-1"
        style={{
          top: `${selection.anchor.top}px`,
          left: `${selection.anchor.left}px`,
          maxWidth: 'calc(100% - 1.5rem)',
          background: 'var(--bg-surface-elevated)',
          borderColor: 'var(--border-subtle)',
          boxShadow: 'var(--shadow-float)'
        }}
        data-testid="selection-floating-toolbar"
      >
        <span
          className="inline-flex items-center gap-1 px-1.5 text-[10.5px]"
          style={{ color: 'var(--mark-warm)' }}
        >
          <Sparkles size={11} />
          <span className="font-mono-data">{selection.text.length}字</span>
        </span>
        {REWRITE_MODE_OPTIONS.filter((m) => m.id !== 'rewrite').map((m) => (
          <button
            key={m.id}
            type="button"
            data-testid={`selection-action-${m.id}`}
            onClick={() => onPartialRewrite(m.id)}
            className="nf-btn-ghost whitespace-nowrap px-2 py-1 text-[11px] font-medium"
          >
            {m.shortLabel}
          </button>
        ))}
        <button
          type="button"
          data-testid="selection-action-rewrite"
          onClick={onOpenCustomRewrite}
          className="nf-btn-secondary whitespace-nowrap px-2 py-1 text-[11px]"
        >
          自定义…
        </button>
        <button
          type="button"
          data-testid="selection-action-save-sample"
          onClick={onSaveAsStyleSample}
          className="nf-btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px]"
          title="将选中段落保存至专属文风样本库"
        >
          <Feather size={11} />
          存为样本
        </button>
        <button
          type="button"
          className="nf-btn-ghost p-1"
          onClick={onClearSelection}
          aria-label="关闭划词工具栏"
        >
          <X size={11.5} />
        </button>
      </div>
    );
  }

  return (
    <div
      className="animate-nf-pop absolute bottom-5 right-5 z-20 w-[min(560px,calc(100%-2rem))] space-y-2.5 rounded-xl border p-3.5"
      style={{
        background: 'var(--bg-surface-elevated)',
        borderColor: 'var(--border-subtle)',
        boxShadow: 'var(--shadow-float)'
      }}
      data-testid="partial-rewrite-popover"
    >
      <div className="flex items-center justify-between">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium">
          <Sparkles size={13} style={{ color: 'var(--mark-warm)' }} />
          划词 AI 改写（已选 {selection.text.length} 字）
        </span>
        <button
          type="button"
          className="nf-btn-ghost p-1"
          onClick={onClearSelection}
          aria-label="关闭局部重写浮窗"
        >
          <X size={13} />
        </button>
      </div>

      <div className="flex flex-wrap gap-1 rounded-md p-0.5" style={{ background: 'var(--bg-input)' }}>
        {REWRITE_MODE_OPTIONS.map((m) => (
          <button
            key={m.id}
            type="button"
            data-testid={`rewrite-mode-${m.id}`}
            onClick={() => setRewriteMode(m.id)}
            className={`flex-1 whitespace-nowrap rounded-[5px] px-2 py-1 text-[11px] transition-colors ${
              rewriteMode === m.id ? 'nf-btn-primary' : 'nf-btn-ghost'
            }`}
          >
            {m.shortLabel}
          </button>
        ))}
      </div>

      <input
        ref={instructionInputRef}
        className="nf-input w-full px-2.5 py-1.5 text-xs"
        data-testid="partial-rewrite-instruction-input"
        placeholder="可选补充指令（如：削弱心理直叙，增加环境动作细节）"
        value={rewriteInstruction}
        onChange={(e) => setRewriteInstruction(e.target.value)}
      />

      {rewriteResult !== null && (
        <div className="h-48 min-h-0" data-testid="partial-rewrite-diff">
          <DiffViewer
            beforeLabel="原片段"
            afterLabel="建议替换"
            beforeText={selection.text}
            afterText={rewriteResult}
          />
        </div>
      )}

      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          onClick={onClearSelection}
          className="nf-btn-ghost px-2.5 py-1 text-[11.5px]"
        >
          放弃
        </button>
        <button
          type="button"
          disabled={isRewriting}
          onClick={() => onPartialRewrite()}
          data-testid="partial-rewrite-generate-btn"
          className="nf-btn-secondary px-3 py-1 text-[11.5px]"
        >
          {isRewriting ? '生成中…' : rewriteResult !== null ? '重新生成' : '生成建议'}
        </button>
        {rewriteResult !== null && (
          <button
            type="button"
            disabled={isSaving || isPipelineRunning}
            onClick={onApplyRewrite}
            data-testid="partial-rewrite-apply-btn"
            className="nf-btn-primary px-3 py-1 text-[11.5px]"
          >
            应用并存为新版本
          </button>
        )}
      </div>
    </div>
  );
}
