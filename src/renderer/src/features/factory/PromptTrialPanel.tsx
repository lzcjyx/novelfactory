import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Calculator, Check, Columns2, LoaderCircle, Play, Split, Square, TextSearch } from 'lucide-react';
import type { PromptPresetId } from '@shared/types/domain';
import type {
  PromptTrialPreview, PromptTrialRef, PromptTrialResult, TrialOutcome, TrialSource, TrialTemplate
} from '@shared/contracts/promptTrial';
import { Badge } from '@renderer/components/Badge';
import { DiffViewer } from '@renderer/components/DiffViewer';
import { PlantEvidenceList } from '@renderer/components/PlantEvidenceList';
import { ContinuityLeads } from '@renderer/components/ContinuityLeads';
import { EMPTY_CHAPTERS } from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { SectionHeading } from './factoryShared';

type Side = 'a' | 'b';
const sides: readonly Side[] = ['a', 'b'];
const muted = { color: 'var(--text-muted)' };
const rail = { borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' };
const secondary = 'nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs';
const primary = 'nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs';
const usd = (value: number | null) => value === null ? '费用未知' : `$${value.toFixed(6)}`;
const message = (err: unknown) => err instanceof Error ? err.message : String(err);

interface TrialProps {
  bookId: string;
  bookTitle: string;
  inputBudgetTokens: number;
  draft: TrialTemplate;
  presets: ReadonlyArray<{ id: PromptPresetId; label: string }>;
  onClose: () => void;
  onAdopt: (versionNo: number) => Promise<void>;
}

function TrialColumn({ side, preview, result, busy, onAdopt }: {
  side: Side;
  preview: PromptTrialPreview;
  result: TrialOutcome;
  busy: boolean;
  onAdopt: () => void;
}) {
  const candidate = preview[side];
  const key = side.toUpperCase();
  const banned = result.ok ? result.banned.reduce((sum, h) => sum + h.count, 0) : 0;
  return (
    <article className="flex min-w-0 flex-col overflow-hidden rounded-lg border" style={rail} data-testid={`trial-result-${side}`}>
      <header className="flex min-h-[50px] flex-wrap items-center justify-between gap-1.5 border-b px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
        <div className="inline-flex items-center gap-2 text-xs font-semibold">
          <Badge tone={side === 'a' ? 'info' : 'accent'}>{key}</Badge>{candidate.label}
        </div>
        {result.ok && (candidate.active ? <Badge tone="ok">本书生效中</Badge> : (
          <button type="button" className={secondary} disabled={busy || result.truncated} onClick={onAdopt}>
            <Check size={12} />采纳 {key} 为本书模板
          </button>
        ))}
      </header>
      {result.ok ? (
        <>
          <dl className="grid grid-cols-4 gap-2 px-3.5 pt-3 text-[11px]">
            {[
              ['字数', result.words], ['平均句长', result.avgSentenceLength.toFixed(1)],
              ['对话占比', `${(result.dialogueRatio * 100).toFixed(1)}%`], ['禁词命中', `${banned} 次`]
            ].map(([label, value]) => (
              <div key={label}>
                <dt style={muted}>{label}</dt>
                <dd className="font-mono-data mt-0.5 text-[14px] font-semibold">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="flex flex-wrap gap-x-3 gap-y-1 break-all px-3.5 py-2 text-[11px]" style={muted}>
            <span>{result.model}</span><span>{result.inputTokens} 入 / {result.outputTokens} 出</span>
            <span>{(result.elapsedMs / 1000).toFixed(1)} 秒</span><span>{usd(result.costUsd)}</span>
          </div>
          <p className="px-3.5 pb-2 text-[11px] break-words" style={{ color: banned ? 'var(--status-warn)' : 'var(--status-ok)' }}>
            {banned ? result.banned.map((hit) => `${hit.phrase} × ${hit.count}`).join('、') : '未命中禁词'}
          </p>
          <div className="px-3.5">
            <PlantEvidenceList rows={result.plantEvidence} />
            <ContinuityLeads rows={result.continuitySignals} />
          </div>
          {result.truncated && <p className="px-3.5 pb-2 text-xs" style={{ color: 'var(--status-warn)' }}>输出已截断，不能采纳。</p>}
          <div className="pane-scroll font-serif-prose max-h-96 min-h-40 flex-1 overflow-auto border-t p-4 text-[14px] leading-loose whitespace-pre-wrap [overflow-wrap:anywhere]"
            style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}>{result.prose}</div>
        </>
      ) : (
        <div className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2 p-5 text-center text-xs">
          <Badge tone="danger">{key} 未完成</Badge>
          <p>{result.error}</p><p style={muted}>{usd(result.costUsd)} · 未重试或切换模型</p>
        </div>
      )}
    </article>
  );
}

export function PromptTrialPanel(props: TrialProps) {
  const { bookId, draft, inputBudgetTokens } = props;
  const chapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const selected = useWorkspaceStore((s) => s.selectedChapterId);
  const refreshUsage = useWorkspaceStore((s) => s.refreshUsage);
  const [chapterId, setChapterId] = useState(() => chapters.find((ch) => ch.id === selected)?.id ?? chapters[0]?.id ?? '');
  const [choices, setChoices] = useState<Record<Side, TrialSource>>({
    a: 'draft', b: draft.presetId === 'fanqie_fast' ? 'qidian_heavy' : 'fanqie_fast'
  });
  const [preview, setPreview] = useState<PromptTrialPreview | null>(null);
  const [result, setResult] = useState<PromptTrialResult | null>(null);
  const [busy, setBusy] = useState<'prepare' | 'run' | 'cancel' | 'adopt' | null>(null);
  const [error, setError] = useState('');
  const [showDiff, setShowDiff] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const snapshot = useRef<PromptTrialRef | null>(null);
  const mounted = useRef(true);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    mounted.current = true;
    panel.current?.scrollIntoView({ block: 'start' });
    return () => {
      mounted.current = false;
      if (snapshot.current) void getApi().cancelPromptTrial(snapshot.current).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (busy !== 'run') return;
    const start = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  const reset = async () => {
    const ref = snapshot.current;
    if (!ref) return;
    setBusy('cancel');
    try {
      await getApi().cancelPromptTrial(ref);
      snapshot.current = null;
      setPreview(null);
      setResult(null);
      setShowDiff(false);
      setError(busy === 'run' ? '试跑已取消。已发送的请求仍可能计费。' : '');
    } catch (err) { setError(message(err)); }
    finally { setBusy(null); }
  };

  const prepare = async () => {
    setBusy('prepare');
    setError('');
    try {
      const quote = await getApi().preparePromptTrial({
        bookId, chapterId, inputBudgetTokens, ...choices,
        ...(Object.values(choices).includes('draft') ? { draft } : {})
      });
      const ref = { bookId, trialId: quote.trialId };
      if (!mounted.current) { await getApi().cancelPromptTrial(ref); return; }
      snapshot.current = ref;
      setPreview(quote);
    } catch (err) { setError(message(err)); }
    finally { setBusy(null); }
  };

  const run = async () => {
    const ref = snapshot.current;
    if (!ref || busy) return;
    setElapsed(0);
    setBusy('run');
    setError('');
    try {
      const response = await getApi().runPromptTrial({ ...ref, confirmed: true });
      if (snapshot.current !== ref || !mounted.current) return;
      if (response.cancelled) {
        setPreview(null);
        snapshot.current = null;
        setError('试跑已取消或超时，已发送的请求仍可能计费。');
        setBusy(null);
      } else setResult(response);
    } catch (err) {
      if (snapshot.current === ref) {
        await reset();
        setError(message(err));
      }
    } finally {
      if (snapshot.current === ref) setBusy(null);
      void refreshUsage().catch(() => {});
    }
  };

  const adopt = async (side: Side) => {
    if (!snapshot.current || busy) return;
    setBusy('adopt');
    try {
      const saved = await getApi().adoptPromptTrial({ ...snapshot.current, side });
      snapshot.current = null;
      await props.onAdopt(saved.versionNo);
    } catch (err) { setError(message(err)); }
    finally { setBusy(null); }
  };

  const running = busy === 'run' || busy === 'cancel';
  const options = [{ id: 'draft', label: '编辑区草稿（含未保存修改）' }, { id: 'active', label: '本书生效版' }, ...props.presets];
  return (
    <section className="nf-panel min-w-0 scroll-mt-4 space-y-4 p-5" ref={panel} data-testid="prompt-trial-panel">
      <SectionHeading icon={Split} title="同章 A/B 试跑"
        description={`《${props.bookTitle}》 · 只比较写手模板，不修改正文、记忆或批跑队列。`}
        right={<button type="button" className={secondary} disabled={busy !== null} onClick={props.onClose}>
          <ArrowLeft size={13} />返回编辑
        </button>}
      />
      {!chapters.length ? (
        <p className="py-4 text-center text-xs" style={muted}>请先在策划向导中创建章节并填写细纲。</p>
      ) : !preview ? (
        <>
          <div className="grid min-w-0 gap-3 md:grid-cols-3">
            <label className="min-w-0 space-y-1.5 text-xs">
              <span>试跑章节</span>
              <select className="nf-input w-full px-2 py-2" value={chapterId} disabled={!!busy} aria-label="试跑章节" onChange={(e) => setChapterId(e.target.value)}>
                {chapters.map((c) => <option key={c.id} value={c.id}>第 {c.chapterIndex} 章 · {c.title}</option>)}
              </select>
            </label>
            {sides.map((s) => (
              <label key={s} className="min-w-0 space-y-1.5 text-xs">
                <span>模板 {s.toUpperCase()}</span>
                <select className="nf-input w-full px-2 py-2" value={choices[s]} disabled={!!busy} aria-label={`模板 ${s.toUpperCase()}`}
                  onChange={(e) => setChoices({ ...choices, [s]: e.target.value as TrialSource })}>
                  {options.map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
                </select>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11.5px]" style={muted}>只在本地读取已保存的章节和设定。估算不发起模型请求。</p>
            <button type="button" className={primary} disabled={!!busy || !chapterId} onClick={() => void prepare()}>
              <Calculator size={13} />{busy ? '装配中…' : '预览与估价'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="min-w-0 space-y-1.5 break-words">
              <h3 className="text-sm font-semibold">第 {preview.chapterIndex} 章 · {preview.chapterTitle}</h3>
              <p style={muted}>
                {preview.versionNo === null ? '尚无正文' : `当前正文 v${preview.versionNo}`} · 目标 {preview.targetWords} 字 · {preview.beatCount ? `${preview.beatCount} 个节拍` : '使用细纲'} · 本地检索 {preview.memoryCount} 条
              </p>
              <p className="break-all" style={muted}>{preview.provider} / {preview.model} · 温度 {preview.temperature ?? '默认'} · 思考 {preview.thinking ?? '默认'}</p>
            </div>
            {!running && <button type="button" className={secondary} disabled={!!busy} onClick={() => void reset()}>重新选择</button>}
          </div>
          {!result ? (
            <div className="space-y-3 rounded-lg border p-4 text-xs" style={rail} data-testid="trial-quote">
              <div className="grid grid-cols-2 gap-4">
                {sides.map((s) => (
                  <div key={s} className="flex flex-wrap items-center gap-2">
                    <Badge tone={s === 'a' ? 'info' : 'accent'}>{s.toUpperCase()}</Badge>
                    <strong>{preview[s].label}</strong><span style={muted}>约 {preview[s].inputTokens} 输入 Token</span>
                  </div>
                ))}
              </div>
              <p className="leading-relaxed" style={muted}>确认后将同一份章节上下文发送给上述供应商两次，每侧最多输出 {preview.maxOutputTokens} Token。仅生成单稿，不自动重试、换模型或返修。估价保留 15 分钟。</p>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
                <span style={{ color: preview.estimatedUsd === null ? 'var(--status-warn)' : 'var(--text-primary)' }}>
                  {preview.estimatedUsd === null ? '未匹配模型单价，费用未知，仍可能计费。' : `两次合计参考 ${usd(preview.estimatedUsd)}（按输出上限估算，非账单）`}
                </span>
                {running ? (
                  <div className="flex items-center gap-3" role="status">
                    <LoaderCircle className="animate-spin" size={14} />并行生成中 · {elapsed} 秒
                    <button type="button" className={secondary} disabled={busy === 'cancel'} onClick={() => void reset()}><Square size={11} />取消试跑</button>
                  </div>
                ) : (
                  <button type="button" className={primary} disabled={!!busy} onClick={() => void run()}><Play size={13} />确认并试跑两次</button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                <span style={muted}>仅保存本书写手模板，不应用整套预设，不保存试稿。结果可在 15 分钟内采纳。</span>
                {result.a.ok && result.b.ok && <button type="button" className={secondary} onClick={() => setShowDiff(!showDiff)}>
                  {showDiff ? <Columns2 size={13} /> : <TextSearch size={13} />}{showDiff ? '并排阅读' : '正文差异'}
                </button>}
              </div>
              {result.a.ok && result.b.ok && result.a.model !== result.b.model && (
                <p role="alert" className="text-xs" style={{ color: 'var(--status-warn)' }}>供应商回传的模型名不同，差异可能不只来自模板。</p>
              )}
              {showDiff && result.a.ok && result.b.ok ? (
                <div className="h-96 min-w-0" data-testid="trial-diff">
                  <DiffViewer beforeLabel="方案 A" afterLabel="方案 B" beforeText={result.a.prose} afterText={result.b.prose} />
                </div>
              ) : (
                <div className="grid min-w-0 grid-cols-2 gap-3">
                  {sides.map((s) => <TrialColumn key={s} side={s} preview={preview} result={result[s]} busy={!!busy} onAdopt={() => void adopt(s)} />)}
                </div>
              )}
            </>
          )}
        </>
      )}
      {error && <p role="alert" className="break-words text-xs" style={{ color: 'var(--status-warn)' }}>{error}</p>}
    </section>
  );
}
