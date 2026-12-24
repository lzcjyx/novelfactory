export type SleepFn = (ms: number, abortSignal?: AbortSignal) => Promise<void>;

export function normalizeDelayMs(ms: number | undefined): number {
  return ms !== undefined && Number.isFinite(ms)
    ? Math.max(0, Math.round(ms))
    : 0;
}

/**
 * Sleeps for `ms` milliseconds while responding immediately to `abortSignal`.
 * Throws a standard `AbortError` so domain pipelines stay decoupled from infra errors.
 */
export function abortableSleep(
  ms: number,
  abortSignal?: AbortSignal
): Promise<void> {
  if (abortSignal?.aborted) {
    const err = new Error('Pipeline run aborted.');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      const err = new Error('Pipeline run aborted.');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.round(ms));
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}
