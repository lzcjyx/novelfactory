import { useEffect, useRef, useState } from 'react';
import { BookOpen, Download, FileCode2, FileText, ImagePlus, Trash2, X } from 'lucide-react';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { triggerBase64Download, uint8ArrayToBase64 } from './download';

const FORMAT_OPTIONS: ReadonlyArray<{
  id: 'md' | 'txt' | 'epub';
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
    desc: '纯净去格式阅读稿，适合导入网文平台或电子阅读器。',
    icon: FileText
  },
  {
    id: 'epub',
    title: 'EPUB 3 电子书 (.epub)',
    desc: '含封面图、分卷嵌套目录 (nav.xhtml + toc.ncx) 与卷扉页。',
    icon: BookOpen
  }
];

const MAX_COVER_BYTES = 10 * 1024 * 1024;

export function ExportModal() {
  const showExportModal = useAppStore((s) => s.showExportModal);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);
  const pushToast = useAppStore((s) => s.pushToast);
  const bookState = useWorkspaceStore((s) => s.bookState);
  const coverInputRef = useRef<HTMLInputElement | null>(null);

  const [format, setFormat] = useState<'md' | 'txt' | 'epub'>('md');
  const [volumeId, setVolumeId] = useState<string>('');
  const [splitByVolume, setSplitByVolume] = useState(false);
  const [includeUnwrittenOutline, setIncludeUnwrittenOutline] = useState(false);
  const [authorName, setAuthorName] = useState('');
  const [coverFileName, setCoverFileName] = useState<string | null>(null);
  const [coverBase64, setCoverBase64] = useState<string | null>(null);
  const [coverMimeType, setCoverMimeType] = useState<'image/png' | 'image/jpeg' | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [lastResult, setLastResult] = useState<{
    fileName: string;
    chapterCount: number;
    totalWords: number;
    byteLength: number;
    volumeCount?: number;
    isArchive?: boolean;
  } | null>(null);

  useEffect(() => {
    setVolumeId('');
    setSplitByVolume(false);
    setCoverFileName(null);
    setCoverBase64(null);
    setCoverMimeType(null);
    setLastResult(null);
  }, [bookState?.book.id]);

  if (!showExportModal || !bookState) {
    return null;
  }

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

  const handleClearCover = () => {
    setCoverFileName(null);
    setCoverBase64(null);
    setCoverMimeType(null);
    if (coverInputRef.current) coverInputRef.current.value = '';
  };

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const result = await getApi().exportManuscript({
        bookId: bookState.book.id,
        format,
        ...(volumeId ? { volumeId } : {}),
        includeUnwrittenOutline,
        ...(splitByVolume ? { splitByVolume: true } : {}),
        ...(authorName.trim() ? { authorName: authorName.trim() } : {}),
        ...(format === 'epub' && coverBase64 && coverMimeType
          ? { coverImageBase64: coverBase64, coverImageMimeType: coverMimeType }
          : {})
      });
      triggerBase64Download(result.contentBase64, result.fileName, result.mimeType);
      setLastResult({
        fileName: result.fileName,
        chapterCount: result.chapterCount,
        totalWords: result.totalWords,
        byteLength: result.byteLength,
        volumeCount: result.volumeCount,
        isArchive: result.isArchive
      });
      pushToast(
        'ok',
        result.isArchive
          ? `已分卷导出 ${result.fileName}（${result.volumeCount ?? 0} 卷 · ${result.chapterCount} 章）`
          : `已导出 ${result.fileName}（${result.chapterCount} 章 · 约 ${result.totalWords} 字）`
      );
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
              从 SQLite 当前采纳版本导出，支持分卷拆包与 EPUB 3 封面目录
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
                onClick={() => setFormat(opt.id)}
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
          <div className="space-y-1">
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

        <div
          className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={splitByVolume}
              onChange={(e) => setSplitByVolume(e.target.checked)}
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
                onClick={() => coverInputRef.current?.click()}
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <ImagePlus size={12} />
                {coverFileName ? '更换' : '上传封面'}
              </button>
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
          <div
            className="rounded-md px-3 py-2 text-xs"
            style={{ background: 'var(--status-ok-soft)', color: 'var(--status-ok)' }}
            data-testid="export-result-summary"
          >
            已导出：{lastResult.fileName}
            {lastResult.isArchive ? ` · ${lastResult.volumeCount ?? 0} 卷` : ''} ·{' '}
            {lastResult.chapterCount} 章 · 约 {lastResult.totalWords} 字 ·{' '}
            {(lastResult.byteLength / 1024).toFixed(1)} KB
          </div>
        )}

        <footer
          className="flex justify-end gap-2 border-t pt-3"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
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
        </footer>
      </div>
    </div>
  );
}
