import type { z } from 'zod';
import { redactSecrets } from '@main/infra/security/logRedactor';
import type { TokenUsage } from '@shared/types/domain';
import { AiGatewayError } from './errors';

export interface ParsedJsonResult<T> {
  data: T;
  rawText: string;
  repaired: boolean;
}

function stripLeadingThinkingBlocks(raw: string): string {
  let out = raw.trimStart();
  // Strip one or more leading <think>...</think> blocks.
  while (/^<think>/i.test(out)) {
    const closeMatch = out.match(/^<think>[\s\S]*?<\/think>\s*/i);
    if (!closeMatch) {
      break;
    }
    out = out.slice(closeMatch[0].length);
  }
  // Handle models that omit the opening <think> tag and emit "...reasoning...\n</think>\n{...}".
  const orphanClose = out.match(/^[\s\S]*?<\/think>\s*/i);
  if (orphanClose && !orphanClose[0].trimStart().startsWith('{') && !orphanClose[0].trimStart().startsWith('[')) {
    out = out.slice(orphanClose[0].length);
  }
  return out.trim();
}

function extractMarkdownFencedBlocks(raw: string): string[] {
  const trimmed = raw.trim();
  const blocks: string[] = [];

  const exact = trimmed.match(/^```(?:json|jsonc|JSON|JSONC)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/);
  if (exact?.[1] !== undefined) {
    blocks.push(exact[1].trim());
    return blocks;
  }

  const fenceRegex = /```(?:json|jsonc|JSON|JSONC)?\s*\r?\n([\s\S]*?)\r?\n?```/g;
  for (const match of trimmed.matchAll(fenceRegex)) {
    const body = match[1]?.trim();
    if (body) {
      blocks.push(body);
    }
  }
  return blocks;
}

function stripCommentsOutsideStrings(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    // Strip // comments outside strings
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      out += '\n';
      continue;
    }

    // Strip /* ... */ comments outside strings
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        i += 1;
      }
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

function extractBalancedJsonSubstring(raw: string): string | null {
  const startObj = raw.indexOf('{');
  const startArr = raw.indexOf('[');
  let start = -1;
  if (startObj !== -1 && startArr !== -1) {
    start = Math.min(startObj, startArr);
  } else {
    start = Math.max(startObj, startArr);
  }
  if (start === -1) {
    return null;
  }

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      const expected = stack.pop();
      if (ch !== expected) {
        return null;
      }
      if (stack.length === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }

  return null;
}

/**
 * Applies conservative string-aware repairs for common LLM JSON glitches:
 * - Escapes raw unescaped newlines/tabs inside JSON string literals
 * - Strips line/block comments outside strings
 * - Removes trailing commas before `}` or `]`
 */
export function repairJsonSyntax(raw: string): string {
  const commentFree = stripCommentsOutsideStrings(raw);
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < commentFree.length; i += 1) {
    const ch = commentFree[i]!;

    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }

  // Remove trailing commas outside string literals: `,   }` or `,   ]`
  return removeTrailingCommasOutsideStrings(out);
}

function tryParseCandidate(candidate: string): unknown {
  try {
    return JSON.parse(candidate);
  } catch {
    const commentFree = stripCommentsOutsideStrings(candidate);
    const extracted = extractBalancedJsonSubstring(commentFree) ?? commentFree;
    try {
      return JSON.parse(extracted);
    } catch {
      const syntaxRepaired = repairJsonSyntax(extracted);
      return JSON.parse(syntaxRepaired);
    }
  }
}

function removeTrailingCommasOutsideStrings(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]!)) {
        j += 1;
      }
      if (input[j] === '}' || input[j] === ']') {
        // Skip the trailing comma
        continue;
      }
    }

    out += ch;
  }

  return out;
}

export interface StructuredJsonParseContext {
  providerId?: string;
  model?: string;
  finishReason?: string;
  usage?: TokenUsage;
  costUsd?: number;
  secretsToRedact?: readonly (string | null | undefined)[];
  normalize?: (parsed: unknown) => unknown;
}

function buildRedactedPreview(
  raw: string,
  secretsToRedact?: readonly (string | null | undefined)[],
  maxChars = 400
): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) {
    return '';
  }
  const redacted = redactSecrets(compact, secretsToRedact);
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}…` : redacted;
}

function formatInvalidJsonSuffix(
  finishReason: string | undefined,
  preview: string
): string {
  const parts: string[] = [];
  if (finishReason) {
    parts.push(`finish_reason=${finishReason}`);
  }
  if (preview) {
    const shortPreview = preview.length > 240 ? `${preview.slice(0, 240)}…` : preview;
    parts.push(`preview="${shortPreview}"`);
  }
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

function validateWithOptionalNormalize<T>(
  parsed: unknown,
  schema: z.ZodType<T>,
  normalize?: (value: unknown) => unknown
): { success: true; data: T; normalized: boolean } | { success: false; error: z.ZodError } {
  const direct = schema.safeParse(parsed);
  if (direct.success) {
    return { success: true, data: direct.data, normalized: false };
  }
  if (normalize) {
    const candidate = normalize(parsed);
    if (candidate !== parsed) {
      const normalizedCheck = schema.safeParse(candidate);
      if (normalizedCheck.success) {
        return { success: true, data: normalizedCheck.data, normalized: true };
      }
      return { success: false, error: normalizedCheck.error };
    }
  }
  return { success: false, error: direct.error };
}

export function parseAndValidateStructuredJson<T>(
  rawText: string,
  schema: z.ZodType<T>,
  context: StructuredJsonParseContext = {}
): ParsedJsonResult<T> {
  const trimmed = rawText.trim();
  const preview = buildRedactedPreview(rawText, context.secretsToRedact);
  const metaSuffix = formatInvalidJsonSuffix(context.finishReason, preview);
  const sharedErrorOpts = {
    code: 'INVALID_JSON' as const,
    retryable: false,
    providerId: context.providerId,
    model: context.model,
    usage: context.usage,
    costUsd: context.costUsd,
    finishReason: context.finishReason,
    rawPreview: preview,
    secretsToRedact: context.secretsToRedact
  };

  if (!trimmed) {
    throw new AiGatewayError(
      `Model returned empty response for structured JSON.${metaSuffix}`,
      sharedErrorOpts
    );
  }

  let parsed: unknown;
  let repaired = false;
  let validatedData: T | undefined;
  let hasValidated = false;

  try {
    parsed = JSON.parse(trimmed);
    const directCheck = validateWithOptionalNormalize(parsed, schema, context.normalize);
    if (!directCheck.success) {
      const issueSummary = directCheck.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new AiGatewayError(
        `Structured JSON failed schema validation: ${issueSummary}${metaSuffix}`,
        {
          ...sharedErrorOpts,
          cause: directCheck.error
        }
      );
    }
    validatedData = directCheck.data;
    repaired = directCheck.normalized;
    hasValidated = true;
  } catch (directErr) {
    if (directErr instanceof AiGatewayError) {
      throw directErr;
    }

    repaired = true;
    const withoutThink = stripLeadingThinkingBlocks(trimmed);
    const fencedBlocks = extractMarkdownFencedBlocks(withoutThink);
    const candidates = [...fencedBlocks, withoutThink];

    let lastParseErr: unknown;
    let lastValidationErr: z.ZodError | undefined;

    for (const candidate of candidates) {
      try {
        const candidateParsed = tryParseCandidate(candidate);
        const check = validateWithOptionalNormalize(
          candidateParsed,
          schema,
          context.normalize
        );
        if (check.success) {
          validatedData = check.data;
          hasValidated = true;
          break;
        }
        lastValidationErr = check.error;
      } catch (err) {
        lastParseErr = err;
      }
    }

    if (!hasValidated) {
      if (lastValidationErr) {
        const issueSummary = lastValidationErr.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ');
        throw new AiGatewayError(
          `Structured JSON failed schema validation: ${issueSummary}${metaSuffix}`,
          {
            ...sharedErrorOpts,
            cause: lastValidationErr
          }
        );
      }

      throw new AiGatewayError(
        `Failed to parse structured JSON response: ${
          lastParseErr instanceof Error ? lastParseErr.message : String(lastParseErr)
        }${metaSuffix}`,
        {
          ...sharedErrorOpts,
          cause: lastParseErr
        }
      );
    }
  }

  return {
    data: validatedData as T,
    rawText,
    repaired
  };
}
