import type {
  ApprovalStatus,
  ChapterStatus,
  ForeshadowingStatus,
  PipelineRunStatus,
  RoleTier
} from '@shared/types/domain';

type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'info';

const TONE_STYLE: Record<Tone, { bg: string; color: string; border: string }> = {
  neutral: {
    bg: 'var(--bg-surface-elevated)',
    color: 'var(--text-secondary)',
    border: 'var(--border-subtle)'
  },
  accent: {
    bg: 'var(--accent-soft)',
    color: 'var(--accent-text)',
    border: 'var(--accent-border)'
  },
  ok: {
    bg: 'var(--status-ok-soft)',
    color: 'var(--status-ok)',
    border: 'color-mix(in srgb, var(--status-ok) 36%, transparent)'
  },
  warn: {
    bg: 'var(--status-warn-soft)',
    color: 'var(--status-warn)',
    border: 'color-mix(in srgb, var(--status-warn) 36%, transparent)'
  },
  danger: {
    bg: 'var(--status-danger-soft)',
    color: 'var(--status-danger)',
    border: 'color-mix(in srgb, var(--status-danger) 36%, transparent)'
  },
  info: {
    bg: 'var(--status-info-soft)',
    color: 'var(--status-info)',
    border: 'color-mix(in srgb, var(--status-info) 36%, transparent)'
  }
};

export function Badge({
  tone = 'neutral',
  children,
  className = ''
}: {
  tone?: Tone;
  children: React.ReactNode;
  className?: string;
}) {
  const s = TONE_STYLE[tone];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight ${className}`}
      style={{ background: s.bg, color: s.color, borderColor: s.border }}
    >
      {children}
    </span>
  );
}

const CHAPTER_STATUS_MAP: Record<ChapterStatus, { label: string; tone: Tone }> = {
  planned: { label: '细纲', tone: 'neutral' },
  generating: { label: '生成中', tone: 'info' },
  critic_paused: { label: '质检暂停', tone: 'danger' },
  approved: { label: '已通过', tone: 'ok' },
  finalized: { label: '已定稿', tone: 'ok' }
};

export function ChapterStatusBadge({ status }: { status: ChapterStatus }) {
  const meta = CHAPTER_STATUS_MAP[status];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

const APPROVAL_MAP: Record<ApprovalStatus, { label: string; tone: Tone }> = {
  draft: { label: '草稿 · 待批准', tone: 'warn' },
  approved: { label: '已锁定批准', tone: 'ok' },
  completed: { label: '本卷已完结', tone: 'accent' }
};

export function ApprovalBadge({ status }: { status: ApprovalStatus }) {
  const meta = APPROVAL_MAP[status];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

const RUN_STATUS_MAP: Record<PipelineRunStatus, { label: string; tone: Tone }> = {
  running: { label: '批跑中', tone: 'info' },
  paused_critic: { label: '质检暂停', tone: 'danger' },
  paused_budget: { label: '预算熔断', tone: 'warn' },
  paused_user: { label: '已暂停', tone: 'neutral' },
  failed: { label: '运行异常', tone: 'danger' },
  completed: { label: '已完成', tone: 'ok' }
};

export function RunStatusBadge({ status }: { status: PipelineRunStatus }) {
  const meta = RUN_STATUS_MAP[status];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

const ROLE_TIER_MAP: Record<RoleTier, { label: string; tone: Tone }> = {
  protagonist: { label: '主角', tone: 'accent' },
  major: { label: '重要', tone: 'info' },
  supporting: { label: '配角', tone: 'neutral' },
  antagonist: { label: '反派', tone: 'danger' }
};

export function RoleTierBadge({ tier }: { tier: RoleTier }) {
  const meta = ROLE_TIER_MAP[tier];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

const FORESHADOW_MAP: Record<ForeshadowingStatus, { label: string; tone: Tone }> = {
  open: { label: '未回收', tone: 'warn' },
  hinted: { label: '推进中', tone: 'info' },
  resolved: { label: '已回收', tone: 'ok' },
  abandoned: { label: '已弃用', tone: 'neutral' }
};

export function ForeshadowingStatusBadge({ status }: { status: ForeshadowingStatus }) {
  const meta = FORESHADOW_MAP[status];
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}
