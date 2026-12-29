import { useEffect, useRef, useState } from 'react';
import {
  BookMarked,
  BookOpen,
  Download,
  FileCode2,
  FileText,
  ImagePlus,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import type {
  ExportPlatformPreset,
  ExportPreflightWarning,
  ManuscriptExportResult
} from '@shared/types/domain';
import {
  EXPORT_PLATFORM_PRESETS,
  EXPORT_PLATFORM_PRESET_LIST
} from '@shared/presets/exportPresets';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { triggerBase64Download, uint8ArrayToBase64 } from './download';

type ExportFormatId = 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'opml' | 'bible_md';

const FORMAT_OPTIONS: ReadonlyArray<{
  id: ExportFormatId;
  title: string;
  desc: string;
  icon: typeof FileText;
}> = [
  {
    id: 'md',
    title: 'Markdown (.md)',
    desc: '保留卷/章层级与结构标记，适合备份、Git 管理或二次排版。',
    icon: FileCode2
  },
  {
    id: 'txt',
    title: '纯文本 (.txt)',
    desc: '纯净去格式阅读稿，支持按章拆包与段首全角缩进，适配番茄/起点/飞卢后台。',
    icon: FileText
  },
  {
    id: 'epub',
    title: 'EPUB 3 电子书 (.epub)',
    desc: '含封面图、分卷嵌套目录 (nav.xhtml + toc.ncx) 与卷扉页。',
    icon: BookOpen
  },
  {
    id: 'docx',
    title: 'Word 文稿 (.docx)',
    desc: '标准 OOXML 格式，含标题层级与中文首行缩进，适合投稿或编辑批注。',
    icon: FileText
  },
  {
    id: 'pdf',
    title: 'PDF 排印版 (.pdf)',
    desc: 'Electron 原生矢量排版引擎渲染，含封面页、卷扉页与中文衬线体分页。',
    icon: FileText
  },
  {
    id: 'opml',
    title: 'Scrivener / 大纲 (.opml)',
    desc: 'OPML 2.0 树状卷章大纲格式，可直接导入 Scrivener、幕布或 Workflowy。',
    icon: FileCode2
  },
  {
    id: 'bible_md',
    title: '全书设定圣经（Bible · .md）',
    desc: '零 Token 汇总世界观、总纲、卷章、角色快照、世界书与伏笔时间线。',
    icon: BookMarked
  }
];

const MAX_COVER_BYTES = 10 * 1024 * 1024;

export function ExportModal() {
  const showExportModal = useAppStore((s) => s.showExportModal);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);
  const pushToast = useAppStore((s) => s.pushToast);
  const bookState = useWorkspaceStore((s) => s.bookState);
  const coverInputRef = useRef<HTMLInputElement | null>(null);

  const [format, setFormat] = useState<ExportFormatId>('md');
  const [volumeId, setVolumeId] = useState<string>('');
  const [splitByVolume, setSplitByVolume] = useState(false);
  const [splitByChapter, setSplitByChapter] = useState(false);
  const [indentParagraphs, setIndentParagraphs] = useState(true);
  const [platformPreset, setPlatformPreset] = useState<ExportPlatformPreset>('standard');
  const [includeUnwrittenOutline, setIncludeUnwrittenOutline] = useState(false);
  const [authorName, setAuthorName] = useState('');
  const [coverFileName, setCoverFileName] = useState<string | null>(null);
  const [coverBase64, setCoverBase64] = useState<string | null>(null);
  const [coverMimeType, setCoverMimeType] = useState<'image/png' | 'image/jpeg' | null>(null);
  const [aiCoverPreviewBase64, setAiCoverPreviewBase64] = useState<string | null>(null);
  const [isGeneratingCover, setIsGeneratingCover] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [lastResult, setLastResult] = useState<{
    fileName: string;
    format: ExportFormatId;
    chapterCount: number;
    totalWords: number;
    byteLength: number;
    volumeCount?: number;
    fileCount?: number;
    isArchive?: boolean;
    bibleStats?: ManuscriptExportResult['bibleStats'];
    preflightWarnings?: ExportPreflightWarning[];
  } | null>(null);

  useEffect(() => {
    setVolumeId('');
    setSplitByVolume(false);
    setSplitByChapter(false);
    setIndentParagraphs(true);
    setPlatformPreset('standard');
    setCoverFileName(null);
    setCoverBase64(null);
    setCoverMimeType(null);
    setLastResult(null);
  }, [bookState?.book.id]);

  if (!showExportModal || !bookState) {
    return null;
  }

  const handleSelectFormat = (next: ExportFormatId) => {
    setFormat(next);
    if (next !== 'txt') {
      setSplitByChapter(false);
    }
    if (next === 'bible_md') {
      setSplitByVolume(false);
      setSplitByChapter(false);
    }
  };

  const handleCoverPick = async (file: File) => {
    if (file.size > MAX_COVER_BYTES) {
      pushToast('warn', '封面图片不能超过 10MB');
      return;
    }
    const lower = file.name.toLowerCase();
    const mimeType: 'image/png' | 'image/jpeg' | null =
      file.type === 'image/png' || lower.endsWith('.png')
        ? 'image/png'
        : file.type === 'image/jpeg' || lower.endsWith('.jpg') || lower.endsWith('.jpeg')
          ? 'image/jpeg'
          : null;
    if (!mimeType) {
      pushToast('warn', '封面仅支持 PNG 或 JPEG 图片');
      return;
    }
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      setCoverBase64(uint8ArrayToBase64(buf));
      setCoverMimeType(mimeType);
      setCoverFileName(file.name);
      pushToast('info', `已载入自定义封面：${file.name}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      if (coverInputRef.current) coverInputRef.current.value = '';
    }
  };

  const handleGenerateAiCover = async () => {
    setIsGeneratingCover(true);
    try {
      const res = await getApi().generateImageAsset({
        kind: 'cover',
        prompt: `${bookState.book.title}，${bookState.book.genrePreset}小说封面，电影感构图`,
        title: bookState.book.title,
        subtitle: authorName.trim() || 'AI 小说工厂'
      });
      if (res.mimeType === 'image/png') {
        setCoverBase64(res.base64);
        setCoverMimeType('image/png');
        setCoverFileName('ai-generated-cover.png');
        setAiCoverPreviewBase64(null);
      } else {
        setAiCoverPreviewBase64(res.base64);
      }
      pushToast(res.usedFallback ? 'info' : 'ok', res.note);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsGeneratingCover(false);
    }
  };

  const handleClearCover = () => {
    setCoverFileName(null);
    setCoverBase64(null);
    setCoverMimeType(null);
    setAiCoverPreviewBase64(null);
    if (coverInputRef.current) coverInputRef.current.value = '';
  };

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const result = await getApi().exportManuscript({
        bookId: bookState.book.id,
        format,
        ...(format !== 'bible_md' && volumeId ? { volumeId } : {}),
        ...(format !== 'bible_md' ? { includeUnwrittenOutline } : {}),
        ...(format !== 'bible_md' && splitByVolume ? { splitByVolume: true } : {}),
        ...(format === 'txt' && splitByChapter ? { splitByChapter: true } : {}),
        ...(format === 'txt' ? { indentParagraphs, platformPreset } : {}),
        ...(authorName.trim() ? { authorName: authorName.trim() } : {}),
        ...(format === 'epub' && coverBase64 && coverMimeType
          ? { coverImageBase64: coverBase64, coverImageMimeType: coverMimeType }
          : {})
      });
      triggerBase64Download(result.contentBase64, result.fileName, result.mimeType);
      setLastResult({
        fileName: result.fileName,
        format: result.format,
        chapterCount: result.chapterCount,
        totalWords: result.totalWords,
        byteLength: result.byteLength,
        volumeCount: result.volumeCount,
        fileCount: result.fileCount,
        isArchive: result.isArchive,
        bibleStats: result.bibleStats,
        preflightWarnings: result.preflightWarnings
      });
      if (result.format === 'bible_md') {
        const stats = result.bibleStats;
        pushToast(
          'ok',
          `已导出设定圣经 ${result.fileName}` +
            (stats ? `（${stats.characterCount} 角色 · ${stats.loreCount} 词条 · ${stats.foreshadowingCount} 伏笔）` : '')
        );
      } else if (result.isArchive) {
        pushToast(
          'ok',
          `已打包导出 ${result.fileName}（${result.fileCount ?? 0} 个文件 · ${result.chapterCount} 章）`
        );
      } else {
        pushToast(
          'ok',
          `已导出 ${result.fileName}（${result.chapterCount} 章 · 约 ${result.totalWords} 字）`
        );
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div
      className="animate-nf-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: 'var(--backdrop-scrim)' }}
      role="dialog"
      aria-modal="true"
      aria-label="导出全书书稿"
    >
      <div
        className="nf-panel animate-nf-modal max-h-[90vh] w-full max-w-lg space-y-4 overflow-y-auto p-5"
        style={{
          background: 'var(--bg-surface-elevated)',
          boxShadow: 'var(--shadow-float)'
        }}
      >
        <header className="flex items-start justify-between">
          <div>
            <h2 className="text-[15px] font-semibold tracking-[-0.01em]">
              导出书稿 · 《{bookState.book.title}》
            </h2>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
              从 SQLite 当前采纳版本导出，支持网文分章 TXT 包、EPUB 3 与设定圣经
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowExportModal(false)}
            className="nf-btn-ghost inline-flex h-7 w-7 items-center justify-center"
            aria-label="关闭导出弹窗"
          >
            <X size={16} />
          </button>
        </header>

        <div className="space-y-1.5">
          {FORMAT_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const active = format === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => handleSelectFormat(opt.id)}
                data-testid={`export-format-${opt.id}`}
                className="flex w-full items-start gap-3 rounded-md border px-3 py-2.5 text-left transition-colors duration-150"
                style={{
                  borderColor: active ? 'var(--accent-border)' : 'var(--border-subtle)',
                  background: active ? 'var(--bg-surface-active)' : 'transparent'
                }}
              >
                <Icon
                  size={16}
                  strokeWidth={1.6}
                  className="mt-0.5 shrink-0"
                  style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                />
                <div>
                  <div className="text-[13px] font-medium">{opt.title}</div>
                  <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                    {opt.desc}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {format !== 'bible_md' && (
            <div className="space-y-1">
              <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                导出范围
              </label>
              <select
                className="nf-input w-full px-2.5 py-1.5 text-[12.5px]"
                value={volumeId}
                onChange={(e) => setVolumeId(e.target.value)}
                data-testid="export-volume-select"
              >
                <option value="">全书所有卷 ({bookState.volumes.length} 卷)</option>
                {bookState.volumes.map((v) => (
                  <option key={v.id} value={v.id}>
                    第{v.volumeIndex}卷 {v.title}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className={`space-y-1 ${format === 'bible_md' ? 'sm:col-span-2' : ''}`}>
            <label className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
              作者署名（可选）
            </label>
            <input
              className="nf-input w-full px-2.5 py-1.5 text-[12.5px]"
              placeholder="默认：AI Novel Factory"
              value={authorName}
              onChange={(e) => setAuthorName(e.target.value)}
              data-testid="export-author-input"
            />
          </div>
        </div>

        {format !== 'bible_md' && (
          <div
            className="flex flex-col gap-2 text-[12px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {format === 'txt' && (
              <div
                className="flex flex-col gap-2.5 rounded-md border px-3 py-2.5"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
              >
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                    网文平台排版预设
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                    {EXPORT_PLATFORM_PRESET_LIST.map((preset) => {
                      const active = platformPreset === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          data-testid={`export-preset-${preset.id}`}
                          title={preset.description}
                          onClick={() => {
                            setPlatformPreset(preset.id);
                            setIndentParagraphs(preset.defaultIndentParagraphs);
                          }}
                          className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                            active ? 'nf-btn-primary' : 'nf-btn-secondary'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    {EXPORT_PLATFORM_PRESETS[platformPreset].description}
                  </p>
                </div>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={splitByChapter}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setSplitByChapter(next);
                      if (next) setSplitByVolume(false);
                    }}
                    data-testid="export-split-chapter-checkbox"
                    className="nf-checkbox h-3.5 w-3.5"
                  />
                  按章拆分 TXT 压缩包（.zip 清单 + 单章独立 TXT，适配网文后台）
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={indentParagraphs}
                    onChange={(e) => setIndentParagraphs(e.target.checked)}
                    data-testid="export-indent-paragraphs-checkbox"
                    className="nf-checkbox h-3.5 w-3.5"
                  />
                  段首两格全角空格缩进（首行空两字）
                </label>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={splitByVolume}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setSplitByVolume(next);
                    if (next) setSplitByChapter(false);
                  }}
                  data-testid="export-split-volume-checkbox"
                  className="nf-checkbox h-3.5 w-3.5"
                />
                按卷拆包导出 (.zip 清单 + 单卷独立文件)
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeUnwrittenOutline}
                  onChange={(e) => setIncludeUnwrittenOutline(e.target.checked)}
                  data-testid="export-include-outline-checkbox"
                  className="nf-checkbox h-3.5 w-3.5"
                />
                包含未生成正文的细纲占位
              </label>
            </div>
          </div>
        )}

        {format === 'epub' && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
          >
            <div className="min-w-0">
              <div className="font-medium">EPUB 封面图</div>
              <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {coverFileName
                  ? `已选自定义封面：${coverFileName}`
                  : '默认自动生成体裁配色典雅封面 PNG + 书名扉页'}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                ref={coverInputRef}
                type="file"
                accept="image/png,image/jpeg,.png,.jpg,.jpeg"
                className="sr-only"
                data-testid="export-cover-file-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleCoverPick(file);
                }}
              />
              <button
                type="button"
                disabled={isGeneratingCover}
                onClick={() => void handleGenerateAiCover()}
                data-testid="export-generate-ai-cover-btn"
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <Sparkles size={12} />
                {isGeneratingCover ? '生成中…' : 'AI 封面'}
              </button>
              <button
                type="button"
                onClick={() => coverInputRef.current?.click()}
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <ImagePlus size={12} />
                {coverFileName ? '更换' : '上传封面'}
              </button>
              {aiCoverPreviewBase64 && (
                <img
                  src={`data:image/svg+xml;base64,${aiCoverPreviewBase64}`}
                  alt="AI 封面版式预览"
                  className="h-10 w-7 rounded border object-cover"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              )}
              {coverFileName && (
                <button
                  type="button"
                  onClick={handleClearCover}
                  className="nf-btn-ghost p-1 text-[11px]"
                  aria-label="清除自定义封面"
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          </div>
        )}

        {lastResult && (
          <div className="space-y-2">
            <div
              className="rounded-md px-3 py-2 text-xs"
              style={{ background: 'var(--status-ok-soft)', color: 'var(--status-ok)' }}
              data-testid="export-result-summary"
            >
              已导出：{lastResult.fileName}
              {lastResult.format === 'bible_md' && lastResult.bibleStats
                ? ` · ${lastResult.bibleStats.characterCount} 角色 · ${lastResult.bibleStats.loreCount} 词条 · ${lastResult.bibleStats.foreshadowingCount} 伏笔 · ${lastResult.bibleStats.timelineCount} 事件`
                : lastResult.isArchive
                  ? ` · ${lastResult.fileCount ?? 0} 个文件 · ${lastResult.chapterCount} 章`
                  : ` · ${lastResult.chapterCount} 章 · 约 ${lastResult.totalWords} 字`}
              {' · '}
              {(lastResult.byteLength / 1024).toFixed(1)} KB
            </div>
            {lastResult.preflightWarnings && lastResult.preflightWarnings.length > 0 && (
              <div
                className="max-h-28 space-y-1 overflow-y-auto rounded-md border px-3 py-2 text-[11px]"
                style={{
                  borderColor: 'color-mix(in srgb, var(--status-warn) 35%, transparent)',
                  background: 'var(--status-warn-soft)',
                  color: 'var(--status-warn)'
                }}
                data-testid="export-preflight-warnings"
              >
                <div className="font-medium">
                  格式自检提示（{lastResult.preflightWarnings.length} 项，不阻塞导出）：
                </div>
                {lastResult.preflightWarnings.slice(0, 6).map((w, i) => (
                  <div key={`${w.chapterIndex}-${w.kind}-${i}`}>• {w.message}</div>
                ))}
                {lastResult.preflightWarnings.length > 6 && (
                  <div>… 另有 {lastResult.preflightWarnings.length - 6} 项提示</div>
                )}
              </div>
            )}
          </div>
        )}

        <footer
          className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <button
            type="button"
            disabled={isExporting}
            data-testid="export-git-mirror-btn"
            onClick={() => {
              void (async () => {
                setIsExporting(true);
                try {
                  const res = await getApi().exportGitMirror({ bookId: bookState.book.id });
                  triggerBase64Download(res.contentBase64, res.fileName, res.mimeType);
                  pushToast('ok', `已导出 Git 明文镜像 ${res.fileName}（${res.fileCount ?? 0} 个文件）`);
                } catch (err) {
                  pushToast('danger', err instanceof Error ? err.message : String(err));
                } finally {
                  setIsExporting(false);
                }
              })();
            }}
            className="nf-btn-ghost px-2.5 py-1.5 text-xs"
          >
            Git 明文镜像 (.zip)
          </button>
          <div className="flex gap-2">
          <button
            type="button"
            className="nf-btn-secondary px-3.5 py-1.5 text-[12.5px]"
            onClick={() => setShowExportModal(false)}
          >
            取消
          </button>
          <button
            type="button"
            disabled={isExporting}
            onClick={() => void handleExport()}
            data-testid="confirm-export-btn"
            className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-[12.5px]"
          >
            <Download size={14} />
            {isExporting ? '正在打包…' : '生成并导出'}
          </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
