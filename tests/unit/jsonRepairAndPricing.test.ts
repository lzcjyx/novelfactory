import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AiGatewayError } from '@main/infra/ai/errors';
import { parseAndValidateStructuredJson } from '@main/infra/ai/jsonRepair';
import { calculateUsageCostUsd } from '@main/infra/ai/pricing';

const CriticOutputSchema = z.object({
  total_score: z.number().int().min(0).max(100),
  passed: z.boolean(),
  endpoint: z.string().optional(),
  issues: z.array(
    z.object({
      severity: z.enum(['critical', 'major', 'minor']),
      explanation: z.string()
    })
  )
});

describe('JSON repair & usage pricing', () => {
  it('parses clean JSON without marking repaired', () => {
    const raw = JSON.stringify({
      total_score: 88,
      passed: true,
      issues: []
    });
    const res = parseAndValidateStructuredJson(raw, CriticOutputSchema);
    expect(res.repaired).toBe(false);
    expect(res.data.total_score).toBe(88);
    expect(res.data.passed).toBe(true);
  });

  it('strips <think> tags, markdown fences, comments, trailing commas, and unescaped newlines inside strings while preserving URLs', () => {
    const raw = `<think>
      Thinking about { "total_score": 10 } before answering...
    </think>
    \`\`\`json
    {
      // Critic output
      "total_score": 76,
      "passed": true,
      "endpoint": "https://api.deepseek.com/v1",
      "issues": [
        {
          "severity": "minor",
          "explanation": "第一行描述
第二行描述",
        },
      ],
    }
    \`\`\``;

    const res = parseAndValidateStructuredJson(raw, CriticOutputSchema);
    expect(res.repaired).toBe(true);
    expect(res.data.total_score).toBe(76);
    expect(res.data.endpoint).toBe('https://api.deepseek.com/v1');
    expect(res.data.issues[0]?.explanation).toBe('第一行描述\n第二行描述');
  });

  it('throws AiGatewayError INVALID_JSON when payload is empty or violates Zod schema', () => {
    expect(() => parseAndValidateStructuredJson('   ', CriticOutputSchema)).toThrow(
      AiGatewayError
    );

    try {
      parseAndValidateStructuredJson(
        JSON.stringify({ total_score: 150, passed: 'yes', issues: [] }),
        CriticOutputSchema
      );
      expect.unreachable('Expected schema validation error');
    } catch (err) {
      expect(err).toBeInstanceOf(AiGatewayError);
      expect((err as AiGatewayError).code).toBe('INVALID_JSON');
      expect((err as AiGatewayError).retryable).toBe(false);
    }
  });

  it('calculates USD cost with cached input discount and clamps cached tokens', () => {
    const cost = calculateUsageCostUsd(
      {
        promptTokens: 1_000_000,
        completionTokens: 500_000,
        reasoningTokens: 100_000,
        cachedTokens: 400_000,
        totalTokens: 1_500_000
      },
      {
        inputPerMillionUsd: 0.27,
        outputPerMillionUsd: 1.1,
        cachedInputPerMillionUsd: 0.07
      }
    );

    // 0.6M * 0.27 (0.162) + 0.4M * 0.07 (0.028) + 0.5M * 1.1 (0.55) = 0.74
    expect(cost).toBeCloseTo(0.74, 6);

    const clamped = calculateUsageCostUsd(
      {
        promptTokens: 100_000,
        completionTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 200_000,
        totalTokens: 100_000
      },
      {
        inputPerMillionUsd: 1.0,
        outputPerMillionUsd: 2.0,
        cachedInputPerMillionUsd: 0.25
      }
    );
    expect(clamped).toBeCloseTo(0.025, 6);
  });

  it('extracts fenced JSON surrounded by prose with braces, comments containing quotes/braces, and preserves <think> inside strings', () => {
    const raw = `思考结束 </think>
以下是审核结论（参考规则 {v2}）：
\`\`\`json
{
  // don't drop this "comment" or brace }
  /* block { comment " */
  "total_score": 84,
  "passed": true,
  "issues": [
    {
      "severity": "minor",
      "explanation": "角色内心的<think>独白</think>保持完整",
    },
  ],
}
\`\`\`
请查收。`;

    const res = parseAndValidateStructuredJson(raw, CriticOutputSchema);
    expect(res.repaired).toBe(true);
    expect(res.data.total_score).toBe(84);
    expect(res.data.issues[0]?.explanation).toBe('角色内心的<think>独白</think>保持完整');
  });
});
