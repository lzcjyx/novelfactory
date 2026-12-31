import { z } from 'zod';

/** Local cross-checks are leads for the editor, never additional model-scored issues. */
export const ContinuitySignalSchema = z.object({
  kind: z.enum(['knowledge_gap', 'custody_gap']),
  actor: z.string(),
  subject: z.string(),
  source: z.enum(['snapshot', 'ledger', 'previous_tail', 'current_prose']),
  sourceChapter: z.number().int().nonnegative(),
  prior: z.string(),
  quote: z.string()
});
export type ContinuitySignal = z.infer<typeof ContinuitySignalSchema>;

/** Keep the severity policy identical in the gate, inspector and evaluation reports. */
export function continuityGrade(issue: { category: string; severity: string }) {
  if (issue.category === 'info_leak') {
    return issue.severity === 'critical' || issue.severity === 'major' ? 'blocking_leak' : 'minor_leak';
  }
  if (issue.category === 'ooc') return issue.severity === 'critical' ? 'blocking_ooc' : 'general_ooc';
  return null;
}

export const CONTINUITY_LABELS = {
  blocking_leak: '严重信息差 · 拦截', minor_leak: '轻微信息差 · 提示',
  blocking_ooc: '人设硬伤 · 拦截', general_ooc: '一般人设问题 · 提示'
} as const;
