import { useState } from 'react';
import { Shuffle } from 'lucide-react';
import type { ChapterSwipeCandidate, SwipeNodeType } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

export function ChapterSwipesSection({
  bookId,
  chapterId
}: {
  bookId: string;
  chapterId: string;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [nodeType, setNodeType] = useState<SwipeNodeType>('golden_opening');
  const [candidates, setCandidates] = useState<ChapterSwipeCandidate[]>([]);
  const [isBusy, setIsBusy] = useState(false);

  const handleGenerate = async () => {
    setIsBusy(true);
    try {
      const next = await getApi().generateChapterSwipes({
        bookId,
        chapterId,
        nodeType,
        count: 2
      });
      setCandidates(next);
      pushToast('ok', `已生成 ${next.length} 组候选版本，选中即可采纳`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleAdopt = async (cand: ChapterSwipeCandidate) => {
    setIsBusy(true);
    try {
      await getApi().adoptChapterSwipe({
        bookId,
        chapterId,
        contentMd: cand.contentMd,
        modelUsed: cand.modelUsed
      });
      setCandidates([]);
      await Promise.all([refreshChapterDetail(chapterId), refreshActiveBook()]);
      pushToast('ok', `已采纳候选「${cand.label}」为新版本`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <section
      className="space-y-2 border-t pt-3.5"
      style={{ borderColor: 'var(--border-subtle)' }}
      data-testid="chapter-swipes-section"
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className="text-[10.5px] font-medium uppercase tracking-wider"
          style={{ color: 'var(--text-muted)' }}
        >
          关键节点抽卡（Swipes）
        </span>
        <select
          value={nodeType}
          onChange={(e) => setNodeType(e.target.value as SwipeNodeType)}
          className="nf-input px-1.5 py-0.5 text-[10.5px]"
          aria-label="抽卡节点类型"
        >
          <option value="golden_opening">黄金开篇</option>
          <option value="volume_hook">卷尾钩子</option>
          <option value="critic_repair">质检返修</option>
        </select>
      </div>

      <button
        type="button"
        disabled={isBusy}
        onClick={() => void handleGenerate()}
        data-testid="generate-swipes-btn"
        className="nf-btn-secondary inline-flex w-full items-center justify-center gap-1.5 py-1.5 text-[11.5px]"
      >
        <Shuffle size={11.5} />
        {isBusy ? '正在生成候选…' : '生成 2 组候选对比'}
      </button>

      {candidates.length > 0 && (
        <div className="space-y-2">
          {candidates.map((cand) => (
            <div
              key={cand.id}
              className="space-y-1.5 rounded-md border p-2 text-[11px]"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--bg-surface)'
              }}
            >
              <div className="flex items-center justify-between gap-1">
                <Badge tone="accent">{cand.label}</Badge>
                <span className="font-mono-data text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  {cand.wordCount}字 · ${cand.costUsd.toFixed(4)}
                </span>
              </div>
              <p
                className="line-clamp-4 leading-relaxed"
                style={{ color: 'var(--text-secondary)' }}
              >
                {cand.contentMd}
              </p>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleAdopt(cand)}
                className="nf-btn-primary w-full py-1 text-[10.5px]"
              >
                采纳为新版本
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
