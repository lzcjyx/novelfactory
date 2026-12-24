import { DEFAULT_AI_RUNTIME_SETTINGS } from '@shared/contracts/ai';
import {
  AiGatewayError,
  classifyAiError,
  isUserSessionLimitError
} from './errors';

export interface RetryPolicyConfig {
  maxRetries: number;
  maxTimeoutRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  sessionLimitCooldownMs: number;
}

export interface RetryEventInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error: AiGatewayError;
}

export interface RetryDependencies {
  sleep?: (ms: number, abortSignal?: AbortSignal) => Promise<void>;
  random?: () => number;
  getSessionLimitCooldownMs?: () => number;
}

export const DEFAULT_RETRY_POLICY_CONFIG: RetryPolicyConfig = {
  maxRetries: 3,
  maxTimeoutRetries: 0,
  baseDelayMs: 600,
  maxDelayMs: 15_000,
  jitterRatio: 0.25,
  sessionLimitCooldownMs: DEFAULT_AI_RUNTIME_SETTINGS.sessionLimitCooldownMs
};

export function defaultAbortableSleep(
  ms: number,
  abortSignal?: AbortSignal
): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (abortSignal?.aborted) {
    return Promise.reject(
      new AiGatewayError('AI retry wait aborted by caller.', {
        code: 'ABORTED',
        retryable: false
      })
    );
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = (): void => {
      clearTimeout(timer);
      reject(
        new AiGatewayError('AI retry wait aborted by caller.', {
          code: 'ABORTED',
          retryable: false
        })
      );
    };

    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class RetryPolicy {
  private readonly config: RetryPolicyConfig;
  private readonly sleepFn: (ms: number, abortSignal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly getSessionLimitCooldownMsFn?: () => number;

  constructor(
    config: Partial<RetryPolicyConfig> = {},
    deps: RetryDependencies = {}
  ) {
    this.config = { ...DEFAULT_RETRY_POLICY_CONFIG, ...config };
    this.sleepFn = deps.sleep ?? defaultAbortableSleep;
    this.randomFn = deps.random ?? Math.random;
    this.getSessionLimitCooldownMsFn = deps.getSessionLimitCooldownMs;
  }

  private resolveSessionLimitCooldownMs(): number {
    const raw = this.getSessionLimitCooldownMsFn
      ? this.getSessionLimitCooldownMsFn()
      : this.config.sessionLimitCooldownMs;
    return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  }

  computeBackoffDelayMs(
    attempt: number,
    retryAfterMs?: number,
    options: { isSessionLimit?: boolean } = {}
  ): number {
    if (options.isSessionLimit) {
      const sessionCooldownMs = this.resolveSessionLimitCooldownMs();
      if (sessionCooldownMs > 0) {
        const scaledCooldownMs =
          sessionCooldownMs * Math.min(Math.max(1, attempt), 3);
        if (
          retryAfterMs !== undefined &&
          Number.isFinite(retryAfterMs) &&
          retryAfterMs >= 0
        ) {
          return Math.max(scaledCooldownMs, retryAfterMs);
        }
        return scaledCooldownMs;
      }
    }

    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return Math.min(Math.max(0, retryAfterMs), Math.max(this.config.maxDelayMs, retryAfterMs));
    }
    const exponential =
      this.config.baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
    const capped = Math.min(exponential, this.config.maxDelayMs);
    const jitterWindow = capped * this.config.jitterRatio;
    const offset = (this.randomFn() * 2 - 1) * jitterWindow;
    return Math.max(0, Math.round(capped + offset));
  }

  async execute<T>(
    operation: (attempt: number) => Promise<T>,
    options: {
      abortSignal?: AbortSignal;
      providerId?: string;
      model?: string;
      secretsToRedact?: readonly (string | null | undefined)[];
      onRetry?: (info: RetryEventInfo) => void;
    } = {}
  ): Promise<T> {
    const totalAttempts = Math.max(1, this.config.maxRetries + 1);
    const maxTimeoutRetries = Math.max(0, this.config.maxTimeoutRetries);
    let timeoutRetriesUsed = 0;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      if (options.abortSignal?.aborted) {
        throw new AiGatewayError('AI request aborted by caller.', {
          code: 'ABORTED',
          retryable: false,
          providerId: options.providerId,
          model: options.model
        });
      }

      try {
        return await operation(attempt);
      } catch (err) {
        const classified = classifyAiError(err, {
          providerId: options.providerId,
          model: options.model,
          abortSignal: options.abortSignal,
          secretsToRedact: options.secretsToRedact
        });

        const hasRemainingRetries = attempt < totalAttempts;
        if (!classified.retryable || !hasRemainingRetries) {
          throw classified;
        }
        if (classified.code === 'TIMEOUT') {
          if (timeoutRetriesUsed >= maxTimeoutRetries) {
            throw classified;
          }
          timeoutRetriesUsed += 1;
        }

        const delayMs = this.computeBackoffDelayMs(
          attempt,
          classified.retryAfterMs,
          { isSessionLimit: isUserSessionLimitError(classified) }
        );
        options.onRetry?.({
          attempt,
          maxRetries: this.config.maxRetries,
          delayMs,
          error: classified
        });

        await this.sleepFn(delayMs, options.abortSignal);
      }
    }

    throw new AiGatewayError('RetryPolicy reached unreachable state.', {
      code: 'SERVER_ERROR',
      retryable: false,
      providerId: options.providerId,
      model: options.model
    });
  }
}
