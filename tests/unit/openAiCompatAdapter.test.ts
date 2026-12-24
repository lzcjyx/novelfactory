import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ProviderRuntimeConfig } from '@main/domain/ports';
import { AiGatewayError } from '@main/infra/ai/errors';
import {
  OpenAICompatAdapter,
  type OpenAICompatClientLike
} from '@main/infra/ai/openAiCompatAdapter';

const DEEPSEEK_PROVIDER: ProviderRuntimeConfig = {
  id: 'deepseek-main',
  name: 'DeepSeek',
  providerType: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-fake-deepseek-test-key-999999',
  timeoutMs: 60_000,
  extraHeaders: {},
  isEnabled: true
};

const OPENAI_PROVIDER: ProviderRuntimeConfig = {
  id: 'openai-main',
  name: 'OpenAI',
  providerType: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-fake-openai-test-key-888888',
  timeoutMs: 60_000,
  extraHeaders: {},
  isEnabled: true
};

describe('OpenAICompatAdapter (DeepSeek / OpenAI / Ollama)', () => {
  it('separates reasoning_content from content in deepseek-reasoner streaming and omits temperature', async () => {
    let capturedBody: Record<string, unknown> | undefined;

    const mockClient: OpenAICompatClientLike = {
      chat: {
        completions: {
          create: (async (body: object) => {
            capturedBody = body as Record<string, unknown>;
            async function* gen() {
              yield {
                id: 'c1',
                model: 'deepseek-reasoner',
                object: 'chat.completion.chunk',
                created: 1,
                choices: [
                  {
                    index: 0,
                    finish_reason: null,
                    delta: { reasoning_content: '分析伏笔...' }
                  }
                ]
              };
              yield {
                id: 'c1',
                model: 'deepseek-reasoner',
                object: 'chat.completion.chunk',
                created: 1,
                choices: [
                  {
                    index: 0,
                    finish_reason: null,
                    delta: { content: '寒风卷起' }
                  }
                ]
              };
              yield {
                id: 'c1',
                model: 'deepseek-reasoner',
                object: 'chat.completion.chunk',
                created: 1,
                choices: [
                  {
                    index: 0,
                    finish_reason: 'stop',
                    delta: { content: '残雪。' }
                  }
                ]
              };
              // Final usage-only chunk per OpenAI stream_options: { include_usage: true }
              yield {
                id: 'c1',
                model: 'deepseek-reasoner',
                object: 'chat.completion.chunk',
                created: 1,
                choices: [],
                usage: {
                  prompt_tokens: 500,
                  completion_tokens: 120,
                  total_tokens: 620,
                  completion_tokens_details: { reasoning_tokens: 80 },
                  prompt_tokens_details: { cached_tokens: 100 }
                }
              };
            }
            return gen();
          }) as unknown as OpenAICompatClientLike['chat']['completions']['create']
        }
      },
      embeddings: {
        async create() {
          throw new Error('unused');
        }
      }
    };

    const adapter = new OpenAICompatAdapter({
      clientFactory: () => mockClient,
      pricingLookup: {
        getPricing: () => ({
          inputPerMillionUsd: 0.55,
          outputPerMillionUsd: 2.19,
          cachedInputPerMillionUsd: 0.14
        })
      }
    });

    const events: unknown[] = [];
    for await (const ev of adapter.generateStream(
      DEEPSEEK_PROVIDER,
      {
        providerId: 'deepseek-main',
        model: 'deepseek-reasoner',
        temperature: 0.8
      },
      { systemPrompt: '严守人设', userPrompt: '写第1节拍' }
    )) {
      events.push(ev);
    }

    expect(capturedBody?.temperature).toBeUndefined();
    expect(capturedBody?.stream_options).toEqual({ include_usage: true });
    expect(events).toEqual([
      { type: 'reasoning', delta: '分析伏笔...' },
      { type: 'text', delta: '寒风卷起' },
      { type: 'text', delta: '残雪。' },
      {
        type: 'usage',
        usage: {
          promptTokens: 500,
          completionTokens: 120,
          reasoningTokens: 80,
          cachedTokens: 100,
          totalTokens: 620
        },
        costUsd: 0.0004968
      },
      {
        type: 'done',
        result: {
          text: '寒风卷起残雪。',
          reasoningText: '分析伏笔...',
          model: 'deepseek-reasoner',
          providerId: 'deepseek-main',
          usage: {
            promptTokens: 500,
            completionTokens: 120,
            reasoningTokens: 80,
            cachedTokens: 100,
            totalTokens: 620
          },
          costUsd: 0.0004968,
          finishReason: 'stop'
        }
      }
    ]);
  });

  it('passes response_format json_object and repairs fenced JSON for structured outputs', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const mockClient: OpenAICompatClientLike = {
      chat: {
        completions: {
          create: (async (body: object) => {
            capturedBody = body as Record<string, unknown>;
            return {
              id: 'chat-1',
              model: 'deepseek-chat',
              object: 'chat.completion',
              created: 1,
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: '```json\n{"summary":"主角突破筑基",}\n```'
                  }
                }
              ],
              usage: {
                prompt_tokens: 200,
                completion_tokens: 40,
                total_tokens: 240
              }
            };
          }) as unknown as OpenAICompatClientLike['chat']['completions']['create']
        }
      },
      embeddings: {
        async create() {
          throw new Error('unused');
        }
      }
    };

    const adapter = new OpenAICompatAdapter({ clientFactory: () => mockClient });
    const Schema = z.object({ summary: z.string() });
    const res = await adapter.generateStructuredJson(
      DEEPSEEK_PROVIDER,
      { providerId: 'deepseek-main', model: 'deepseek-chat', temperature: 0.3 },
      { userPrompt: '提取摘要', schema: Schema }
    );

    expect(capturedBody?.temperature).toBe(0.3);
    expect(capturedBody?.response_format).toEqual({ type: 'json_object' });
    expect(res.repaired).toBe(true);
    expect(res.data).toEqual({ summary: '主角突破筑基' });
  });

  it('rejects embeddings for DeepSeek and sorts OpenAI embeddings into Float32Array', async () => {
    const mockClient: OpenAICompatClientLike = {
      chat: {
        completions: {
          async create() {
            throw Object.assign(
              new Error(`Unauthorized Bearer ${OPENAI_PROVIDER.apiKey}`),
              { status: 401 }
            );
          }
        }
      },
      embeddings: {
        async create() {
          return {
            object: 'list',
            model: 'text-embedding-3-small',
            data: [
              { object: 'embedding', index: 1, embedding: [0.9, 0.8] },
              { object: 'embedding', index: 0, embedding: [0.1, 0.2] }
            ],
            usage: { prompt_tokens: 8, total_tokens: 8 }
          };
        }
      }
    };

    const adapter = new OpenAICompatAdapter({ clientFactory: () => mockClient });

    await expect(
      adapter.embedContent(
        DEEPSEEK_PROVIDER,
        { providerId: 'deepseek-main', model: 'deepseek-chat' },
        { texts: ['hello'] }
      )
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
      retryable: false
    });

    const embedRes = await adapter.embedContent(
      OPENAI_PROVIDER,
      { providerId: 'openai-main', model: 'text-embedding-3-small' },
      { texts: ['first', 'second'] }
    );

    expect(embedRes.dimensions).toBe(2);
    expect(Array.from(embedRes.vectors[0]!)[0]).toBeCloseTo(0.1, 5);
    expect(Array.from(embedRes.vectors[1]!)[0]).toBeCloseTo(0.9, 5);

    try {
      await adapter.generateText(
        OPENAI_PROVIDER,
        { providerId: 'openai-main', model: 'gpt-4.1' },
        { userPrompt: 'ping' }
      );
      expect.unreachable('Expected AUTH_ERROR');
    } catch (err) {
      expect(err).toBeInstanceOf(AiGatewayError);
      expect((err as AiGatewayError).message).not.toContain(
        OPENAI_PROVIDER.apiKey!
      );
    }
  });

  it('appends userPrompt after messages and executes real HTTP call with openai SDK', async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        receivedBodies.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-local',
            object: 'chat.completion',
            created: 1,
            model: 'deepseek-reasoner',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '山雨欲来。',
                  reasoning_content: '先铺垫气氛'
                }
              }
            ],
            usage: {
              prompt_tokens: 40,
              completion_tokens: 15,
              total_tokens: 55
            }
          })
        );
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind local test server');
      }

      const adapter = new OpenAICompatAdapter();
      const result = await adapter.generateText(
        {
          ...DEEPSEEK_PROVIDER,
          baseUrl: `http://127.0.0.1:${address.port}/v1`
        },
        { providerId: 'deepseek-main', model: 'deepseek-reasoner', temperature: 0.9 },
        {
          systemPrompt: '系统指令',
          messages: [
            { role: 'user', content: '第一问' },
            { role: 'assistant', content: '第一答' }
          ],
          userPrompt: '继续下一段'
        }
      );

      expect(result.text).toBe('山雨欲来。');
      expect(result.reasoningText).toBe('先铺垫气氛');
      expect(receivedBodies[0]?.['temperature']).toBeUndefined();
      expect(receivedBodies[0]?.['messages']).toEqual([
        { role: 'system', content: '系统指令' },
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '继续下一段' }
      ]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('wires DeepSeek ThinkingOptions to thinking/reasoning_effort and preserves usage/finishReason/preview on INVALID_JSON', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let replyContent = '{"ok":true}';
    let finishReason = 'stop';

    const mockClient: OpenAICompatClientLike = {
      chat: {
        completions: {
          create: (async (body: object) => {
            capturedBodies.push(body as Record<string, unknown>);
            return {
              id: 'chat-ds',
              model: 'deepseek-flash',
              object: 'chat.completion',
              created: 1,
              choices: [
                {
                  index: 0,
                  finish_reason: finishReason,
                  message: { role: 'assistant', content: replyContent }
                }
              ],
              usage: {
                prompt_tokens: 320,
                completion_tokens: 80,
                total_tokens: 400,
                completion_tokens_details: { reasoning_tokens: 25 }
              }
            };
          }) as unknown as OpenAICompatClientLike['chat']['completions']['create']
        }
      },
      embeddings: {
        async create() {
          throw new Error('unused');
        }
      }
    };

    const adapter = new OpenAICompatAdapter({
      clientFactory: () => mockClient,
      pricingLookup: {
        getPricing: () => ({
          inputPerMillionUsd: 0.3,
          outputPerMillionUsd: 1.2,
          cachedInputPerMillionUsd: 0.006
        })
      }
    });

    await adapter.generateText(
      DEEPSEEK_PROVIDER,
      {
        providerId: 'deepseek-main',
        model: 'deepseek-flash',
        thinking: { enabled: false }
      },
      { userPrompt: 'ping' }
    );
    expect(capturedBodies[0]?.thinking).toEqual({ type: 'disabled' });
    expect(capturedBodies[0]?.reasoning_effort).toBeUndefined();

    await adapter.generateText(
      DEEPSEEK_PROVIDER,
      {
        providerId: 'deepseek-main',
        model: 'deepseek-flash',
        thinking: { enabled: true, level: 'low' }
      },
      { userPrompt: 'ping' }
    );
    expect(capturedBodies[1]?.thinking).toEqual({ type: 'enabled' });
    expect(capturedBodies[1]?.reasoning_effort).toBe('low');

    // Legacy deepseek-reasoner ignores thinking: disabled
    await adapter.generateText(
      DEEPSEEK_PROVIDER,
      {
        providerId: 'deepseek-main',
        model: 'deepseek-reasoner',
        thinking: { enabled: false }
      },
      { userPrompt: 'ping' }
    );
    expect(capturedBodies[2]?.thinking).toBeUndefined();

    // Preserves billed usage, finish_reason, and redacted preview when structured JSON fails
    replyContent = `broken {"secret":"${DEEPSEEK_PROVIDER.apiKey}"`;
    finishReason = 'length';
    try {
      await adapter.generateStructuredJson(
        DEEPSEEK_PROVIDER,
        {
          providerId: 'deepseek-main',
          model: 'deepseek-flash',
          thinking: { enabled: false }
        },
        {
          userPrompt: 'emit json',
          schema: z.object({ ok: z.boolean() })
        }
      );
      expect.unreachable('Expected INVALID_JSON');
    } catch (err) {
      const gw = err as AiGatewayError;
      expect(gw.code).toBe('INVALID_JSON');
      expect(gw.finishReason).toBe('length');
      expect(gw.usage?.totalTokens).toBe(400);
      expect(gw.usage?.reasoningTokens).toBe(25);
      expect(gw.costUsd).toBeGreaterThan(0);
      expect(gw.rawPreview).not.toContain(DEEPSEEK_PROVIDER.apiKey!);
      expect(gw.rawPreview).toContain('REDACTED');
    }
  });

  it('forwards reasoning_effort for openai_compatible without leaking DeepSeek thinking object and leaves standard types unchanged', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockClient: OpenAICompatClientLike = {
      chat: {
        completions: {
          create: (async (body: object) => {
            capturedBodies.push(body as Record<string, unknown>);
            if ((body as { stream?: boolean }).stream) {
              async function* gen() {
                yield {
                  id: 's1',
                  model: 'gpt-6.1-sol',
                  object: 'chat.completion.chunk',
                  created: 1,
                  choices: [
                    { index: 0, finish_reason: 'stop', delta: { content: '正文' } }
                  ]
                };
              }
              return gen();
            }
            return {
              id: 'chat-compat',
              model: 'gpt-6.1-sol',
              object: 'chat.completion',
              created: 1,
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: '{"ok":true}' }
                }
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            };
          }) as unknown as OpenAICompatClientLike['chat']['completions']['create']
        }
      },
      embeddings: {
        async create() {
          throw new Error('unused');
        }
      }
    };

    const compatProvider: ProviderRuntimeConfig = {
      ...OPENAI_PROVIDER,
      id: 'easycliproxyapi',
      name: 'EasyCLIProxyAPI',
      providerType: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:8317/v1'
    };

    const adapter = new OpenAICompatAdapter({ clientFactory: () => mockClient });

    // 1. enabled: false -> reasoning_effort: 'none' (no `thinking` key)
    await adapter.generateText(
      compatProvider,
      {
        providerId: compatProvider.id,
        model: 'gpt-6.1-sol',
        thinking: { enabled: false }
      },
      { userPrompt: 'ping' }
    );
    expect(capturedBodies[0]?.reasoning_effort).toBe('none');
    expect('thinking' in capturedBodies[0]!).toBe(false);

    // 2. enabled: true + level -> reasoning_effort across generateStream
    for await (const _ev of adapter.generateStream(
      compatProvider,
      {
        providerId: compatProvider.id,
        model: 'gpt-6.1-sol',
        thinking: { enabled: true, level: 'low' }
      },
      { userPrompt: 'stream prose' }
    )) {
      // consume
    }
    expect(capturedBodies[1]?.reasoning_effort).toBe('low');
    expect('thinking' in capturedBodies[1]!).toBe(false);

    // 3. level without enabled on generateStructuredJson
    await adapter.generateStructuredJson(
      compatProvider,
      {
        providerId: compatProvider.id,
        model: 'gpt-6.1-sol',
        thinking: { level: 'high' }
      },
      { userPrompt: 'json', schema: z.object({ ok: z.boolean() }) }
    );
    expect(capturedBodies[2]?.reasoning_effort).toBe('high');
    expect('thinking' in capturedBodies[2]!).toBe(false);

    // 4. enabled: false overrides level -> 'none'
    await adapter.generateText(
      compatProvider,
      {
        providerId: compatProvider.id,
        model: 'gpt-6.1-sol',
        thinking: { enabled: false, level: 'high' }
      },
      { userPrompt: 'ping' }
    );
    expect(capturedBodies[3]?.reasoning_effort).toBe('none');
    expect('thinking' in capturedBodies[3]!).toBe(false);

    // 5. enabled: true with no level -> neither reasoning_effort nor thinking leaked
    await adapter.generateText(
      compatProvider,
      {
        providerId: compatProvider.id,
        model: 'gpt-6.1-sol',
        thinking: { enabled: true }
      },
      { userPrompt: 'ping' }
    );
    expect('reasoning_effort' in capturedBodies[4]!).toBe(false);
    expect('thinking' in capturedBodies[4]!).toBe(false);

    // 6. Other provider types remain untouched
    for (const providerType of ['openai', 'ollama', 'siliconflow'] as const) {
      await adapter.generateText(
        { ...OPENAI_PROVIDER, providerType },
        {
          providerId: OPENAI_PROVIDER.id,
          model: 'some-model',
          thinking: { enabled: true, level: 'medium' }
        },
        { userPrompt: 'ping' }
      );
      const body = capturedBodies[capturedBodies.length - 1]!;
      expect('reasoning_effort' in body).toBe(false);
      expect('thinking' in body).toBe(false);
    }
  });

  it('lists, deduplicates, sorts, and classifies models over real HTTP and handles errors/fallbacks', async () => {
    let authHeaderSeen = '';
    const server = createServer((req, res) => {
      authHeaderSeen = String(req.headers.authorization ?? '');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'gpt-6.1-sol', object: 'model', owned_by: 'openai' },
              { id: 'gpt-6.1-sol', object: 'model', owned_by: 'duplicate' },
              { id: 'BAAI/bge-m3', object: 'model', owned_by: 'baai' },
              { id: 'BAAI/bge-reranker-v2-m3', object: 'model', owned_by: 'baai' },
              { id: 'text-embedding-3-small', object: 'model', owned_by: 'openai' },
              { id: '   ', object: 'model', owned_by: 'blank' },
              { id: 123, object: 'model' }
            ]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind local test server');
      }

      const adapter = new OpenAICompatAdapter();
      const models = await adapter.listModels({
        ...OPENAI_PROVIDER,
        providerType: 'openai_compatible',
        baseUrl: `http://127.0.0.1:${address.port}/v1`
      });

      expect(authHeaderSeen).toBe(`Bearer ${OPENAI_PROVIDER.apiKey}`);
      expect(models).toEqual([
        { id: 'BAAI/bge-m3', ownedBy: 'baai', isEmbedding: true },
        { id: 'BAAI/bge-reranker-v2-m3', ownedBy: 'baai', isEmbedding: false },
        { id: 'gpt-6.1-sol', ownedBy: 'openai', isEmbedding: false },
        { id: 'text-embedding-3-small', ownedBy: 'openai', isEmbedding: true }
      ]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // AsyncIterable paginated mock + boundary checks for isLikelyEmbeddingModel + in-loop abort + missing models.list + 401 secret redaction
    const iterableAdapter = new OpenAICompatAdapter({
      clientFactory: () => ({
        chat: { completions: { create: async () => { throw new Error('unused'); } } } as never,
        embeddings: { create: async () => { throw new Error('unused'); } },
        models: {
          list: async () => {
            async function* gen() {
              yield { id: 'z-model', owned_by: 'org' };
              yield { id: 'a-embedding', owned_by: 'org' };
              yield { id: 'my-subge-v1', owned_by: 'org' };
              yield { id: 'cm3e-chat', owned_by: 'org' };
              yield { id: 'bigte-chat', owned_by: 'org' };
              yield { id: 'intfloat/multilingual-e5-large', owned_by: 'intfloat' };
            }
            return gen();
          }
        }
      })
    });
    const iterModels = await iterableAdapter.listModels(OPENAI_PROVIDER);
    const byId = new Map(iterModels.map((m) => [m.id, m.isEmbedding]));
    expect(byId.get('a-embedding')).toBe(true);
    expect(byId.get('intfloat/multilingual-e5-large')).toBe(true);
    expect(byId.get('my-subge-v1')).toBe(false);
    expect(byId.get('cm3e-chat')).toBe(false);
    expect(byId.get('bigte-chat')).toBe(false);
    expect(byId.get('z-model')).toBe(false);

    const abortController = new AbortController();
    const abortingIterableAdapter = new OpenAICompatAdapter({
      clientFactory: () => ({
        chat: { completions: { create: async () => { throw new Error('unused'); } } } as never,
        embeddings: { create: async () => { throw new Error('unused'); } },
        models: {
          list: async () => {
            async function* gen() {
              yield { id: 'first-model' };
              abortController.abort();
              yield { id: 'second-model' };
            }
            return gen();
          }
        }
      })
    });
    await expect(
      abortingIterableAdapter.listModels(OPENAI_PROVIDER, abortController.signal)
    ).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false
    });

    const unsupportedAdapter = new OpenAICompatAdapter({
      clientFactory: () => ({
        chat: { completions: { create: async () => { throw new Error('unused'); } } } as never,
        embeddings: { create: async () => { throw new Error('unused'); } }
      })
    });
    await expect(unsupportedAdapter.listModels(OPENAI_PROVIDER)).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
      retryable: false
    });

    const authFailAdapter = new OpenAICompatAdapter({
      clientFactory: () => ({
        chat: { completions: { create: async () => { throw new Error('unused'); } } } as never,
        embeddings: { create: async () => { throw new Error('unused'); } },
        models: {
          list: async () => {
            throw Object.assign(new Error(`Denied ${OPENAI_PROVIDER.apiKey}`), { status: 401 });
          }
        }
      })
    });
    try {
      await authFailAdapter.listModels(OPENAI_PROVIDER);
      expect.unreachable('Expected AUTH_ERROR');
    } catch (err) {
      expect(err).toBeInstanceOf(AiGatewayError);
      expect((err as AiGatewayError).code).toBe('AUTH_ERROR');
      expect((err as AiGatewayError).message).not.toContain(OPENAI_PROVIDER.apiKey!);
    }
  });
});
