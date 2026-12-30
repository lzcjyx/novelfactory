import { useEffect, useMemo, useState } from 'react';
import { GitBranch, RefreshCw, X } from 'lucide-react';
import type { ReplanProposalItem } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import {
  EMPTY_CHAPTERS,
  EMPTY_REPLAN_PROPOSALS
} from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import {
  formatReplanRange,
  parseReplanItems,
  PROPOSAL_STATUS_META,
  ReplanProposalItemRow,
  type ReplanResolveDecision
} from './ReplanProposalItemRow';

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
    decisions: ReplanResolveDecision[],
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
                const items = parseReplanItems(proposal.itemsJson);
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
                        return (
                          <ReplanProposalItemRow
                            key={`${item.chapterId}-${op}-${item.chapterIndex}`}
                            proposalId={proposal.id}
                            item={item}
                            busyKey={busyKey}
                            blocked={item.decision === 'pending' && isItemBlocked(item)}
                            missingLive={item.decision === 'pending' && !chapterById.has(item.chapterId)}
                            overlapped={item.decision === 'pending' && overlappingItemIds.has(item.chapterId)}
                            drifted={item.decision === 'pending' && hasItemDrift(item)}
                            shiftCount={
                              op === 'insert_after' || op === 'split' || op === 'merge'
                                ? countShiftAffected(item)
                                : 0
                            }
                            isEditing={editingKey === itemKey}
                            confirmingOverwrite={confirmOverwriteKey === itemKey}
                            draftTitle={draftTitle}
                            draftBrief={draftBrief}
                            setDraftTitle={setDraftTitle}
                            setDraftBrief={setDraftBrief}
                            onStartEdit={() => {
                              setConfirmOverwriteKey(null);
                              setEditingKey(itemKey);
                              setDraftTitle(item.proposedTitle);
                              setDraftBrief(item.proposedOutlineBrief);
                            }}
                            onCancelEdit={() => setEditingKey(null)}
                            onRequestConfirmOverwrite={() => setConfirmOverwriteKey(itemKey)}
                            onClearConfirmOverwrite={() => setConfirmOverwriteKey(null)}
                            onWarnEmpty={() => pushToast('warn', '修订后的标题和细纲均不能为空')}
                            onResolve={handleResolve}
                          />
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
