import { useState } from 'react';
import { Activity, Ban, RefreshCw } from 'lucide-react';
import type { ExportPlatformPreset, StyleAuditV2Report } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

export function StyleAuditV2Panel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [platformPreset, setPlatformPreset] = useState<ExportPlatformPreset>('standard');
  const [recentLimit, setRecentLimit] = useState(30);
  const [report, setReport] = useState<StyleAuditV2Report | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [banningPhrase, setBanningPhrase] = useState<string | null>(null);

  if (!bookId) return null;

  const runScan = async () => {
    setIsScanning(true);
    try {
      const res = await getApi().auditStyleV2({
        bookId,
        recentChaptersLimit: recentLimit,
        platformPreset
      });
      setReport(res);
      pushToast('info', `已完成 ${res.scannedChapters.length} 章二阶文风与复读体检`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsScanning(false);
    }
  };

  const handleBan = async (phrase: string) => {
    setBanningPhrase(phrase);
    try {
      await getApi().addBannedPhrase({ bookId, phrase });
      await refreshActiveBook();
      setReport((prev) =>
        prev
          ? {
              ...prev,
              motifs: prev.motifs.map((m) =>
                m.phrase === phrase
                  ? { ...m, alreadyBanned: true, suggestedBan: false }
                  : m
              )
            }
          : prev
      );
      pushToast('ok', `已将「${phrase}」加入本书禁词黑名单`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setBanningPhrase(null);
    }
  };

  return (
    <section
      className="nf-panel space-y-4 p-4"
      data-testid="style-audit-v2-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-[13px] font-semibold">
            <Activity size={13.5} style={{ color: 'var(--text-muted)' }} />
            二阶文风指纹与跨章复读榜
          </h3>
          <p className="mt-0.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            零 Token 扫描隐性 AI 口癖（n-gram）、句长方差、对话比、长段密度与角色对白区分度
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            className="nf-input px-2 py-1 text-xs"
            value={platformPreset}
            onChange={(e) => setPlatformPreset(e.target.value as ExportPlatformPreset)}
            aria-label="平台节奏标尺"
          >
            <option value="standard">通用标尺</option>
            <option value="qidian">起点标尺</option>
            <option value="fanqie">番茄标尺</option>
            <option value="jinjiang">晋江标尺</option>
          </select>
          <select
            className="nf-input px-2 py-1 text-xs"
            value={recentLimit}
            onChange={(e) => setRecentLimit(Number(e.target.value))}
            aria-label="扫描最近章数"
          >
            <option value={10}>近 10 章</option>
            <option value={30}>近 30 章</option>
            <option value={100}>近 100 章</option>
          </select>
          <button
            type="button"
            disabled={isScanning}
            onClick={() => void runScan()}
            data-testid="run-style-audit-v2-btn"
            className="nf-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
          >
            <RefreshCw size={12} className={isScanning ? 'animate-spin' : undefined} />
            {isScanning ? '扫描中…' : '运行文风体检'}
          </button>
        </div>
      </div>

      {report && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {[
              ['扫描章数', `${report.fingerprint.analyzedChapterCount} 章`],
              ['句长均值', `${report.fingerprint.avgSentenceLength} 字`],
              ['句长方差(σ)', `${report.fingerprint.sentenceLengthStdDev}`],
              ['对话占比', `${Math.round(report.fingerprint.dialogueRatio * 100)}%`],
              [
                `超长段(>${report.fingerprint.longParagraphThresholdChars}字)`,
                `${report.fingerprint.longParagraphCount} 段`
              ]
            ].map(([label, val]) => (
              <div
                key={label}
                className="rounded-md border px-2.5 py-2"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
              >
                <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                  {label}
                </div>
                <div className="font-mono-data mt-0.5 text-[13.5px] font-semibold">
                  {val}
                </div>
              </div>
            ))}
          </div>

          {report.styleDriftSimilarity !== null && (
            <div className="flex items-center gap-2 text-[11.5px]">
              <Badge tone={report.styleDriftSimilarity >= 0.55 ? 'ok' : 'warn'} dot>
                样章风格相似度：{report.styleDriftSimilarity.toFixed(3)}
              </Badge>
              <span style={{ color: 'var(--text-muted)' }}>
                （最新章与置顶样章的 Mode A 向量余弦距离）
              </span>
            </div>
          )}

          {report.warnings.length > 0 && (
            <ul
              className="space-y-1 rounded-md border px-3 py-2 text-[11.5px]"
              style={{
                borderColor: 'var(--status-warn)',
                background: 'var(--status-warn-soft)',
                color: 'var(--text-primary)'
              }}
            >
              {report.warnings.map((w, i) => (
                <li key={i}>• {w}</li>
              ))}
            </ul>
          )}

          <div className="space-y-2">
            <h4 className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
              跨章高频复读短语 · {report.motifs.length}
            </h4>
            {report.motifs.length === 0 ? (
              <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                未检出跨多章高频复读的非实体短语（需至少 2 章正文）。
              </p>
            ) : (
              <div className="divide-y rounded-md border" style={{ borderColor: 'var(--border-subtle)' }}>
                {report.motifs.map((m) => (
                  <div
                    key={m.phrase}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-mono-data font-medium">{m.phrase}</span>
                      <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        跨 {m.chapterCount} 章 · 共 {m.totalCount} 次（第{' '}
                        {m.sampleChapterIndices.join(', ')} 章）
                      </span>
                    </div>
                    {m.alreadyBanned ? (
                      <Badge tone="neutral">已禁用</Badge>
                    ) : (
                      <button
                        type="button"
                        disabled={banningPhrase === m.phrase}
                        onClick={() => void handleBan(m.phrase)}
                        data-testid={`ban-motif-${m.phrase}`}
                        className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2 py-1 text-[11px]"
                      >
                        <Ban size={11} />
                        加入禁词
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
