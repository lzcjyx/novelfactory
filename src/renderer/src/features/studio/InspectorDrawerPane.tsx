import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  RotateCw,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react';
import type { CriticReport } from '@shared/contracts/pipeline';
import type { ContextManifest } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

type DrawerTab = 'manifest' | 'critic';

function safeParseJson<T>(raw: string | null | undefined): T | null {
  if (!raw || raw === '{}') return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function InspectorDrawerPane() {
  const { pushToast } = useAppStore();
  const {
    bookState,
    chapterDetail,
    refreshActiveBook,
    refreshChapterDetail
  } = useWorkspaceStore();

  const [tab, setTab] = useState<DrawerTab>('manifest');
  const [repairFeedback, setRepairFeedback] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const activeVersion = chapterDetail?.activeVersion ?? null;
  const activeChapter = chapterDetail?.chapter ?? null;

  const manifest = useMemo(
    () => safeParseJson<ContextManifest>(activeVersion?.contextManifestJson),
    [activeVersion?.contextManifestJson]
  );

  const criticReport = useMemo(
    () => safeParseJson<CriticReport>(activeVersion?.criticReportJson),
    [activeVersion?.criticReportJson]
  );

  if (!bookState) {
    return null;
  }

  const totalBudget = manifest?.totalBudgetTokens || 1;
  const p0Pct = manifest ? Math.min(100, (manifest.tierUsage.p0 / totalBudget) * 100) : 0;
  const p1Pct = manifest ? Math.min(100, (manifest.tierUsage.p1 / totalBudget) * 100) : 0;
  const p2Pct = manifest ? Math.min(100, (manifest.tierUsage.p2 / totalBudget) * 100) : 0;
  const p3Pct = manifest ? Math.min(100, (manifest.tierUsage.p3 / totalBudget) * 100) : 0;

  const handleForceApprove = async () => {
    if (!activeChapter) return;
    setIsBusy(true);
    try {
      const pausedRun = bookState.pipelineRuns.find(
        (r) =>
          r.volumeId === activeChapter.volumeId &&
          r.currentChapterIndex === activeChapter.chapterIndex &&
          r.status === 'paused_critic'
      );
      await getApi().forceApproveChapter({
        bookId: bookState.book.id,
        chapterId: activeChapter.id,
        ...(pausedRun ? { runId: pausedRun.id } : {})
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      pushToast('ok', `已忽略告警并放行第${activeChapter.chapterIndex}章`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleRetryWithFeedback = async () => {
    if (!activeChapter) return;
    setIsBusy(true);
    try {
      const res = await getApi().runSingleChapter({
        bookId: bookState.book.id,
        chapterId: activeChapter.id,
        startStage: 'write',
        humanFeedback: repairFeedback.trim() || criticReport?.overall_repair_prompt || undefined
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      if (res.status === 'finalized') {
        pushToast('ok', `已按质检意见完成定向返修并定稿（$${res.spentUsd.toFixed(4)}）`);
      } else {
        pushToast('warn', `定向返修后仍处于暂停状态：${res.pauseReason ?? res.status}`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <aside
      className="flex h-full w-64 shrink-0 flex-col border-l xl:w-80"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
    >
      {/* Tabs */}
      <div
        className="grid grid-cols-2 border-b text-xs font-medium"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <button
          type="button"
          onClick={() => setTab('manifest')}
          data-testid="inspector-tab-manifest"
          className="inline-flex items-center justify-center gap-1.5 border-b-2 py-2.5 transition"
          style={{
            borderColor: tab === 'manifest' ? 'var(--accent)' : 'transparent',
            color: tab === 'manifest' ? 'var(--accent-text)' : 'var(--text-secondary)'
          }}
        >
          <Eye size={13} />
          上下文透视镜
        </button>
        <button
          type="button"
          onClick={() => setTab('critic')}
          data-testid="inspector-tab-critic"
          className="inline-flex items-center justify-center gap-1.5 border-b-2 py-2.5 transition"
          style={{
            borderColor: tab === 'critic' ? 'var(--accent)' : 'transparent',
            color: tab === 'critic' ? 'var(--accent-text)' : 'var(--text-secondary)'
          }}
        >
          {criticReport && !criticReport.passed ? (
            <ShieldAlert size={13} style={{ color: 'var(--status-danger)' }} />
          ) : (
            <ShieldCheck size={13} />
          )}
          质检报告
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {tab === 'manifest' ? (
          !manifest ? (
            <p className="p-4 text-center text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
              当前章节版本尚无上下文审计清单（可能为手工新建稿件）。执行流水线生成后，此处将精确展示 P0–P3 Token 分布、角色快照版本、触发的 Lorebook 与 RAG 片段。
            </p>
          ) : (
            <div className="space-y-4" data-testid="context-manifest-panel">
              {/* Retrieval Mode & Token Meter */}
              <div
                className="space-y-2.5 rounded-lg border p-3"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="whitespace-nowrap text-xs font-semibold">Token 预算分布</span>
                  <Badge tone={manifest.retrievalMode === 'hybrid' ? 'ok' : 'warn'}>
                    {manifest.retrievalMode === 'hybrid' ? 'Mode A 混合检索' : 'Mode B FTS5 降级'}
                  </Badge>
                </div>

                {manifest.retrievalNotice && (
                  <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    {manifest.retrievalNotice}
                  </p>
                )}

                {/* Stacked Bar */}
                <div
                  className="flex h-2.5 w-full overflow-hidden rounded-full"
                  style={{ background: 'var(--bg-input)' }}
                >
                  <div style={{ width: `${p0Pct}%`, background: 'var(--tier-p0)' }} title={`P0: ${manifest.tierUsage.p0}`} />
                  <div style={{ width: `${p1Pct}%`, background: 'var(--tier-p1)' }} title={`P1: ${manifest.tierUsage.p1}`} />
                  <div style={{ width: `${p2Pct}%`, background: 'var(--tier-p2)' }} title={`P2: ${manifest.tierUsage.p2}`} />
                  <div style={{ width: `${p3Pct}%`, background: 'var(--tier-p3)' }} title={`P3: ${manifest.tierUsage.p3}`} />
                </div>

                <div className="font-mono-data flex items-center justify-between text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  <span>
                    已用 {manifest.totalUsedTokens.toLocaleString()} / {manifest.totalBudgetTokens.toLocaleString()}
                  </span>
                  <span>
                    {Math.round((manifest.totalUsedTokens / totalBudget) * 100)}%
                  </span>
                </div>

                <div className="font-mono-data grid grid-cols-2 gap-1.5 text-[10px]">
                  <span className="flex items-center gap-1.5">
                    <i className="h-2 w-2 rounded-sm" style={{ background: 'var(--tier-p0)' }} />
                    P0 规则/衔接：{manifest.tierUsage.p0}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <i className="h-2 w-2 rounded-sm" style={{ background: 'var(--tier-p1)' }} />
                    P1 角色/伏笔：{manifest.tierUsage.p1}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <i className="h-2 w-2 rounded-sm" style={{ background: 'var(--tier-p2)' }} />
                    P2 词条/摘要：{manifest.tierUsage.p2}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <i className="h-2 w-2 rounded-sm" style={{ background: 'var(--tier-p3)' }} />
                    P3 远距 RAG：{manifest.tierUsage.p3}
                  </span>
                </div>
              </div>

              {/* Character Snapshots */}
              <section className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                  角色动态快照 ({manifest.includedCharacterSnapshots.length})
                </h4>
                {manifest.includedCharacterSnapshots.length === 0 ? (
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>无注入角色</p>
                ) : (
                  manifest.includedCharacterSnapshots.map((snap) => (
                    <div
                      key={snap.characterId}
                      className="flex items-center justify-between rounded border px-2.5 py-1.5 text-xs"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                    >
                      <span className="font-medium">{snap.name}</span>
                      <span className="font-mono-data text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        @第{snap.effectiveChapterIndex}章 · {snap.tokenCount}t
                      </span>
                    </div>
                  ))
                )}
              </section>

              {/* Triggered Lorebook */}
              <section className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                  激活世界书词条 ({manifest.triggeredLoreEntries.length})
                </h4>
                {manifest.triggeredLoreEntries.map((lore) => (
                  <div
                    key={lore.loreId}
                    className="space-y-0.5 rounded border px-2.5 py-1.5 text-xs"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate font-medium">{lore.title}</span>
                      <span className="font-mono-data text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {lore.constant ? '常驻' : `D${lore.depth}`} · {lore.tokenCount}t
                      </span>
                    </div>
                    {lore.matchedKeys.length > 0 && (
                      <div className="text-[10px]" style={{ color: 'var(--accent-text)' }}>
                        命中：{lore.matchedKeys.join(', ')}
                      </div>
                    )}
                  </div>
                ))}
              </section>

              {/* Rolling Summaries & RAG */}
              <section className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                  滚动摘要与远距 RAG
                </h4>
                <div
                  className="space-y-1 rounded border p-2.5 text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)', color: 'var(--text-secondary)' }}
                >
                  <div>近期章摘要：{manifest.rollingSummaries.recentChapters.map((c) => `#${c}`).join(', ') || '无'}</div>
                  <div>
                    中观块摘要：
                    {manifest.rollingSummaries.arcChunks.map((a) => `${a.startChapter}-${a.endChapter}`).join(', ') || '无'}
                  </div>
                  <div>远距召回切片：{manifest.ragChunks.length} 条</div>
                </div>
                {manifest.ragChunks.map((chunk) => (
                  <div
                    key={chunk.chunkId}
                    className="flex items-center justify-between rounded border px-2.5 py-1 text-[11px]"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
                  >
                    <span>
                      第{chunk.chapterIndex}章 · {chunk.sourceType}
                    </span>
                    <span className="font-mono-data" style={{ color: 'var(--tier-p3)' }}>
                      {chunk.score.toFixed(3)} ({chunk.tokenCount}t)
                    </span>
                  </div>
                ))}
              </section>

              {/* Dropped Items */}
              {manifest.droppedItems.length > 0 && (
                <section className="space-y-1.5">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--status-warn)' }}>
                    被裁剪 / 拦截 ({manifest.droppedItems.length})
                  </h4>
                  {manifest.droppedItems.map((d) => (
                    <div
                      key={`${d.tier}-${d.id}`}
                      className="flex items-center justify-between rounded border px-2.5 py-1 text-[11px]"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                    >
                      <span className="truncate">[{d.tier}] {d.label}</span>
                      <span className="shrink-0 font-mono-data text-[10px]">
                        {d.dropReason === 'spoiler_locked'
                          ? '防剧透锁定'
                          : d.dropReason === 'deduplicated'
                            ? '去重'
                            : '超预算'}
                      </span>
                    </div>
                  ))}
                </section>
              )}
            </div>
          )
        ) : !criticReport ? (
          <p className="p-4 text-center text-xs leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            当前章节版本尚无 Critic 质检报告。运行流水线后将显示设定一致性、OOC 与信息差、节奏衔接及文风评分。
          </p>
        ) : (
          <div className="space-y-4" data-testid="critic-report-panel">
            {/* Score Summary Card */}
            <div
              className="space-y-3 rounded-lg border p-3.5"
              style={{
                borderColor: criticReport.passed
                  ? 'color-mix(in srgb, var(--status-ok) 40%, transparent)'
                  : 'color-mix(in srgb, var(--status-danger) 45%, transparent)',
                background: 'var(--bg-surface)'
              }}
            >
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    综合质检评分
                  </div>
                  <div
                    className="font-mono-data text-3xl font-bold leading-tight"
                    style={{
                      color: criticReport.passed ? 'var(--status-ok)' : 'var(--status-danger)'
                    }}
                  >
                    {criticReport.total_score}
                    <span className="text-sm font-normal" style={{ color: 'var(--text-muted)' }}>
                      /100
                    </span>
                  </div>
                </div>
                <Badge tone={criticReport.passed ? 'ok' : 'danger'}>
                  {criticReport.passed ? '质检通过' : '未通过拦截'}
                </Badge>
              </div>

              <div className="space-y-2 text-[11px]">
                {[
                  { label: '世界观与硬规则', val: criticReport.dimension_scores.world_consistency, max: 30 },
                  { label: '人设与信息差', val: criticReport.dimension_scores.character_ooc_and_info_gap, max: 25 },
                  { label: '衔接与节拍推进', val: criticReport.dimension_scores.pacing_and_transition, max: 25 },
                  { label: '文风与视角严密', val: criticReport.dimension_scores.prose_style_and_pov, max: 20 }
                ].map((dim) => (
                  <div key={dim.label} className="space-y-0.5">
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>{dim.label}</span>
                      <span className="font-mono-data">{dim.val}/{dim.max}</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full" style={{ background: 'var(--bg-input)' }}>
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.min(100, (dim.val / dim.max) * 100)}%`,
                          background: dim.val / dim.max >= 0.75 ? 'var(--status-ok)' : 'var(--status-warn)'
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Issues List */}
            <section className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                审计问题清单 ({criticReport.issues.length})
              </h4>
              {criticReport.issues.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--status-ok)' }}>未发现设定冲突或 OOC 硬伤。</p>
              ) : (
                criticReport.issues.map((issue, idx) => (
                  <div
                    key={`${issue.category}-${idx}`}
                    className="space-y-1.5 rounded-lg border p-2.5 text-xs"
                    style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
                  >
                    <div className="flex items-center gap-1.5">
                      <Badge
                        tone={
                          issue.severity === 'critical'
                            ? 'danger'
                            : issue.severity === 'major'
                              ? 'warn'
                              : 'neutral'
                        }
                      >
                        {issue.severity}
                      </Badge>
                      <span className="font-mono-data text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {issue.category}
                      </span>
                    </div>
                    {issue.quote && (
                      <blockquote
                        className="font-serif-prose border-l-2 pl-2 text-[11px]"
                        style={{ borderColor: 'var(--accent)', color: 'var(--text-secondary)' }}
                      >
                        “{issue.quote}”
                      </blockquote>
                    )}
                    <p className="leading-relaxed">{issue.explanation}</p>
                    <p className="text-[11px]" style={{ color: 'var(--accent-text)' }}>
                      修复：{issue.fix_instruction}
                    </p>
                  </div>
                ))
              )}
            </section>

            {/* Manual Override / Repair Actions */}
            <section className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--border-subtle)' }}>
              <textarea
                rows={2}
                className="nf-input w-full px-2.5 py-1.5 text-xs"
                placeholder="输入定向返修指导（留空则复用 Critic 汇总指令）"
                value={repairFeedback}
                onChange={(e) => setRepairFeedback(e.target.value)}
              />
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleRetryWithFeedback()}
                  className="nf-btn-secondary inline-flex items-center justify-center gap-1 py-1.5 text-xs"
                >
                  <RotateCw size={12} />
                  定向返修
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleForceApprove()}
                  className="nf-btn-ok inline-flex items-center justify-center gap-1 py-1.5 text-xs"
                >
                  <CheckCircle2 size={12} />
                  忽略并放行
                </button>
              </div>
            </section>
          </div>
        )}
      </div>
    </aside>
  );
}
