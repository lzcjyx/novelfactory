import type { Activity } from 'lucide-react';
import type {
  AgentRole,
  PipelineStage,
  ThinkingLevelOption,
  ThinkingOptions
} from '@shared/types/domain';

export const STAGES: ReadonlyArray<{ id: PipelineStage; label: string; short: string }> = [
  { id: 'beat', label: '1. 节拍编排', short: '节拍' },
  { id: 'assemble', label: '2. 记忆装配', short: '记忆' },
  { id: 'write', label: '3. 流式写稿', short: '写稿' },
  { id: 'critic', label: '4. 质检门禁', short: '质检' },
  { id: 'extract', label: '5. 状态落库', short: '落库' }
];

export const AGENT_ROLES: ReadonlyArray<{ role: AgentRole; label: string; hint: string }> = [
  { role: 'architect', label: 'Architect 策划师', hint: '世界观 / 总纲 / 卷纲' },
  { role: 'planner', label: 'Planner 分镜师', hint: '细纲拆节拍' },
  { role: 'writer', label: 'Writer 写手', hint: '流式正文生成' },
  { role: 'critic', label: 'Critic 审计官', hint: '逻辑 / OOC / 文风质检' },
  { role: 'extractor', label: 'Extractor 档案员', hint: '增量状态与摘要' }
];

export type ThinkingModeValue = '' | 'off' | 'on' | ThinkingLevelOption;

export interface RouteDraftEntry {
  primaryProviderId: string;
  primaryModel: string;
  primaryThinkingMode: ThinkingModeValue;
  primaryTemperature?: number;
  primaryMaxOutputTokensDraft: string;
  primaryThinking?: ThinkingOptions;
  fallbackProviderId: string;
  fallbackModel: string;
  fallbackTemperature?: number;
  fallbackMaxOutputTokensDraft: string;
  fallbackThinking?: ThinkingOptions;
}

export function parseMaxOutputTokensDraft(
  raw: string,
  label: string
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `${label} 需为 1–1000000 的整数（留空使用模型默认）`
    };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > 1_000_000) {
    return {
      ok: false,
      error: `${label} 需为 1–1000000 的整数（留空使用模型默认）`
    };
  }
  return { ok: true, value: num };
}

export function thinkingToMode(thinking?: ThinkingOptions): ThinkingModeValue {
  if (!thinking) return '';
  if (thinking.enabled === false) return 'off';
  if (thinking.level) return thinking.level;
  if (thinking.enabled === true || thinking.budgetTokens !== undefined) return 'on';
  return '';
}

export function modeToThinking(
  mode: ThinkingModeValue,
  existing?: ThinkingOptions
): ThinkingOptions | undefined {
  if (mode === '') return undefined;
  if (mode === 'off') return { enabled: false };
  if (mode === 'on') {
    return {
      enabled: true,
      ...(existing?.budgetTokens !== undefined ? { budgetTokens: existing.budgetTokens } : {})
    };
  }
  return {
    enabled: true,
    level: mode,
    ...(existing?.budgetTokens !== undefined ? { budgetTokens: existing.budgetTokens } : {})
  };
}

export function formatDurationCompact(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '-';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function SectionHeading({
  icon: Icon,
  title,
  description,
  right
}: {
  icon: typeof Activity;
  title: string;
  description?: string;
  right?: React.ReactNode;
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b pb-3"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <Icon size={14.5} strokeWidth={1.7} style={{ color: 'var(--text-muted)' }} />
          <h2 className="text-[14px] font-semibold tracking-[-0.01em]">{title}</h2>
        </div>
        {description && (
          <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
            {description}
          </p>
        )}
      </div>
      {right}
    </div>
  );
}
