import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_MODEL_PRICING,
  lookupDefaultModelPricing
} from '@shared/contracts/ai';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import {
  CriticReportSchema,
  normalizeCriticReportPayload
} from '@shared/contracts/pipeline';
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

  it('normalizes known CriticReport dimension_scores category keys without hiding unknown enums, and preserves usage/finishReason/preview on INVALID_JSON', () => {
    const normalized = normalizeCriticReportPayload({
      total_score: 70,
      passed: false,
      dimension_scores: {
        world_consistency: 18,
        character_ooc_and_info_gap: 17,
        pacing_and_transition: 18,
        prose_style_and_pov: 17
      },
      issues: [
        {
          severity: 'critical',
          category: 'world_consistency',
          quote: '御空飞行',
          explanation: '违反世界铁律',
          fix_instruction: '改为步行'
        },
        {
          severity: 'major',
          category: 'character_ooc_and_info_gap',
          quote: '他早知真相',
          explanation: '存在信息差穿帮，角色尚未获知该秘密',
          fix_instruction: '删除台词'
        },
        {
          severity: 'minor',
          category: 'pacing_and_transition',
          quote: '三日后',
          explanation: '衔接跳跃',
          fix_instruction: '补过渡'
        },
        {
          severity: 'minor',
          category: 'prose_style_and_pov',
          quote: '他心想真蠢',
          explanation: '第三人称限制视角越界',
          fix_instruction: '删除他人内心独白'
        }
      ],
      overall_repair_prompt: '修复'
    });
    const parsed = CriticReportSchema.parse(normalized);
    expect(parsed.issues.map((i) => i.category)).toEqual([
      'lore_conflict',
      'info_leak',
      'transition_jump',
      'pov_drift'
    ]);

    // Unknown bogus enum values must still fail strict Zod validation
    expect(() =>
      parseAndValidateStructuredJson(
        JSON.stringify({
          total_score: 80,
          passed: true,
          dimension_scores: {
            world_consistency: 20,
            character_ooc_and_info_gap: 20,
            pacing_and_transition: 20,
            prose_style_and_pov: 20
          },
          issues: [
            {
              severity: 'minor',
              category: 'totally_bogus',
              quote: 'q',
              explanation: 'e',
              fix_instruction: 'f'
            }
          ],
          overall_repair_prompt: null
        }),
        CriticReportSchema,
        {
          normalize: normalizeCriticReportPayload,
          finishReason: 'stop',
          costUsd: 0.002,
          usage: {
            promptTokens: 100,
            completionTokens: 50,
            reasoningTokens: 10,
            cachedTokens: 0,
            totalTokens: 150
          }
        }
      )
    ).toThrow(AiGatewayError);

    // Valid after normalization marks repaired = true
    const viaNorm = parseAndValidateStructuredJson(
      JSON.stringify({
        total_score: 70,
        passed: false,
        dimension_scores: {
          world_consistency: 18,
          character_ooc_and_info_gap: 17,
          pacing_and_transition: 18,
          prose_style_and_pov: 17
        },
        issues: [
          {
            severity: 'minor',
            category: 'world_consistency',
            quote: 'q',
            explanation: '境界越级问题',
            fix_instruction: '降低战力'
          }
        ],
        overall_repair_prompt: null
      }),
      CriticReportSchema,
      { normalize: normalizeCriticReportPayload }
    );
    expect(viaNorm.repaired).toBe(true);
    expect(viaNorm.data.issues[0]?.category).toBe('power_creep');

    // Preserves usage, costUsd, finishReason, and redacted preview on parse failure
    const secret = 'pk-testSecretForJsonPreview9999';
    try {
      parseAndValidateStructuredJson(
        `truncated {"key":"${secret}"`,
        CriticOutputSchema,
        {
          providerId: 'ds',
          model: 'deepseek-flash',
          finishReason: 'length',
          costUsd: 0.0012,
          usage: {
            promptTokens: 500,
            completionTokens: 200,
            reasoningTokens: 80,
            cachedTokens: 0,
            totalTokens: 700
          }
        }
      );
      expect.unreachable('Expected INVALID_JSON');
    } catch (err) {
      const gw = err as AiGatewayError;
      expect(gw.code).toBe('INVALID_JSON');
      expect(gw.finishReason).toBe('length');
      expect(gw.costUsd).toBe(0.0012);
      expect(gw.usage?.totalTokens).toBe(700);
      expect(gw.rawPreview).not.toContain(secret);
      expect(gw.rawPreview).toContain('pk-***REDACTED***');
      expect(gw.message).toContain('finish_reason=length');
    }
  });

  it('includes default pricing for deepseek-flash, deepseek-v4-pro, siliconflow BAAI/bge-m3, and gemini-4-hydrogen (gemini & openai_compatible)', () => {
    expect(
      DEFAULT_MODEL_PRICING.some(
        (e) => e.providerType === 'deepseek' && e.modelPattern === 'deepseek-flash' && e.pricing.inputPerMillionUsd > 0
      )
    ).toBe(true);
    expect(
      DEFAULT_MODEL_PRICING.some(
        (e) => e.providerType === 'deepseek' && e.modelPattern === 'deepseek-v4-pro' && e.pricing.inputPerMillionUsd > 0
      )
    ).toBe(true);
    expect(
      DEFAULT_MODEL_PRICING.some(
        (e) => e.providerType === 'siliconflow' && e.modelPattern === 'BAAI/bge-m3'
      )
    ).toBe(true);
    for (const providerType of ['gemini', 'openai_compatible'] as const) {
      const entry = DEFAULT_MODEL_PRICING.find(
        (e) => e.providerType === providerType && e.modelPattern === 'gemini-4-hydrogen'
      );
      expect(entry?.pricing).toEqual({
        inputPerMillionUsd: 1.5,
        outputPerMillionUsd: 7.5,
        cachedInputPerMillionUsd: 0.075
      });
    }
    expect(lookupDefaultModelPricing('deepseek', 'deepseek-flash').inputPerMillionUsd).toBe(0.3);
    expect(lookupDefaultModelPricing('openai_compatible', 'deepseek-flash').inputPerMillionUsd).toBe(0.3);
    expect(lookupDefaultModelPricing('openai_compatible', 'deepseek-v4-pro').outputPerMillionUsd).toBe(3.96);
    expect(lookupDefaultModelPricing('openai_compatible', 'gemini-4-hydrogen-high')).toEqual({
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5,
      cachedInputPerMillionUsd: 0.075
    });
    expect(lookupDefaultModelPricing('openai_compatible', 'unknown-custom-model')).toEqual({
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0
    });
  });

  it('formats corner-quoted titles without double nesting and handles unbalanced edge cases', () => {
    expect(formatCornerQuotedTitle('盐引 封渡令')).toBe('「盐引 封渡令」');
    expect(formatCornerQuotedTitle('「盐引 封渡令」')).toBe('「盐引 封渡令」');
    expect(formatCornerQuotedTitle('「「盐引 封渡令」」')).toBe('「盐引 封渡令」');
    expect(formatCornerQuotedTitle('  「 盐引 封渡令 」  ')).toBe('「盐引 封渡令」');
    expect(formatCornerQuotedTitle('「甲」与「乙」')).toBe('『「甲」与「乙」』');
    expect(formatCornerQuotedTitle('「未闭合')).toBe('『「未闭合』');
    expect(formatCornerQuotedTitle('未开启」')).toBe('『未开启」』');
    expect(formatCornerQuotedTitle('「」')).toBe('「」');
    expect(formatCornerQuotedTitle('「「」」')).toBe('「」');
    expect(formatCornerQuotedTitle('「  」')).toBe('「」');
    expect(formatCornerQuotedTitle('   ')).toBe('「」');
    expect(formatCornerQuotedTitle('「「甲」与「乙」」')).toBe('『「甲」与「乙」』');
    expect(formatCornerQuotedTitle('「甲」「乙」')).toBe('『「甲」「乙」』');
    expect(formatCornerQuotedTitle('')).toBe('「」');
    expect(formatCornerQuotedTitle('《封渡令》')).toBe('「《封渡令》」');
  });
});
