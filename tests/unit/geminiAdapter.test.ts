import { createServer } from 'node:http';
import { Type, type GenerateContentResponse } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ProviderRuntimeConfig } from '@main/domain/ports';
import { AiGatewayError } from '@main/infra/ai/errors';
import {
  GeminiAdapter,
  type GeminiClientLike
} from '@main/infra/ai/geminiAdapter';

const GEMINI_PROVIDER: ProviderRuntimeConfig = {
  id: 'gemini-main',
  name: 'Gemini Official',
  providerType: 'gemini',
  baseUrl: null,
  apiKey: 'AIzaFakeGeminiTestKey1234567890',
  timeoutMs: 30_000,
  extraHeaders: {},
  isEnabled: true
};

const FIXED_PRICING = {
  getPricing: () => ({
    inputPerMillionUsd: 1.0,
    outputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.25
  })
};

describe('GeminiAdapter (@google/genai)', () => {
  it('generates text with thinking separation and normalized token/cost accounting', async () => {
    let capturedParams: unknown;
    const mockClient: GeminiClientLike = {
      models: {
        async generateContent(params) {
          capturedParams = params;
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  role: 'model',
                  parts: [
                    { text: '先推演动机...', thought: true },
                    { text: '青石镇的雨夜冷得刺骨。' }
                  ]
                }
              }
            ],
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 200,
              thoughtsTokenCount: 300,
              cachedContentTokenCount: 200,
              totalTokenCount: 1500
            }
          } as unknown as GenerateContentResponse;
        },
        async generateContentStream() {
          throw new Error('unused');
        },
        async embedContent() {
          throw new Error('unused');
        }
      }
    };

    const adapter = new GeminiAdapter({
      clientFactory: () => mockClient,
      pricingLookup: FIXED_PRICING
    });

    const res = await adapter.generateText(
      GEMINI_PROVIDER,
      {
        providerId: 'gemini-main',
        model: 'gemini-4-hydrogen',
        temperature: 0.7,
        thinking: { enabled: true, level: 'medium' }
      },
      {
        systemPrompt: '你是小说作家',
        userPrompt: '写一段开场'
      }
    );

    expect(res.text).toBe('青石镇的雨夜冷得刺骨。');
    expect(res.reasoningText).toBe('先推演动机...');
    expect(res.usage).toEqual({
      promptTokens: 1000,
      completionTokens: 500,
      reasoningTokens: 300,
      cachedTokens: 200,
      totalTokens: 1500
    });
    // (800*1 + 200*0.25 + 500*4) / 1e6 = (800 + 50 + 2000) / 1e6 = 0.00285
    expect(res.costUsd).toBeCloseTo(0.00285, 8);

    const req = capturedParams as {
      model: string;
      config: {
        systemInstruction: string;
        thinkingConfig: { includeThoughts: boolean; thinkingLevel: string };
      };
    };
    expect(req.model).toBe('gemini-4-hydrogen');
    expect(req.config.systemInstruction).toBe('你是小说作家');
    expect(req.config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'MEDIUM'
    });
  });

  it('streams reasoning and narrative deltas separately', async () => {
    const mockClient: GeminiClientLike = {
      models: {
        async generateContent() {
          throw new Error('unused');
        },
        async generateContentStream() {
          async function* gen() {
            yield {
              candidates: [
                { content: { parts: [{ text: '思考：', thought: true }] } }
              ]
            } as unknown as GenerateContentResponse;
            yield {
              candidates: [{ content: { parts: [{ text: '夜风吹过' }] } }]
            } as unknown as GenerateContentResponse;
            yield {
              candidates: [
                { finishReason: 'STOP', content: { parts: [{ text: '长街。' }] } }
              ],
              usageMetadata: {
                promptTokenCount: 100,
                candidatesTokenCount: 20,
                thoughtsTokenCount: 10,
                totalTokenCount: 130
              }
            } as unknown as GenerateContentResponse;
          }
          return gen();
        },
        async embedContent() {
          throw new Error('unused');
        }
      }
    };

    const adapter = new GeminiAdapter({
      clientFactory: () => mockClient,
      pricingLookup: FIXED_PRICING
    });

    const events: unknown[] = [];
    for await (const ev of adapter.generateStream(
      GEMINI_PROVIDER,
      { providerId: 'gemini-main', model: 'gemini-4-hydrogen' },
      { userPrompt: '继续写' }
    )) {
      events.push(ev);
    }

    expect(events).toEqual([
      { type: 'reasoning', delta: '思考：' },
      { type: 'text', delta: '夜风吹过' },
      { type: 'text', delta: '长街。' },
      {
        type: 'usage',
        usage: {
          promptTokens: 100,
          completionTokens: 30,
          reasoningTokens: 10,
          cachedTokens: 0,
          totalTokens: 130
        },
        costUsd: 0.00022
      },
      {
        type: 'done',
        result: {
          text: '夜风吹过长街。',
          reasoningText: '思考：',
          model: 'gemini-4-hydrogen',
          providerId: 'gemini-main',
          usage: {
            promptTokens: 100,
            completionTokens: 30,
            reasoningTokens: 10,
            cachedTokens: 0,
            totalTokens: 130
          },
          costUsd: 0.00022,
          finishReason: 'STOP'
        }
      }
    ]);
  });

  it('calls generateStructuredJson with responseMimeType and responseJsonSchema (explicit Type or derived from Zod)', async () => {
    const capturedConfigs: Array<Record<string, unknown>> = [];
    const mockClient: GeminiClientLike = {
      models: {
        async generateContent(params) {
          capturedConfigs.push(params.config as Record<string, unknown>);
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        continuity_warning: null,
                        beats: [{ beat_index: 1, title: '山门试探' }]
                      })
                    }
                  ]
                }
              }
            ],
            usageMetadata: {
              promptTokenCount: 300,
              candidatesTokenCount: 50,
              totalTokenCount: 350
            }
          } as unknown as GenerateContentResponse;
        },
        async generateContentStream() {
          throw new Error('unused');
        },
        async embedContent() {
          throw new Error('unused');
        }
      }
    };

    const BeatSchema = z.object({
      continuity_warning: z.string().nullable(),
      beats: z.array(
        z.object({
          beat_index: z.number().int(),
          title: z.string()
        })
      )
    });

    const adapter = new GeminiAdapter({ clientFactory: () => mockClient });

    const autoRes = await adapter.generateStructuredJson(
      GEMINI_PROVIDER,
      { providerId: 'gemini-main', model: 'gemini-3.5-flash-lite' },
      { userPrompt: '拆分节拍', schema: BeatSchema }
    );
    expect(autoRes.data.beats[0]?.title).toBe('山门试探');
    expect(capturedConfigs[0]?.responseMimeType).toBe('application/json');
    expect(
      (capturedConfigs[0]?.responseJsonSchema as Record<string, unknown>).$schema
    ).toBeUndefined();

    const explicitSchema = {
      type: Type.OBJECT,
      properties: {
        continuity_warning: { type: Type.STRING },
        beats: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              beat_index: { type: Type.INTEGER },
              title: { type: Type.STRING }
            }
          }
        }
      }
    };

    await adapter.generateStructuredJson(
      GEMINI_PROVIDER,
      { providerId: 'gemini-main', model: 'gemini-3.5-flash-lite' },
      { userPrompt: '拆分节拍', schema: BeatSchema, geminiSchema: explicitSchema }
    );
    expect(capturedConfigs[1]?.responseSchema).toEqual(explicitSchema);
    expect(capturedConfigs[1]?.responseJsonSchema).toBeUndefined();

    const explicitJsonSchema = {
      type: 'object',
      properties: {
        continuity_warning: { type: ['string', 'null'] },
        beats: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              beat_index: { type: 'integer' },
              title: { type: 'string' }
            }
          }
        }
      }
    };

    await adapter.generateStructuredJson(
      GEMINI_PROVIDER,
      { providerId: 'gemini-main', model: 'gemini-3.5-flash-lite' },
      { userPrompt: '拆分节拍', schema: BeatSchema, geminiSchema: explicitJsonSchema }
    );
    expect(capturedConfigs[2]?.responseJsonSchema).toEqual(explicitJsonSchema);
    expect(capturedConfigs[2]?.responseSchema).toBeUndefined();
  });

  it('sanitizes Zod v4 JSON Schema for Gemini and adapts thinkingConfig per model family', async () => {
    const capturedParams: Array<{ config: Record<string, unknown> }> = [];
    const mockClient: GeminiClientLike = {
      models: {
        async generateContent(params) {
          capturedParams.push({ config: params.config as Record<string, unknown> });
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        kind: 'plant',
                        score: 5,
                        meta: { tag: 'arc1' }
                      })
                    }
                  ]
                }
              }
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 }
          } as unknown as GenerateContentResponse;
        },
        async generateContentStream() {
          throw new Error('unused');
        },
        async embedContent() {
          throw new Error('unused');
        }
      }
    };

    const adapter = new GeminiAdapter({ clientFactory: () => mockClient });

    const ComplexSchema = z.object({
      kind: z.literal('plant'),
      score: z.number().gt(0).default(1),
      meta: z.record(z.string(), z.string())
    });

    await adapter.generateStructuredJson(
      GEMINI_PROVIDER,
      {
        providerId: 'gemini-main',
        model: 'gemini-2.5-flash',
        thinking: { enabled: true, level: 'medium' }
      },
      { userPrompt: 'extract', schema: ComplexSchema }
    );

    const jsonSchemaSent = capturedParams[0]?.config.responseJsonSchema as Record<string, unknown>;
    const props = jsonSchemaSent['properties'] as Record<string, Record<string, unknown>>;
    expect(jsonSchemaSent['$schema']).toBeUndefined();
    expect(props['kind']?.['const']).toBeUndefined();
    expect(props['kind']?.['enum']).toEqual(['plant']);
    expect(props['score']?.['exclusiveMinimum']).toBeUndefined();
    expect(props['score']?.['minimum']).toBe(0);
    expect(props['score']?.['default']).toBeUndefined();
    expect(props['meta']?.['propertyNames']).toBeUndefined();
    expect(capturedParams[0]?.config.thinkingConfig).toEqual({
      thinkingBudget: 4096,
      includeThoughts: true
    });

    await adapter.generateText(
      GEMINI_PROVIDER,
      {
        providerId: 'gemini-main',
        model: 'gemini-2.5-pro',
        thinking: { enabled: false }
      },
      { userPrompt: 'hi' }
    );
    expect(capturedParams[1]?.config.thinkingConfig).toEqual({ thinkingBudget: 128 });

    await adapter.generateText(
      GEMINI_PROVIDER,
      {
        providerId: 'gemini-main',
        model: 'gemini-3-pro-preview',
        thinking: { enabled: false }
      },
      { userPrompt: 'hi' }
    );
    expect(capturedParams[2]?.config.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });

    await adapter.generateText(
      GEMINI_PROVIDER,
      {
        providerId: 'gemini-main',
        model: 'gemini-2.0-flash',
        thinking: { enabled: true, level: 'high' }
      },
      { userPrompt: 'hi' }
    );
    expect(capturedParams[3]?.config.thinkingConfig).toBeUndefined();
  });

  it('classifies real @google/genai HTTP timeout as retryable TIMEOUT rather than ABORTED', async () => {
    const server = createServer((_req, _res) => {
      // Intentionally leave request hanging past provider.timeoutMs
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind local test server');
      }

      const adapter = new GeminiAdapter();
      await expect(
        adapter.generateText(
          {
            ...GEMINI_PROVIDER,
            baseUrl: `http://127.0.0.1:${address.port}`,
            timeoutMs: 60
          },
          { providerId: 'gemini-main', model: 'gemini-3-flash-preview' },
          { userPrompt: 'ping' }
        )
      ).rejects.toMatchObject({
        code: 'TIMEOUT',
        retryable: true
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('embeds texts into Float32Array vectors and redacts leaked API keys in errors', async () => {
    const mockClient: GeminiClientLike = {
      models: {
        async generateContent() {
          throw Object.assign(
            new Error(`Failed calling ?key=${GEMINI_PROVIDER.apiKey}`),
            { status: 403 }
          );
        },
        async generateContentStream() {
          throw new Error('unused');
        },
        async embedContent() {
          return {
            embeddings: [{ values: [0.1, 0.2, 0.3] }, { values: [0.4, 0.5, 0.6] }],
            usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 }
          };
        }
      }
    };

    const adapter = new GeminiAdapter({
      clientFactory: () => mockClient,
      pricingLookup: FIXED_PRICING
    });

    const embedRes = await adapter.embedContent(
      GEMINI_PROVIDER,
      { providerId: 'gemini-main', model: 'gemini-embedding-001' },
      { texts: ['林渊推开石门', '黑石剑发出微鸣'], taskType: 'RETRIEVAL_DOCUMENT' }
    );

    expect(embedRes.dimensions).toBe(3);
    expect(embedRes.vectors).toHaveLength(2);
    expect(embedRes.vectors[0]).toBeInstanceOf(Float32Array);
    expect(Array.from(embedRes.vectors[1]!)[0]).toBeCloseTo(0.4, 5);

    try {
      await adapter.generateText(
        GEMINI_PROVIDER,
        { providerId: 'gemini-main', model: 'gemini-4-hydrogen' },
        { userPrompt: 'hi' }
      );
      expect.unreachable('Expected AUTH_ERROR');
    } catch (err) {
      expect(err).toBeInstanceOf(AiGatewayError);
      expect((err as AiGatewayError).code).toBe('AUTH_ERROR');
      expect((err as AiGatewayError).message).not.toContain(
        GEMINI_PROVIDER.apiKey!
      );
    }
  });

  it('lists Gemini models with prefix stripping, action filtering, embedding flags, and error redaction', async () => {
    const adapter = new GeminiAdapter({
      clientFactory: () => ({
        models: {
          async generateContent() { throw new Error('unused'); },
          async generateContentStream() { throw new Error('unused'); },
          async embedContent() { throw new Error('unused'); },
          async list() {
            async function* gen() {
              yield {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                supportedActions: ['generateContent', 'countTokens']
              };
              yield {
                name: 'models/gemini-2.5-flash',
                displayName: 'Duplicate',
                supportedActions: ['generateContent']
              };
              yield {
                name: 'models/gemini-embedding-001',
                displayName: 'gemini-embedding-001',
                supportedActions: ['embedContent']
              };
              yield {
                name: 'models/aqa',
                displayName: 'Attributed QA',
                supportedActions: ['generateAnswer']
              };
              yield {
                name: 'models/custom-embed-fallback'
              };
            }
            return gen() as never;
          }
        }
      })
    });

    const models = await adapter.listModels(GEMINI_PROVIDER);
    expect(models).toEqual([
      { id: 'custom-embed-fallback', isEmbedding: true },
      { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', isEmbedding: false },
      { id: 'gemini-embedding-001', isEmbedding: true }
    ]);

    const failAdapter = new GeminiAdapter({
      clientFactory: () => ({
        models: {
          async generateContent() { throw new Error('unused'); },
          async generateContentStream() { throw new Error('unused'); },
          async embedContent() { throw new Error('unused'); },
          async list() {
            throw Object.assign(new Error(`Bad key ${GEMINI_PROVIDER.apiKey}`), { status: 403 });
          }
        }
      })
    });
    try {
      await failAdapter.listModels(GEMINI_PROVIDER);
      expect.unreachable('Expected AUTH_ERROR');
    } catch (err) {
      expect(err).toBeInstanceOf(AiGatewayError);
      expect((err as AiGatewayError).code).toBe('AUTH_ERROR');
      expect((err as AiGatewayError).message).not.toContain(GEMINI_PROVIDER.apiKey!);
    }
  });
});
