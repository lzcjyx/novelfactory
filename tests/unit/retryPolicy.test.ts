import { describe, expect, it } from 'vitest';
import {
  AiGatewayError,
  classifyAiError,
  isUserSessionLimitError
} from '@main/infra/ai/errors';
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

  it('detects 429 user_session_limit cleanly without misclassifying normal 429 or 400/401/500 errors', () => {
    const nestedOpenAiErr = Object.assign(new Error('429 Please retry later'), {
      status: 429,
      error: {
        message: 'Limit hit',
        code: 'user_session_limit'
      }
    });
    const classifiedNested = classifyAiError(nestedOpenAiErr);
    expect(classifiedNested.code).toBe('RATE_LIMIT');
    expect(classifiedNested.retryable).toBe(true);
    expect(classifiedNested.isSessionLimit).toBe(true);
    expect(isUserSessionLimitError(classifiedNested)).toBe(true);

    const flatErr = Object.assign(new Error('Rate limited'), {
      statusCode: 429,
      code: 'user_session_limit'
    });
    expect(isUserSessionLimitError(flatErr)).toBe(true);
    expect(classifyAiError(flatErr).isSessionLimit).toBe(true);

    const msgErr = Object.assign(
      new Error('429 Too many concurrent sessions, please retry later'),
      { status: 429 }
    );
    expect(classifyAiError(msgErr).isSessionLimit).toBe(true);

    const statuslessSseErr = {
      error: { error: { code: 'user_session_limit', message: 'busy' } }
    };
    const classifiedStatusless = classifyAiError(statuslessSseErr);
    expect(classifiedStatusless.code).toBe('RATE_LIMIT');
    expect(classifiedStatusless.retryable).toBe(true);
    expect(classifiedStatusless.isSessionLimit).toBe(true);

    const statuslessWithTimeoutAndNetwork = {
      error: {
        code: 'user_session_limit',
        message: 'Network timeout while waiting for session slot'
      }
    };
    const classifiedMixed = classifyAiError(statuslessWithTimeoutAndNetwork);
    expect(classifiedMixed.code).toBe('RATE_LIMIT');
    expect(classifiedMixed.retryable).toBe(true);
    expect(classifiedMixed.isSessionLimit).toBe(true);

    const stringifiedBody429 = Object.assign(new Error('429 status code'), {
      status: 429,
      error: '{"error":{"code":"user_session_limit"}}'
    });
    expect(isUserSessionLimitError(stringifiedBody429)).toBe(true);
    expect(classifyAiError(stringifiedBody429).isSessionLimit).toBe(true);

    const underscore429 = Object.assign(new Error('Rate limited'), {
      status: 429,
      code: 'too_many_concurrent_sessions'
    });
    expect(isUserSessionLimitError(underscore429)).toBe(true);
    expect(classifyAiError(underscore429).isSessionLimit).toBe(true);

    const manualGatewayErr = new AiGatewayError('Too many concurrent sessions', {
      code: 'RATE_LIMIT',
      retryable: true,
      statusCode: 429
    });
    expect(isUserSessionLimitError(manualGatewayErr)).toBe(true);

    const explicitFalseGatewayErr = new AiGatewayError('Too many concurrent sessions', {
      code: 'RATE_LIMIT',
      retryable: true,
      statusCode: 429,
      isSessionLimit: false
    });
    expect(isUserSessionLimitError(explicitFalseGatewayErr)).toBe(false);

    const normal429 = Object.assign(new Error('Rate limit exceeded: RPM'), {
      status: 429
    });
    const classifiedNormal = classifyAiError(normal429);
    expect(classifiedNormal.code).toBe('RATE_LIMIT');
    expect(classifiedNormal.isSessionLimit).toBeUndefined();
    expect(isUserSessionLimitError(classifiedNormal)).toBe(false);

    for (const status of [400, 401, 500]) {
      const non429 = Object.assign(
        new Error('Too many concurrent sessions (user_session_limit)'),
        { status }
      );
      expect(isUserSessionLimitError(non429)).toBe(false);
      const classified = classifyAiError(non429);
      expect(classified.isSessionLimit).toBeUndefined();
      expect(classified.code).not.toBe('RATE_LIMIT');
    }
  });

  it('applies configurable session-limit cooldown scaling, honors dynamic resolver & Retry-After max, and aborts during wait', async () => {
    const sleepCalls: number[] = [];
    let dynamicCooldownMs = 4000;
    const policy = new RetryPolicy(
      { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
        getSessionLimitCooldownMs: () => dynamicCooldownMs
      }
    );

    let attempts = 0;
    const res = await policy.execute(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Too many concurrent sessions'), {
          status: 429,
          headers: new Headers({ 'retry-after': '1' }) // shorter than 4000ms cooldown
        });
      }
      if (attempts === 2) {
        throw Object.assign(new Error('Please retry later'), {
          status: 429,
          error: { code: 'user_session_limit' }
        });
      }
      if (attempts === 3) {
        dynamicCooldownMs = 3000;
        throw Object.assign(new Error('Busy'), {
          status: 429,
          code: 'user_session_limit',
          headers: new Headers({ 'retry-after': '12' }) // longer than 3000 * 3 = 9000ms
        });
      }
      return 'recovered';
    });

    expect(res).toBe('recovered');
    expect(attempts).toBe(4);
    expect(sleepCalls).toEqual([4000, 8000, 12000]);

    // Statusless user_session_limit mentioning timeout still retries with session cooldown (maxTimeoutRetries: 0)
    const mixedSleeps: number[] = [];
    const mixedPolicy = new RetryPolicy(
      { maxRetries: 1, maxTimeoutRetries: 0, sessionLimitCooldownMs: 3500, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          mixedSleeps.push(ms);
        }
      }
    );
    let mixedAttempts = 0;
    const mixedRes = await mixedPolicy.execute(async () => {
      mixedAttempts += 1;
      if (mixedAttempts === 1) {
        throw {
          error: {
            code: 'user_session_limit',
            message: 'Network timeout while waiting for session slot'
          }
        };
      }
      return 'ok';
    });
    expect(mixedRes).toBe('ok');
    expect(mixedAttempts).toBe(2);
    expect(mixedSleeps).toEqual([3500]);

    // Manual AiGatewayError with RATE_LIMIT + session limit message uses sessionLimitCooldownMs
    const manualSleeps: number[] = [];
    const manualPolicy = new RetryPolicy(
      { maxRetries: 1, baseDelayMs: 100, sessionLimitCooldownMs: 2500, jitterRatio: 0 },
      {
        sleep: async (ms) => {
          manualSleeps.push(ms);
        }
      }
    );
    let manualAttempts = 0;
    await manualPolicy.execute(async () => {
      manualAttempts += 1;
      if (manualAttempts === 1) {
        throw new AiGatewayError('Too many concurrent sessions', {
          code: 'RATE_LIMIT',
          retryable: true,
          statusCode: 429
        });
      }
      return 'ok';
    });
    expect(manualSleeps).toEqual([2500]);

    // Explicit 0 disables special cooldown and falls back to normal exponential backoff
    const disabledSleeps: number[] = [];
    const disabledPolicy = new RetryPolicy(
      {
        maxRetries: 2,
        baseDelayMs: 120,
        maxDelayMs: 1000,
        jitterRatio: 0,
        sessionLimitCooldownMs: 0
      },
      {
        sleep: async (ms) => {
          disabledSleeps.push(ms);
        }
      }
    );
    let disabledAttempts = 0;
    await expect(
      disabledPolicy.execute(async () => {
        disabledAttempts += 1;
        throw Object.assign(new Error('user_session_limit'), { status: 429 });
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMIT', isSessionLimit: true });
    expect(disabledAttempts).toBe(3);
    expect(disabledSleeps).toEqual([120, 240]);

    // AbortSignal cancels session-limit cooldown wait immediately
    const controller = new AbortController();
    const abortPolicy = new RetryPolicy({
      maxRetries: 2,
      sessionLimitCooldownMs: 30_000,
      jitterRatio: 0
    });
    const started = Date.now();
    let abortAttempts = 0;
    const abortPromise = abortPolicy.execute(
      async () => {
        abortAttempts += 1;
        setTimeout(() => controller.abort(), 20);
        throw Object.assign(new Error('Too many concurrent sessions'), {
          status: 429,
          code: 'user_session_limit'
        });
      },
      { abortSignal: controller.signal }
    );
    await expect(abortPromise).rejects.toMatchObject({ code: 'ABORTED' });
    expect(abortAttempts).toBe(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('classifies proxy mid-stream drops (unexpected EOF / premature close / ECONNABORTED) as retryable NETWORK_ERROR', () => {
    for (const err of [
      new Error('unexpected EOF'),
      new Error('premature close'),
      new Error('connection closed before response'),
      new TypeError('terminated'),
      new Error('other side closed'),
      Object.assign(new Error('read error'), { code: 'ECONNABORTED' })
    ]) {
      const classified = classifyAiError(err);
      expect(classified.code).toBe('NETWORK_ERROR');
      expect(classified.retryable).toBe(true);
    }

    const nonRetryable = classifyAiError(new Error('internal schema mismatch'));
    expect(nonRetryable.code).toBe('SERVER_ERROR');
    expect(nonRetryable.retryable).toBe(false);
  });
});
