import type { OffPeakWindowStatus } from '@shared/types/domain';

/**
 * Pure domain scheduler for DeepSeek official off-peak pricing window:
 * UTC 16:30–00:30 (Beijing Time UTC+8: 00:30–08:30), 50%–75% discount window.
 */
export function evaluateDeepSeekOffPeakWindow(nowMs = Date.now()): OffPeakWindowStatus {
  const date = new Date(nowMs);
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  const startMinutes = 16 * 60 + 30; // 16:30 UTC
  const endMinutes = 30; // 00:30 UTC

  const inWindow = utcMinutes >= startMinutes || utcMinutes < endMinutes;
  const targetStart = new Date(date);
  targetStart.setUTCSeconds(0, 0);
  const targetEnd = new Date(date);
  targetEnd.setUTCSeconds(0, 0);

  if (inWindow) {
    if (utcMinutes >= startMinutes) {
      targetEnd.setUTCDate(targetEnd.getUTCDate() + 1);
    }
    targetEnd.setUTCHours(0, 30, 0, 0);
    const remainingMinutes = Math.max(0, Math.round((targetEnd.getTime() - nowMs) / 60_000));
    return {
      isOffPeak: true,
      windowLabel: '北京时间 00:30–08:30（UTC 16:30–00:30）',
      minutesUntilNextChange: remainingMinutes,
      nextTransitionIso: targetEnd.toISOString(),
      recommendation: `当前处于 DeepSeek 错峰优惠窗口，剩余约 ${remainingMinutes} 分钟，适合立即启动大批量章节生成。`
    };
  }

  targetStart.setUTCHours(16, 30, 0, 0);
  if (targetStart.getTime() <= nowMs) {
    targetStart.setUTCDate(targetStart.getUTCDate() + 1);
  }
  const waitMinutes = Math.max(0, Math.round((targetStart.getTime() - nowMs) / 60_000));
  const waitHours = (waitMinutes / 60).toFixed(1);
  return {
    isOffPeak: false,
    windowLabel: '北京时间 00:30–08:30（UTC 16:30–00:30）',
    minutesUntilNextChange: waitMinutes,
    nextTransitionIso: targetStart.toISOString(),
    recommendation: `当前为标准计费时段，距下次错峰窗口约 ${waitHours} 小时（也可先导出 Batch JSONL 队列）。`
  };
}
