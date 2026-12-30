import { Check, Pencil, X } from 'lucide-react';
import type { ReplanProposalItem, ReplanProposalRecord } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { DiffViewer } from '@renderer/components/DiffViewer';

export function parseReplanItems(raw: string): ReplanProposalItem[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ReplanProposalItem[]) : [];
  } catch {
    return [];
  }
}

export function formatReplanRange(start: number, end: number): string {
  return start === end ? `第 ${start} 章` : `第 ${start}–${end} 章`;
}

export const PROPOSAL_STATUS_META: Record<
  ReplanProposalRecord['status'],
  { label: string; tone: 'warn' | 'ok' | 'info' | 'neutral' }
> = {
  pending: { label: '待审批', tone: 'warn' },
  partial: { label: '部分采纳', tone: 'info' },
  applied: { label: '已采纳', tone: 'ok' },
  rejected: { label: '已忽略', tone: 'neutral' }
};

export interface ReplanResolveDecision {
  chapterId: string;
  action: 'apply' | 'reject';
  title?: string;
  outlineBrief?: string;
  forceOverwrite?: boolean;
}

export function ReplanProposalItemRow({
  proposalId,
  item,
  busyKey,
  blocked,
  missingLive,
  overlapped,
  drifted,
  shiftCount,
  isEditing,
  confirmingOverwrite,
  draftTitle,
  draftBrief,
  setDraftTitle,
  setDraftBrief,
  onStartEdit,
  onCancelEdit,
  onRequestConfirmOverwrite,
  onClearConfirmOverwrite,
  onWarnEmpty,
  onResolve
}: {
  proposalId: string;
  item: ReplanProposalItem;
  busyKey: string | null;
  blocked: boolean;
  missingLive: boolean;
  overlapped: boolean;
  drifted: boolean;
  shiftCount: number;
  isEditing: boolean;
  confirmingOverwrite: boolean;
  draftTitle: string;
  draftBrief: string;
  setDraftTitle: (v: string) => void;
  setDraftBrief: (v: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onRequestConfirmOverwrite: () => void;
  onClearConfirmOverwrite: () => void;
  onWarnEmpty: () => void;
  onResolve: (
    proposalId: string,
    decisions: ReplanResolveDecision[],
    key: string
  ) => Promise<void>;
}) {
  const itemKey = `${proposalId}-${item.chapterId}`;
  const op = item.operation ?? 'update';
  const renamed = op === 'update' && item.originalTitle !== item.proposedTitle;

  return (
    <div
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
            {op === 'insert_after' && <Badge tone="info">插入过渡章</Badge>}
            {op === 'split' && <Badge tone="info">拆分为 2 章</Badge>}
            {op === 'merge' && <Badge tone="info">合并为 1 章</Badge>}
            {renamed ? (
              <span>
                <span className="line-through" style={{ color: 'var(--text-muted)' }}>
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
                <span className="line-through" style={{ color: 'var(--text-muted)' }}>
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
            {item.decision === 'applied' && <Badge tone="ok">已采纳</Badge>}
            {item.decision === 'rejected' && <Badge tone="neutral">已忽略</Badge>}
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
            {drifted && <Badge tone="warn">细纲已手改</Badge>}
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
              onClick={onStartEdit}
              className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
            >
              <Pencil size={11} />
              调整
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => {
                onClearConfirmOverwrite();
                void onResolve(
                  proposalId,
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
                    void onResolve(
                      proposalId,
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
                  onClick={onRequestConfirmOverwrite}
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
                  void onResolve(
                    proposalId,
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
              onClick={onCancelEdit}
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
                  onWarnEmpty();
                  return;
                }
                void onResolve(
                  proposalId,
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
}
