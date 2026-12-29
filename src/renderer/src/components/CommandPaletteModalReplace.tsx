import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Replace, Search } from 'lucide-react';
import type { CrossChapterSearchResult, SearchMatchField } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const FIELD_LABELS: Record<SearchMatchField, string> = {
  prose: '正文',
  title: '标题',
  outline: '细纲'
};

interface CommandPaletteReplacePaneProps {
  onClose: () => void;
}

export function CommandPaletteReplacePane({ onClose }: CommandPaletteReplacePaneProps) {
  const isStudioEditorDirty = useAppStore((s) => s.isStudioEditorDirty);
  const restoreRevision = useAppStore((s) => s.restoreRevision);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const pushToast = useAppStore((s) => s.pushToast);

  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const selectedChapterId = useWorkspaceStore((s) => s.selectedChapterId);
  const isPipelineRunning = useWorkspaceStore((s) => s.liveRun?.status === 'running');
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [replaceWith, setReplaceWith] = useState('');
  const [matchCase, setMatchCase] = useState(true);
  const [includeTitles, setIncludeTitles] = useState(false);
  const [includeOutlines, setIncludeOutlines] = useState(false);
  const [searchResult, setSearchResult] = useState<CrossChapterSearchResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [isSearching, setIsSearching] = useState(false);
  const [isReplacing, setIsReplacing] = useState(false);
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [lastReplaceSummary, setLastReplaceSummary] = useState<string | null>(null);
  const [pendingVectorChapterIds, setPendingVectorChapterIds] = useState<string[]>([]);
  const [isReindexingVectors, setIsReindexingVectors] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    setSearchResult(null);
    setSelectedIds({});
    setConfirmArmed(false);
    setLastReplaceSummary(null);
    setPendingVectorChapterIds([]);
  }, [activeBookId, restoreRevision]);

  const invalidateSearchPreview = () => {
    setConfirmArmed(false);
    setSearchResult(null);
    setSelectedIds({});
    setLastReplaceSummary(null);
  };

  const selectedHits = useMemo(() => {
    if (!searchResult) return [];
    return searchResult.hits.filter((h) => selectedIds[h.chapterId] !== false);
  }, [searchResult, selectedIds]);

  const selectedReplacementCount = useMemo(
    () => selectedHits.reduce((acc, h) => acc + h.totalMatches, 0),
    [selectedHits]
  );

  const touchesDirtyActiveChapter = Boolean(
    isStudioEditorDirty &&
      selectedChapterId &&
      selectedHits.some((h) => h.chapterId === selectedChapterId)
  );

  const handleRunSearch = async () => {
    if (!activeBookId) return;
    if (!findQuery || findQuery.trim().length === 0) {
      pushToast('warn', '请输入要查找的词（如人名、宗门名或境界名）');
      return;
    }
    setIsSearching(true);
    setConfirmArmed(false);
    setLastReplaceSummary(null);
    try {
      const res = await getApi().searchAcrossChapters({
        bookId: activeBookId,
        query: findQuery,
        matchCase,
        includeTitles,
        includeOutlines
      });
      setSearchResult(res);
      const nextSelected: Record<string, boolean> = {};
      for (const hit of res.hits) {
        nextSelected[hit.chapterId] = true;
      }
      setSelectedIds(nextSelected);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsSearching(false);
    }
  };

  const handleArmReplace = () => {
    if (!searchResult || selectedHits.length === 0) {
      pushToast('warn', '请先预览匹配并至少勾选 1 个命中章节');
      return;
    }
    if (isPipelineRunning) {
      pushToast('warn', '流水线正在运行中，请先暂停后再执行批量替换');
      return;
    }
    if (matchCase && findQuery === replaceWith) {
      pushToast('warn', '查找词与替换词完全相同，无需替换');
      return;
    }
    setConfirmArmed(true);
  };

  const handleConfirmReplace = async () => {
    if (!activeBookId || !searchResult || selectedHits.length === 0) return;
    setIsReplacing(true);
    try {
      const expectedVersionIds: Record<string, string | null> = {};
      for (const hit of selectedHits) {
        expectedVersionIds[hit.chapterId] = hit.activeVersionId;
      }
      const res = await getApi().replaceAcrossChapters({
        bookId: activeBookId,
        query: searchResult.query,
        replaceWith,
        matchCase: searchResult.matchCase,
        includeTitles: searchResult.includeTitles,
        includeOutlines: searchResult.includeOutlines,
        chapterIds: selectedHits.map((h) => h.chapterId),
        expectedVersionIds
      });
      await refreshActiveBook();
      if (selectedChapterId && res.updatedChapterIds.includes(selectedChapterId)) {
        await refreshChapterDetail(selectedChapterId);
      }
      const skipReasons = [...new Set(res.skippedChapters.map((s) => s.reason))].join('；');
      const skippedHint =
        res.skippedChapters.length > 0
          ? `（已跳过 ${res.skippedChapters.length} 章${skipReasons ? `：${skipReasons}` : ''}）`
          : '';
      const summary = `已替换 ${res.chaptersUpdated} 章共 ${res.totalReplacements} 处${skippedHint}；正文已生成新版本，可在写作台 Diff 核对或回退。`;
      setLastReplaceSummary(summary);
      setPendingVectorChapterIds(res.vectorReindexNeededChapterIds ?? []);
      setConfirmArmed(false);
      setSearchResult(null);
      setSelectedIds({});
      pushToast(res.chaptersUpdated > 0 ? 'ok' : 'info', summary);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsReplacing(false);
    }
  };

  const handleReindexReplacedChapters = async () => {
    if (!activeBookId || pendingVectorChapterIds.length === 0) return;
    setIsReindexingVectors(true);
    try {
      const res = await getApi().rebuildVectorIndex({
        bookId: activeBookId,
        mode: 'chapters',
        chapterIds: pendingVectorChapterIds
      });
      if (res.status === 'completed') {
        setPendingVectorChapterIds([]);
      }
      pushToast(
        res.status === 'completed' ? 'ok' : res.status === 'cancelled' ? 'info' : 'warn',
        res.message
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsReindexingVectors(false);
    }
  };

  const allChecked =
    Boolean(searchResult && searchResult.hits.length > 0) &&
    searchResult!.hits.every((h) => selectedIds[h.chapterId] !== false);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="space-y-3 border-b px-4 py-3.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              查找原词（精确字面匹配）
            </label>
            <input
              ref={searchInputRef}
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                invalidateSearchPreview();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleRunSearch();
                }
              }}
              data-testid="replace-find-input"
              placeholder="如：青云宗 / 林渊 / 炼气期"
              className="nf-input w-full px-2.5 py-1.5 text-[12.5px]"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              替换为（留空表示删除命中）
            </label>
            <input
              value={replaceWith}
              onChange={(e) => {
                setReplaceWith(e.target.value);
                setConfirmArmed(false);
              }}
              data-testid="replace-with-input"
              placeholder="如：太玄宗 / 林沉 / 引气境"
              className="nf-input w-full px-2.5 py-1.5 text-[12.5px]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11.5px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={matchCase}
                onChange={(e) => {
                  setMatchCase(e.target.checked);
                  invalidateSearchPreview();
                }}
                className="nf-checkbox h-3.5 w-3.5"
              />
              区分大小写
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={includeTitles}
                onChange={(e) => {
                  setIncludeTitles(e.target.checked);
                  invalidateSearchPreview();
                }}
                data-testid="replace-include-titles-checkbox"
                className="nf-checkbox h-3.5 w-3.5"
              />
              含章节标题
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={includeOutlines}
                onChange={(e) => {
                  setIncludeOutlines(e.target.checked);
                  invalidateSearchPreview();
                }}
                data-testid="replace-include-outlines-checkbox"
                className="nf-checkbox h-3.5 w-3.5"
              />
              含细纲简介
            </label>
          </div>

          <button
            type="button"
            disabled={isSearching || !activeBookId || !findQuery.trim()}
            onClick={() => void handleRunSearch()}
            data-testid="replace-preview-btn"
            className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1 text-[12px]"
          >
            <Search size={12.5} />
            {isSearching ? '检索中…' : '预览匹配'}
          </button>
        </div>
      </div>

      <div className="pane-scroll min-h-[160px] flex-1 space-y-2 overflow-y-auto px-4 py-3">
        {lastReplaceSummary && (
          <div
            data-testid="replace-result-summary"
            className="space-y-2 rounded-md px-3 py-2 text-[12px]"
            style={{ background: 'var(--status-ok-soft)', color: 'var(--status-ok)' }}
          >
            <div>{lastReplaceSummary}</div>
            {pendingVectorChapterIds.length > 0 && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t pt-1.5"
                style={{ borderColor: 'color-mix(in srgb, var(--status-ok) 24%, transparent)' }}
              >
                <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  已同步 FTS5 索引；有 {pendingVectorChapterIds.length} 章的 Mode A 向量待补建。
                </span>
                <button
                  type="button"
                  disabled={isReindexingVectors}
                  onClick={() => void handleReindexReplacedChapters()}
                  data-testid="replace-reindex-vectors-btn"
                  className="nf-btn-secondary shrink-0 px-2.5 py-0.5 text-[11px]"
                >
                  {isReindexingVectors ? '补建中…' : '立即补建向量'}
                </button>
              </div>
            )}
          </div>
        )}

        {!searchResult ? (
          <div
            className="py-10 text-center text-[12px]"
            style={{ color: 'var(--text-muted)' }}
          >
            输入查找词并点击「预览匹配」，确认范围后再执行跨章替换（正文会自动创建新版本，可 Diff 核对或回退）。
          </div>
        ) : searchResult.hits.length === 0 ? (
          <div
            className="py-10 text-center text-[12px]"
            style={{ color: 'var(--text-muted)' }}
            data-testid="replace-empty-result"
          >
            未在当前书稿中找到「{searchResult.query}」
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between text-[11.5px]">
              <label className="flex cursor-pointer items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={(e) => {
                    const next: Record<string, boolean> = {};
                    for (const hit of searchResult.hits) {
                      next[hit.chapterId] = e.target.checked;
                    }
                    setSelectedIds(next);
                    setConfirmArmed(false);
                  }}
                  className="nf-checkbox h-3.5 w-3.5"
                />
                共命中 {searchResult.totalChaptersMatched} 章 / {searchResult.totalMatches} 处
                （已选 {selectedHits.length} 章 · {selectedReplacementCount} 处）
              </label>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                点击标题可跳转查看
              </span>
            </div>

            <div className="space-y-1.5">
              {searchResult.hits.map((hit) => {
                const checked = selectedIds[hit.chapterId] !== false;
                return (
                  <div
                    key={hit.chapterId}
                    data-testid={`replace-hit-${hit.chapterIndex}`}
                    className="rounded-md border px-3 py-2 text-[12px]"
                    style={{
                      borderColor: checked ? 'var(--border-strong)' : 'var(--border-subtle)',
                      background: 'var(--bg-surface)',
                      opacity: checked ? 1 : 0.6
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedIds((prev) => ({
                              ...prev,
                              [hit.chapterId]: e.target.checked
                            }));
                            setConfirmArmed(false);
                          }}
                          className="nf-checkbox h-3.5 w-3.5 shrink-0"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            onClose();
                            selectVolume(hit.volumeId);
                            await selectChapter(hit.chapterId);
                            setActiveView('studio');
                          }}
                          className="truncate text-left font-medium hover:underline"
                        >
                          第{hit.chapterIndex}章 {hit.chapterTitle}
                        </button>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {hit.proseMatches > 0 && <Badge tone="neutral">正文 {hit.proseMatches}</Badge>}
                        {hit.titleMatches > 0 && <Badge tone="info">标题 {hit.titleMatches}</Badge>}
                        {hit.outlineMatches > 0 && <Badge tone="warn">细纲 {hit.outlineMatches}</Badge>}
                      </div>
                    </div>

                    <div className="mt-1.5 space-y-1 pl-5">
                      {hit.snippets.map((snip, idx) => (
                        <div
                          key={`${snip.field}-${snip.index}-${idx}`}
                          className="break-words text-[11px] leading-relaxed"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          <span
                            className="mr-1.5 rounded px-1 py-0.2 text-[10px]"
                            style={{ background: 'var(--bg-rail)', color: 'var(--text-muted)' }}
                          >
                            {FIELD_LABELS[snip.field]}
                          </span>
                          <span>{snip.before}</span>
                          <mark
                            className="rounded px-0.5"
                            style={{
                              background: 'var(--status-warn-soft)',
                              color: 'var(--status-warn)'
                            }}
                          >
                            {snip.matchText}
                          </mark>
                          <span>{snip.after}</span>
                        </div>
                      ))}
                      {hit.truncatedSnippets > 0 && (
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          另有 {hit.truncatedSnippets} 处匹配未展开预览
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      <div
        className="space-y-2 border-t px-4 py-3"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      >
        {isPipelineRunning && (
          <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--status-warn)' }}>
            <AlertTriangle size={13} />
            流水线正在运行，请暂停后再执行批量替换。
          </div>
        )}

        {touchesDirtyActiveChapter && (
          <div className="flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--status-warn)' }}>
            <AlertTriangle size={13} />
            写作台当前章节存在未保存草稿；批量替换作用于已保存版本，完成后会刷新该章并覆盖当前未保存草稿，建议先保存或取消勾选该章。
          </div>
        )}

        {confirmArmed && searchResult && (
          <div
            data-testid="replace-confirm-banner"
            className="rounded-md border px-3 py-2 text-[11.5px] leading-relaxed"
            style={{
              borderColor: 'var(--status-warn)',
              background: 'var(--status-warn-soft)',
              color: 'var(--text-primary)'
            }}
          >
            即将把已选 <strong>{selectedHits.length}</strong> 章共{' '}
            <strong>{selectedReplacementCount}</strong> 处「{searchResult.query}」替换为
            {replaceWith === '' ? (
              <strong style={{ color: 'var(--status-danger)' }}>（空 — 将删除命中文本）</strong>
            ) : (
              <strong>「{replaceWith}」</strong>
            )}
            。正文章节将生成新版本（保留原版本可随时 Diff 回退），标题/细纲改动为原子更新。
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          {confirmArmed ? (
            <>
              <button
                type="button"
                disabled={isReplacing}
                onClick={() => setConfirmArmed(false)}
                className="nf-btn-secondary px-3 py-1.5 text-[12px]"
              >
                返回调整
              </button>
              <button
                type="button"
                disabled={isReplacing || isPipelineRunning || selectedHits.length === 0}
                onClick={() => void handleConfirmReplace()}
                data-testid="replace-confirm-btn"
                className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-[12px]"
              >
                <Replace size={13} />
                {isReplacing ? '替换中…' : `确认替换 ${selectedReplacementCount} 处`}
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onClose} className="nf-btn-secondary px-3 py-1.5 text-[12px]">
                关闭
              </button>
              <button
                type="button"
                disabled={
                  !searchResult ||
                  selectedHits.length === 0 ||
                  isPipelineRunning ||
                  (matchCase && findQuery === replaceWith)
                }
                onClick={handleArmReplace}
                data-testid="replace-arm-btn"
                className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-[12px]"
              >
                <Replace size={13} />
                批量替换选中章节
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
