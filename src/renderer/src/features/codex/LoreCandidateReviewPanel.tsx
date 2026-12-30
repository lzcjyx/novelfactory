import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  GitMerge,
  Inbox,
  Pencil,
  Sparkles,
  X
} from 'lucide-react';
import type {
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreCategory,
  LoreEntryRecord
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { getApi } from '@renderer/lib/ipc';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';

export const LORE_CATEGORY_LABELS: Record<LoreCategory, string> = {
  faction: '势力',
  location: '地点',
  magic_tech: '修炼/科技',
  item: '道具/法宝',
  history: '历史',
  rule: '铁律规则'
};

export function parseLoreKeys(raw: string): string[] {
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

export function LoreCandidateReviewPanel({
  bookId,
  loreEntries,
  loreCandidates,
  refreshActiveBook
}: {
  bookId: string;
  loreEntries: readonly LoreEntryRecord[];
  loreCandidates: readonly LoreCandidateRecord[];
  refreshActiveBook: () => Promise<void>;
}) {
  const pushToast = useAppStore((s) => s.pushToast);

  const [candidateFilter, setCandidateFilter] = useState<LoreCandidateStatus>('pending');
  const [candidateBusyId, setCandidateBusyId] = useState<string | null>(null);
  const [editingCandidateId, setEditingCandidateId] = useState<string | null>(null);
  const [candTitle, setCandTitle] = useState('');
  const [candCategory, setCandCategory] = useState<LoreCategory>('rule');
  const [candKeysText, setCandKeysText] = useState('');
  const [candSecondaryKeysText, setCandSecondaryKeysText] = useState('');
  const [candContent, setCandContent] = useState('');
  const [candUnlockedChapter, setCandUnlockedChapter] = useState(0);
  const [candConstant, setCandConstant] = useState(false);
  const [candReviewNote, setCandReviewNote] = useState('');
  const [candAppendKeysText, setCandAppendKeysText] = useState('');
  const [isCheckingSimilarity, setIsCheckingSimilarity] = useState(false);
  const [similarityNotice, setSimilarityNotice] = useState<string | null>(null);

  const loreById = useMemo(
    () => new Map(loreEntries.map((entry) => [entry.id, entry])),
    [loreEntries]
  );

  const pendingCandidates = useMemo(
    () => loreCandidates.filter((c) => c.status === 'pending'),
    [loreCandidates]
  );
  const approvedCandidates = useMemo(
    () => loreCandidates.filter((c) => c.status === 'approved'),
    [loreCandidates]
  );
  const rejectedCandidates = useMemo(
    () => loreCandidates.filter((c) => c.status === 'rejected'),
    [loreCandidates]
  );
  const filteredCandidates = useMemo(
    () => loreCandidates.filter((c) => c.status === candidateFilter),
    [loreCandidates, candidateFilter]
  );

  const startEditCandidate = (cand: LoreCandidateRecord) => {
    setEditingCandidateId(cand.id);
    setCandTitle(cand.title);
    setCandCategory(cand.category);
    setCandKeysText(parseLoreKeys(cand.keysJson).join(', '));
    setCandSecondaryKeysText(parseLoreKeys(cand.secondaryKeysJson).join(', '));
    setCandAppendKeysText(parseLoreKeys(cand.appendKeysJson ?? '[]').join(', '));
    setCandContent(cand.content);
    setCandUnlockedChapter(cand.sourceChapterIndex);
    setCandConstant(false);
    setCandReviewNote(cand.reviewNote);
  };

  const handleCheckSimilarity = async () => {
    setIsCheckingSimilarity(true);
    setSimilarityNotice(null);
    try {
      const res = await getApi().checkLoreCandidateSimilarities({ bookId });
      setSimilarityNotice(res.notice ?? null);
      await refreshActiveBook();
      if (res.mode === 'fts_fallback') {
        pushToast('info', res.notice ?? '当前为 Mode B，已跳过语义查重');
      } else if (res.degraded) {
        pushToast('warn', res.notice ?? 'Embedding 查重异常，已安全降级');
      } else if (res.flaggedCount > 0) {
        pushToast('warn', `语义查重完成：发现 ${res.flaggedCount} 条疑似重复词条`);
      } else {
        pushToast('ok', `语义查重完成（共检测 ${res.checkedCount} 条，未发现重复）`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsCheckingSimilarity(false);
    }
  };

  const handleReviewCandidate = async (
    cand: LoreCandidateRecord,
    action: 'approve' | 'reject',
    useEdits = false,
    mergeIntoLoreId?: string
  ) => {
    const isUpdateKind = cand.kind === 'update' || Boolean(mergeIntoLoreId);
    if (action === 'approve' && useEdits) {
      if ((!isUpdateKind && !candTitle.trim()) || !candContent.trim()) {
        pushToast('warn', isUpdateKind ? '增补内容不能为空' : '词条标题和正文均不能为空');
        return;
      }
    }
    setCandidateBusyId(cand.id);
    try {
      const payload =
        action === 'approve' && useEdits
          ? isUpdateKind
            ? {
                bookId,
                candidateId: cand.id,
                action,
                ...(mergeIntoLoreId ? { mergeIntoLoreId } : {}),
                appendKeysJson: JSON.stringify(
                  candAppendKeysText
                    .split(/[,，]/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                ),
                content: candContent.trim(),
                reviewNote: candReviewNote.trim()
              }
            : {
                bookId,
                candidateId: cand.id,
                action,
                title: candTitle.trim(),
                category: candCategory,
                keysJson: JSON.stringify(
                  candKeysText
                    .split(/[,，]/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                ),
                secondaryKeysJson: JSON.stringify(
                  candSecondaryKeysText
                    .split(/[,，]/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                ),
                content: candContent.trim(),
                constant: candConstant,
                selective: true,
                unlockedChapterIndex: Math.max(0, candUnlockedChapter),
                reviewNote: candReviewNote.trim()
              }
          : {
              bookId,
              candidateId: cand.id,
              action,
              ...(mergeIntoLoreId ? { mergeIntoLoreId } : {}),
              reviewNote: useEdits ? candReviewNote.trim() : undefined
            };
      const res = await getApi().reviewLoreCandidate(payload);
      setEditingCandidateId(null);
      await refreshActiveBook();
      if (action === 'approve' && res.loreEntry) {
        pushToast(
          'ok',
          isUpdateKind
            ? `已向正式词条${formatCornerQuotedTitle(res.loreEntry.title)}追加新细节`
            : `已批准词条${formatCornerQuotedTitle(res.loreEntry.title)}并入库正式世界书`
        );
      } else {
        pushToast('ok', `已驳回候选词条${formatCornerQuotedTitle(res.candidate.title)}`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setCandidateBusyId(null);
    }
  };

  const handleBatchReviewCandidates = async (action: 'approve' | 'reject') => {
    if (pendingCandidates.length === 0) return;
    setCandidateBusyId('__batch__');
    try {
      const allIds = pendingCandidates.map((c) => c.id);
      let reviewedCount = 0;
      const skipped: Array<{ candidateId: string; reason: string }> = [];
      for (let i = 0; i < allIds.length; i += 200) {
        const chunk = allIds.slice(i, i + 200);
        const res = await getApi().batchReviewLoreCandidates({
          bookId,
          candidateIds: chunk,
          action
        });
        reviewedCount += res.reviewedCount;
        skipped.push(...res.skipped);
      }
      setEditingCandidateId(null);
      await refreshActiveBook();
      if (skipped.length > 0) {
        pushToast(
          'warn',
          `${action === 'approve' ? '批准' : '驳回'}完成 ${reviewedCount} 条，跳过 ${skipped.length} 条（首条原因：${skipped[0]?.reason ?? ''}）`
        );
      } else {
        pushToast(
          'ok',
          `已批量${action === 'approve' ? '批准入库' : '驳回'} ${reviewedCount} 条候选词条`
        );
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setCandidateBusyId(null);
    }
  };

  return (
    <section className="nf-section space-y-3" data-testid="lore-review-queue">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          <Inbox
            size={14}
            style={{
              color: pendingCandidates.length > 0 ? 'var(--status-warn)' : 'var(--text-muted)'
            }}
          />
          <span>待审词条确认区</span>
          {pendingCandidates.length > 0 && (
            <Badge tone="warn" dot>
              {pendingCandidates.length} 条待审
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {pendingCandidates.some((c) => (c.kind ?? 'new') === 'new') && (
            <button
              type="button"
              disabled={isCheckingSimilarity || candidateBusyId !== null}
              onClick={() => void handleCheckSimilarity()}
              data-testid="check-lore-similarity-btn"
              className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              title="在 Mode A（Embedding）下执行余弦相似度去重检测；Mode B 自动安全降级"
            >
              <Sparkles size={11} />
              {isCheckingSimilarity ? '查重中…' : '语义查重'}
            </button>
          )}

          {loreCandidates.length > 0 && (
            <div
              className="flex items-center gap-0.5 rounded-md p-0.5"
              style={{ background: 'var(--bg-rail)' }}
            >
              {(
                [
                  { id: 'pending' as const, label: `待审 (${pendingCandidates.length})` },
                  { id: 'approved' as const, label: `已批准 (${approvedCandidates.length})` },
                  { id: 'rejected' as const, label: `已驳回 (${rejectedCandidates.length})` }
                ]
              ).map((item) => {
                const active = candidateFilter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setCandidateFilter(item.id)}
                    className="rounded-[5px] px-2.5 py-1 text-[11px] font-medium transition-colors"
                    style={{
                      background: active ? 'var(--bg-surface-elevated)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-muted)'
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          )}

          {candidateFilter === 'pending' && pendingCandidates.length > 1 && (
            <>
              <button
                type="button"
                disabled={candidateBusyId !== null}
                onClick={() => void handleBatchReviewCandidates('reject')}
                className="nf-btn-ghost px-2.5 py-1 text-[11px]"
              >
                全部驳回
              </button>
              <button
                type="button"
                disabled={candidateBusyId !== null}
                onClick={() => void handleBatchReviewCandidates('approve')}
                className="nf-btn-ok px-2.5 py-1 text-[11px]"
              >
                全部批准入库
              </button>
            </>
          )}
        </div>
      </div>

      {similarityNotice && (
        <div
          className="rounded-md px-3 py-1.5 text-[11.5px]"
          style={{ background: 'var(--bg-rail)', color: 'var(--text-secondary)' }}
          data-testid="lore-similarity-notice"
        >
          {similarityNotice}
        </div>
      )}

      {loreCandidates.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          暂无待审候选词条。章节定稿抽取出的新设定将先进入此确认区，经人工审核后再写入正式世界书。
        </p>
      ) : filteredCandidates.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          当前筛选下暂无记录。
        </p>
      ) : (
        <div className="space-y-2">
          {filteredCandidates.map((cand) => {
            const isEditingThis = editingCandidateId === cand.id;
            const isBusy = candidateBusyId === cand.id || candidateBusyId === '__batch__';
            const isUpdate = cand.kind === 'update';
            const targetEntry =
              isUpdate && cand.targetLoreId ? loreById.get(cand.targetLoreId) ?? null : null;
            const appendKeys = isUpdate ? parseLoreKeys(cand.appendKeysJson ?? '[]') : [];
            const similarTargetEntry =
              !isUpdate && cand.similarLoreId
                ? loreById.get(cand.similarLoreId) ?? null
                : null;
            const hasSimilarityAlert =
              !isUpdate &&
              cand.similarityScore !== null &&
              cand.similarityScore !== undefined &&
              Boolean(cand.similarLoreTitle) &&
              Boolean(similarTargetEntry?.enabled);
            const wasMergedIntoFormal =
              cand.status === 'approved' && !isUpdate && Boolean(cand.targetLoreId);
            return (
              <div
                key={cand.id}
                data-testid={`lore-candidate-item-${cand.title}`}
                className="rounded-lg border px-3.5 py-2.5"
                style={{
                  borderColor:
                    cand.status !== 'pending'
                      ? 'var(--border-subtle)'
                      : isUpdate
                        ? 'color-mix(in srgb, var(--status-info) 32%, var(--border-subtle))'
                        : 'color-mix(in srgb, var(--status-warn) 26%, var(--border-subtle))',
                  background: 'var(--bg-surface)'
                }}
              >
                {isEditingThis ? (
                  <div className="space-y-2.5">
                    {isUpdate ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <Badge tone="info">增补提案</Badge>
                          <span className="font-medium">目标词条：{cand.title}</span>
                          {!targetEntry && <Badge tone="danger">目标词条已删除</Badge>}
                        </div>
                        <input
                          className="nf-input w-full px-2.5 py-1 text-xs"
                          value={candAppendKeysText}
                          onChange={(e) => setCandAppendKeysText(e.target.value)}
                          placeholder="拟追加的新触发词（逗号分隔，可选）"
                        />
                      </>
                    ) : (
                      <>
                        <div className="grid gap-2 md:grid-cols-3">
                          <input
                            className="nf-input px-2.5 py-1 text-xs md:col-span-2"
                            value={candTitle}
                            onChange={(e) => setCandTitle(e.target.value)}
                            placeholder="词条标题"
                          />
                          <select
                            className="nf-input px-2 py-1 text-xs"
                            value={candCategory}
                            onChange={(e) => setCandCategory(e.target.value as LoreCategory)}
                          >
                            {Object.entries(LORE_CATEGORY_LABELS).map(([k, v]) => (
                              <option key={k} value={k}>{v}</option>
                            ))}
                          </select>
                        </div>
                        <div className="grid gap-2 md:grid-cols-2">
                          <input
                            className="nf-input px-2.5 py-1 text-xs"
                            value={candKeysText}
                            onChange={(e) => setCandKeysText(e.target.value)}
                            placeholder="主触发词（逗号分隔）"
                          />
                          <input
                            className="nf-input px-2.5 py-1 text-xs"
                            value={candSecondaryKeysText}
                            onChange={(e) => setCandSecondaryKeysText(e.target.value)}
                            placeholder="辅助触发词（可选）"
                          />
                        </div>
                      </>
                    )}
                    <textarea
                      rows={3}
                      className="nf-input w-full p-2.5 text-xs leading-relaxed"
                      value={candContent}
                      onChange={(e) => setCandContent(e.target.value)}
                    />
                    <input
                      className="nf-input w-full px-2.5 py-1 text-xs"
                      value={candReviewNote}
                      onChange={(e) => setCandReviewNote(e.target.value)}
                      placeholder="审核备注（可选）"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      {isUpdate ? (
                        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          批准后将追加至现有词条末尾，不会覆盖原文。
                        </span>
                      ) : (
                        <div className="flex flex-wrap items-center gap-3" style={{ color: 'var(--text-secondary)' }}>
                          <label className="flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              className="nf-checkbox"
                              checked={candConstant}
                              onChange={(e) => setCandConstant(e.target.checked)}
                            />
                            常驻规则
                          </label>
                          <label className="flex items-center gap-1.5">
                            解锁章号
                            <input
                              type="number"
                              min={0}
                              className="nf-input font-mono-data w-14 px-2 py-0.5 text-xs"
                              value={candUnlockedChapter}
                              onChange={(e) =>
                                setCandUnlockedChapter(Math.max(0, Number(e.target.value) || 0))
                              }
                            />
                          </label>
                        </div>
                      )}
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          className="nf-btn-ghost px-2.5 py-1 text-[11px]"
                          onClick={() => setEditingCandidateId(null)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleReviewCandidate(cand, 'approve', true)}
                          className="nf-btn-ok inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                        >
                          <Check size={11} />
                          {isUpdate ? '保存并批准增补' : '保存并批准入库'}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isUpdate && <Badge tone="info">增补提案</Badge>}
                        <span className="text-[13px] font-medium">{cand.title}</span>
                        <Badge tone="neutral">{LORE_CATEGORY_LABELS[cand.category]}</Badge>
                        <span
                          className="font-mono-data text-[10.5px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          来源：第 {cand.sourceChapterIndex} 章
                        </span>
                        {hasSimilarityAlert && (
                          <Badge
                            tone="warn"
                            data-testid={`lore-similarity-badge-${cand.title}`}
                          >
                            <AlertTriangle size={10} />
                            疑似与{formatCornerQuotedTitle(cand.similarLoreTitle!)}重复（
                            {Math.round((cand.similarityScore ?? 0) * 100)}%）
                          </Badge>
                        )}
                        {isUpdate && cand.status === 'pending' && !targetEntry && (
                          <Badge tone="danger">目标词条已删除</Badge>
                        )}
                        {cand.status === 'approved' && (
                          <Badge tone="ok">
                            {isUpdate ? '已增补' : wasMergedIntoFormal ? '已并入' : '已入库'}
                          </Badge>
                        )}
                        {cand.status === 'rejected' && <Badge tone="neutral">已驳回</Badge>}
                      </div>

                      {isUpdate && targetEntry && (
                        <div
                          className="rounded px-2.5 py-1.5 text-[11px] leading-relaxed"
                          style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}
                        >
                          现有词条预览：{targetEntry.content.slice(0, 140)}
                          {targetEntry.content.length > 140 ? '…' : ''}
                        </div>
                      )}

                      <p
                        className="rounded px-2.5 py-1.5 text-xs leading-relaxed"
                        style={
                          isUpdate
                            ? { background: 'var(--diff-add-bg)', color: 'var(--diff-add-text)' }
                            : { color: 'var(--text-secondary)', padding: 0 }
                        }
                      >
                        {isUpdate ? `+ 拟增补：${cand.content}` : cand.content}
                      </p>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {isUpdate
                          ? `追加触发词：${appendKeys.length > 0 ? appendKeys.join('、') : '无新增'}`
                          : `触发词：${parseLoreKeys(cand.keysJson).join('、') || cand.title}`}
                        {cand.reviewNote ? ` · ${isUpdate ? '原因/备注' : '备注'}：${cand.reviewNote}` : ''}
                      </div>
                    </div>

                    {cand.status === 'pending' && (
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => startEditCandidate(cand)}
                          className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                        >
                          <Pencil size={11} />
                          编辑
                        </button>
                        {hasSimilarityAlert && cand.similarLoreId && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleReviewCandidate(
                                cand,
                                'approve',
                                false,
                                cand.similarLoreId!
                              )
                            }
                            data-testid={`merge-lore-candidate-${cand.title}`}
                            className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                            title={`将此候选细节直接追加至现有词条${formatCornerQuotedTitle(cand.similarLoreTitle!)}`}
                          >
                            <GitMerge size={11} />
                            转为增补
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleReviewCandidate(cand, 'reject')}
                          data-testid={`reject-lore-candidate-${cand.title}`}
                          className="nf-btn-danger inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                        >
                          <X size={11} />
                          驳回
                        </button>
                        <button
                          type="button"
                          disabled={isBusy || (isUpdate && !targetEntry)}
                          onClick={() => void handleReviewCandidate(cand, 'approve')}
                          data-testid={`approve-lore-candidate-${cand.title}`}
                          className="nf-btn-ok inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                          title={
                            isUpdate && !targetEntry
                              ? '目标正式词条已删除，请驳回此提案'
                              : undefined
                          }
                        >
                          <Check size={11} />
                          {isUpdate ? '批准增补' : '批准入库'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
