import type { CriticIssue } from '@shared/contracts/pipeline';

export const DEFAULT_CRITIC_THRESHOLD = 75;

/** Shared by the live pipeline and both eval runners. Never trust the model's passed flag. */
export function decideCriticPass(
  report: {
    total_score: number;
    issues: readonly Pick<CriticIssue, 'category' | 'severity'>[];
  },
  passThreshold = DEFAULT_CRITIC_THRESHOLD
) {
  const criticalCount = report.issues.filter((i) => i.severity === 'critical').length;
  const majorInfoLeakCount = report.issues.filter(
    (i) => i.severity === 'major' && i.category === 'info_leak'
  ).length;
  const reasons: string[] = [];
  if (criticalCount) reasons.push(`${criticalCount} 项 critical 硬伤`);
  if (majorInfoLeakCount) reasons.push(`${majorInfoLeakCount} 项严重信息差穿帮（major/info_leak）`);
  if (report.total_score < passThreshold) {
    reasons.push(`得分 ${report.total_score} 低于阈值 ${passThreshold}`);
  }
  return {
    passed: reasons.length === 0,
    criticalCount,
    blockReason: reasons.length ? reasons.join('；') : null
  };
}
