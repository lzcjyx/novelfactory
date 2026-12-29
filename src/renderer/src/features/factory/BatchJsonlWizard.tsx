import { useMemo, useRef, useState } from 'react';
import { CheckCircle2, FileJson2, UploadCloud, X } from 'lucide-react';
import type { BatchJobRecord, ChapterRecord, VolumeRecord } from '@shared/types/domain';
import { buildBatchJsonlPreview } from '@shared/utils/batchJsonlPreview';
import { Badge } from '@renderer/components/Badge';

interface BatchJsonlWizardProps {
  bookId: string | null;
  volumes: readonly VolumeRecord[];
  chapters: readonly ChapterRecord[];
  batchJobs: readonly BatchJobRecord[];
  batchVolId: string;
  setBatchVolId: (id: string) => void;
  batchProvider: 'openai' | 'gemini';
  setBatchProvider: (provider: 'openai' | 'gemini') => void;
  isBusy: boolean;
  onExportBatch: () => void;
  onConfirmImport: (rawJsonl: string, jobId?: string) => Promise<void>;
}

const JOB_STATUS_LABEL: Record<BatchJobRecord['status'], string> = {
  exported: '已导出待提交',
  submitted: '远端执行中',
  completed: '已回填完成',
  failed: '回填失败'
};

export function BatchJsonlWizard(props: BatchJsonlWizardProps) {
  const {
    bookId,
    volumes,
    chapters,
    batchJobs,
    batchVolId,
    setBatchVolId,
    batchProvider,
    setBatchProvider,
    isBusy,
    onExportBatch,
    onConfirmImport
  } = props;

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [pendingRawJsonl, setPendingRawJsonl] = useState<string | null>(null);
  const [pendingFileName, setPendingFileName] = useState<string>('');
  const [selectedJobId, setSelectedJobId] = useState<string>('');

  const effectiveJobId = selectedJobId || batchJobs[0]?.id || '';
  const preview = useMemo(
    () => (pendingRawJsonl ? buildBatchJsonlPreview(pendingRawJsonl, chapters) : null),
    [pendingRawJsonl, chapters]
  );

  const stageStep = pendingRawJsonl
    ? 3
    : batchJobs.some((j) => j.status === 'completed')
      ? 3
      : batchJobs.length > 0
        ? 2
        : 1;

  const loadFile = async (file: File) => {
    const raw = await file.text();
    setPendingFileName(file.name);
    setPendingRawJsonl(raw);
    if (inputRef.current) inputRef.current.value = '';
  };

  const handleConfirm = async () => {
    if (!pendingRawJsonl) return;
    await onConfirmImport(pendingRawJsonl, effectiveJobId || undefined);
    setPendingRawJsonl(null);
    setPendingFileName('');
  };

  return (
    <div
      className="space-y-3 rounded-md border p-3 text-xs"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      data-testid="batch-jsonl-wizard"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <FileJson2 size={13} />
          异步 Batch API 队列向导（.jsonl · 隔夜半价批跑）
        </span>
        <div className="flex items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
          {([
            [1, '导出'],
            [2, '追踪'],
            [3, '回填预览']
          ] as const).map(([step, label]) => (
            <span
              key={step}
              className="rounded px-1.5 py-0.5 font-medium"
              style={{
                background: stageStep >= step ? 'var(--bg-surface-active)' : 'var(--bg-rail)',
                color: stageStep >= step ? 'var(--accent)' : 'var(--text-muted)'
              }}
            >
              {step}.{label}
            </span>
          ))}
        </div>
      </div>

      {/* Step 1: Export */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          步骤 1：选择分卷与平台格式，导出未生成章节为 JSONL 队列
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <select
            value={batchVolId}
            onChange={(e) => setBatchVolId(e.target.value)}
            className="nf-input px-2 py-1 text-[11px]"
            disabled={!bookId || volumes.length === 0}
          >
            {volumes.length === 0 ? (
              <option value="">（当前无分卷）</option>
            ) : (
              volumes.map((v) => (
                <option key={v.id} value={v.id}>
                  第{v.volumeIndex}卷 {v.title}
                </option>
              ))
            )}
          </select>
          <select
            value={batchProvider}
            onChange={(e) => setBatchProvider(e.target.value as 'openai' | 'gemini')}
            className="nf-input px-2 py-1 text-[11px]"
          >
            <option value="openai">OpenAI Batch</option>
            <option value="gemini">Gemini Batch</option>
          </select>
          <button
            type="button"
            disabled={isBusy || !bookId || !batchVolId}
            onClick={onExportBatch}
            data-testid="export-batch-jsonl-btn"
            className="nf-btn-secondary px-2.5 py-1 text-[11px]"
          >
            生成 JSONL
          </button>
        </div>
      </div>

      {/* Step 2: Job status tracker */}
      {batchJobs.length > 0 && (
        <div
          className="space-y-1 rounded border px-2.5 py-2 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
          data-testid="batch-job-tracker"
        >
          <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            步骤 2：任务状态追踪（点击可绑定待回填任务）
          </div>
          {batchJobs.slice(0, 4).map((j) => {
            const active = effectiveJobId === j.id;
            return (
              <button
                key={j.id}
                type="button"
                onClick={() => setSelectedJobId(j.id)}
                className="flex w-full flex-wrap items-center justify-between gap-2 rounded px-1.5 py-1 text-left transition-colors"
                style={{
                  background: active ? 'var(--bg-surface-active)' : 'transparent',
                  color: 'var(--text-secondary)'
                }}
              >
                <span className="font-mono-data truncate">
                  {j.id} · {j.providerType} · {j.chapterCount}章
                </span>
                <span className="inline-flex items-center gap-2">
                  <Badge tone={j.status === 'completed' ? 'ok' : j.status === 'failed' ? 'danger' : 'neutral'}>
                    {JOB_STATUS_LABEL[j.status] ?? j.status}
                  </Badge>
                  <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                    预估 ${j.estimatedCostUsd.toFixed(4)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Step 3: Drop zone & Diff preview */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          const f = e.dataTransfer.files?.[0];
          if (f && bookId) void loadFile(f);
        }}
        className="flex flex-wrap items-center justify-between gap-2 rounded border border-dashed px-3 py-2.5 transition-colors"
        style={{
          borderColor: isDragging ? 'var(--accent)' : 'var(--border-strong)',
          background: isDragging ? 'var(--bg-surface-active)' : 'var(--bg-canvas)'
        }}
        data-testid="batch-jsonl-dropzone"
      >
        <div className="inline-flex min-w-0 items-center gap-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
          <UploadCloud size={14} className="shrink-0" style={{ color: 'var(--accent)' }} />
          <span className="truncate">
            {pendingFileName
              ? `已载入：${pendingFileName}（待确认回填）`
              : '步骤 3：拖入远端返回的 .jsonl 结果文件，预览字数与正文差异后一键回填'}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <input
            ref={inputRef}
            type="file"
            accept=".jsonl,.txt"
            className="sr-only"
            data-testid="import-batch-jsonl-input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void loadFile(f);
            }}
          />
          <button
            type="button"
            disabled={isBusy || !bookId}
            onClick={() => inputRef.current?.click()}
            data-testid="import-batch-jsonl-btn"
            className="nf-btn-ghost px-2 py-1 text-[11px]"
          >
            选择结果 JSONL
          </button>
        </div>
      </div>

      {preview && (
        <div
          className="space-y-2 rounded border p-2.5 text-[11px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
          data-testid="batch-import-preview"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="ok">可导入 {preview.readyCount}</Badge>
              {preview.unmatchedCount > 0 && <Badge tone="warn">跳过 {preview.unmatchedCount}</Badge>}
              {preview.errorCount > 0 && <Badge tone="danger">异常 {preview.errorCount}</Badge>}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPendingRawJsonl(null);
                  setPendingFileName('');
                }}
                className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px]"
              >
                <X size={10.5} />
                取消
              </button>
              <button
                type="button"
                disabled={isBusy || preview.readyCount === 0}
                onClick={() => void handleConfirm()}
                data-testid="batch-import-confirm-btn"
                className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <CheckCircle2 size={11.5} />
                确认回填生成 ai_initial 版本
              </button>
            </div>
          </div>

          <div className="max-h-48 space-y-1 overflow-y-auto">
            {preview.items.map((item) => (
              <div
                key={`${item.lineIndex}-${item.key}`}
                className="rounded border px-2 py-1.5"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {item.chapterIndex !== null ? `第${item.chapterIndex}章 ` : ''}
                    {item.chapterTitle}
                  </span>
                  <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    {item.status === 'ready'
                      ? `${item.existingWordCount}字 → ${item.incomingWordCount}字 · ${item.model}`
                      : item.error ?? '已跳过'}
                  </span>
                </div>
                {item.incomingExcerpt && (
                  <p className="mt-0.5 truncate text-[10.5px]" style={{ color: 'var(--text-secondary)' }}>
                    {item.incomingExcerpt}
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
