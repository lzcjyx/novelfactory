import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Crosshair,
  Eye,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Wand2
} from 'lucide-react';
import type { CriticIssue, CriticReport } from '@shared/contracts/pipeline';
import type { BetaReaderReport, ContextManifest } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { PlantEvidenceList } from '@renderer/components/PlantEvidenceList';
import { ContinuityLeads } from '@renderer/components/ContinuityLeads';
import { CONTINUITY_LABELS, continuityGrade, type ContinuitySignal } from '@shared/contracts/continuity';
import { resolveChapterArcMeta } from '@shared/utils/chapterArcMeta';
import { checkPlantEvidence, getPlantTasks } from '@shared/utils/plantEvidence';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { EMPTY_PIPELINE_RUNS } from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import { ChapterSwipesSection } from './ChapterSwipesSection';

type DrawerTab = 'manifest' | 'critic';

function issueLabel(issue: CriticIssue) {
  const grade = continuityGrade(issue);
  return grade ? `${issue.category} · ${CONTINUITY_LABELS[grade]}` : issue.category;
}

function safeParseJson<T>(raw: string | null | undefined): T | null {
  if (!raw || raw === '{}') return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function InspectorDrawerPane() {
  const pushToast = useAppStore((s) => s.pushToast);
  const requestEditorJump = useAppStore((s) => s.requestEditorJump);

  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const pipelineRuns = useWorkspaceStore((s) => s.bookState?.pipelineRuns ?? EMPTY_PIPELINE_RUNS);
  const chapterDetail = useWorkspaceStore((s) => s.chapterDetail);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);

  const [tab, setTab] = useState<DrawerTab>('manifest');
  const [repairFeedback, setRepairFeedback] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const activeVersion = chapterDetail?.activeVersion ?? null;
  const activeChapter = chapterDetail?.chapter ?? null;
  const plan = useWorkspaceStore((s) => s.bookState?.chapters.find((c) => c.id === activeChapter?.id)) ?? activeChapter;
  const volume = useWorkspaceStore((s) => s.bookState?.volumes.find((v) => v.id === plan?.volumeId));
  // Manual edits and Batch drafts have no critic report. Check the saved version against the current plan.
  const plantEvidence = useMemo(() => {
    if (!plan || !activeVersion) return [];
    const tasks = getPlantTasks(resolveChapterArcMeta(plan, volume).foreshadowingActions);
    return checkPlantEvidence(tasks, activeVersion.contentMd);
  }, [plan, volume, activeVersion]);

  const rawManifestMeta = useMemo(
    () => safeParseJson<Record<string, unknown>>(activeVersion?.contextManifestJson),
    [activeVersion?.contextManifestJson]
  );

  const manifest = useMemo<ContextManifest | null>(() => {
    if (
      !rawManifestMeta ||
      typeof rawManifestMeta !== 'object' ||
      !rawManifestMeta.tierUsage ||
      !rawManifestMeta.rollingSummaries ||
      !Array.isArray(rawManifestMeta.includedCharacterSnapshots) ||
      !Array.isArray(rawManifestMeta.triggeredLoreEntries) ||
      !Array.isArray(rawManifestMeta.ragChunks) ||
      !Array.isArray(rawManifestMeta.droppedItems)
    ) {
      return null;
    }
    return rawManifestMeta as unknown as ContextManifest;
  }, [rawManifestMeta]);

  const isBatchImportedManifest = rawManifestMeta?.source === 'batch_jsonl';

  const criticReport = useMemo(
    () =>
      safeParseJson<CriticReport & { betaReaderReport?: BetaReaderReport | null; continuitySignals?: ContinuitySignal[] }>(
        activeVersion?.criticReportJson
      ),
    [activeVersion?.criticReportJson]
  );

  const handlePatchSingleIssue = async (issue: CriticIssue) => {
    if (!bookId || !activeChapter || !activeVersion) return;
    const content = activeVersion.contentMd;
    const rawQuote = issue.quote.trim();
    if (!rawQuote || rawQuote.startsWith('（全章')) {
      pushToast('warn', '该问题属于全章级意见，请使用底部「定向返修」。');
      return;
    }
    let idx = content.indexOf(rawQuote);
    let len = rawQuote.length;
    if (idx < 0) {
      const stripped = rawQuote.replace(/^[“「『"']|[”」』"']$/g, '').trim();
      if (stripped.length >= 2) {
        idx = content.indexOf(stripped);
        len = stripped.length;
      }
    }
    if (idx < 0) {
      pushToast('warn', '未能在正文中精准定位该原句，可先点击「定位」或手动选中划词重写。');
      return;
    }
    setIsBusy(true);
    try {
      const selectedText = content.slice(idx, idx + len);
      const res = await getApi().partialRewrite({
        bookId,
        chapterId: activeChapter.id,
        fullContentMd: content,
        selectedText,
        selectionStart: idx,
        selectionEnd: idx + len,
        mode: 'rewrite',
        instruction: issue.fix_instruction || issue.explanation
      });
      const nextContent =
        content.slice(0, idx) + res.rewrittenText + content.slice(idx + len);
      await getApi().saveHumanEdit({
        bookId,
        chapterId: activeChapter.id,
        contentMd: nextContent,
        source: 'partial_regen',
        modelUsed: res.modelUsed,
        tokenUsage: res.usage
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      pushToast('ok', `已完成单条定点修补并存为新版本（$${res.costUsd.toFixed(4)}）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  if (!bookId) {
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
      const pausedRun = pipelineRuns.find(
        (r) =>
          r.volumeId === activeChapter.volumeId &&
          r.currentChapterIndex === activeChapter.chapterIndex &&
          r.status === 'paused_critic'
      );
      await getApi().forceApproveChapter({
        bookId,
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
        bookId,
        chapterId: activeChapter.id,
        startStage: 'write',
        humanFeedback:
          repairFeedback.trim() || criticReport?.overall_repair_prompt || undefined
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
      className="animate-nf-in flex h-full w-[240px] shrink-0 flex-col border-l xl:w-[296px]"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
    >
      {/* Tabs */}
      <div
        className="grid h-11 shrink-0 grid-cols-2 border-b text-[11.5px] font-medium"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <button
          type="button"
          onClick={() => setTab('manifest')}
          data-testid="inspector-tab-manifest"
          className="relative inline-flex items-center justify-center gap-1.5 transition-colors"
          style={{
            color: tab === 'manifest' ? 'var(--text-primary)' : 'var(--text-muted)'
          }}
        >
          <Eye size={13} strokeWidth={1.6} />
          上下文透视镜
          {tab === 'manifest' && (
            <span
              className="absolute bottom-0 left-4 right-4 h-[1.5px] rounded-full"
              style={{ background: 'var(--accent)' }}
            />
          )}
        </button>
        <button
          type="button"
          onClick={() => setTab('critic')}
          data-testid="inspector-tab-critic"
          className="relative inline-flex items-center justify-center gap-1.5 transition-colors"
          style={{
            color: tab === 'critic' ? 'var(--text-primary)' : 'var(--text-muted)'
          }}
        >
          {(criticReport && !criticReport.passed) || plantEvidence.some((r) => r.status === 'missing') ? (
            <ShieldAlert size={13} style={{ color: 'var(--status-danger)' }} />
          ) : (
            <ShieldCheck size={13} strokeWidth={1.6} />
          )}
          质检报告
          {tab === 'critic' && (
            <span
              className="absolute bottom-0 left-4 right-4 h-[1.5px] rounded-full"
              style={{ background: 'var(--accent)' }}
            />
          )}
        </button>
      </div>

      <div className="pane-scroll flex-1 overflow-y-auto px-3.5 py-4">
        {tab === 'critic' && <PlantEvidenceList rows={plantEvidence} />}
        {tab === 'manifest' ? (
          !manifest ? (
            <p
              className="px-2 py-8 text-center text-[11.5px] leading-relaxed"
              style={{ color: 'var(--text-muted)' }}
            >
              {isBatchImportedManifest
                ? '本版本由异步 Batch JSONL 队列回填生成（无在线流水线 P0–P3 审计清单）。'
                : '当前版本暂无上下文审计清单。执行流水线生成后，此处展示 P0–P3 Token 分布、角色快照、激活词条与召回切片。'}
            </p>
          ) : (
            <div className="animate-nf-in space-y-5" data-testid="context-manifest-panel">
              {/* Retrieval Mode & Token Meter */}
              <div
                className="space-y-2.5 border-b pb-4"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-[11.5px] font-semibold">Token 分布</span>
                  <Badge tone={manifest.retrievalMode === 'hybrid' ? 'ok' : 'warn'} dot>
                    {manifest.retrievalMode === 'hybrid' ? 'Mode A 混合检索' : 'Mode B FTS5 降级'}
                  </Badge>
                </div>

                {manifest.retrievalNotice && (
                  <p className="text-[10.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    {manifest.retrievalNotice}
                  </p>
                )}

                {manifest.tokenModelFamily &&
                  manifest.tokenBaselineUsedTokens !== undefined &&
                  manifest.tokenBaselineUsedTokens > manifest.totalUsedTokens && (
                    <p
                      className="font-mono-data text-[10px]"
                      style={{ color: 'var(--status-ok)' }}
                      data-testid="manifest-token-calibration"
                    >
                      {manifest.tokenModelFamily} 分词校准：估算省{' '}
                      {(manifest.tokenBaselineUsedTokens - manifest.totalUsedTokens).toLocaleString()}t（
                      {Math.round(
                        ((manifest.tokenBaselineUsedTokens - manifest.totalUsedTokens) /
                          manifest.tokenBaselineUsedTokens) *
                          100
                      )}
                      %）
                    </p>
                  )}

                <div
                  className="flex h-1.5 w-full overflow-hidden rounded-full"
                  style={{ background: 'var(--bg-surface-hover)' }}
                >
                  <div style={{ width: `${p0Pct}%`, background: 'var(--tier-p0)' }} />
                  <div style={{ width: `${p1Pct}%`, background: 'var(--tier-p1)' }} />
                  <div style={{ width: `${p2Pct}%`, background: 'var(--tier-p2)' }} />
                  <div style={{ width: `${p3Pct}%`, background: 'var(--tier-p3)' }} />
                </div>

                <div
                  className="font-mono-data flex items-center justify-between text-[11px]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <span>
                    {manifest.totalUsedTokens.toLocaleString()} /{' '}
                    {manifest.totalBudgetTokens.toLocaleString()}
                  </span>
                  <span>{Math.round((manifest.totalUsedTokens / totalBudget) * 100)}%</span>
                </div>

                <div className="font-mono-data grid grid-cols-2 gap-x-2 gap-y-1 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  <span className="flex items-center gap-1.5">
                    <i className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--tier-p0)' }} />
                    P0 {manifest.tierUsage.p0}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <i className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--tier-p1)' }} />
                    P1 {manifest.tierUsage.p1}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <i className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--tier-p2)' }} />
                    P2 {manifest.tierUsage.p2}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <i className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--tier-p3)' }} />
                    P3 {manifest.tierUsage.p3}
                  </span>
                </div>
              </div>

              {/* Character Snapshots */}
              <section
                className="space-y-1.5 border-b pb-4"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <h4
                  className="text-[10.5px] font-medium uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  角色快照 · {manifest.includedCharacterSnapshots.length}
                </h4>
                {manifest.includedCharacterSnapshots.length === 0 ? (
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>无注入角色</p>
                ) : (
                  <div className="space-y-1">
                    {manifest.includedCharacterSnapshots.map((snap) => (
                      <div
                        key={snap.characterId}
                        className="flex items-center justify-between py-0.5 text-[12px]"
                      >
                        <span className="truncate font-medium">{snap.name}</span>
                        <span
                          className="font-mono-data shrink-0 text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          #{snap.effectiveChapterIndex} · {snap.tokenCount}t
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Triggered Lorebook */}
              <section
                className="space-y-1.5 border-b pb-4"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <h4
                  className="text-[10.5px] font-medium uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  激活词条 · {manifest.triggeredLoreEntries.length}
                </h4>
                <div className="space-y-2">
                  {manifest.triggeredLoreEntries.map((lore) => (
                    <div key={lore.loreId} className="space-y-0.5 text-[12px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">{lore.title}</span>
                        <span
                          className="font-mono-data shrink-0 text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {lore.constant ? '常驻' : `D${lore.depth}`} · {lore.tokenCount}t
                        </span>
                      </div>
                      {lore.matchedKeys.length > 0 && (
                        <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          命中：{lore.matchedKeys.join(', ')}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              {/* Rolling Summaries & RAG */}
              <section className="space-y-1.5">
                <h4
                  className="text-[10.5px] font-medium uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  滚动摘要与远距召回
                </h4>
                <div className="space-y-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                  <div>近期章：{manifest.rollingSummaries.recentChapters.map((c) => `#${c}`).join(', ') || '无'}</div>
                  <div>
                    中观块：
                    {manifest.rollingSummaries.arcChunks.map((a) => `${a.startChapter}-${a.endChapter}`).join(', ') || '无'}
                  </div>
                  <div>远距切片：{manifest.ragChunks.length} 条</div>
                </div>
                {manifest.ragChunks.map((chunk) => (
                  <div
                    key={chunk.chunkId}
                    className="flex items-center justify-between pt-1 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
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
                <section
                  className="space-y-1.5 border-t pt-4"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <h4
                    className="text-[10.5px] font-medium uppercase tracking-wider"
                    style={{ color: 'var(--status-warn)' }}
                  >
                    裁剪 / 拦截 · {manifest.droppedItems.length}
                  </h4>
                  {manifest.droppedItems.map((d) => (
                    <div
                      key={`${d.tier}-${d.id}`}
                      className="flex items-center justify-between py-0.5 text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span className="truncate">[{d.tier}] {d.label}</span>
                      <span className="font-mono-data shrink-0 text-[10px]">
                        {d.dropReason === 'spoiler_locked'
                          ? '防剧透'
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
          <p
            className="px-2 py-8 text-center text-[11.5px] leading-relaxed"
            style={{ color: 'var(--text-muted)' }}
          >
            当前章节版本暂无 Critic 质检报告。运行流水线后将显示设定一致性、OOC 与节奏评分。
          </p>
        ) : (
          <div className="animate-nf-in space-y-5" data-testid="critic-report-panel">
            {/* Score Summary */}
            <div
              className="space-y-3 border-b pb-4"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    综合质检评分
                  </div>
                  <div
                    className="font-mono-data text-3xl font-semibold leading-tight tracking-tight"
                    style={{
                      color: criticReport.passed ? 'var(--status-ok)' : 'var(--status-danger)'
                    }}
                  >
                    {criticReport.total_score}
                    <span className="ml-0.5 text-xs font-normal" style={{ color: 'var(--text-muted)' }}>
                      /100
                    </span>
                  </div>
                </div>
                <Badge tone={criticReport.passed ? 'ok' : 'danger'} dot>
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
                  <div key={dim.label} className="space-y-1">
                    <div className="flex justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>{dim.label}</span>
                      <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                        {dim.val}/{dim.max}
                      </span>
                    </div>
                    <div
                      className="h-1 overflow-hidden rounded-full"
                      style={{ background: 'var(--bg-surface-hover)' }}
                    >
                      <div
                        className="h-full w-full origin-left rounded-full transition-transform duration-300"
                        style={{
                          transform: `scaleX(${Math.min(1, dim.val / dim.max)})`,
                          background:
                            dim.val / dim.max >= 0.75 ? 'var(--status-ok)' : 'var(--status-warn)'
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <ContinuityLeads rows={criticReport.continuitySignals}
              onLocate={(quote) => activeChapter && requestEditorJump(activeChapter.id, quote)} />
            {/* Issues List */}
            <section className="space-y-2.5">
              <h4
                className="text-[10.5px] font-medium uppercase tracking-wider"
                style={{ color: 'var(--text-muted)' }}
              >
                审计问题 · {criticReport.issues.length}
              </h4>
              {criticReport.issues.length === 0 ? (
                <p className="text-xs" style={{ color: 'var(--status-ok)' }}>
                  未发现设定冲突或 OOC 硬伤
                </p>
              ) : (
                criticReport.issues.map((issue, idx) => (
                  <div
                    key={`${issue.category}-${idx}`}
                    className="space-y-1.5 border-b pb-3 text-[11.5px] last:border-b-0"
                    style={{ borderColor: 'var(--border-subtle)' }}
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
                        {issueLabel(issue)}
                      </span>
                    </div>
                    {issue.quote && (
                      <blockquote
                        className="border-l-2 pl-2 text-[11px]"
                        style={{ borderColor: 'var(--mark-warm)', color: 'var(--text-secondary)' }}
                      >
                        “{issue.quote}”
                      </blockquote>
                    )}
                    <p className="leading-relaxed">{issue.explanation}</p>
                    <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      修复：{issue.fix_instruction}
                    </p>
                    {issue.quote && !issue.quote.startsWith('（全章') && (
                      <div className="flex items-center gap-1.5 pt-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            activeChapter && requestEditorJump(activeChapter.id, issue.quote)
                          }
                          data-testid={`critic-locate-issue-${idx}`}
                          className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px]"
                        >
                          <Crosshair size={10.5} />
                          定位
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handlePatchSingleIssue(issue)}
                          data-testid={`critic-patch-issue-${idx}`}
                          className="nf-btn-secondary inline-flex items-center gap-1 px-1.5 py-0.5 text-[10.5px]"
                        >
                          <Wand2 size={10.5} />
                          单条修补
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </section>

            {/* Beta Reader Commercial Retention Panel */}
            {criticReport.betaReaderReport && (
              <section
                className="space-y-2.5 border-t pt-4"
                style={{ borderColor: 'var(--border-subtle)' }}
                data-testid="beta-reader-report-panel"
              >
                <div className="flex items-center justify-between gap-2">
                  <h4
                    className="text-[10.5px] font-medium uppercase tracking-wider"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Beta Reader 追读力
                  </h4>
                  <Badge
                    tone={
                      criticReport.betaReaderReport.drop_off_risk === 'low'
                        ? 'ok'
                        : criticReport.betaReaderReport.drop_off_risk === 'medium'
                          ? 'warn'
                          : 'danger'
                    }
                    dot
                  >
                    {criticReport.betaReaderReport.total_score} 分 · 弃读风险{' '}
                    {criticReport.betaReaderReport.drop_off_risk}
                  </Badge>
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10.5px]">
                  {[
                    ['开篇抓力', criticReport.betaReaderReport.dimension_scores.opening_grip],
                    ['期待拉扯', criticReport.betaReaderReport.dimension_scores.anticipation_tension],
                    ['爽点密度', criticReport.betaReaderReport.dimension_scores.payoff_density],
                    ['章末钩子', criticReport.betaReaderReport.dimension_scores.hook_strength]
                  ].map(([label, val]) => (
                    <div key={String(label)} className="flex items-center justify-between">
                      <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
                      <span className="font-mono-data">{val}/25</span>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  {criticReport.betaReaderReport.reader_verdict}
                </p>
                {criticReport.betaReaderReport.suggestions.length > 0 && (
                  <ul
                    className="list-disc space-y-1 pl-4 text-[10.5px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {criticReport.betaReaderReport.suggestions.map((sug, i) => (
                      <li key={i}>{sug}</li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {/* Manual Override / Repair Actions */}
            <section
              className="space-y-2 border-t pt-3.5"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <textarea
                rows={2}
                className="nf-input w-full px-2.5 py-1.5 text-xs"
                placeholder="定向返修指导（留空复用 Critic 意见）"
                value={repairFeedback}
                onChange={(e) => setRepairFeedback(e.target.value)}
              />
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleRetryWithFeedback()}
                  className="nf-btn-secondary inline-flex items-center justify-center gap-1 py-1.5 text-[11.5px]"
                >
                  <RotateCw size={11} />
                  定向返修
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleForceApprove()}
                  className="nf-btn-ok inline-flex items-center justify-center gap-1 py-1.5 text-[11.5px]"
                >
                  <CheckCircle2 size={11} />
                  忽略并放行
                </button>
              </div>
            </section>

            {activeChapter && (
              <ChapterSwipesSection bookId={bookId} chapterId={activeChapter.id} />
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
