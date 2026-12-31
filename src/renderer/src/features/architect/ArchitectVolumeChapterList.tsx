import type { RefObject } from 'react';
import { CheckCircle2, Plus, X } from 'lucide-react';
import type {
  ChapterRecord,
  ForeshadowingRecord,
  PreviewVolumeChapterDraft,
  VolumeRecord
} from '@shared/types/domain';
import { Badge, ChapterStatusBadge } from '@renderer/components/Badge';
import {
  computeUnfulfilledForeshadowingActions,
  formatForeshadowingActionsEditorText,
  resolveChapterArcMeta
} from '@shared/utils/chapterArcMeta';
import { RollingReplanPanel } from './RollingReplanPanel';

interface ArchitectIncrementalPreviewProps {
  previewDrafts: PreviewVolumeChapterDraft[];
  previewSelected: Record<number, boolean>;
  setPreviewSelected: (fn: (prev: Record<number, boolean>) => Record<number, boolean>) => void;
  busyAction: string | null;
  onDiscard: () => void;
  onCommit: () => void;
}

export function ArchitectIncrementalPreview({
  previewDrafts,
  previewSelected,
  setPreviewSelected,
  busyAction,
  onDiscard,
  onCommit
}: ArchitectIncrementalPreviewProps) {
  return (
    <div
      className="space-y-2.5 rounded-lg border p-3.5"
      style={{
        borderColor: 'color-mix(in srgb, var(--status-info) 40%, transparent)',
        background: 'var(--bg-rail)'
      }}
      data-testid="incremental-chapters-preview"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold">
          <span>已批准卷增量细纲预览</span>
          <Badge tone="info">确认后维持「已批准」</Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onDiscard}
            className="nf-btn-ghost inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          >
            <X size={11} />
            放弃预览
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            data-testid="commit-preview-chapters-btn"
            onClick={onCommit}
            className="nf-btn-ok inline-flex items-center gap-1 px-3 py-1 text-[11px]"
          >
            <CheckCircle2 size={11.5} />
            {busyAction === 'commitPreviewChapters'
              ? '并入中…'
              : `确认并入 (${previewDrafts.filter((d) => previewSelected[d.chapterIndex] !== false).length})`}
          </button>
        </div>
      </div>
      <div className="space-y-1.5">
        {previewDrafts.map((item) => {
          const checked = previewSelected[item.chapterIndex] !== false;
          return (
            <label
              key={item.chapterIndex}
              className="flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 text-xs"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
            >
              <input
                type="checkbox"
                className="nf-checkbox mt-0.5"
                checked={checked}
                onChange={(e) =>
                  setPreviewSelected((prev) => ({
                    ...prev,
                    [item.chapterIndex]: e.target.checked
                  }))
                }
              />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono-data font-semibold" style={{ color: 'var(--mark-warm)' }}>
                    第{item.chapterIndex}章
                  </span>
                  <span className="font-medium">{item.title}</span>
                  <Badge tone={item.mode === 'new' ? 'ok' : 'warn'}>
                    {item.mode === 'new' ? '新增' : '覆盖未定稿'}
                  </Badge>
                </div>
                <p className="leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {item.outlineBrief}
                </p>
                {item.chapterHook && (
                  <p className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    钩子：{item.chapterHook}
                  </p>
                )}
              </div>
            </label>
          );
        })}
      </div>
    </div>
  );
}

interface ArchitectVolumeChapterListProps {
  bookId: string;
  activeVolume: VolumeRecord;
  volumeChapters: ChapterRecord[];
  foreshadowing: ForeshadowingRecord[];
  replanSectionRef: RefObject<HTMLDivElement | null>;
  highlightReplan: boolean;
  editingChapterId: string | null;
  editChTitle: string;
  setEditChTitle: (v: string) => void;
  editChBrief: string;
  setEditChBrief: (v: string) => void;
  editChHook: string;
  setEditChHook: (v: string) => void;
  editChCharacters: string;
  setEditChCharacters: (v: string) => void;
  editChForeshadowing: string;
  setEditChForeshadowing: (v: string) => void;
  onStartEdit: (ch: ChapterRecord, meta: {
    chapterHook: string;
    featuredCharacterNames: string[];
    foreshadowingActionsText: string;
  }) => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
  onOpenStudio: (chapterId: string) => void;
}

export function ArchitectVolumeChapterList(props: ArchitectVolumeChapterListProps) {
  const {
    bookId, activeVolume, volumeChapters, foreshadowing, replanSectionRef, highlightReplan,
    editingChapterId, editChTitle, setEditChTitle, editChBrief, setEditChBrief,
    editChHook, setEditChHook, editChCharacters, setEditChCharacters,
    editChForeshadowing, setEditChForeshadowing,
    onStartEdit, onCancelEdit, onSaveEdit, onOpenStudio
  } = props;

  return (
    <>
      <div
        ref={replanSectionRef}
        data-testid="architect-replan-anchor"
        className="rounded-lg transition-shadow duration-300"
        style={highlightReplan ? { boxShadow: '0 0 0 2px var(--mark-warm)' } : undefined}
      >
        <RollingReplanPanel bookId={bookId} volumeId={activeVolume.id} />
      </div>

      <div>
        {volumeChapters.map((ch, idx) => {
          const arcMeta = resolveChapterArcMeta(ch, activeVolume);
          const unfulfilledActions =
            ch.status === 'finalized'
              ? computeUnfulfilledForeshadowingActions(
                  ch.chapterIndex,
                  arcMeta.foreshadowingActions,
                  foreshadowing
                )
              : [];
          return (
            <div
              key={ch.id}
              className={`py-2.5 first:pt-1 ${idx > 0 ? 'border-t' : ''}`}
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {editingChapterId === ch.id ? (
                <div className="space-y-2">
                  <input
                    className="nf-input w-full px-2.5 py-1.5 text-[13px]"
                    data-testid="edit-chapter-title-input"
                    value={editChTitle}
                    onChange={(e) => setEditChTitle(e.target.value)}
                  />
                  <textarea
                    rows={2}
                    className="nf-input w-full px-2.5 py-1.5 text-xs"
                    data-testid="edit-chapter-brief-input"
                    value={editChBrief}
                    onChange={(e) => setEditChBrief(e.target.value)}
                  />
                  <div className="grid gap-2 md:grid-cols-2">
                    <input
                      className="nf-input px-2.5 py-1.5 text-xs"
                      data-testid="edit-chapter-hook-input"
                      placeholder="章末钩子（作为分镜最后节拍落点）"
                      value={editChHook}
                      onChange={(e) => setEditChHook(e.target.value)}
                    />
                    <input
                      className="nf-input px-2.5 py-1.5 text-xs"
                      data-testid="edit-chapter-characters-input"
                      placeholder="出场角色（逗号分隔，如：沈砚, 陆知行）"
                      value={editChCharacters}
                      onChange={(e) => setEditChCharacters(e.target.value)}
                    />
                  </div>
                  <textarea
                    rows={2}
                    className="nf-input font-mono-data w-full px-2.5 py-1.5 text-[11px]"
                    data-testid="edit-chapter-foreshadowing-input"
                    placeholder="伏笔动作（每行一条）：plant:伏笔名:说明 / hint:伏笔名:说明 / resolve:伏笔名:说明"
                    value={editChForeshadowing}
                    onChange={(e) => setEditChForeshadowing(e.target.value)}
                  />
                  <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    例如 <code>plant:缺角副牌:[必现:副牌] 借火光辨认</code>。多个原词用顿号分隔，缺任一词将拦截自动通过；不标注则只提醒。
                  </p>
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      className="nf-btn-ghost px-2.5 py-1 text-xs"
                      onClick={onCancelEdit}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="save-chapter-edit-btn"
                      className="nf-btn-primary px-2.5 py-1 text-xs"
                      onClick={onSaveEdit}
                    >
                      保存细纲
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="font-mono-data text-[11px] font-medium"
                        style={{ color: 'var(--mark-warm)' }}
                      >
                        第{ch.chapterIndex}章
                      </span>
                      <span className="text-[13px] font-medium">{ch.title}</span>
                      <ChapterStatusBadge status={ch.status} compact />
                      <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {ch.wordCount} 字
                      </span>
                      {unfulfilledActions.length > 0 && (
                        <span
                          data-testid={`chapter-foreshadow-warning-${ch.chapterIndex}`}
                          title={unfulfilledActions.map((a) => `${a.action}:《${a.title}》`).join('；')}
                        >
                          <Badge tone="warn">伏笔待核对：{unfulfilledActions.length}</Badge>
                        </span>
                      )}
                    </div>
                    <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      {ch.outlineBrief || '（缺失细纲，批准卷纲前请补全）'}
                    </p>
                    {(arcMeta.chapterHook ||
                      arcMeta.featuredCharacterNames.length > 0 ||
                      arcMeta.foreshadowingActions.length > 0) && (
                      <div
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px]"
                        style={{ color: 'var(--text-muted)' }}
                        data-testid={`chapter-arc-meta-${ch.chapterIndex}`}
                      >
                        {arcMeta.featuredCharacterNames.length > 0 && (
                          <span>角色：{arcMeta.featuredCharacterNames.join('、')}</span>
                        )}
                        {arcMeta.foreshadowingActions.length > 0 && (
                          <span>
                            伏笔：
                            {arcMeta.foreshadowingActions
                              .map((a) => `${a.action === 'plant' ? '埋' : a.action === 'resolve' ? '收' : '推'}《${a.title}》`)
                              .join(' ')}
                          </span>
                        )}
                        {arcMeta.chapterHook && (
                          <span className="truncate" title={arcMeta.chapterHook}>
                            钩子：{arcMeta.chapterHook}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-testid={`edit-chapter-btn-${ch.chapterIndex}`}
                      className="nf-btn-ghost px-2 py-1 text-[11px]"
                      onClick={() =>
                        onStartEdit(ch, {
                          chapterHook: arcMeta.chapterHook,
                          featuredCharacterNames: arcMeta.featuredCharacterNames,
                          foreshadowingActionsText: formatForeshadowingActionsEditorText(
                            arcMeta.foreshadowingActions
                          )
                        })
                      }
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="nf-btn-secondary px-2 py-1 text-[11px]"
                      onClick={() => onOpenStudio(ch.id)}
                    >
                      写作
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

interface ArchitectManualChapterRowProps {
  newChTitle: string;
  setNewChTitle: (v: string) => void;
  newChBrief: string;
  setNewChBrief: (v: string) => void;
  busyAction: string | null;
  onCreateChapter: () => void;
}

export function ArchitectManualChapterRow({
  newChTitle,
  setNewChTitle,
  newChBrief,
  setNewChBrief,
  busyAction,
  onCreateChapter
}: ArchitectManualChapterRowProps) {
  return (
    <div
      className="grid gap-2 border-t pt-3 md:grid-cols-[11rem_1fr_auto]"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <input
        className="nf-input px-2.5 py-1.5 text-xs"
        placeholder="章名（如：残秤初鸣）"
        value={newChTitle}
        onChange={(e) => setNewChTitle(e.target.value)}
        data-testid="new-chapter-title"
      />
      <input
        className="nf-input px-2.5 py-1.5 text-xs"
        placeholder="单章细纲（起因、冲突、钩子）"
        value={newChBrief}
        onChange={(e) => setNewChBrief(e.target.value)}
        data-testid="new-chapter-brief"
      />
      <button
        type="button"
        disabled={busyAction !== null}
        onClick={onCreateChapter}
        data-testid="create-chapter-btn"
        className="nf-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
      >
        <Plus size={12.5} />
        手动加章
      </button>
    </div>
  );
}
