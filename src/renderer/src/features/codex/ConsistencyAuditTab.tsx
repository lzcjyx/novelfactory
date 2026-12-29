import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Info,
  ShieldCheck
} from 'lucide-react';
import type {
  ConsistencyAuditIssue,
  ConsistencyAuditReport,
  ConsistencyIssueKind
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

export type CodexSubTab = 'cards' | 'lore' | 'ledger' | 'graph' | 'audit';

const KIND_LABELS: Record<ConsistencyIssueKind, string> = {
  overdue_main_foreshadowing: '超期主线伏笔',
  dead_character_in_future_outline: '亡者误入细纲',
  missing_voice_sample: '缺少声线样本',
  dead_lore_entry: '无触发词死词条',
  unique_item_multi_holder: '唯一道具冲突',
  power_realm_regression: '境界无故倒退',
  location_teleport: '同日地点瞬移',
  timeline_regression: '故事时钟倒流',
  pov_drift_trend: '视角漂移趋势',
  deus_ex_machina_foreshadowing: '突兀回收伏笔',
  permanent_trait_contradiction: '伤残设定冲突'
};

const SEVERITY_META = {
  critical: { label: '严重', tone: 'danger' as const },
  warning: { label: '提醒', tone: 'warn' as const },
  info: { label: '提示', tone: 'info' as const }
};

function extractAuditQuote(excerpt?: string): string {
  if (!excerpt) return '';
  const quoted = excerpt.match(/[「“『"]([^」”』"]{2,80})[」”』"]/);
  if (quoted?.[1]) {
    return quoted[1].trim();
  }
  return excerpt
    .replace(/^(?:原文|片段|命中词|引文)[：:]\s*/, '')
    .trim()
    .slice(0, 60);
}

export function ConsistencyAuditTab({
  onNavigateTab
}: {
  onNavigateTab: (tab: CodexSubTab) => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const requestEditorJump = useAppStore((s) => s.requestEditorJump);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const selectCharacter = useWorkspaceStore((s) => s.selectCharacter);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);

  const [report, setReport] = useState<ConsistencyAuditReport | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [filterKind, setFilterKind] = useState<'all' | ConsistencyIssueKind>('all');
  const [overdueThreshold, setOverdueThreshold] = useState(10);

  useEffect(() => {
    setReport(null);
    setFilterKind('all');
  }, [bookId]);

  const filteredIssues = useMemo(() => {
    if (!report) return [];
    if (filterKind === 'all') return report.issues;
    return report.issues.filter((i) => i.kind === filterKind);
  }, [report, filterKind]);

  if (!bookId) return null;

  const handleRunAudit = async () => {
    setIsRunning(true);
    try {
      const next = await getApi().auditConsistency({
        bookId,
        overdueChapterThreshold: Math.max(1, Math.min(200, overdueThreshold || 10))
      });
      setReport(next);
      setFilterKind('all');
      if (next.summary.totalIssues === 0) {
        pushToast('ok', '跨卷一致性体检完成，未发现异常问题');
      } else {
        pushToast(
          next.summary.criticalCount > 0 ? 'warn' : 'info',
          `体检完成：共发现 ${next.summary.totalIssues} 项问题（严重 ${next.summary.criticalCount} 项）`
        );
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsRunning(false);
    }
  };

  const canJumpInlineToEditor = (issue: ConsistencyAuditIssue): boolean =>
    Boolean(
      issue.chapterId &&
        issue.kind !== 'missing_voice_sample' &&
        issue.kind !== 'dead_lore_entry' &&
        issue.kind !== 'overdue_main_foreshadowing'
    );

  const handleJump = async (issue: ConsistencyAuditIssue) => {
    if (canJumpInlineToEditor(issue) && issue.chapterId) {
      if (issue.volumeId) {
        selectVolume(issue.volumeId);
      }
      const quote = extractAuditQuote(issue.excerpt);
      await selectChapter(issue.chapterId);
      if (quote) {
        requestEditorJump(issue.chapterId, quote, issue.suggestion);
      }
      setActiveView('studio');
      return;
    }
    if (
      issue.kind === 'overdue_main_foreshadowing' ||
      issue.kind === 'deus_ex_machina_foreshadowing' ||
      issue.kind === 'timeline_regression'
    ) {
      onNavigateTab('ledger');
      return;
    }
    if (issue.kind === 'dead_lore_entry') {
      onNavigateTab('lore');
      return;
    }
    if (
      issue.kind === 'missing_voice_sample' ||
      issue.kind === 'power_realm_regression' ||
      issue.kind === 'location_teleport' ||
      issue.kind === 'permanent_trait_contradiction' ||
      issue.kind === 'unique_item_multi_holder'
    ) {
      if (issue.entityType === 'character') {
        selectCharacter(issue.entityId);
      }
      onNavigateTab('cards');
      return;
    }
    if (issue.chapterId) {
      if (issue.volumeId) {
        selectVolume(issue.volumeId);
      }
      await selectChapter(issue.chapterId);
      setActiveView('studio');
    }
  };

  const jumpLabel = (issue: ConsistencyAuditIssue): string => {
    if (canJumpInlineToEditor(issue)) {
      return extractAuditQuote(issue.excerpt) ? '定位并修补' : '去写作台定位';
    }
    switch (issue.kind) {
      case 'overdue_main_foreshadowing':
        return '去伏笔台账';
      case 'deus_ex_machina_foreshadowing':
      case 'timeline_regression':
        return '去伏笔与时间线';
      case 'dead_lore_entry':
        return '去世界书补词';
      case 'missing_voice_sample':
        return '去编辑角色卡';
      case 'power_realm_regression':
      case 'location_teleport':
      case 'permanent_trait_contradiction':
      case 'unique_item_multi_holder':
        return '去角色与设定核查';
      case 'dead_character_in_future_outline':
      case 'pov_drift_trend':
        return '去写作台查看';
    }
  };

  const metricTiles: Array<{
    kind: ConsistencyIssueKind;
    label: string;
    count: number;
    tone: 'danger' | 'warn' | 'neutral';
  }> = report
    ? [
        {
          kind: 'overdue_main_foreshadowing',
          label: '超期未回收主线伏笔',
          count: report.summary.overdueMainForeshadowingCount,
          tone: report.summary.overdueMainForeshadowingCount > 0 ? 'danger' : 'neutral'
        },
        {
          kind: 'dead_character_in_future_outline',
          label: '已死亡角色出现在未来细纲',
          count: report.summary.deadCharacterInOutlineCount,
          tone: report.summary.deadCharacterInOutlineCount > 0 ? 'danger' : 'neutral'
        },
        {
          kind: 'missing_voice_sample',
          label: '缺对白声线样本核心角色',
          count: report.summary.missingVoiceSampleCount,
          tone: report.summary.missingVoiceSampleCount > 0 ? 'warn' : 'neutral'
        },
        {
          kind: 'dead_lore_entry',
          label: '无触发词死词条',
          count: report.summary.deadLoreEntryCount,
          tone: report.summary.deadLoreEntryCount > 0 ? 'warn' : 'neutral'
        }
      ]
    : [];

  return (
    <div className="space-y-5" data-testid="consistency-audit-panel">
      {/* Header Control Bar */}
      <section className="nf-section flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck size={15} style={{ color: 'var(--mark-warm)' }} />
            <h3 className="text-[14px] font-semibold tracking-[-0.01em]">
              跨卷一致性体检
            </h3>
            <Badge tone="ok">零 Token · 本地规则</Badge>
          </div>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            一键扫描 11 条零 Token 规则：伏笔超期/突兀回收、亡者入纲、声线/死词条、唯一道具多主、境界倒退、同日瞬移、时间倒流、视角漂移与伤残冲突。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label
            className="flex items-center gap-1.5 text-xs"
            style={{ color: 'var(--text-secondary)' }}
          >
            伏笔超期阈值
            <input
              type="number"
              min={1}
              max={200}
              className="nf-input font-mono-data w-14 px-2 py-1 text-xs"
              value={overdueThreshold}
              onChange={(e) =>
                setOverdueThreshold(Math.max(1, Math.min(200, Number(e.target.value) || 10)))
              }
              data-testid="audit-overdue-threshold-input"
            />
            章
          </label>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => void handleRunAudit()}
            data-testid="run-consistency-audit-btn"
            className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs"
          >
            <ShieldCheck size={13} />
            {isRunning ? '体检扫描中…' : '一键执行体检'}
          </button>
        </div>
      </section>

      {!report ? (
        <div
          className="flex flex-col items-center justify-center rounded-lg border border-dashed px-6 py-14 text-center"
          style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
        >
          <ShieldCheck size={28} strokeWidth={1.4} className="mb-2.5 opacity-60" />
          <div className="text-[13px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            尚未执行体检
          </div>
          <p className="mt-1 max-w-md text-xs leading-relaxed">
            点击右上角「一键执行体检」，完全在本地 SQLite 快照上执行规则核查，不消耗任何模型 Token。
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Summary Strip */}
          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {metricTiles.map((tile) => {
              const selected = filterKind === tile.kind;
              const accentColor =
                tile.tone === 'danger'
                  ? 'var(--status-danger)'
                  : tile.tone === 'warn'
                    ? 'var(--status-warn)'
                    : 'var(--status-ok)';
              return (
                <button
                  key={tile.kind}
                  type="button"
                  onClick={() =>
                    setFilterKind((prev) => (prev === tile.kind ? 'all' : tile.kind))
                  }
                  data-testid={`audit-tile-${tile.kind}`}
                  className="rounded-lg border px-3.5 py-3 text-left transition-colors"
                  style={{
                    borderColor: selected
                      ? 'var(--border-focus)'
                      : 'var(--border-subtle)',
                    background: selected
                      ? 'var(--bg-surface-active)'
                      : 'var(--bg-surface)'
                  }}
                >
                  <div
                    className="font-mono-data text-[22px] font-semibold leading-tight"
                    style={{ color: tile.count > 0 ? accentColor : 'var(--text-primary)' }}
                  >
                    {tile.count}
                  </div>
                  <div className="mt-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                    {tile.label}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Scan meta & filter bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setFilterKind('all')}
                className={`px-2.5 py-1 text-[11px] ${
                  filterKind === 'all' ? 'nf-btn-primary' : 'nf-btn-ghost'
                }`}
              >
                全部 ({report.summary.totalIssues})
              </button>
              {(['overdue_main_foreshadowing', 'dead_character_in_future_outline', 'missing_voice_sample', 'dead_lore_entry'] as const).map(
                (kind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setFilterKind(kind)}
                    className={`px-2.5 py-1 text-[11px] ${
                      filterKind === kind ? 'nf-btn-primary' : 'nf-btn-ghost'
                    }`}
                  >
                    {KIND_LABELS[kind]}
                  </button>
                )
              )}
            </div>
            <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              基准：第{report.currentVolumeIndex}卷 / 已写至#{report.latestChapterIndex} · 扫描 {report.scannedChapters}章 / {report.scannedCharacters}角 / {report.scannedLoreEntries}词条 / {report.scannedForeshadowing}伏笔
            </span>
          </div>

          {/* Findings List */}
          {filteredIssues.length === 0 ? (
            <div
              className="flex items-center justify-center gap-2 rounded-lg border px-4 py-10 text-xs"
              style={{
                borderColor: 'var(--border-subtle)',
                background: 'var(--status-ok-soft)',
                color: 'var(--status-ok)'
              }}
            >
              <CheckCircle2 size={15} />
              <span>当前筛选下未发现跨卷一致性问题。</span>
            </div>
          ) : (
            <div className="space-y-2" data-testid="consistency-audit-issues">
              {filteredIssues.map((issue) => {
                const sev = SEVERITY_META[issue.severity];
                return (
                  <div
                    key={issue.id}
                    data-testid={`audit-issue-${issue.kind}`}
                    className="rounded-lg border px-4 py-3"
                    style={{
                      borderColor:
                        issue.severity === 'critical'
                          ? 'color-mix(in srgb, var(--status-danger) 30%, var(--border-subtle))'
                          : 'var(--border-subtle)',
                      background: 'var(--bg-surface)'
                    }}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={sev.tone}>
                            {issue.severity === 'critical' ? (
                              <AlertTriangle size={10} />
                            ) : (
                              <Info size={10} />
                            )}
                            {sev.label}
                          </Badge>
                          <Badge tone="neutral">{KIND_LABELS[issue.kind]}</Badge>
                          <span className="text-[13px] font-medium">{issue.title}</span>
                        </div>

                        <p
                          className="text-xs leading-relaxed"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {issue.description}
                        </p>

                        {issue.excerpt && (
                          <div
                            className="rounded px-2.5 py-1.5 font-mono-data text-[11px] leading-relaxed"
                            style={{
                              background: 'var(--bg-rail)',
                              color: 'var(--text-secondary)'
                            }}
                          >
                            {issue.excerpt}
                          </div>
                        )}

                        <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          建议：{issue.suggestion}
                        </p>
                      </div>

                      <button
                        type="button"
                        data-testid={`audit-jump-${issue.kind}`}
                        onClick={() => void handleJump(issue)}
                        className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2.5 py-1 text-[11px]"
                      >
                        {jumpLabel(issue)}
                        <ArrowRight size={11} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
