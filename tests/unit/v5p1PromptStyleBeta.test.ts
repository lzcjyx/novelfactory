import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildPresetTemplate,
  buildProseWriterPrompt,
  validatePromptTemplate
} from '@main/domain/prompts';
import {
  buildStyleAuditV2Report,
  computeStyleFingerprint,
  scanCrossChapterMotifs
} from '@main/domain/style';
import { BetaReader } from '@main/domain/pipeline';
import { evaluateGeminiExplicitCacheEligibility } from '@main/infra/ai/geminiAdapter';
import { OpenAICompatAdapter } from '@main/infra/ai/openAiCompatAdapter';
import { OpenAICompatRerankerClient } from '@main/infra/retrieval/rerankerClient';
import { isDeepSeekOffPeakUtc } from '@shared/utils/offPeak';
import { isLikelyEmbeddingModel, isLikelyRerankModel } from '@shared/contracts/ai';
import type { BookRecord, ChapterRecord, CharacterRecord, LoreEntryRecord } from '@shared/types/domain';

const TEST_BOOK: BookRecord = {
  id: 'b1',
  title: '测试书',
  genrePreset: 'cn_xuanhuan',
  povMode: 'third_limited',
  targetTotalWords: 100_000,
  targetChapterWords: 5500,
  worldRulesJson: '{}',
  masterOutlineJson: '{}',
  masterOutlineStatus: 'approved',
  styleProfileJson: '{}',
  createdAt: 0,
  updatedAt: 0
};

const TEST_CHAPTER: ChapterRecord = {
  id: 'c1',
  volumeId: 'v1',
  chapterIndex: 1,
  title: '雪夜',
  outlineBrief: '冲突开篇',
  beatsJson: '[]',
  activeVersionId: null,
  status: 'planned',
  summaryShort: '',
  wordCount: 0,
  createdAt: 0,
  updatedAt: 0
};

describe('V5 P1 Prompt Library & Golden Three', () => {
  it('validates allowed template variables and rejects unknown placeholders', () => {
    const preset = buildPresetTemplate('prose_scene_writer', 'fanqie_fast');
    expect(
      validatePromptTemplate('prose_scene_writer', preset.systemTemplate, preset.userTemplate)
        .valid
    ).toBe(true);
    expect(preset.systemTemplate).toContain('番茄快节奏预设加成');

    const bad = validatePromptTemplate(
      'prose_scene_writer',
      `${preset.systemTemplate}\n{{illegal_sys}}`,
      `${preset.userTemplate}\n{{illegal_user}}`
    );
    expect(bad.valid).toBe(false);
    expect(bad.unknownSystemVars).toEqual(['illegal_sys']);
    expect(bad.unknownUserVars).toEqual(['illegal_user']);
  });

  it('injects Golden Three directive into userPrompt only so systemPrompt stays cache-identical', () => {
    const base = {
      povMode: 'third_limited' as const,
      bannedPhrasesList: '眼神微眯',
      minWords: 500,
      maxWords: 1200,
      styleFewShotSamples: '样章正文。',
      p0WorldRules: '铁律：无代价不得复生。',
      p2TriggeredLore: '',
      p1CharacterCardsAndSnapshots: '',
      p2RollingSummaries: '',
      p3RagMemories: '',
      p1OpenForeshadowing: '',
      prevChapterTailProse: '',
      chapterTitle: '试章',
      chapterBeatsFormatted: '节拍1'
    };
    const ch1 = buildProseWriterPrompt({ ...base, chapterIndex: 1 });
    const ch2 = buildProseWriterPrompt({ ...base, chapterIndex: 2 });
    const ch3 = buildProseWriterPrompt({ ...base, chapterIndex: 3 });
    const ch4 = buildProseWriterPrompt({ ...base, chapterIndex: 4 });

    expect(ch1.systemPrompt).toBe(ch2.systemPrompt);
    expect(ch2.systemPrompt).toBe(ch3.systemPrompt);
    expect(ch3.systemPrompt).toBe(ch4.systemPrompt);
    expect(ch1.userPrompt).toContain('黄金三章 · 第1章开篇纪律');
    expect(ch2.userPrompt).toContain('黄金三章 · 第2章压迫升级纪律');
    expect(ch3.userPrompt).toContain('黄金三章 · 第3章留存兑现纪律');
    expect(ch4.userPrompt).not.toContain('黄金三章');
  });
});

describe('V5 P1 StyleGuard v2', () => {
  it('detects cross-chapter implicit AI motifs while excluding characters and lore', () => {
    const characters: CharacterRecord[] = [
      {
        id: 'ch1',
        name: '林渊云',
        aliasesJson: JSON.stringify(['北境小卒']),
        roleTier: 'protagonist',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true,
        isDraft: false,
        sourceChapterIndex: null,
        createdAt: 0,
        updatedAt: 0
      }
    ];
    const lore: LoreEntryRecord[] = [
      {
        id: 'l1',
        category: 'item',
        title: '赤铁星盘',
        keysJson: JSON.stringify(['赤铁星盘']),
        secondaryKeysJson: '[]',
        content: '上古星盘',
        constant: false,
        selective: false,
        insertionOrder: 1,
        tokenEstimate: 20,
        unlockedChapterIndex: 0,
        enabled: true
      }
    ];
    const chapters = [1, 2, 3, 4].map((idx) => ({
      chapterIndex: idx,
      contentMd: `风雪压境。林渊云握紧赤铁星盘，指节微微泛白。他转过身又看了门外一眼，喉结上下滚动，仍旧没吭声。`
    }));
    const motifs = scanCrossChapterMotifs(chapters, {
      characters,
      loreEntries: lore,
      bannedPhrases: ['喉结上下滚动']
    });
    expect(motifs.some((m) => m.phrase.includes('指节微微泛白'))).toBe(true);
    expect(motifs.some((m) => m.phrase.includes('林渊云'))).toBe(false);
    expect(motifs.some((m) => m.phrase.includes('赤铁星盘'))).toBe(false);
    const bannedHit = motifs.find((m) => m.phrase.includes('喉结上下滚动'));
    expect(bannedHit?.alreadyBanned).toBe(true);
  });

  it('computes rhythm fingerprint and warns on long mobile paragraphs', () => {
    const longPara = '长句铺陈'.repeat(60);
    const fp = computeStyleFingerprint(
      [
        {
          chapterIndex: 1,
          contentMd: `${longPara}\n\n${longPara}\n\n${longPara}\n\n“动手。”\n\n“别急。”`
        }
      ],
      { platformPreset: 'fanqie' }
    );
    expect(fp.longParagraphThresholdChars).toBe(350);
    expect(fp.sentenceCount).toBeGreaterThan(0);
    expect(fp.dialogueRatio).toBeGreaterThan(0);

    const report = buildStyleAuditV2Report({
      bookId: 'b1',
      chapters: [
        { chapterIndex: 1, contentMd: `${'甲'.repeat(400)}。\n\n${'乙'.repeat(400)}。\n\n${'丙'.repeat(400)}。` }
      ],
      platformPreset: 'fanqie',
      styleDriftSimilarity: 0.42
    });
    expect(report.fingerprint.longParagraphCount).toBe(3);
    expect(report.warnings.some((w) => w.includes('文风漂移'))).toBe(true);
  });
});

describe('V5 P1 BetaReader', () => {
  it('computes deterministic total score, drop_off_risk, and blocking flag', async () => {
    const mockLlm = {
      generateTextForRole: vi.fn(),
      generateStreamForRole: vi.fn(),
      generateStructuredJsonForRole: vi.fn().mockResolvedValue({
        data: {
          total_score: 99,
          platform_taste: 'standard',
          is_golden_three: false,
          drop_off_risk: 'low',
          dimension_scores: {
            opening_grip: 14,
            anticipation_tension: 12,
            payoff_density: 11,
            hook_strength: 13
          },
          reader_verdict: '节奏偏慢，钩子偏弱。',
          suggestions: ['提前冲突']
        },
        rawText: '{}',
        repaired: false,
        model: 'mock',
        providerId: 'p1',
        usage: {
          promptTokens: 100,
          completionTokens: 50,
          reasoningTokens: 0,
          cachedTokens: 0,
          totalTokens: 150
        },
        costUsd: 0.001
      })
    };
    const reader = new BetaReader(mockLlm);
    const out = await reader.evaluate({
      book: TEST_BOOK,
      chapter: TEST_CHAPTER,
      draftProse: '正文',
      prevChapterSummary: '',
      platformTaste: 'fanqie',
      blockingThreshold: 65
    });
    expect(out.report.total_score).toBe(50);
    expect(out.report.drop_off_risk).toBe('high');
    expect(out.report.is_golden_three).toBe(true);
    expect(out.report.blocked).toBe(true);
  });
});

describe('V5 P1 AI Gateway upgrades (OpenRouter cache_control, Ollama sampling, Reranker, Off-Peak)', () => {
  it('sends OpenRouter Claude cache_control breakpoint and reads cache_read_input_tokens', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const adapter = new OpenAICompatAdapter({
      clientFactory: () => ({
        chat: {
          completions: {
            create: vi.fn(async (body: Record<string, unknown>) => {
              capturedBody = body;
              return {
                model: 'anthropic/claude-sonnet-4',
                choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
                usage: {
                  prompt_tokens: 2000,
                  completion_tokens: 100,
                  total_tokens: 2100,
                  cache_read_input_tokens: 1600
                }
              };
            }) as never
          }
        },
        embeddings: { create: vi.fn() }
      })
    });

    const longPrefix = '规'.repeat(1200);
    const res = await adapter.generateStructuredJson(
      {
        id: 'or',
        name: 'OpenRouter',
        providerType: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test-1234',
        timeoutMs: 30_000,
        extraHeaders: {},
        isEnabled: true
      },
      { providerId: 'or', model: 'anthropic/claude-sonnet-4' },
      {
        systemPrompt: longPrefix,
        userPrompt: 'hello',
        schema: z.object({ ok: z.boolean() })
      }
    );

    const sysMsg = (
      (capturedBody as Record<string, unknown> | null)?.['messages'] as
        | Array<{ role: string; content: unknown }>
        | undefined
    )?.[0];
    expect(sysMsg?.role).toBe('system');
    expect(Array.isArray(sysMsg?.content)).toBe(true);
    const parts = sysMsg?.content as Array<Record<string, unknown>>;
    expect(parts[0]?.['cache_control']).toEqual({ type: 'ephemeral' });
    expect(parts[1]?.['cache_control']).toBeUndefined();
    expect(res.usage.cachedTokens).toBe(1600);
  });

  it('forwards repeat_penalty, min_p, and logit_bias for Ollama providers', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const adapter = new OpenAICompatAdapter({
      clientFactory: () => ({
        chat: {
          completions: {
            create: vi.fn(async (body: Record<string, unknown>) => {
              capturedBody = body;
              return {
                model: 'qwen3:14b',
                choices: [{ message: { content: '正文' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
              };
            }) as never
          }
        },
        embeddings: { create: vi.fn() }
      })
    });

    await adapter.generateText(
      {
        id: 'ol',
        name: 'Ollama',
        providerType: 'ollama',
        baseUrl: 'http://localhost:11434/v1',
        apiKey: null,
        timeoutMs: 30_000,
        extraHeaders: {},
        isEnabled: true
      },
      {
        providerId: 'ol',
        model: 'qwen3:14b',
        samplingOptions: { repeatPenalty: 1.15, minP: 0.05, logitBias: { '42': -20 } }
      },
      { userPrompt: 'hi' }
    );

    expect(capturedBody?.['repeat_penalty']).toBe(1.15);
    expect(capturedBody?.['min_p']).toBe(0.05);
    expect(capturedBody?.['logit_bias']).toEqual({ '42': -20 });
  });

  it('distinguishes embedding vs rerank models and calls /rerank with secret redaction', async () => {
    expect(isLikelyEmbeddingModel('BAAI/bge-m3')).toBe(true);
    expect(isLikelyEmbeddingModel('BAAI/bge-reranker-v2-m3')).toBe(false);
    expect(isLikelyRerankModel('BAAI/bge-reranker-v2-m3')).toBe(true);

    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { index: 1, relevance_score: 0.91 },
          { index: 0, relevance_score: 0.42 }
        ]
      })
    });
    const client = new OpenAICompatRerankerClient(
      {
        id: 'sf',
        name: 'SiliconFlow',
        providerType: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: 'sk-secret-value-999',
        timeoutMs: 5000,
        extraHeaders: {},
        isEnabled: true
      },
      { providerId: 'sf', model: 'BAAI/bge-reranker-v2-m3' },
      { fetchFn: okFetch as never }
    );
    const results = await client.rerank('赤铁星盘', ['doc0', 'doc1'], 2);
    expect(results).toEqual([
      { index: 1, relevanceScore: 0.91 },
      { index: 0, relevanceScore: 0.42 }
    ]);

    const failFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'Invalid key sk-secret-value-999'
    });
    const failClient = new OpenAICompatRerankerClient(
      {
        id: 'sf',
        name: 'SiliconFlow',
        providerType: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: 'sk-secret-value-999',
        timeoutMs: 5000,
        extraHeaders: {},
        isEnabled: true
      },
      { providerId: 'sf', model: 'BAAI/bge-reranker-v2-m3' },
      { fetchFn: failFetch as never }
    );
    await expect(failClient.rerank('q', ['d'], 1)).rejects.not.toThrow(/sk-secret-value-999/);
  });

  it('detects DeepSeek UTC off-peak windows and Gemini explicit cache eligibility', () => {
    expect(isDeepSeekOffPeakUtc(Date.UTC(2026, 11, 27, 16, 29)).isOffPeak).toBe(false);
    expect(isDeepSeekOffPeakUtc(Date.UTC(2026, 11, 27, 16, 30)).isOffPeak).toBe(true);
    expect(isDeepSeekOffPeakUtc(Date.UTC(2026, 11, 28, 0, 29)).isOffPeak).toBe(true);
    expect(isDeepSeekOffPeakUtc(Date.UTC(2026, 11, 28, 0, 30)).isOffPeak).toBe(false);

    expect(
      evaluateGeminiExplicitCacheEligibility({
        estimatedPrefixTokens: 2000,
        plannedCallsInBatch: 20
      }).recommended
    ).toBe('implicit');
    expect(
      evaluateGeminiExplicitCacheEligibility({
        estimatedPrefixTokens: 6000,
        plannedCallsInBatch: 20
      }).recommended
    ).toBe('explicit_candidate');
  });
});
