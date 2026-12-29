import { redactErrorInfo, redactSecrets } from '@main/infra/security/logRedactor';
import type { TokenUsage } from '@shared/types/domain';

export type AiErrorCode =
  | 'AUTH_ERROR'
  | 'RATE_LIMIT'
  | 'SERVER_ERROR'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'ABORTED'
  | 'INVALID_REQUEST'
  | 'INVALID_JSON'
  | 'NO_PROVIDER'
  | 'UNSUPPORTED_OPERATION'
  | 'ALL_PROVIDERS_FAILED';

export interface AiGatewayErrorOptions {
  code: AiErrorCode;
  retryable: boolean;
  statusCode?: number;
  retryAfterMs?: number;
  providerId?: string;
  model?: string;
  cause?: unknown;
  usage?: TokenUsage;
  costUsd?: number;
  finishReason?: string;
  rawPreview?: string;
  isSessionLimit?: boolean;
  secretsToRedact?: readonly (string | null | undefined)[];
}

function sanitizeCause(
  cause: unknown,
  secretsToRedact?: readonly (string | null | undefined)[]
): unknown {
  if (cause === undefined || cause === null) {
    return undefined;
  }
  const info = redactErrorInfo(cause, secretsToRedact);
  const sanitized = new Error(info.message);
  sanitized.name = info.name;
  if (info.stack) {
    sanitized.stack = info.stack;
  }
  if (info.status !== undefined) {
    (sanitized as Error & { status?: number }).status = info.status;
  }
  if (info.code !== undefined) {
    (sanitized as Error & { code?: string }).code = info.code;
  }
  return sanitized;
}

export class AiGatewayError extends Error {
  readonly code: AiErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly providerId?: string;
  readonly model?: string;
  readonly usage?: TokenUsage;
  readonly costUsd?: number;
  readonly finishReason?: string;
  readonly rawPreview?: string;
  readonly isSessionLimit?: boolean;

  constructor(message: string, options: AiGatewayErrorOptions) {
    const sanitizedCause = sanitizeCause(options.cause, options.secretsToRedact);
    super(
      redactSecrets(message, options.secretsToRedact),
      sanitizedCause !== undefined ? { cause: sanitizedCause } : undefined
    );
    this.name = 'AiGatewayError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.statusCode = options.statusCode;
    this.retryAfterMs = options.retryAfterMs;
    this.providerId = options.providerId;
    this.model = options.model;
    this.usage = options.usage;
    this.costUsd = options.costUsd;
    this.finishReason = options.finishReason;
    this.isSessionLimit = options.isSessionLimit;
    this.rawPreview =
      options.rawPreview !== undefined
        ? redactSecrets(options.rawPreview, options.secretsToRedact).slice(0, 400)
        : undefined;
  }
}

function isTimeoutErrorLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name === 'TimeoutError' || err.name === 'APIConnectionTimeoutError') {
    return true;
  }
  if (
    err.code === 'ETIMEDOUT' ||
    err.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    err.code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return true;
  }
  if (
    typeof err.message === 'string' &&
    /\btimeout\b|\btimed out\b|\bdue to timeout\b/i.test(err.message)
  ) {
    return true;
  }
  return false;
}

export function isAbortError(
  error: unknown,
  abortSignal?: AbortSignal,
  options: { treatUnabortedAbortAsTimeout?: boolean } = {}
): boolean {
  if (abortSignal?.aborted) {
    return true;
  }
  if (isTimeoutErrorLike(error)) {
    return false;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name === 'APIUserAbortError') {
    return true;
  }
  // If the caller supplied an AbortSignal that has NOT fired, or the adapter uses
  // an internal AbortController for HTTP timeouts, a raw AbortError is a timeout, not a caller abort.
  if (abortSignal !== undefined || options.treatUnabortedAbortAsTimeout) {
    return false;
  }
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') {
    return true;
  }
  if (
    typeof err.message === 'string' &&
    /\b(aborted|aborterror|request was aborted|user aborted)\b/i.test(err.message)
  ) {
    return true;
  }
  return false;
}

const SESSION_LIMIT_PATTERN =
  /user_session_limit|\btoo[\s_]+many[\s_]+concurrent[\s_]+sessions\b/i;

function isUserSessionLimitSignal(error: unknown, rawMessage: string): boolean {
  if (SESSION_LIMIT_PATTERN.test(rawMessage)) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const obj = error as {
    code?: unknown;
    type?: unknown;
    error?:
      | string
      | {
          code?: unknown;
          type?: unknown;
          message?: unknown;
          error?: {
            code?: unknown;
            type?: unknown;
            message?: unknown;
          };
        };
  };
  const nestedError =
    obj.error && typeof obj.error === 'object' ? obj.error : undefined;
  const candidates = [
    obj.code,
    obj.type,
    typeof obj.error === 'string' ? obj.error : undefined,
    nestedError?.code,
    nestedError?.type,
    nestedError?.message,
    nestedError?.error?.code,
    nestedError?.error?.type,
    nestedError?.error?.message
  ];
  return candidates.some(
    (val) => typeof val === 'string' && SESSION_LIMIT_PATTERN.test(val)
  );
}

export function isUserSessionLimitError(error: unknown): boolean {
  if (error instanceof AiGatewayError) {
    if (error.isSessionLimit !== undefined) {
      return error.isSessionLimit;
    }
    return (
      error.code === 'RATE_LIMIT' &&
      isUserSessionLimitSignal(error, error.message)
    );
  }
  const errObj =
    error && typeof error === 'object'
      ? (error as {
          message?: unknown;
          status?: unknown;
          statusCode?: unknown;
        })
      : undefined;
  const statusCode =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : undefined;
  if (statusCode !== undefined && statusCode !== 429) {
    return false;
  }
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error ?? '');
  return isUserSessionLimitSignal(error, rawMessage);
}

function parseRetryAfterMs(headersLike: unknown): number | undefined {
  if (!headersLike || typeof headersLike !== 'object') {
    return undefined;
  }

  let rawValue: string | null | undefined;
  const maybeHeaders = headersLike as {
    get?: (key: string) => string | null;
    [key: string]: unknown;
  };
  if (typeof maybeHeaders.get === 'function') {
    rawValue = maybeHeaders.get('retry-after') ?? maybeHeaders.get('Retry-After');
  } else {
    const val = maybeHeaders['retry-after'] ?? maybeHeaders['Retry-After'];
    rawValue = typeof val === 'string' ? val : undefined;
  }

  if (!rawValue) {
    return undefined;
  }

  const seconds = Number(rawValue.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const targetDateMs = Date.parse(rawValue);
  if (Number.isFinite(targetDateMs)) {
    const delta = targetDateMs - Date.now();
    return delta > 0 ? delta : 0;
  }

  return undefined;
}

export function classifyAiError(
  error: unknown,
  context: {
    providerId?: string;
    model?: string;
    abortSignal?: AbortSignal;
    treatUnabortedAbortAsTimeout?: boolean;
    secretsToRedact?: readonly (string | null | undefined)[];
  } = {}
): AiGatewayError {
  if (error instanceof AiGatewayError) {
    return error;
  }

  const secrets = context.secretsToRedact ?? [];

  if (
    isAbortError(error, context.abortSignal, {
      treatUnabortedAbortAsTimeout: context.treatUnabortedAbortAsTimeout
    })
  ) {
    return new AiGatewayError('AI request aborted by caller.', {
      code: 'ABORTED',
      retryable: false,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  const errObj =
    error && typeof error === 'object'
      ? (error as {
          message?: unknown;
          status?: unknown;
          statusCode?: unknown;
          code?: unknown;
          name?: unknown;
          headers?: unknown;
        })
      : undefined;

  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : String(error ?? 'Unknown AI error');

  const statusCode =
    typeof errObj?.status === 'number'
      ? errObj.status
      : typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : undefined;

  const retryAfterMs = parseRetryAfterMs(errObj?.headers);

  if (statusCode === 401 || statusCode === 403) {
    return new AiGatewayError(rawMessage, {
      code: 'AUTH_ERROR',
      retryable: false,
      statusCode,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  if (statusCode === 429) {
    const isSessionLimit = isUserSessionLimitSignal(error, rawMessage);
    return new AiGatewayError(rawMessage, {
      code: 'RATE_LIMIT',
      retryable: true,
      statusCode,
      retryAfterMs,
      ...(isSessionLimit ? { isSessionLimit: true } : {}),
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  if (statusCode === 408 || statusCode === 409 || statusCode === 425) {
    return new AiGatewayError(rawMessage, {
      code: 'TIMEOUT',
      retryable: true,
      statusCode,
      retryAfterMs,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  if (statusCode !== undefined && statusCode >= 500) {
    return new AiGatewayError(rawMessage, {
      code: 'SERVER_ERROR',
      retryable: true,
      statusCode,
      retryAfterMs,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return new AiGatewayError(rawMessage, {
      code: 'INVALID_REQUEST',
      retryable: false,
      statusCode,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  if (statusCode === undefined && isUserSessionLimitSignal(error, rawMessage)) {
    return new AiGatewayError(rawMessage, {
      code: 'RATE_LIMIT',
      retryable: true,
      retryAfterMs,
      isSessionLimit: true,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  const errCodeStr = typeof errObj?.code === 'string' ? errObj.code : '';
  const errNameStr = typeof errObj?.name === 'string' ? errObj.name : '';

  if (
    isTimeoutErrorLike(error) ||
    errNameStr === 'AbortError' ||
    errCodeStr === 'ABORT_ERR' ||
    /\b(aborted|aborterror)\b/i.test(rawMessage)
  ) {
    return new AiGatewayError(rawMessage, {
      code: 'TIMEOUT',
      retryable: true,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  if (
    errNameStr === 'APIConnectionError' ||
    [
      'ECONNRESET',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EPIPE',
      'ECONNABORTED',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET'
    ].includes(errCodeStr) ||
    /\bfetch failed\b|\bsocket hang up\b|\bnetwork\b|\bunexpected eof\b|\bpremature close\b|\bconnection reset\b|\bconnection closed\b|\bbroken pipe\b|\bother side closed\b|\bterminated\b/i.test(
      rawMessage
    )
  ) {
    return new AiGatewayError(rawMessage, {
      code: 'NETWORK_ERROR',
      retryable: true,
      providerId: context.providerId,
      model: context.model,
      cause: error,
      secretsToRedact: secrets
    });
  }

  return new AiGatewayError(rawMessage, {
    code: 'SERVER_ERROR',
    retryable: false,
    statusCode,
    providerId: context.providerId,
    model: context.model,
    cause: error,
    secretsToRedact: secrets
  });
}
