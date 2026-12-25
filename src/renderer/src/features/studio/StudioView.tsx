import { PenTool } from 'lucide-react';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { ChapterTreePane } from './ChapterTreePane';
import { ProseEditorPane } from './ProseEditorPane';
import { InspectorDrawerPane } from './InspectorDrawerPane';

export function StudioView() {
  const setShowBookModal = useAppStore((s) => s.setShowBookModal);
  const studioShowTree = useAppStore((s) => s.studioShowTree);
  const studioShowInspector = useAppStore((s) => s.studioShowInspector);
  const hasBook = useWorkspaceStore((s) => Boolean(s.bookState));

  if (!hasBook) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="max-w-sm space-y-3 text-center">
          <PenTool
            size={28}
            strokeWidth={1.5}
            className="mx-auto"
            style={{ color: 'var(--text-muted)' }}
          />
          <h2 className="text-[17px] font-semibold tracking-[-0.015em]">写作台</h2>
          <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            请先创建或打开一部作品，即可进入卷章目录、流式编辑、Diff 审阅与上下文透视工作区。
          </p>
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            className="nf-btn-primary mt-1 px-4 py-2 text-[12.5px]"
          >
            打开 / 新建书籍
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden">
      {studioShowTree && <ChapterTreePane />}
      <ProseEditorPane />
      {studioShowInspector && <InspectorDrawerPane />}
    </div>
  );
}
