import type { ClockPort } from '@main/domain/ports';
import { evaluateDeepSeekOffPeakWindow } from '@main/domain/pipeline/offPeakScheduler';

export interface OffPeakAutoRunSchedule {
  status: 'idle' | 'waiting' | 'triggered' | 'cancelled';
  bookId: string | null;
  volumeId: string | null;
  nextStartIso: string | null;
  delayMs: number;
  message: string;
}

/**
 * Safe cancellable scheduler that queues a volume pipeline run for the next DeepSeek
 * off-peak window (UTC 16:30–00:30 / Beijing 00:30–08:30), or triggers immediately
 * when already inside the discount window.
 */
export class OffPeakAutoRunner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private state: OffPeakAutoRunSchedule = {
    status: 'idle',
    bookId: null,
    volumeId: null,
    nextStartIso: null,
    delayMs: 0,
    message: '未排队等待错峰窗口'
  };

  constructor(
    private readonly onTrigger: (bookId: string, volumeId: string) => void | Promise<void>,
    private readonly clock: ClockPort = { nowMs: () => Date.now() }
  ) {}

  getStatus(): OffPeakAutoRunSchedule {
    return { ...this.state };
  }

  schedule(bookId: string, volumeId: string): OffPeakAutoRunSchedule {
    this.clearTimer();
    const status = evaluateDeepSeekOffPeakWindow(this.clock.nowMs());
    if (status.isOffPeak) {
      this.state = {
        status: 'triggered',
        bookId,
        volumeId,
        nextStartIso: new Date(this.clock.nowMs()).toISOString(),
        delayMs: 0,
        message: '当前已在 DeepSeek 错峰优惠时段，已立即触发批跑'
      };
      void this.onTrigger(bookId, volumeId);
      return this.getStatus();
    }

    const delayMs = Math.max(1000, status.minutesUntilNextChange * 60_000);
    this.state = {
      status: 'waiting',
      bookId,
      volumeId,
      nextStartIso: status.nextTransitionIso,
      delayMs,
      message: `已排队等待错峰窗口（约 ${(delayMs / 3_600_000).toFixed(1)} 小时后启动）`
    };
    this.timer = setTimeout(() => {
      this.timer = null;
      this.state = {
        ...this.state,
        status: 'triggered',
        delayMs: 0,
        message: '已到达 DeepSeek 错峰窗口，已自动触发批跑'
      };
      void this.onTrigger(bookId, volumeId);
    }, Math.min(delayMs, 2_147_483_647));
    this.timer.unref?.();
    return this.getStatus();
  }

  cancel(): OffPeakAutoRunSchedule {
    this.clearTimer();
    this.state = {
      status: 'cancelled',
      bookId: null,
      volumeId: null,
      nextStartIso: null,
      delayMs: 0,
      message: '已取消错峰排队任务'
    };
    return this.getStatus();
  }

  dispose(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
