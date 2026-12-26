import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FilePlus2,
  FileText,
  FolderSearch,
  Sparkles,
  Trash2,
  Upload,
  X
} from 'lucide-react';
import { DEFAULT_TARGET_CHAPTER_WORDS, GENRE_PRESETS } from '@shared/presets/genres';
import type {
  GenrePresetId,
  ImportPreviewResult,
  ImportSourceMode,
  PovMode,
  ReverseBookImportResult,
  SelectedTextFile
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const POV_OPTIONS: ReadonlyArray<{ id: PovMode; label: string }> = [
  { id: 'third_limited', label: '第三人称限制视角（推荐）' },
  { id: 'first_person', label: '第一人称视角' },
  { id: 'third_omniscient', label: '第三人称全知视角' }
];

export function ImportBookModal() {
  const showImportModal = useAppStore((s) => s.showImportModal);
  const setShowImportModal = useAppStore((s) => s.setShowImportModal);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const pushToast = useAppStore((s) => s.pushToast);

  const storageInfo = useWorkspaceStore((s) => s.storageInfo);
  const openBook = useWorkspaceStore((s) => s.openBook);
  const refreshStorageInfo = useWorkspaceStore((s) => s.refreshStorageInfo);

  const [title, setTitle] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [hasEditedParentDir, setHasEditedParentDir] = useState(false);
  const [genrePreset, setGenrePreset] = useState<GenrePresetId>('cn_xuanhuan');
  const [povMode, setPovMode] = useState<PovMode>('third_limited');
  const [targetTotalWords, setTargetTotalWords] = useState(500000);
  const [targetChapterWords, setTargetChapterWords] = useState(DEFAULT_TARGET_CHAPTER_WORDS);
  const [mode, setMode] = useState<ImportSourceMode>('auto');
  const [upcomingChapterCount, setUpcomingChapterCount] = useState(5);

  const [selectedFiles, setSelectedFiles] = useState<SelectedTextFile[]>([]);
  const [rawText, setRawText] = useState('');
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null);
  const [result, setResult] = useState<ReverseBookImportResult | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isImporting, setIsImporting] = useState(false);

  useEffect(() => {
    if (!showImportModal) {
      setHasEditedParentDir(false);
      return;
    }
    void refreshStorageInfo();
  }, [showImportModal, refreshStorageInfo]);

  useEffect(() => {
    if (showImportModal && !hasEditedParentDir && storageInfo?.defaultBooksRootDir) {
      setParentDir(storageInfo.defaultBooksRootDir);
    }
  }, [showImportModal, hasEditedParentDir, storageInfo?.defaultBooksRootDir]);

  if (!showImportModal) {
    return null;
  }

  const effectiveDir = parentDir.trim() || storageInfo?.defaultBooksRootDir || '';
  const hasContent = selectedFiles.length > 0 || rawText.trim().length > 0;

  const resetForm = () => {
    setTitle('');
    setSelectedFiles([]);
    setRawText('');
    setPreview(null);
    setResult(null);
    setMode('auto');
    setUpcomingChapterCount(5);
  };

  const handleClose = () => {
    if (isImporting) return;
    const shouldReset = result !== null;
    setShowImportModal(false);
    if (shouldReset) {
      resetForm();
    } else {
      setResult(null);
      setPreview(null);
    }
  };

  const handlePickFiles = async () => {
    try {
      const picked = await getApi().selectTextFiles({
        title: '选择已有正文或大纲文件 (.md / .txt)'
      });
      if (picked.canceled || picked.files.length === 0) {
        return;
      }
      setSelectedFiles((prev) => {
        const existingNames = new Set(prev.map((f) => f.fileName));
        const merged = [...prev];
        for (const f of picked.files) {
          if (!existingNames.has(f.fileName)) {
            merged.push(f);
            existingNames.add(f.fileName);
          }
        }
        return merged;
      });
      setPreview(null);
      if (!title.trim()) {
        const firstBase = picked.files[0]!.fileName.replace(/\.(md|markdown|txt)$/i, '').trim();
        if (firstBase) {
          setTitle(firstBase.slice(0, 40));
        }
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handlePickDir = async () => {
    try {
      const picked = await getApi().selectFolder({
        title: '选择新书保存目录',
        ...(effectiveDir ? { defaultPath: effectiveDir } : {})
      });
      if (!picked.canceled && picked.path) {
        setHasEditedParentDir(true);
        setParentDir(picked.path);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handlePreview = async () => {
    if (!hasContent) {
      pushToast('warn', '请先选择 .md / .txt 文件或粘贴正文/大纲');
      return;
    }
    setIsPreviewing(true);
    try {
      const res = await getApi().previewBookImport({
        files: selectedFiles.map((f) => ({ fileName: f.fileName, content: f.content })),
        rawText: rawText.trim() ? rawText : undefined,
        mode
      });
      setPreview(res);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleImport = async () => {
    if (!title.trim()) {
      pushToast('warn', '请输入新书书名');
      return;
    }
    if (!hasContent) {
      pushToast('warn', '请先选择 .md / .txt 文件或粘贴正文/大纲');
      return;
    }
    setIsImporting(true);
    try {
      const res = await getApi().importBookFromText({
        title: title.trim(),
        ...(parentDir.trim() ? { parentDir: parentDir.trim() } : {}),
        genrePreset,
        povMode,
        targetTotalWords,
        targetChapterWords,
        files: selectedFiles.map((f) => ({ fileName: f.fileName, content: f.content })),
        rawText: rawText.trim() ? rawText : undefined,
        mode,
        upcomingChapterCount
      });
      await openBook(res.workspace.book.id);
      setResult(res);
      pushToast(
        'ok',
        `已逆向创建新书《${res.workspace.book.title}》（${res.draftCharacterCount} 角色草稿 / ${res.loreCandidateCount} 待审词条）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsImporting(false);
    }
  };

  const navigateAfterImport = (view: 'codex' | 'architect') => {
    setShowImportModal(false);
    setActiveView(view);
    resetForm();
  };

  return (
    <div
      className="animate-nf-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--backdrop-scrim)' }}
      role="dialog"
      aria-modal="true"
      aria-label="逆向建书导入向导"
      data-testid="import-book-modal"
    >
      <div
        className="nf-panel animate-nf-modal flex max-h-[88vh] w-full max-w-[760px] flex-col overflow-hidden"
        style={{
          background: 'var(--bg-surface-elevated)',
          boxShadow: 'var(--shadow-float)'
        }}
      >
        {/* Header */}
        <div
          className="flex shrink-0 items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="flex items-center gap-2">
            <FilePlus2 size={16} style={{ color: 'var(--mark-warm)' }} />
            <h2 className="text-[14.5px] font-semibold tracking-[-0.01em]">
              逆向建书导入向导
            </h2>
            <Badge tone="neutral">.md / .txt</Badge>
          </div>
          <button
            type="button"
            disabled={isImporting}
            onClick={handleClose}
            className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
            aria-label="关闭逆向导入向导"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {result ? (
            <div className="space-y-4 py-2" data-testid="import-result-summary">
              <div
                className="flex items-start gap-2.5 rounded-lg border px-4 py-3"
                style={{
                  borderColor: 'color-mix(in srgb, var(--status-ok) 30%, var(--border-subtle))',
                  background: 'var(--status-ok-soft)'
                }}
              >
                <CheckCircle2
                  size={17}
                  className="mt-0.5 shrink-0"
                  style={{ color: 'var(--status-ok)' }}
                />
                <div className="space-y-1 text-xs">
                  <div className="text-[13.5px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                    已创建独立新书：《{result.workspace.book.title}》
                  </div>
                  <p style={{ color: 'var(--text-secondary)' }}>
                    原有书籍未被改动。以下拆解资产均已保持人工审核闭环（角色为草稿卡、世界书词条进入待审确认区、总纲与第 1 卷为草稿状态）。
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                {[
                  { label: '已导入正文章节', value: result.importedChapterCount },
                  { label: '角色草稿卡', value: result.draftCharacterCount },
                  { label: '待审世界书词条', value: result.loreCandidateCount },
                  { label: '时间线事件', value: result.timelineEventCount },
                  { label: '伏笔台账', value: result.foreshadowingCount },
                  { label: '后续未写细纲', value: result.upcomingChapterCount }
                ].map((stat) => (
                  <div
                    key={stat.label}
                    className="rounded-lg border px-3.5 py-2.5"
                    style={{
                      borderColor: 'var(--border-subtle)',
                      background: 'var(--bg-surface)'
                    }}
                  >
                    <div className="font-mono-data text-[20px] font-semibold">{stat.value}</div>
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {stat.label}
                    </div>
                  </div>
                ))}
              </div>

              {result.warnings.length > 0 && (
                <div
                  className="space-y-1 rounded-lg border px-3.5 py-2.5 text-[11.5px]"
                  style={{
                    borderColor: 'color-mix(in srgb, var(--status-warn) 32%, var(--border-subtle))',
                    background: 'var(--status-warn-soft)',
                    color: 'var(--text-secondary)'
                  }}
                >
                  {result.warnings.map((w, i) => (
                    <div key={i} className="flex items-start gap-1.5">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" style={{ color: 'var(--status-warn)' }} />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  识别模式：{result.detectedMode === 'chapters' ? '前几章正文' : '大纲/设定'} · 拆解花费：${result.costUsd.toFixed(4)}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => navigateAfterImport('architect')}
                    className="nf-btn-secondary px-3.5 py-1.5 text-xs"
                  >
                    前往策划向导审核大纲
                  </button>
                  <button
                    type="button"
                    onClick={() => navigateAfterImport('codex')}
                    data-testid="import-goto-codex-btn"
                    className="nf-btn-primary px-3.5 py-1.5 text-xs"
                  >
                    前往审核角色与词条
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div
                className="rounded-lg px-3.5 py-2 text-[11.5px] leading-relaxed"
                style={{
                  background: 'var(--bg-rail)',
                  color: 'var(--text-secondary)'
                }}
              >
                导入已有 <span className="font-mono-data">.md / .txt</span> 前几章正文或大纲，自动拆解初始角色草稿卡、待审世界书词条、时间线与后续细纲。操作仅创建全新独立项目库，<strong>不会污染现有书籍</strong>。
              </div>

              {/* Book meta */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    新书书名
                  </label>
                  <input
                    className="nf-input w-full px-3 py-1.5 text-[13px]"
                    placeholder="例如：烬潮手记"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    data-testid="import-book-title-input"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    保存目录
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      className="nf-input font-mono-data min-w-0 flex-1 px-2.5 py-1.5 text-[11.5px]"
                      value={parentDir}
                      onChange={(e) => {
                        setHasEditedParentDir(true);
                        setParentDir(e.target.value);
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickDir()}
                      className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2.5 py-1.5 text-[11.5px]"
                    >
                      <FolderSearch size={12} />
                      浏览
                    </button>
                  </div>
                </div>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-4">
                <div className="space-y-1">
                  <label className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>体裁</label>
                  <select
                    className="nf-input w-full px-2 py-1.5 text-xs"
                    value={genrePreset}
                    onChange={(e) => {
                      const preset = e.target.value as GenrePresetId;
                      setGenrePreset(preset);
                      setTargetChapterWords(GENRE_PRESETS[preset].defaultChapterWords);
                      setPovMode(GENRE_PRESETS[preset].defaultPov);
                    }}
                  >
                    {Object.values(GENRE_PRESETS).map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>视角</label>
                  <select
                    className="nf-input w-full px-2 py-1.5 text-xs"
                    value={povMode}
                    onChange={(e) => setPovMode(e.target.value as PovMode)}
                  >
                    {POV_OPTIONS.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>解析模式</label>
                  <select
                    className="nf-input w-full px-2 py-1.5 text-xs"
                    value={mode}
                    onChange={(e) => {
                      setMode(e.target.value as ImportSourceMode);
                      setPreview(null);
                    }}
                    data-testid="import-mode-select"
                  >
                    <option value="auto">自动识别</option>
                    <option value="chapters">已写前几章正文</option>
                    <option value="outline">仅大纲与设定</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>规划后续细纲</label>
                  <input
                    type="number"
                    min={0}
                    max={30}
                    className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                    value={upcomingChapterCount}
                    onChange={(e) =>
                      setUpcomingChapterCount(Math.max(0, Math.min(30, Number(e.target.value) || 0)))
                    }
                  />
                </div>
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <label className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>目标总字数</label>
                  <input
                    type="number"
                    min={1000}
                    max={50000000}
                    className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                    value={targetTotalWords}
                    onChange={(e) => setTargetTotalWords(Number(e.target.value) || 500000)}
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>单章目标字数</label>
                  <input
                    type="number"
                    min={300}
                    max={20000}
                    className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                    value={targetChapterWords}
                    onChange={(e) =>
                      setTargetChapterWords(Number(e.target.value) || DEFAULT_TARGET_CHAPTER_WORDS)
                    }
                  />
                </div>
              </div>

              {/* Source Picker */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    导入文本来源（可选择多个 .md / .txt 文件，或直接粘贴）
                  </label>
                  <button
                    type="button"
                    onClick={() => void handlePickFiles()}
                    data-testid="import-select-files-btn"
                    className="nf-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 text-[11.5px]"
                  >
                    <Upload size={12} />
                    选择 .md / .txt 文件
                  </button>
                </div>

                {selectedFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedFiles.map((f) => (
                      <span
                        key={f.fileName}
                        className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px]"
                        style={{
                          borderColor: 'var(--border-subtle)',
                          background: 'var(--bg-surface)'
                        }}
                      >
                        <FileText size={11} style={{ color: 'var(--mark-warm)' }} />
                        <span>{f.fileName}</span>
                        <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                          {(f.byteLength / 1024).toFixed(1)}KB
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedFiles((prev) =>
                              prev.filter((item) => item.fileName !== f.fileName)
                            );
                            setPreview(null);
                          }}
                          className="opacity-60 hover:opacity-100"
                          aria-label={`移除 ${f.fileName}`}
                        >
                          <Trash2 size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <textarea
                  rows={7}
                  className="nf-input w-full p-3 text-xs leading-relaxed"
                  placeholder="可直接粘贴 Markdown 或纯文本前几章（支持「第一章」「第1章」「序章」「Chapter 1」等标题自动切分），或粘贴世界观与故事大纲…"
                  value={rawText}
                  onChange={(e) => {
                    setRawText(e.target.value);
                    setPreview(null);
                  }}
                  data-testid="import-raw-text-input"
                />
              </div>

              {/* Local Preview Panel */}
              {preview && (
                <div
                  className="space-y-2 rounded-lg border px-3.5 py-3 text-xs"
                  style={{
                    borderColor: 'var(--border-strong)',
                    background: 'var(--bg-rail)'
                  }}
                  data-testid="import-preview-panel"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge tone="info">
                        {preview.detectedMode === 'chapters'
                          ? `识别为正文（${preview.chapters.length} 章）`
                          : '识别为大纲 / 设定'}
                      </Badge>
                      <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        共 {preview.totalWordCount.toLocaleString()} 字
                      </span>
                    </div>
                  </div>

                  {preview.chapters.length > 0 && (
                    <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                      {preview.chapters.map((ch) => (
                        <div
                          key={ch.chapterIndex}
                          className="flex items-center justify-between gap-3 rounded px-2 py-1"
                          style={{ background: 'var(--bg-surface)' }}
                        >
                          <span className="truncate font-medium">
                            第 {ch.chapterIndex} 章 · {ch.title}
                          </span>
                          <span
                            className="font-mono-data shrink-0 text-[10.5px]"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {ch.wordCount} 字
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {preview.warnings.length > 0 && (
                    <div className="space-y-1 pt-1 text-[11px]" style={{ color: 'var(--status-warn)' }}>
                      {preview.warnings.map((w, idx) => (
                        <div key={idx}>• {w}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        {!result && (
          <div
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-5 py-3"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
          >
            <button
              type="button"
              disabled={isPreviewing || isImporting || !hasContent}
              onClick={() => void handlePreview()}
              data-testid="import-preview-btn"
              className="nf-btn-secondary px-3 py-1.5 text-xs"
            >
              {isPreviewing ? '解析中…' : '解析预览（零 Token）'}
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={isImporting}
                onClick={handleClose}
                className="nf-btn-ghost px-3 py-1.5 text-xs"
              >
                取消
              </button>
              <button
                type="button"
                disabled={isImporting || !hasContent || !title.trim()}
                onClick={() => void handleImport()}
                data-testid="import-submit-btn"
                className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-xs"
              >
                <Sparkles size={13} />
                {isImporting ? 'AI 逆向拆解并建书中…' : 'AI 逆向拆解并创建新书'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
