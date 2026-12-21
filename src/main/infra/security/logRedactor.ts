const REDACTED_TOKEN = '***REDACTED***';

const SECRET_PATTERNS: readonly { pattern: RegExp; replacement: string }[] = [
  // Authorization headers
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: `$1${REDACTED_TOKEN}`
  },
  // Header, JSON field, or query-param keys: x-goog-api-key, x-api-key, api_key, apiKey, access_token
  {
    pattern:
      /(\b(?:x-goog-api-key|x-api-key|api[_-]?key|access[_-]?token)\b["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi,
    replacement: `$1${REDACTED_TOKEN}`
  },
  {
    pattern: /([?&](?:key|api[_-]?key|token)=)([^&\s"']+)/gi,
    replacement: `$1${REDACTED_TOKEN}`
  },
  // Google API keys (AIza...)
  {
    pattern: /\bAIza[0-9A-Za-z_-]{12,}\b/g,
    replacement: `AIza${REDACTED_TOKEN}`
  },
  // OpenAI / DeepSeek / OpenRouter / SiliconFlow sk- keys
  {
    pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g,
    replacement: `sk-${REDACTED_TOKEN}`
  },
  // SiliconFlow pk- keys
  {
    pattern: /\bpk-[A-Za-z0-9_-]{8,}\b/g,
    replacement: `pk-${REDACTED_TOKEN}`
  }
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts API keys, authorization tokens, and explicit runtime secrets from logs or errors.
 */
export function redactSecrets(
  input: string,
  extraSecrets: readonly (string | null | undefined)[] = []
): string {
  if (!input) {
    return input;
  }

  let output = input;

  const explicit = extraSecrets
    .filter((item): item is string => typeof item === 'string' && item.trim().length >= 6)
    .sort((a, b) => b.length - a.length);

  for (const secret of explicit) {
    const escaped = escapeRegExp(secret);
    output = output.replace(new RegExp(escaped, 'g'), REDACTED_TOKEN);
  }

  for (const { pattern, replacement } of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }

  return output;
}

/**
 * Produces a safe masked display preview for UI metadata (e.g. `sk-***9a2f`).
 */
export function maskApiKeyPreview(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.length <= 10) {
    return '****';
  }
  const prefixLen =
    trimmed.startsWith('sk-') || trimmed.startsWith('pk-')
      ? 3
      : trimmed.startsWith('AIza')
        ? 4
        : 2;
  const suffix = trimmed.slice(-4);
  return `${trimmed.slice(0, prefixLen)}***${suffix}`;
}

export interface RedactedErrorInfo {
  name: string;
  message: string;
  stack?: string;
  status?: number;
  code?: string;
}

/**
 * Extracts a sanitized error summary safe for persistence and renderer reporting.
 */
export function redactErrorInfo(
  error: unknown,
  extraSecrets: readonly (string | null | undefined)[] = []
): RedactedErrorInfo {
  if (error instanceof Error) {
    const record = error as Error & {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
    };
    const status =
      typeof record.status === 'number'
        ? record.status
        : typeof record.statusCode === 'number'
          ? record.statusCode
          : undefined;
    const code = typeof record.code === 'string' ? record.code : undefined;

    return {
      name: error.name || 'Error',
      message: redactSecrets(error.message || 'Unknown error', extraSecrets),
      stack: error.stack ? redactSecrets(error.stack, extraSecrets) : undefined,
      status,
      code
    };
  }

  if (typeof error === 'string') {
    return {
      name: 'Error',
      message: redactSecrets(error, extraSecrets)
    };
  }

  let serialized = 'Unknown non-Error failure';
  try {
    serialized = JSON.stringify(sanitizeUnknownValue(error, extraSecrets, new WeakSet()));
  } catch {
    serialized = redactSecrets(String(error), extraSecrets);
  }

  return {
    name: 'Error',
    message: serialized
  };
}

function sanitizeUnknownValue(
  value: unknown,
  extraSecrets: readonly (string | null | undefined)[],
  seen: WeakSet<object>
): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value, extraSecrets);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknownValue(item, extraSecrets, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^(authorization|x-goog-api-key|x-api-key|api[_-]?key|secret|password|token)$/i.test(k)) {
      out[k] = REDACTED_TOKEN;
    } else {
      out[k] = sanitizeUnknownValue(v, extraSecrets, seen);
    }
  }
  return out;
}
