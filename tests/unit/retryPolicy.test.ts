import { describe, expect, it } from 'vitest';
import { AiGatewayError, classifyAiError } from '@main/infra/ai/errors';
import { RetryPolicy } from '@main/infra/ai/retryPolicy';

describe('RetryPolicy', () => {
  it('retries 429 rate limits and 503 server errors with exponential backoff and succeeds', async () => {
    const sleepCalls: number[] = [];
    const retryEvents: number[] = [];
    const policy = new RetryPolicy(
      { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
        random: () => 0.5
      }
    );

    let attempts = 0;
    const result = await policy.execute(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error('Rate limit exceeded'), { status: 429 });
        }
        if (attempts === 2) {
          throw Object.assign(new Error('Upstream 503'), { status: 503 });
        }
        return 'ok';
      },
      {
        providerId: 'deepseek-main',
        model: 'deepseek-chat',
        onRetry: (info) => retryEvents.push(info.delayMs)
      }
    );

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
    expect(sleepCalls).toEqual([100, 200]);
    expect(retryEvents).toEqual([100, 200]);
  });

  it('honors Retry-After header seconds on 429 responses', async () => {
    const sleepCalls: number[] = [];
    const policy = new RetryPolicy(
      { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 5000, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        }
      }
    );

    let attempts = 0;
    await policy.execute(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Too many requests'), {
          status: 429,
          headers: new Headers({ 'retry-after': '2' })
        });
      }
      return 'done';
    });

    expect(sleepCalls).toEqual([2000]);
  });

  it('does not retry non-retryable 401 AUTH_ERROR or 400 INVALID_REQUEST', async () => {
    const sleepCalls: number[] = [];
    const policy = new RetryPolicy(
      { maxRetries: 3, baseDelayMs: 100 },
      {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        }
      }
    );

    let attempts = 0;
    await expect(
      policy.execute(async () => {
        attempts += 1;
        throw Object.assign(new Error('Invalid key sk-secret-1234567890'), {
          status: 401
        });
      })
    ).rejects.toMatchObject({
      code: 'AUTH_ERROR',
      retryable: false,
      statusCode: 401
    });

    expect(attempts).toBe(1);
    expect(sleepCalls).toEqual([]);
  });

  it('aborts immediately during backoff sleep when AbortController is triggered', async () => {
    const controller = new AbortController();
    const policy = new RetryPolicy({
      maxRetries: 3,
      baseDelayMs: 5000,
      maxDelayMs: 5000,
      jitterRatio: 0
    });

    let attempts = 0;
    const promise = policy.execute(
      async () => {
        attempts += 1;
        setTimeout(() => controller.abort(), 15);
        throw Object.assign(new Error('Temporary 502'), { status: 502 });
      },
      { abortSignal: controller.signal }
    );

    await expect(promise).rejects.toBeInstanceOf(AiGatewayError);
    await expect(promise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(attempts).toBe(1);
  });

  it('distinguishes internal timeout AbortError from caller AbortController cancellation', () => {
    const controller = new AbortController();
    const timeoutAbortErr = new DOMException('This operation was aborted', 'AbortError');

    const asTimeout = classifyAiError(timeoutAbortErr, {
      abortSignal: controller.signal,
      treatUnabortedAbortAsTimeout: true
    });
    expect(asTimeout.code).toBe('TIMEOUT');
    expect(asTimeout.retryable).toBe(true);

    const asTimeoutNoSignal = classifyAiError(timeoutAbortErr, {
      treatUnabortedAbortAsTimeout: true
    });
    expect(asTimeoutNoSignal.code).toBe('TIMEOUT');
    expect(asTimeoutNoSignal.retryable).toBe(true);

    controller.abort();
    const asCallerAbort = classifyAiError(timeoutAbortErr, {
      abortSignal: controller.signal,
      treatUnabortedAbortAsTimeout: true
    });
    expect(asCallerAbort.code).toBe('ABORTED');
    expect(asCallerAbort.retryable).toBe(false);
  });

  it('prevents 4x blind retry storm on TIMEOUT by default while honoring explicit maxTimeoutRetries', async () => {
    const sleepCalls: number[] = [];
    const defaultPolicy = new RetryPolicy(
      { maxRetries: 3, baseDelayMs: 100, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        }
      }
    );

    let defaultAttempts = 0;
    await expect(
      defaultPolicy.execute(async () => {
        defaultAttempts += 1;
        throw Object.assign(new Error('Request timed out'), {
          name: 'APIConnectionTimeoutError'
        });
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(defaultAttempts).toBe(1);
    expect(sleepCalls).toEqual([]);

    const cappedPolicy = new RetryPolicy(
      { maxRetries: 3, maxTimeoutRetries: 1, baseDelayMs: 50, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        }
      }
    );
    let cappedAttempts = 0;
    await expect(
      cappedPolicy.execute(async () => {
        cappedAttempts += 1;
        throw Object.assign(new Error('Request timed out'), {
          name: 'TimeoutError'
        });
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(cappedAttempts).toBe(2);
    expect(sleepCalls).toEqual([50]);
  });
});
