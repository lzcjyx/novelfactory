import type {
  ApprovalStatus,
  ChapterStatus,
  ForeshadowingStatus,
  PipelineRunStatus,
  RoleTier
} from '@shared/types/domain';

type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'info';

const TONE_STYLE: Record<Tone, { bg: string; color: string; dot: string }> = {
  neutral: {
    bg: 'var(--bg-surface-hover)',
    color: 'var(--text-secondary)',
    dot: 'var(--text-muted)'
  },
  accent: {
    bg: 'var(--accent-soft)',
    color: 'var(--accent-text)',
    dot: 'var(--mark-warm)'
  },
  ok: {
    bg: 'var(--status-ok-soft)',
    color: 'var(--status-ok)',
    dot: 'var(--status-ok)'
  },
  warn: {
    bg: 'var(--status-warn-soft)',
    color: 'var(--status-warn)',
    dot: 'var(--status-warn)'
  },
  danger: {
    bg: 'var(--status-danger-soft)',
    color: 'var(--status-danger)',
    dot: 'var(--status-danger)'
  },
  info: {
    bg: 'var(--status-info-soft)',
    color: 'var(--status-info)',
    dot: 'var(--status-info)'
  }
};

export function Badge({
  tone = 'neutral',
  dot = false,
  children,
  className = '',
  'data-testid': dataTestId
}: {
  tone?: Tone;
  dot?: boolean;
  children: React.ReactNode;
  className?: string;
  'data-testid'?: string;
}) {
  const s = TONE_STYLE[tone];
  return (
    <span
      data-testid={dataTestId}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-tight ${className}`}
      style={{ background: s.bg, color: s.color }}
    >
      {dot && (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: s.dot }}
        />
      )}
      {children}
    </span>
  );
}

/** Whisper-quiet inline status indicator used in dense lists & trees (no pill confetti). */
export function StatusDotLabel({
  tone = 'neutral',
  pulse = false,
  children,
  className = ''
}: {
  tone?: Tone;
  pulse?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  const s = TONE_STYLE[tone];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 text-[11px] leading-tight ${className}`}
      style={{ color: tone === 'neutral' ? 'var(--text-muted)' : s.color }}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${pulse ? 'animate-nf-pulse' : ''}`}
        style={{ background: s.dot }}
      />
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

export function ChapterStatusBadge({
  status,
  compact = false
}: {
  status: ChapterStatus;
  compact?: boolean;
}) {
  const meta = CHAPTER_STATUS_MAP[status];
  if (compact) {
    return (
      <StatusDotLabel tone={meta.tone} pulse={status === 'generating'}>
        {meta.label}
      </StatusDotLabel>
    );
  }
  return (
    <Badge tone={meta.tone} dot>
      {meta.label}
    </Badge>
  );
}

const APPROVAL_MAP: Record<ApprovalStatus, { label: string; tone: Tone }> = {
  draft: { label: '草稿 · 待批准', tone: 'warn' },
  approved: { label: '已锁定批准', tone: 'ok' },
  completed: { label: '本卷已完结', tone: 'accent' }
};

export function ApprovalBadge({
  status,
  compact = false
}: {
  status: ApprovalStatus;
  compact?: boolean;
}) {
  const meta = APPROVAL_MAP[status];
  if (compact) {
    return <StatusDotLabel tone={meta.tone}>{meta.label}</StatusDotLabel>;
  }
  return (
    <Badge tone={meta.tone} dot>
      {meta.label}
    </Badge>
  );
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
  return (
    <Badge tone={meta.tone} dot>
      {meta.label}
    </Badge>
  );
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
  return (
    <Badge tone={meta.tone} dot>
      {meta.label}
    </Badge>
  );
}
