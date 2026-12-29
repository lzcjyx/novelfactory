import { useEffect, useRef, useState } from 'react';
import { Dna, Download, Package, Sparkles, Trash2, Upload } from 'lucide-react';
import type { NarrativeDnaSkillPack, StyleSkillPackRecord } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { triggerBase64Download, uint8ArrayToBase64 } from '@renderer/components/download';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

function parsePackSafe(raw: string): NarrativeDnaSkillPack | null {
  try {
    return JSON.parse(raw) as NarrativeDnaSkillPack;
  } catch {
    return null;
  }
}

export function NarrativeDnaPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [packs, setPacks] = useState<StyleSkillPackRecord[]>([]);
  const [name, setName] = useState('');
  const [sourceTitle, setSourceTitle] = useState('');
  const [genreHint, setGenreHint] = useState('');
  const [sourceText, setSourceText] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const skillInputRef = useRef<HTMLInputElement | null>(null);

  const loadPacks = async () => {
    try {
      const list = await getApi().listStyleSkillPacks();
      setPacks(list);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    void loadPacks();
  }, []);

  if (!bookId) {
    return null;
  }

  const handleDeconstruct = async () => {
    if (!name.trim() || !sourceTitle.trim() || sourceText.trim().length < 60) {
      pushToast('warn', '请填写技能包名称、源书名，并粘贴至少 60 字参考文本');
      return;
    }
    setIsBusy(true);
    try {
      await getApi().deconstructNarrativeDna({
        name: name.trim(),
        sourceTitle: sourceTitle.trim(),
        genreHint: genreHint.trim() || undefined,
        sourceText,
        useLlm: false,
        bookId
      });
      setName('');
      setSourceTitle('');
      setSourceText('');
      await loadPacks();
      pushToast('ok', '已完成零 Token 拆书指纹提取并保存技能包');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleMount = async (packId: string) => {
    setIsBusy(true);
    try {
      const res = await getApi().mountStyleSkillPackToBook({ bookId, packId });
      await refreshActiveBook();
      pushToast(
        'ok',
        `已挂载 DNA 技能包：新增 ${res.addedSamples} 条样章，合并 ${res.mergedBannedPhrases} 条禁词`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDelete = async (packId: string) => {
    setIsBusy(true);
    try {
      await getApi().deleteStyleSkillPack({ packId });
      await loadPacks();
      pushToast('ok', '已删除 DNA 技能包');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleExport = async (packId: string) => {
    try {
      const res = await getApi().exportStyleSkillPackJson({ packId });
      await navigator.clipboard?.writeText(res.json);
      pushToast('ok', `已复制 ${res.suggestedFileName} JSON 到剪贴板`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleExportAnfSkill = async (packId: string) => {
    try {
      const res = await getApi().exportAnfSkillPack({ packId, bookId });
      triggerBase64Download(res.base64, res.fileName, 'application/zip');
      pushToast('ok', `已导出 ${res.fileName}（${Math.max(1, Math.round(res.byteLength / 1024))} KB）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleImportAnfSkill = async (file: File) => {
    setIsBusy(true);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const res = await getApi().importAnfSkillPack({
        base64: uint8ArrayToBase64(buf),
        mergeBannedPhrases: true
      });
      await loadPacks();
      pushToast(
        'ok',
        `已导入 .anfskill《${res.pack.name}》（合并禁词 ${res.mergedBannedPhrases} · 模板 ${res.importedPromptCount}）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
      if (skillInputRef.current) skillInputRef.current.value = '';
    }
  };

  return (
    <section
      className="space-y-3 rounded-lg border p-4"
      style={{
        borderColor: 'var(--border-subtle)',
        backgroundColor: 'var(--bg-elevated)'
      }}
      data-testid="narrative-dna-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Dna size={15} style={{ color: 'var(--accent-primary)' }} />
          <h3 className="text-sm font-semibold">Narrative DNA 拆书技能包</h3>
          <Badge tone="neutral">支持超 48k 字分块 · 零 Token 离线提取</Badge>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="技能包名称（如：冷硬仙侠节奏）"
          data-testid="dna-name-input"
          className="nf-input px-2.5 py-1.5 text-xs"
        />
        <input
          value={sourceTitle}
          onChange={(e) => setSourceTitle(e.target.value)}
          placeholder="参考作品名"
          data-testid="dna-source-title-input"
          className="nf-input px-2.5 py-1.5 text-xs"
        />
        <input
          value={genreHint}
          onChange={(e) => setGenreHint(e.target.value)}
          placeholder="题材标签（可选）"
          className="nf-input px-2.5 py-1.5 text-xs"
        />
      </div>

      <textarea
        value={sourceText}
        onChange={(e) => setSourceText(e.target.value)}
        placeholder="粘贴参考作品全文或分卷文本（自动按章/滑动窗口分块统计句长分布、对话比、开篇抓力与代表样章）"
        rows={4}
        data-testid="dna-source-text-input"
        className="nf-input w-full resize-y px-2.5 py-2 text-xs leading-relaxed"
      />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <input
          ref={skillInputRef}
          type="file"
          accept=".anfskill,.zip"
          className="sr-only"
          data-testid="anfskill-import-input"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleImportAnfSkill(f);
          }}
        />
        <button
          type="button"
          disabled={isBusy}
          onClick={() => skillInputRef.current?.click()}
          className="nf-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs"
          data-testid="anfskill-import-btn"
        >
          <Upload size={12} />
          导入 .anfskill
        </button>
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void handleDeconstruct()}
          data-testid="dna-extract-btn"
          className="nf-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
        >
          <Sparkles size={12.5} />
          提取 DNA 技能包
        </button>
      </div>

      {packs.length > 0 && (
        <div className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
          {packs.map((rec) => {
            const parsed = parsePackSafe(rec.packJson);
            return (
              <div
                key={rec.id}
                data-testid={`dna-pack-card-${rec.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
                style={{
                  borderColor: 'var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface)'
                }}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-xs font-medium">{rec.name}</span>
                    {rec.genreHint && <Badge tone="accent">{rec.genreHint}</Badge>}
                  </div>
                  {parsed && (
                    <p
                      className="text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {parsed.fingerprint.chunkCount} 块 · {parsed.fingerprint.totalChars} 字 · 均句{' '}
                      {parsed.fingerprint.avgSentenceLength}（σ={parsed.fingerprint.sentenceLengthStdDev}）· 对话{' '}
                      {Math.round(parsed.fingerprint.dialogueRatio * 100)}% · 样章 {parsed.samples.length} 条
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleMount(rec.id)}
                    data-testid={`dna-mount-btn-${rec.id}`}
                    className="nf-btn-secondary px-2 py-1 text-[11px]"
                  >
                    挂载到本书
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportAnfSkill(rec.id)}
                    className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                    title="导出 .anfskill 单文件 ZIP 分享包"
                    data-testid={`dna-export-anfskill-btn-${rec.id}`}
                  >
                    <Package size={11.5} />
                    .anfskill
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExport(rec.id)}
                    className="nf-btn-ghost inline-flex items-center gap-1 px-2 py-1 text-[11px]"
                    title="复制 JSON"
                  >
                    <Download size={11.5} />
                    导出
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleDelete(rec.id)}
                    className="nf-btn-ghost inline-flex items-center px-1.5 py-1 text-[11px]"
                    title="删除"
                  >
                    <Trash2 size={11.5} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
