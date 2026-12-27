/**
 * DeepSeek API Off-Peak pricing window (50% discount):
 * 16:30–00:30 UTC daily (equivalent to 00:30–08:30 Asia/Shanghai).
 */
export function isDeepSeekOffPeakUtc(nowMs: number = Date.now()): {
  isOffPeak: boolean;
  label: string;
  windowDesc: string;
  minutesUntilChange: number;
} {
  const date = new Date(nowMs);
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  const startMinutes = 16 * 60 + 30; // 16:30 UTC
  const endMinutes = 30; // 00:30 UTC

  const isOffPeak = utcMinutes >= startMinutes || utcMinutes < endMinutes;
  let minutesUntilChange: number;
  if (isOffPeak) {
    minutesUntilChange =
      utcMinutes < endMinutes
        ? endMinutes - utcMinutes
        : 24 * 60 - utcMinutes + endMinutes;
  } else {
    minutesUntilChange = startMinutes - utcMinutes;
  }

  return {
    isOffPeak,
    label: isOffPeak ? 'DeepSeek 错峰 5 折时段' : 'DeepSeek 标准时段',
    windowDesc: '每日 00:30–08:30（北京时间 / 16:30–00:30 UTC）',
    minutesUntilChange
  };
}
