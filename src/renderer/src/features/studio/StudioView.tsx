import { PenTool } from 'lucide-react';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { ChapterTreePane } from './ChapterTreePane';
import { ProseEditorPane } from './ProseEditorPane';
import { InspectorDrawerPane } from './InspectorDrawerPane';

export function StudioView() {
  const { setShowBookModal } = useAppStore();
  const { bookState } = useWorkspaceStore();

  if (!bookState) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="nf-panel max-w-md space-y-4 p-8 text-center">
          <PenTool size={30} className="mx-auto" style={{ color: 'var(--accent)' }} />
          <h2 className="font-serif-prose text-xl font-semibold">三栏沉浸写作台</h2>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            请先创建或打开一部作品，即可使用卷章树、流式编辑器、Diff 审阅与上下文透视抽屉。
          </p>
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            className="nf-btn-primary px-5 py-2 text-sm"
          >
            打开 / 新建书籍
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full overflow-hidden">
      <ChapterTreePane />
      <ProseEditorPane />
      <InspectorDrawerPane />
    </div>
  );
}
