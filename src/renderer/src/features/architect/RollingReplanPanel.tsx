import { useEffect, useMemo, useState } from 'react';
import { Check, GitBranch, Pencil, RefreshCw, X } from 'lucide-react';
import type {
  ReplanProposalItem,
  ReplanProposalRecord
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { DiffViewer } from '@renderer/components/DiffViewer';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import {
  EMPTY_CHAPTERS,
  EMPTY_REPLAN_PROPOSALS
} from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';

function parseItems(raw: string): ReplanProposalItem[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ReplanProposalItem[]) : [];
  } catch {
    return [];
  }
}

function formatReplanRange(start: number, end: number): string {
  return start === end ? `第 ${start} 章` : `第 ${start}–${end} 章`;
}

const PROPOSAL_STATUS_META: Record<
  ReplanProposalRecord['status'],
  { label: string; tone: 'warn' | 'ok' | 'info' | 'neutral' }
> = {
  pending: { label: '待审批', tone: 'warn' },
  partial: { label: '部分采纳', tone: 'info' },
  applied: { label: '已采纳', tone: 'ok' },
  rejected: { label: '已忽略', tone: 'neutral' }
};

export function RollingReplanPanel({
  bookId,
  volumeId
}: {
  bookId: string;
  volumeId: string;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const chapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const replanProposals = useWorkspaceStore((s) => s.bookState?.replanProposals ?? EMPTY_REPLAN_PROPOSALS);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [instruction, setInstruction] = useState('');
  const [maxChapters, setMaxChapters] = useState(5);
  const [tab, setTab] = useState<'pending' | 'history'>('pending');
  const [isGenerating, setIsGenerating] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [noopRationale, setNoopRationale] = useState<string | null>(null);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftBrief, setDraftBrief] = useState('');
  const [confirmOverwriteKey, setConfirmOverwriteKey] = useState<string | null>(null);

  useEffect(() => {
    setTab('pending');
    setNoopRationale(null);
    setEditingKey(null);
    setDraftTitle('');
    setDraftBrief('');
    setConfirmOverwriteKey(null);
  }, [bookId, volumeId]);

  const chapterById = useMemo(
    () => new Map(chapters.map((c) => [c.id, c])),
    [chapters]
  );

  const isItemBlocked = (item: ReplanProposalItem): boolean => {
    const live = chapterById.get(item.chapterId);
    if (!live || live.status !== 'planned' || Boolean(live.activeVersionId)) {
      return true;
    }
    const op = item.operation ?? 'update';
    if (op === 'insert_after' || op === 'split') {
      return chapters.some(
        (c) =>
          c.chapterIndex > live.chapterIndex &&
          (c.status !== 'planned' || Boolean(c.activeVersionId))
      );
    }
    if (op === 'merge') {
      const next = chapters.find((c) => c.chapterIndex === live.chapterIndex + 1);
      if (
        !next ||
        next.volumeId !== volumeId ||
        next.status !== 'planned' ||
        Boolean(next.activeVersionId) ||
        (item.mergedChapterId && next.id !== item.mergedChapterId)
      ) {
        return true;
      }
      return chapters.some(
        (c) =>
          c.chapterIndex > next.chapterIndex &&
          (c.status !== 'planned' || Boolean(c.activeVersionId))
      );
    }
    return false;
  };

  const countShiftAffected = (item: ReplanProposalItem): number => {
    const live = chapterById.get(item.chapterId);
    if (!live) return 0;
    const op = item.operation ?? 'update';
    const pivotIndex = op === 'merge' ? live.chapterIndex + 1 : live.chapterIndex;
    return chapters.filter((c) => c.chapterIndex > pivotIndex).length;
  };

  const hasItemDrift = (item: ReplanProposalItem): boolean => {
    const op = item.operation ?? 'update';
    if (op === 'insert_after') {
      return false;
    }
    const live = chapterById.get(item.chapterId);
    if (!live || live.status !== 'planned' || Boolean(live.activeVersionId)) {
      return false;
    }
    const primaryDrift =
      live.title.trim() !== item.originalTitle.trim() ||
      live.outlineBrief.trim() !== item.originalOutlineBrief.trim();
    if (primaryDrift) {
      return true;
    }
    if (op === 'merge') {
      const next = chapters.find((c) => c.chapterIndex === live.chapterIndex + 1);
      if (!next) {
        return false;
      }
      return (
        (item.secondaryOriginalTitle !== undefined &&
          next.title.trim() !== item.secondaryOriginalTitle.trim()) ||
        (item.secondaryOriginalOutlineBrief !== undefined &&
          next.outlineBrief.trim() !== item.secondaryOriginalOutlineBrief.trim())
      );
    }
    return false;
  };

  const latestFinalizedIndex = useMemo(() => {
    const finalized = chapters.filter((c) => c.status === 'finalized');
    if (finalized.length === 0) return null;
    return Math.max(...finalized.map((c) => c.chapterIndex));
  }, [chapters]);

  const unwrittenCount = useMemo(() => {
    if (latestFinalizedIndex === null) return 0;
    return chapters.filter(
      (c) =>
        c.volumeId === volumeId &&
        c.chapterIndex > latestFinalizedIndex &&
        c.status === 'planned' &&
        !c.activeVersionId
    ).length;
  }, [chapters, volumeId, latestFinalizedIndex]);

  const volumeProposals = useMemo(
    () => replanProposals.filter((p) => p.volumeId === volumeId),
    [replanProposals, volumeId]
  );

  const pendingProposals = useMemo(
    () => volumeProposals.filter((p) => p.status === 'pending'),
    [volumeProposals]
  );
  const historyProposals = useMemo(
    () => volumeProposals.filter((p) => p.status !== 'pending'),
    [volumeProposals]
  );

  const newestProposalTrigger = useMemo(() => {
    if (volumeProposals.length === 0) return 0;
    return Math.max(...volumeProposals.map((p) => p.triggerChapterIndex));
  }, [volumeProposals]);

  const hasNewFinalizedSinceLastReplan =
    latestFinalizedIndex !== null &&
    unwrittenCount > 0 &&
    latestFinalizedIndex > newestProposalTrigger;

  const visibleProposals = tab === 'pending' ? pendingProposals : historyProposals;

  const handleGenerate = async () => {
    if (latestFinalizedIndex === null) {
      pushToast('warn', '请至少定稿一章后再执行滚动重规划');
      return;
    }
    setIsGenerating(true);
    setNoopRationale(null);
    try {
      const res = await getApi().generateReplanProposal({
        bookId,
        volumeId,
        triggerChapterIndex: latestFinalizedIndex,
        maxChapters: Math.max(1, Math.min(20, maxChapters)),
        userInstruction: instruction.trim() || undefined
      });
      await refreshActiveBook();
      if (!res.proposal) {
        setNoopRationale(res.rationale);
        pushToast('ok', '评估完成：当前后续章节细纲已与最新状态一致，无需修订');
      } else {
        setTab('pending');
        setInstruction('');
        pushToast(
          'ok',
          `已生成滚动重规划提案（${formatReplanRange(res.proposal.startChapterIndex, res.proposal.endChapterIndex)}），请对比审阅后采纳`
        );
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsGenerating(false);
    }
  };

  const handleResolve = async (
    proposalId: string,
    decisions: Array<{
      chapterId: string;
      action: 'apply' | 'reject';
      title?: string;
      outlineBrief?: string;
      forceOverwrite?: boolean;
    }>,
    key: string
  ) => {
    setBusyKey(key);
    try {
      const res = await getApi().resolveReplanProposal({
        bookId,
        proposalId,
        decisions
      });
      setEditingKey(null);
      setConfirmOverwriteKey(null);
      await refreshActiveBook();
      if (res.updatedChapters.length > 0) {
        pushToast(
          'ok',
          `已采纳并更新 ${res.updatedChapters.length} 章后续细纲（对应节拍已重置待重排）`
        );
      } else {
        pushToast('ok', '已忽略选中的细纲修订建议');
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div
      className="space-y-3 rounded-lg border p-3.5"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      data-testid="rolling-replan-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12.5px] font-semibold">
          <GitBranch size={13.5} style={{ color: 'var(--status-info)' }} />
          <span>滚动重规划（修订后续未写章节细纲）</span>
          {pendingProposals.length > 0 && (
            <Badge tone="warn" dot>
              {pendingProposals.length} 份待审批
            </Badge>
          )}
          {hasNewFinalizedSinceLastReplan && pendingProposals.length === 0 && (
            <Badge tone="info">第 {latestFinalizedIndex} 章已定稿 · 可重规划</Badge>
          )}
        </div>
        <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
          {latestFinalizedIndex !== null
            ? `锚点 #${latestFinalizedIndex} · 后续未写 ${unwrittenCount} 章`
            : '暂无已定稿章节'}
        </span>
      </div>

      <div className="flex flex-col gap-2 md:flex-row md:items-center">
        <input
          className="nf-input flex-1 px-2.5 py-1.5 text-xs"
          placeholder="可选指示：如“第3章配角受伤，顺延第4-6章追击并强化伏笔呼应”…"
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          data-testid="replan-instruction-input"
        />
        <div className="flex items-center gap-2">
          <label className="flex shrink-0 items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            窗口
            <input
              type="number"
              min={1}
              max={20}
              className="nf-input font-mono-data w-12 px-1.5 py-1 text-xs"
              value={maxChapters}
              onChange={(e) =>
                setMaxChapters(Math.max(1, Math.min(20, Number(e.target.value) || 5)))
              }
              data-testid="replan-max-chapters-input"
            />
            章
          </label>
          <button
            type="button"
            disabled={isGenerating || latestFinalizedIndex === null || unwrittenCount === 0}
            onClick={() => void handleGenerate()}
            data-testid="generate-replan-btn"
            className="nf-btn-secondary inline-flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-xs"
          >
            <RefreshCw size={12} className={isGenerating ? 'animate-spin' : ''} />
            {isGenerating ? '评估中…' : '按最新状态滚动重规划'}
          </button>
        </div>
      </div>

      {noopRationale && (
        <div
          className="flex items-start justify-between gap-2 rounded-md border px-3 py-2 text-xs"
          style={{
            borderColor: 'color-mix(in srgb, var(--status-ok) 30%, transparent)',
            background: 'var(--status-ok-soft)',
            color: 'var(--text-primary)'
          }}
        >
          <span>无需修订：{noopRationale}</span>
          <button
            type="button"
            onClick={() => setNoopRationale(null)}
            className="shrink-0 opacity-60 hover:opacity-100"
            aria-label="关闭提示"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {volumeProposals.length > 0 && (
        <div className="space-y-3 pt-1">
          <div className="flex items-center gap-1 rounded-md p-0.5 w-fit" style={{ background: 'var(--bg-canvas)' }}>
            <button
              type="button"
              onClick={() => setTab('pending')}
              className="rounded-[5px] px-2.5 py-1 text-[11px] font-medium transition-colors"
              style={{
                background: tab === 'pending' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: tab === 'pending' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              待审批 ({pendingProposals.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('history')}
              className="rounded-[5px] px-2.5 py-1 text-[11px] font-medium transition-colors"
              style={{
                background: tab === 'history' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: tab === 'history' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              历史记录 ({historyProposals.length})
            </button>
          </div>

          {visibleProposals.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {tab === 'pending' ? '暂无待审批的重规划提案。' : '暂无历史审批记录。'}
            </p>
          ) : (
            <div className="space-y-3">
              {visibleProposals.map((proposal) => {
                const items = parseItems(proposal.itemsJson);
                const pendingItems = items.filter((i) => i.decision === 'pending');
                const pendingMergeClaimCounts = new Map<string, number>();
                const mergeTargetByChapterId = new Map<string, string>();
                for (const pi of pendingItems) {
                  if ((pi.operation ?? 'update') !== 'merge') {
                    continue;
                  }
                  const livePrimary = chapterById.get(pi.chapterId);
                  const liveNext = livePrimary
                    ? chapters.find((c) => c.chapterIndex === livePrimary.chapterIndex + 1)
                    : undefined;
                  const targetId = pi.mergedChapterId ?? liveNext?.id;
                  if (targetId) {
                    mergeTargetByChapterId.set(pi.chapterId, targetId);
                    pendingMergeClaimCounts.set(
                      targetId,
                      (pendingMergeClaimCounts.get(targetId) ?? 0) + 1
                    );
                  }
                }
                const overlappingItemIds = new Set<string>();
                for (const pi of pendingItems) {
                  const claimTarget = mergeTargetByChapterId.get(pi.chapterId);
                  if (claimTarget) {
                    const targetIsAlsoPending = pendingItems.some(
                      (other) => other.chapterId === claimTarget
                    );
                    if (
                      targetIsAlsoPending ||
                      (pendingMergeClaimCounts.get(claimTarget) ?? 0) > 1
                    ) {
                      overlappingItemIds.add(pi.chapterId);
                      overlappingItemIds.add(claimTarget);
                    }
                  }
                }
                const safeApplicableItems = pendingItems.filter(
                  (i) =>
                    !isItemBlocked(i) &&
                    !hasItemDrift(i) &&
                    !overlappingItemIds.has(i.chapterId)
                );
                const meta = PROPOSAL_STATUS_META[proposal.status];
                return (
                  <div
                    key={proposal.id}
                    className="space-y-3 rounded-lg border p-3.5"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: 'var(--bg-surface)'
                    }}
                    data-testid={`replan-proposal-${proposal.id}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono-data text-xs font-semibold">
                            第 #{proposal.triggerChapterIndex} 章后 → 修订{formatReplanRange(proposal.startChapterIndex, proposal.endChapterIndex)}
                          </span>
                          <Badge tone={meta.tone} dot>
                            {meta.label}
                          </Badge>
                        </div>
                        <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                          {proposal.rationale}
                        </p>
                      </div>

                      {pendingItems.length > 0 && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() =>
                              void handleResolve(
                                proposal.id,
                                pendingItems.map((i) => ({
                                  chapterId: i.chapterId,
                                  action: 'reject'
                                })),
                                `${proposal.id}-reject-all`
                              )
                            }
                            className="nf-btn-ghost px-2.5 py-1 text-[11px]"
                          >
                            全部忽略
                          </button>
                          <button
                            type="button"
                            disabled={busyKey !== null || safeApplicableItems.length === 0}
                            onClick={() =>
                              void handleResolve(
                                proposal.id,
                                safeApplicableItems.map((i) => ({
                                  chapterId: i.chapterId,
                                  action: 'apply'
                                })),
                                `${proposal.id}-apply-all`
                              )
                            }
                            data-testid="apply-all-replan-btn"
                            className="nf-btn-ok px-2.5 py-1 text-[11px]"
                          >
                            {safeApplicableItems.length === pendingItems.length
                              ? `全部采纳 (${safeApplicableItems.length})`
                              : `采纳无冲突 (${safeApplicableItems.length})`}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="space-y-2.5">
                      {items.map((item) => {
                        const itemKey = `${proposal.id}-${item.chapterId}`;
                        const op = item.operation ?? 'update';
                        const isEditing = editingKey === itemKey;
                        const renamed = op === 'update' && item.originalTitle !== item.proposedTitle;
                        const blocked = item.decision === 'pending' && isItemBlocked(item);
                        const missingLive = item.decision === 'pending' && !chapterById.has(item.chapterId);
                        const overlapped = item.decision === 'pending' && overlappingItemIds.has(item.chapterId);
                        const drifted = item.decision === 'pending' && hasItemDrift(item);
                        const shiftCount =
                          op === 'insert_after' || op === 'split' || op === 'merge'
                            ? countShiftAffected(item)
                            : 0;
                        const confirmingOverwrite = confirmOverwriteKey === itemKey;
                        return (
                          <div
                            key={`${item.chapterId}-${op}-${item.chapterIndex}`}
                            className="space-y-2 border-t pt-2.5"
                            style={{ borderColor: 'var(--border-subtle)' }}
                            data-testid={`replan-item-${op}-${item.chapterIndex}`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2 text-xs">
                                  <span
                                    className="font-mono-data font-semibold"
                                    style={{ color: 'var(--mark-warm)' }}
                                  >
                                    {op === 'insert_after'
                                      ? `第${item.chapterIndex}章后`
                                      : op === 'merge'
                                        ? `第${item.chapterIndex}–${item.chapterIndex + 1}章`
                                        : `第${item.chapterIndex}章`}
                                  </span>
                                  {op === 'insert_after' && (
                                    <Badge tone="info">插入过渡章</Badge>
                                  )}
                                  {op === 'split' && (
                                    <Badge tone="info">拆分为 2 章</Badge>
                                  )}
                                  {op === 'merge' && (
                                    <Badge tone="info">合并为 1 章</Badge>
                                  )}
                                  {renamed ? (
                                    <span>
                                      <span
                                        className="line-through"
                                        style={{ color: 'var(--text-muted)' }}
                                      >
                                        {item.originalTitle}
                                      </span>
                                      <span className="mx-1.5" style={{ color: 'var(--text-muted)' }}>
                                        →
                                      </span>
                                      <span className="font-medium">{item.proposedTitle}</span>
                                    </span>
                                  ) : op === 'split' ? (
                                    <span className="font-medium">
                                      {item.proposedTitle} + {item.secondaryTitle ?? '后半章'}
                                    </span>
                                  ) : op === 'merge' ? (
                                    <span className="font-medium">
                                      <span
                                        className="line-through"
                                        style={{ color: 'var(--text-muted)' }}
                                      >
                                        {item.originalTitle} + {item.secondaryOriginalTitle ?? `第${item.chapterIndex + 1}章`}
                                      </span>
                                      <span className="mx-1.5" style={{ color: 'var(--text-muted)' }}>
                                        →
                                      </span>
                                      {item.proposedTitle}
                                    </span>
                                  ) : (
                                    <span className="font-medium">{item.proposedTitle}</span>
                                  )}
                                  {item.decision === 'applied' && (
                                    <Badge tone="ok">已采纳</Badge>
                                  )}
                                  {item.decision === 'rejected' && (
                                    <Badge tone="neutral">已忽略</Badge>
                                  )}
                                  {blocked && (
                                    <Badge tone="danger">
                                      {missingLive
                                        ? '章节已移除或不存在，仅可忽略'
                                        : op === 'update'
                                          ? '章节已进入写作，仅可忽略'
                                          : op === 'merge'
                                            ? '相邻章不可合并或后续存在已写章节'
                                            : '后续存在已写章节，禁止顺延'}
                                    </Badge>
                                  )}
                                  {!blocked && overlapped && (
                                    <Badge tone="danger">与同提案合章重叠，请先忽略其一</Badge>
                                  )}
                                  {drifted && (
                                    <Badge tone="warn">细纲已手改</Badge>
                                  )}
                                  {!blocked &&
                                    item.decision === 'pending' &&
                                    (op === 'insert_after' || op === 'split' || op === 'merge') &&
                                    shiftCount > 0 && (
                                      <Badge tone="warn">
                                        {op === 'merge'
                                          ? `将前移后续 ${shiftCount} 章`
                                          : `将顺延后续 ${shiftCount} 章`}
                                      </Badge>
                                    )}
                                </div>
                                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  修订依据：{item.changeReason}
                                </div>
                              </div>

                              {item.decision === 'pending' && !isEditing && (
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={busyKey !== null || blocked}
                                    onClick={() => {
                                      setConfirmOverwriteKey(null);
                                      setEditingKey(itemKey);
                                      setDraftTitle(item.proposedTitle);
                                      setDraftBrief(item.proposedOutlineBrief);
                                    }}
                                    className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                                  >
                                    <Pencil size={11} />
                                    调整
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyKey !== null}
                                    onClick={() => {
                                      setConfirmOverwriteKey(null);
                                      void handleResolve(
                                        proposal.id,
                                        [{ chapterId: item.chapterId, action: 'reject' }],
                                        `${itemKey}-reject`
                                      );
                                    }}
                                    data-testid={`reject-replan-ch-${item.chapterIndex}`}
                                    className="nf-btn-danger inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                                  >
                                    <X size={11} />
                                    忽略
                                  </button>
                                  {!blocked && drifted ? (
                                    confirmingOverwrite ? (
                                      <button
                                        type="button"
                                        disabled={busyKey !== null}
                                        onClick={() =>
                                          void handleResolve(
                                            proposal.id,
                                            [
                                              {
                                                chapterId: item.chapterId,
                                                action: 'apply',
                                                forceOverwrite: true
                                              }
                                            ],
                                            `${itemKey}-apply-force`
                                          )
                                        }
                                        data-testid={`confirm-overwrite-replan-ch-${item.chapterIndex}`}
                                        className="nf-btn-danger inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                                      >
                                        <Check size={11} />
                                        确认覆盖
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        disabled={busyKey !== null}
                                        onClick={() => setConfirmOverwriteKey(itemKey)}
                                        data-testid={`overwrite-replan-ch-${item.chapterIndex}`}
                                        className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                                      >
                                        覆盖采纳
                                      </button>
                                    )
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={busyKey !== null || blocked}
                                      onClick={() =>
                                        void handleResolve(
                                          proposal.id,
                                          [{ chapterId: item.chapterId, action: 'apply' }],
                                          `${itemKey}-apply`
                                        )
                                      }
                                      data-testid={`apply-replan-ch-${item.chapterIndex}`}
                                      className="nf-btn-ok inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                                    >
                                      <Check size={11} />
                                      采纳
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>

                            {drifted && (
                              <div
                                className="rounded-md border px-2.5 py-1.5 text-[11px]"
                                style={{
                                  borderColor: 'color-mix(in srgb, var(--status-warn) 32%, transparent)',
                                  background: 'var(--status-warn-soft)',
                                  color: 'var(--text-primary)'
                                }}
                              >
                                {op === 'merge'
                                  ? `注意：待合并章节（第 ${item.chapterIndex} 或 ${item.chapterIndex + 1} 章）的标题或细纲在生成提案后已被手动修改，继续采纳将覆盖最新内容。`
                                  : '注意：该章标题或细纲在生成提案后已被手动修改，继续采纳将覆盖最新内容。'}
                              </div>
                            )}

                            {isEditing ? (
                              <div className="space-y-2">
                                <input
                                  className="nf-input w-full px-2.5 py-1 text-xs"
                                  value={draftTitle}
                                  onChange={(e) => setDraftTitle(e.target.value)}
                                />
                                <textarea
                                  rows={3}
                                  className="nf-input w-full p-2.5 text-xs leading-relaxed"
                                  value={draftBrief}
                                  onChange={(e) => setDraftBrief(e.target.value)}
                                />
                                <div className="flex justify-end gap-1.5">
                                  <button
                                    type="button"
                                    className="nf-btn-ghost px-2.5 py-1 text-[11px]"
                                    onClick={() => setEditingKey(null)}
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyKey !== null}
                                    onClick={() => {
                                      const nextTitle = draftTitle.trim();
                                      const nextBrief = draftBrief.trim();
                                      if (!nextTitle || !nextBrief) {
                                        pushToast('warn', '修订后的标题和细纲均不能为空');
                                        return;
                                      }
                                      void handleResolve(
                                        proposal.id,
                                        [
                                          {
                                            chapterId: item.chapterId,
                                            action: 'apply',
                                            title: nextTitle,
                                            outlineBrief: nextBrief,
                                            ...(drifted ? { forceOverwrite: true } : {})
                                          }
                                        ],
                                        `${itemKey}-apply-edit`
                                      );
                                    }}
                                    className="nf-btn-ok inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                                  >
                                    <Check size={11} />
                                    {drifted ? '保存并覆盖采纳' : '保存并采纳'}
                                  </button>
                                </div>
                              </div>
                            ) : op === 'insert_after' ? (
                              <div
                                className="space-y-1 rounded-md border px-3 py-2 text-xs"
                                style={{
                                  borderColor: 'color-mix(in srgb, var(--status-info) 35%, transparent)',
                                  background: 'var(--bg-rail)'
                                }}
                              >
                                <div className="font-medium">
                                  拟插入第 {item.chapterIndex + 1} 章《{item.proposedTitle}》
                                </div>
                                <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                  {item.proposedOutlineBrief}
                                </p>
                              </div>
                            ) : op === 'split' ? (
                              <div className="grid gap-2 md:grid-cols-2">
                                <div
                                  className="space-y-1 rounded-md border px-3 py-2 text-xs"
                                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
                                >
                                  <div className="font-medium">
                                    前半 · 第 {item.chapterIndex} 章《{item.proposedTitle}》
                                  </div>
                                  <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                    {item.proposedOutlineBrief}
                                  </p>
                                </div>
                                <div
                                  className="space-y-1 rounded-md border px-3 py-2 text-xs"
                                  style={{ borderColor: 'color-mix(in srgb, var(--status-info) 35%, transparent)', background: 'var(--bg-rail)' }}
                                >
                                  <div className="font-medium">
                                    后半 · 第 {item.chapterIndex + 1} 章《{item.secondaryTitle ?? '新拆分章'}》
                                  </div>
                                  <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                    {item.secondaryOutlineBrief}
                                  </p>
                                </div>
                              </div>
                            ) : op === 'merge' ? (
                              <div className="grid gap-2 md:grid-cols-2">
                                <div
                                  className="space-y-1.5 rounded-md border px-3 py-2 text-xs"
                                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
                                >
                                  <div className="font-medium" style={{ color: 'var(--text-muted)' }}>
                                    原第 {item.chapterIndex} 章《{item.originalTitle}》
                                  </div>
                                  <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                    {item.originalOutlineBrief || '（原细纲为空）'}
                                  </p>
                                  <div className="border-t pt-1.5 font-medium" style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}>
                                    原第 {item.chapterIndex + 1} 章《{item.secondaryOriginalTitle ?? '下一章'}》（合并后移除）
                                  </div>
                                  <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                    {item.secondaryOriginalOutlineBrief || '（原细纲为空）'}
                                  </p>
                                </div>
                                <div
                                  className="space-y-1 rounded-md border px-3 py-2 text-xs"
                                  style={{ borderColor: 'color-mix(in srgb, var(--status-info) 35%, transparent)', background: 'var(--bg-rail)' }}
                                >
                                  <div className="font-medium">
                                    合并后 · 第 {item.chapterIndex} 章《{item.proposedTitle}》
                                  </div>
                                  <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                    {item.proposedOutlineBrief}
                                  </p>
                                </div>
                              </div>
                            ) : (
                              <div className="flex max-h-60 flex-col overflow-hidden">
                                <DiffViewer
                                  beforeLabel="原细纲"
                                  afterLabel="修订后细纲"
                                  beforeText={item.originalOutlineBrief || '（原细纲为空）'}
                                  afterText={item.proposedOutlineBrief}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
