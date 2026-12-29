import { Activity, Pause, Play, RotateCw, Sparkles } from 'lucide-react';
import type { ResumePipelineAction } from '@shared/contracts/pipeline';
import type {
  BookWorkspaceState,
  PipelineRunRecord,
  PipelineStage,
  VolumeRecord
} from '@shared/types/domain';
import { ApprovalBadge, Badge, RunStatusBadge } from '@renderer/components/Badge';
import { STAGES, SectionHeading } from './factoryShared';

interface LogEntry {
  id: string;
  timestamp: number;
  message: string;
}

interface ReasoningEntry {
  id: string;
  chapterIndex: number;
  text: string;
}

interface BatchPipelinePanelProps {
  bookState: BookWorkspaceState | null;
  activeVolume: VolumeRecord | null;
  offPeakInfo: { isOffPeak: boolean; label: string; windowDesc: string };
  liveRun: PipelineRunRecord | null;
  liveStage: PipelineStage | null;
  selectedVolId: string;
  onSelectVolume: (volumeId: string) => void;
  startCh: number;
  setStartCh: (v: number) => void;
  endCh: number;
  setEndCh: (v: number) => void;
  passThreshold: number;
  setPassThreshold: (v: number) => void;
  maxRetries: number;
  setMaxRetries: (v: number) => void;
  inputBudgetTokens: number;
  setInputBudgetTokens: (v: number) => void;
  newBudgetLimit: string;
  setNewBudgetLimit: (v: string) => void;
  criticFeedback: string;
  setCriticFeedback: (v: string) => void;
  isStarting: boolean;
  isResuming: boolean;
  reasoningLogs: ReasoningEntry[];
  eventLogs: LogEntry[];
  onStartBatch: () => void;
  onPauseBatch: () => void;
  onResumeBatch: (action: ResumePipelineAction) => void;
  onClearLogs: () => void;
}

export function BatchPipelinePanel(props: BatchPipelinePanelProps) {
  const {
    bookState, activeVolume, offPeakInfo, liveRun, liveStage,
    selectedVolId, onSelectVolume, startCh, setStartCh, endCh, setEndCh,
    passThreshold, setPassThreshold, maxRetries, setMaxRetries,
    inputBudgetTokens, setInputBudgetTokens, newBudgetLimit, setNewBudgetLimit,
    criticFeedback, setCriticFeedback, isStarting, isResuming,
    reasoningLogs, eventLogs, onStartBatch, onPauseBatch, onResumeBatch, onClearLogs
  } = props;

  const stageIdx = liveStage ? STAGES.findIndex((s) => s.id === liveStage) : -1;

  return (
    <section className="nf-panel space-y-4 p-5">
      <SectionHeading
        icon={Activity}
        title="卷内五步批跑控制台"
        right={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={offPeakInfo.isOffPeak ? 'ok' : 'neutral'} dot>
              <span data-testid="deepseek-offpeak-badge" title={offPeakInfo.windowDesc}>
                {offPeakInfo.label}
              </span>
            </Badge>
            {liveRun && (
              <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                #{liveRun.currentChapterIndex} · ${liveRun.spentUsd.toFixed(4)}
              </span>
            )}
            {liveRun && <RunStatusBadge status={liveRun.status} />}
          </div>
        }
      />

      {!bookState ? (
        <p className="py-2 text-xs" style={{ color: 'var(--text-muted)' }}>
          尚未打开书籍；下方存储路径、供应商与路由配置可随时提前设置。
        </p>
      ) : (
        <>
          <div className="grid gap-3 md:grid-cols-6">
            <div className="space-y-1 md:col-span-2">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>目标卷</label>
              <div className="flex items-center gap-2">
                <select
                  className="nf-input min-w-0 flex-1 px-2.5 py-1.5 text-xs"
                  value={selectedVolId}
                  onChange={(e) => onSelectVolume(e.target.value)}
                >
                  {bookState.volumes.map((v) => (
                    <option key={v.id} value={v.id}>
                      第{v.volumeIndex}卷 {v.title}
                    </option>
                  ))}
                </select>
                {activeVolume && <ApprovalBadge status={activeVolume.outlineStatus} />}
              </div>
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>起始章</label>
              <input
                type="number"
                min={1}
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                value={startCh}
                onChange={(e) => setStartCh(Number(e.target.value) || 1)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>结束章</label>
              <input
                type="number"
                min={1}
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                value={endCh}
                onChange={(e) => setEndCh(Number(e.target.value) || 1)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>质检阈值</label>
              <input
                type="number"
                min={0}
                max={100}
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                value={passThreshold}
                onChange={(e) => {
                  const num = Number(e.target.value);
                  if (e.target.value === '') setPassThreshold(0);
                  else if (Number.isFinite(num)) setPassThreshold(Math.max(0, Math.min(100, num)));
                }}
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>输入预算</label>
              <input
                type="number"
                min={1000}
                step={1000}
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                value={inputBudgetTokens}
                onChange={(e) => setInputBudgetTokens(Number(e.target.value) || 16000)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <div
              className="grid grid-cols-5 overflow-hidden rounded-md border"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
            >
              {STAGES.map((st, idx) => {
                const isActive = liveRun?.status === 'running' && idx === stageIdx;
                const isPausedHere =
                  liveRun &&
                  (liveRun.status === 'paused_critic' ||
                    liveRun.status === 'paused_budget' ||
                    liveRun.status === 'paused_user' ||
                    liveRun.status === 'failed') &&
                  idx === stageIdx;
                const isPassed = idx < stageIdx || liveRun?.status === 'completed';
                const dotColor = isActive
                  ? 'var(--status-info)'
                  : isPausedHere
                    ? liveRun?.status === 'paused_critic' || liveRun?.status === 'failed'
                      ? 'var(--status-danger)'
                      : 'var(--status-warn)'
                    : isPassed
                      ? 'var(--status-ok)'
                      : 'var(--border-strong)';
                return (
                  <div
                    key={st.id}
                    className={`flex items-center justify-center gap-1.5 px-2 py-2 text-[11px] font-medium transition-colors duration-200 ${
                      idx > 0 ? 'border-l' : ''
                    }`}
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: isActive
                        ? 'var(--status-info-soft)'
                        : isPausedHere
                          ? liveRun?.status === 'paused_critic' || liveRun?.status === 'failed'
                            ? 'var(--status-danger-soft)'
                            : 'var(--status-warn-soft)'
                          : isPassed
                            ? 'var(--status-ok-soft)'
                            : 'transparent',
                      color:
                        isActive || isPausedHere || isPassed
                          ? 'var(--text-primary)'
                          : 'var(--text-muted)'
                    }}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${isActive ? 'animate-nf-pulse' : ''}`}
                      style={{ background: dotColor }}
                    />
                    <span className="truncate">{st.label}</span>
                  </div>
                );
              })}
            </div>
            {liveRun?.status === 'running' && (
              <div
                className="nf-progress-indeterminate h-[2px] w-full rounded-full"
                style={{ background: 'var(--border-subtle)' }}
              />
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isStarting || isResuming || liveRun?.status === 'running'}
              onClick={onStartBatch}
              data-testid="start-batch-pipeline-btn"
              className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs"
            >
              <Play size={12.5} />
              {isStarting ? '批量运行中…' : '启动卷内批量生成'}
            </button>
            <button
              type="button"
              disabled={!liveRun || liveRun.status !== 'running'}
              onClick={onPauseBatch}
              className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
            >
              <Pause size={12.5} />
              暂停
            </button>
            {liveRun && liveRun.status === 'paused_critic' && (
              <>
                <input
                  type="text"
                  placeholder="重写修改意见（可选）"
                  value={criticFeedback}
                  onChange={(e) => setCriticFeedback(e.target.value)}
                  data-testid="critic-resume-feedback-input"
                  className="nf-input w-48 px-2.5 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={isResuming}
                  onClick={() => onResumeBatch('retry_critic')}
                  data-testid="resume-retry-critic-btn"
                  className="nf-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                >
                  <RotateCw size={12} /> 重新质检
                </button>
                <button
                  type="button"
                  disabled={isResuming}
                  onClick={() => onResumeBatch('retry_write')}
                  data-testid="resume-retry-write-btn"
                  className="nf-btn-primary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                >
                  <Sparkles size={12} /> 带意见重写
                </button>
                <button
                  type="button"
                  disabled={isResuming}
                  onClick={() => onResumeBatch('force_approve')}
                  data-testid="resume-force-approve-btn"
                  className="nf-btn-ok px-3 py-1.5 text-xs"
                >
                  强行放行本段
                </button>
              </>
            )}
            {liveRun &&
              (liveRun.status === 'paused_budget' ||
                liveRun.status === 'paused_user' ||
                liveRun.status === 'failed') && (
                <>
                  <button
                    type="button"
                    disabled={isResuming}
                    onClick={() => onResumeBatch('continue')}
                    data-testid="resume-continue-btn"
                    className="nf-btn-ok inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                  >
                    <RotateCw size={12} /> 断点续跑
                  </button>
                  {liveRun.status === 'paused_budget' && (
                    <input
                      type="number"
                      step="0.5"
                      placeholder="新预算 USD"
                      value={newBudgetLimit}
                      onChange={(e) => setNewBudgetLimit(e.target.value)}
                      className="nf-input font-mono-data w-28 px-2 py-1.5 text-xs"
                    />
                  )}
                </>
              )}
            <label className="ml-auto flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              返修重试上限
              <input
                type="number"
                min={0}
                max={5}
                value={maxRetries}
                onChange={(e) => setMaxRetries(Number(e.target.value) || 0)}
                className="nf-input font-mono-data w-14 px-2 py-1 text-xs"
              />
            </label>
          </div>

          {liveRun?.pauseReason && (
            <div
              className="rounded-md border px-3 py-2 text-xs"
              style={{
                borderColor: 'color-mix(in srgb, var(--status-warn) 35%, transparent)',
                background: 'var(--status-warn-soft)',
                color: 'var(--status-warn)'
              }}
            >
              暂停原因：{liveRun.pauseReason}
            </div>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            <div
              className="rounded-md border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
            >
              <div className="mb-2 flex items-center justify-between text-[11.5px] font-medium">
                <span style={{ color: 'var(--text-secondary)' }}>可折叠思考链日志 (reasoning_content)</span>
                <button type="button" className="nf-btn-ghost px-1.5 py-0.5 text-[11px]" onClick={onClearLogs}>
                  清空
                </button>
              </div>
              <div className="pane-scroll max-h-40 space-y-1.5 overflow-y-auto">
                {reasoningLogs.length === 0 ? (
                  <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    暂无推理思考流（开启思考模式后自动捕获）。
                  </p>
                ) : (
                  reasoningLogs.map((log) => (
                    <details
                      key={log.id}
                      className="rounded border px-2.5 py-1.5 text-xs"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                    >
                      <summary className="cursor-pointer font-medium">
                        第{log.chapterIndex}章 · 思考链 ({log.text.length} 字符)
                      </summary>
                      <pre
                        className="font-mono-data mt-2 whitespace-pre-wrap text-[11px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {log.text}
                      </pre>
                    </details>
                  ))
                )}
              </div>
            </div>

            <div
              className="rounded-md border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
            >
              <div className="mb-2 text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                流水线实时事件流
              </div>
              <div className="pane-scroll font-mono-data max-h-40 space-y-1 overflow-y-auto text-[11px]">
                {eventLogs.length === 0 ? (
                  <p style={{ color: 'var(--text-muted)' }}>等待事件…</p>
                ) : (
                  [...eventLogs].reverse().map((ev) => (
                    <div key={ev.id} style={{ color: 'var(--text-secondary)' }}>
                      <span style={{ color: 'var(--text-muted)' }}>
                        {new Date(ev.timestamp).toLocaleTimeString()}
                      </span>{' '}
                      {ev.message}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
