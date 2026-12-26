import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type {
  AiProviderAdapterPort,
  ProviderRuntimeConfig,
  UsageRecordInput
} from '@main/domain/ports';
import { AiGatewayError } from '@main/infra/ai/errors';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import { RetryPolicy } from '@main/infra/ai/retryPolicy';
import { createModelRouterEmbeddingClient } from '@main/infra/retrieval/hybridRetriever';
import type { ProviderType } from '@shared/types/domain';

const PRIMARY_PROVIDER: ProviderRuntimeConfig = {
  id: 'deepseek',
  name: 'DeepSeek',
  providerType: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'sk-primary-secret-11111111',
  timeoutMs: 10_000,
  extraHeaders: {},
  isEnabled: true
};

const FALLBACK_PROVIDER: ProviderRuntimeConfig = {
  id: 'gemini',
  name: 'Gemini',
  providerType: 'gemini',
  baseUrl: null,
  apiKey: 'AIzaFallbackSecret1234567890',
  timeoutMs: 10_000,
  extraHeaders: {},
  isEnabled: true
};

describe('ModelRouter', () => {
  it('retries transient errors on primary and falls back to backup model when primary exhausts retries', async () => {
    const usageLogs: UsageRecordInput[] = [];
    const callOrder: string[] = [];

    const mockAdapter: AiProviderAdapterPort = {
      supports: (type: ProviderType) =>
        type === 'deepseek' || type === 'gemini',
      async generateText(provider, binding) {
        callOrder.push(`${provider.id}:${binding.model}`);
        if (provider.id === 'deepseek') {
          throw Object.assign(new Error('429 limit'), { status: 429 });
        }
        return {
          text: 'fallback prose',
          model: binding.model,
          providerId: provider.id,
          usage: {
            promptTokens: 100,
            completionTokens: 50,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 150
          },
          costUsd: 0.001
        };
      },
      async *generateStream() {
        throw new Error('unused');
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER],
      routes: [
        {
          role: 'writer',
          primary: { providerId: 'deepseek', model: 'deepseek-chat' },
          fallback: { providerId: 'gemini', model: 'gemini-4-hydrogen' }
        }
      ],
      adapters: [mockAdapter],
      retryPolicy: new RetryPolicy(
        { maxRetries: 1, baseDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
        { sleep: async () => undefined }
      ),
      usageRecorder: {
        recordUsage: (entry) => usageLogs.push(entry)
      }
    });

    const res = await router.generateTextForRole('writer', {
      userPrompt: 'Write chapter 1'
    });

    expect(res.providerId).toBe('gemini');
    expect(res.text).toBe('fallback prose');
    expect(callOrder).toEqual([
      'deepseek:deepseek-chat',
      'deepseek:deepseek-chat',
      'gemini:gemini-4-hydrogen'
    ]);
    expect(usageLogs).toHaveLength(2);
    expect(usageLogs[0]?.success).toBe(false);
    expect(usageLogs[0]?.errorCode).toBe('RATE_LIMIT');
    expect(usageLogs[1]?.success).toBe(true);
    expect(usageLogs[1]?.costUsd).toBe(0.001);
  });

  it('falls back on stream failure before first byte, but fails loudly if failure happens mid-stream', async () => {
    let mode: 'pre_byte_fail' | 'mid_stream_fail' = 'pre_byte_fail';

    const mockAdapter: AiProviderAdapterPort = {
      supports: () => true,
      async generateText() {
        throw new Error('unused');
      },
      async *generateStream(provider, binding) {
        if (provider.id === 'deepseek') {
          if (mode === 'pre_byte_fail') {
            throw Object.assign(new Error('503 busy'), { status: 503 });
          }
          yield { type: 'text', delta: '半句正文' };
          throw Object.assign(new Error('Connection reset mid-stream'), {
            code: 'ECONNRESET'
          });
        }
        yield { type: 'text', delta: '备用完整正文' };
        yield {
          type: 'done',
          result: {
            text: '备用完整正文',
            model: binding.model,
            providerId: provider.id,
            usage: {
              promptTokens: 10,
              completionTokens: 10,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: 20
            },
            costUsd: 0.0001
          }
        };
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER],
      routes: [
        {
          role: 'writer',
          primary: { providerId: 'deepseek', model: 'deepseek-chat' },
          fallback: { providerId: 'gemini', model: 'gemini-4-hydrogen' }
        }
      ],
      adapters: [mockAdapter],
      retryPolicy: new RetryPolicy(
        { maxRetries: 0 },
        { sleep: async () => undefined }
      )
    });

    const preByteChunks: string[] = [];
    for await (const ev of router.generateStreamForRole('writer', {
      userPrompt: 'go'
    })) {
      if (ev.type === 'text') preByteChunks.push(ev.delta);
    }
    expect(preByteChunks.join('')).toBe('备用完整正文');

    mode = 'mid_stream_fail';
    const midChunks: string[] = [];
    await expect(async () => {
      for await (const ev of router.generateStreamForRole('writer', {
        userPrompt: 'go'
      })) {
        if (ev.type === 'text') midChunks.push(ev.delta);
      }
    }).rejects.toBeInstanceOf(AiGatewayError);
    expect(midChunks).toEqual(['半句正文']);
  });

  it('tests provider connectivity and redacts leaked secrets on error', async () => {
    const mockAdapter: AiProviderAdapterPort = {
      supports: () => true,
      async generateText(provider, binding) {
        if (provider.id === 'deepseek') {
          return {
            text: 'OK',
            model: binding.model,
            providerId: provider.id,
            usage: {
              promptTokens: 5,
              completionTokens: 1,
              reasoningTokens: 0,
              cachedTokens: 0,
              totalTokens: 6
            },
            costUsd: 0.00001
          };
        }
        throw Object.assign(
          new Error(`Bad key ${FALLBACK_PROVIDER.apiKey}`),
          { status: 401 }
        );
      },
      async *generateStream() {
        throw new Error('unused');
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER],
      adapters: [mockAdapter]
    });

    const okRes = await router.testConnection({
      providerId: 'deepseek',
      model: 'deepseek-chat'
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.replyPreview).toBe('OK');

    const failRes = await router.testConnection({
      providerId: 'gemini',
      model: 'gemini-4-hydrogen'
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.errorCode).toBe('AUTH_ERROR');
    expect(failRes.errorMessage).not.toContain(FALLBACK_PROVIDER.apiKey!);
  });

  it('does not fall back when caller aborts via AbortController', async () => {
    const controller = new AbortController();
    let fallbackCalled = false;

    const mockAdapter: AiProviderAdapterPort = {
      supports: () => true,
      async generateText(provider) {
        if (provider.id === 'gemini') {
          fallbackCalled = true;
        }
        controller.abort();
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      },
      async *generateStream() {
        throw new Error('unused');
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER],
      routes: [
        {
          role: 'critic',
          primary: { providerId: 'deepseek', model: 'deepseek-reasoner' },
          fallback: { providerId: 'gemini', model: 'gemini-4-carbon' }
        }
      ],
      adapters: [mockAdapter],
      retryPolicy: new RetryPolicy({ maxRetries: 2 })
    });

    await expect(
      router.generateTextForRole('critic', {
        userPrompt: 'audit',
        abortSignal: controller.signal
      })
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(fallbackCalled).toBe(false);
  });

  it('closes underlying stream iterator on early break, aggregates ALL_PROVIDERS_FAILED on stream, and logs failed connection tests', async () => {
    let streamReturned = false;
    const usageLogs: UsageRecordInput[] = [];
    let capturedTestMaxTokens: number | undefined;

    const mockAdapter: AiProviderAdapterPort = {
      supports: () => true,
      async generateText(_provider, _binding, request) {
        capturedTestMaxTokens = request.maxOutputTokens;
        throw Object.assign(new Error('401 bad key'), { status: 401 });
      },
      async *generateStream(provider) {
        if (provider.id === 'deepseek') {
          try {
            yield { type: 'text', delta: 'chunk-1' };
            yield { type: 'text', delta: 'chunk-2' };
          } finally {
            streamReturned = true;
          }
          return;
        }
        throw Object.assign(new Error('503 unavailable'), { status: 503 });
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER],
      routes: [
        {
          role: 'writer',
          primary: { providerId: 'deepseek', model: 'deepseek-chat' },
          fallback: { providerId: 'gemini', model: 'gemini-2.5-pro' }
        }
      ],
      adapters: [mockAdapter],
      retryPolicy: new RetryPolicy({ maxRetries: 0 }),
      usageRecorder: { recordUsage: (entry) => usageLogs.push(entry) }
    });

    for await (const ev of router.generateStreamForRole('writer', { userPrompt: 'go' })) {
      if (ev.type === 'text') {
        break;
      }
    }
    expect(streamReturned).toBe(true);

    const failAdapter: AiProviderAdapterPort = {
      ...mockAdapter,
      async *generateStream(provider) {
        if (provider.id === 'deepseek') {
          throw Object.assign(new Error('Primary 503'), { status: 503 });
        }
        throw Object.assign(new Error('Fallback 429'), { status: 429 });
      }
    };

    const allFailRouter = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER],
      routes: [
        {
          role: 'writer',
          primary: { providerId: 'deepseek', model: 'deepseek-chat' },
          fallback: { providerId: 'gemini', model: 'gemini-2.5-pro' }
        }
      ],
      adapters: [failAdapter],
      retryPolicy: new RetryPolicy({ maxRetries: 0 })
    });

    await expect(async () => {
      for await (const _ev of allFailRouter.generateStreamForRole('writer', {
        userPrompt: 'go'
      })) {
        // consume
      }
    }).rejects.toMatchObject({ code: 'ALL_PROVIDERS_FAILED' });

    const testRes = await router.testConnection({
      providerId: 'gemini',
      model: 'gemini-2.5-pro'
    });
    expect(testRes.ok).toBe(false);
    expect(capturedTestMaxTokens).toBeGreaterThanOrEqual(64);
    expect(usageLogs.some((u) => u.agentRole === 'connection_test' && !u.success)).toBe(true);
  });

  it('rejects empty or truncated responses in testConnection while accounting billed usage and scaling maxOutputTokens for high reasoning', async () => {
    const usageLogs: UsageRecordInput[] = [];
    let mode: 'empty' | 'length' | 'throw_usage' = 'empty';
    const capturedMaxTokens: number[] = [];

    const mockAdapter: AiProviderAdapterPort = {
      supports: () => true,
      async generateText(provider, binding, request) {
        if (request.maxOutputTokens !== undefined) {
          capturedMaxTokens.push(request.maxOutputTokens);
        }
        if (mode === 'throw_usage') {
          throw new AiGatewayError('Provider failed after billing', {
            code: 'INVALID_JSON',
            retryable: false,
            providerId: provider.id,
            model: binding.model,
            costUsd: 0.0005,
            usage: {
              promptTokens: 30,
              completionTokens: 10,
              reasoningTokens: 5,
              cachedTokens: 0,
              totalTokens: 40
            }
          });
        }
        return {
          text: mode === 'empty' ? '   ' : 'partial',
          model: binding.model,
          providerId: provider.id,
          finishReason: mode === 'length' ? 'length' : 'stop',
          usage: {
            promptTokens: 20,
            completionTokens: 256,
            reasoningTokens: 256,
            cachedTokens: 0,
            totalTokens: 276
          },
          costUsd: 0.0003
        };
      },
      async *generateStream() {
        throw new Error('unused');
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER],
      adapters: [mockAdapter],
      usageRecorder: { recordUsage: (u) => usageLogs.push(u) }
    });

    const emptyRes = await router.testConnection({
      providerId: 'deepseek',
      model: 'deepseek-flash'
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.errorCode).toBe('EMPTY_RESPONSE');

    mode = 'length';
    const truncRes = await router.testConnection({
      providerId: 'deepseek',
      model: 'deepseek-flash',
      thinking: { enabled: true, level: 'high' }
    });
    expect(truncRes.ok).toBe(false);
    expect(truncRes.errorCode).toBe('TRUNCATED_RESPONSE');
    expect(capturedMaxTokens[1]).toBeGreaterThanOrEqual(4096);

    mode = 'throw_usage';
    const errRes = await router.testConnection({
      providerId: 'deepseek',
      model: 'deepseek-flash'
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.errorCode).toBe('INVALID_JSON');

    expect(usageLogs).toHaveLength(3);
    expect(usageLogs[0]?.usage.totalTokens).toBe(276);
    expect(usageLogs[0]?.costUsd).toBe(0.0003);
    expect(usageLogs[1]?.usage.totalTokens).toBe(276);
    expect(usageLogs[1]?.costUsd).toBe(0.0003);
    expect(usageLogs[2]?.usage.totalTokens).toBe(40);
    expect(usageLogs[2]?.usage.reasoningTokens).toBe(5);
    expect(usageLogs[2]?.costUsd).toBe(0.0005);
  });

  it('accounts billed tokens on INVALID_JSON, sums failed retry cost onto returned costUsd without double-counting usageLogs, and avoids duplicate preview in repair prompt', async () => {
    const usageLogs: UsageRecordInput[] = [];
    let calls = 0;

    const mockAdapter: AiProviderAdapterPort = {
      supports: () => true,
      async generateText() {
        throw new Error('unused');
      },
      async *generateStream() {
        throw new Error('unused');
      },
      async generateStructuredJson(provider, binding, request) {
        calls += 1;
        if (calls === 1) {
          throw new AiGatewayError(
            'Bad enum (finish_reason=stop, preview="{"value":"bad"}")',
            {
              code: 'INVALID_JSON',
              retryable: false,
              providerId: provider.id,
              model: binding.model,
              finishReason: 'stop',
              rawPreview: '{"value":"bad"}',
              costUsd: 0.001,
              usage: {
                promptTokens: 200,
                completionTokens: 40,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 240
              }
            }
          );
        }
        expect(request.userPrompt).toContain('JSON 修复重试');
        const previewOccurrences =
          request.userPrompt?.split('{"value":"bad"}').length ?? 0;
        expect(previewOccurrences - 1).toBe(1);
        return {
          data: { value: 42 } as never,
          rawText: '{"value":42}',
          repaired: false,
          model: binding.model,
          providerId: provider.id,
          costUsd: 0.0012,
          usage: {
            promptTokens: 260,
            completionTokens: 20,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 280
          }
        };
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER],
      routes: [
        {
          role: 'critic',
          primary: { providerId: 'deepseek', model: 'deepseek-flash' }
        }
      ],
      adapters: [mockAdapter],
      usageRecorder: { recordUsage: (u) => usageLogs.push(u) }
    });

    const out = await router.generateStructuredJsonForRole('critic', {
      userPrompt: 'audit',
      schema: z.object({ value: z.number() })
    });
    expect(calls).toBe(2);
    expect(out.repaired).toBe(true);
    expect(out.data.value).toBe(42);
    expect(out.costUsd).toBeCloseTo(0.0022, 8);
    expect(usageLogs).toHaveLength(2);
    expect(usageLogs[0]?.success).toBe(false);
    expect(usageLogs[0]?.usage.totalTokens).toBe(240);
    expect(usageLogs[0]?.costUsd).toBe(0.001);
    expect(usageLogs[1]?.success).toBe(true);
    expect(usageLogs[1]?.costUsd).toBe(0.0012);

    // Truncated INVALID_JSON (finishReason === 'length') must NOT trigger repair retry
    let truncCalls = 0;
    const truncLogs: UsageRecordInput[] = [];
    const truncRouter = new ModelRouter({
      providers: [PRIMARY_PROVIDER],
      routes: [
        {
          role: 'critic',
          primary: { providerId: 'deepseek', model: 'deepseek-flash' }
        }
      ],
      adapters: [
        {
          supports: () => true,
          async generateText() {
            throw new Error('unused');
          },
          async *generateStream() {
            throw new Error('unused');
          },
          async generateStructuredJson(provider, binding) {
            truncCalls += 1;
            throw new AiGatewayError('Truncated', {
              code: 'INVALID_JSON',
              retryable: false,
              providerId: provider.id,
              model: binding.model,
              finishReason: 'length',
              rawPreview: '{"partial":',
              costUsd: 0.002,
              usage: {
                promptTokens: 500,
                completionTokens: 500,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 1000
              }
            });
          },
          async embedContent() {
            throw new Error('unused');
          }
        }
      ],
      usageRecorder: { recordUsage: (u) => truncLogs.push(u) }
    });
    await expect(
      truncRouter.generateStructuredJsonForRole('critic', {
        userPrompt: 'audit',
        schema: z.object({ value: z.number() })
      })
    ).rejects.toMatchObject({ code: 'INVALID_JSON', finishReason: 'length' });
    expect(truncCalls).toBe(1);
    expect(truncLogs).toHaveLength(1);
    expect(truncLogs[0]?.usage.totalTokens).toBe(1000);
  });

  it('lists models via router, handles missing/disabled/unsupported providers, and redacts secrets', async () => {
    const disabledProvider: ProviderRuntimeConfig = {
      ...PRIMARY_PROVIDER,
      id: 'disabled-prov',
      isEnabled: false
    };

    const adapterWithList: AiProviderAdapterPort = {
      supports: (t) => t === 'deepseek' || t === 'gemini',
      async generateText() { throw new Error('unused'); },
      async *generateStream() { throw new Error('unused'); },
      async generateStructuredJson() { throw new Error('unused'); },
      async embedContent() { throw new Error('unused'); },
      async listModels(provider) {
        if (provider.id === 'gemini') {
          throw Object.assign(new Error(`Rejected ${provider.apiKey}`), { status: 401 });
        }
        return [{ id: 'deepseek-flash', isEmbedding: false }];
      }
    };

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER, FALLBACK_PROVIDER, disabledProvider],
      adapters: [adapterWithList]
    });

    const ok = await router.listModels('deepseek');
    expect(ok.ok).toBe(true);
    expect(ok.models).toEqual([{ id: 'deepseek-flash', isEmbedding: false }]);

    const missing = await router.listModels('non-existent');
    expect(missing.ok).toBe(false);
    expect(missing.errorCode).toBe('NO_PROVIDER');

    const disabled = await router.listModels('disabled-prov');
    expect(disabled.ok).toBe(false);
    expect(disabled.errorCode).toBe('NO_PROVIDER');

    const authFail = await router.listModels('gemini');
    expect(authFail.ok).toBe(false);
    expect(authFail.errorCode).toBe('AUTH_ERROR');
    expect(authFail.errorMessage).not.toContain(FALLBACK_PROVIDER.apiKey!);

    const noListRouter = new ModelRouter({
      providers: [PRIMARY_PROVIDER],
      adapters: [
        {
          supports: () => true,
          async generateText() { throw new Error('unused'); },
          async *generateStream() { throw new Error('unused'); },
          async generateStructuredJson() { throw new Error('unused'); },
          async embedContent() { throw new Error('unused'); }
        }
      ]
    });
    const unsupported = await noListRouter.listModels('deepseek');
    expect(unsupported.ok).toBe(false);
    expect(unsupported.errorCode).toBe('UNSUPPORTED_OPERATION');

    // Enforces discovery timeout as TIMEOUT (not ABORTED) and respects caller abort as ABORTED
    const slowProvider: ProviderRuntimeConfig = {
      ...PRIMARY_PROVIDER,
      id: 'slow-prov',
      timeoutMs: 40
    };
    const slowRouter = new ModelRouter({
      providers: [slowProvider],
      adapters: [
        {
          supports: () => true,
          async generateText() { throw new Error('unused'); },
          async *generateStream() { throw new Error('unused'); },
          async generateStructuredJson() { throw new Error('unused'); },
          async embedContent() { throw new Error('unused'); },
          async listModels(_provider, abortSignal) {
            await new Promise<void>((_, reject) => {
              abortSignal?.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                { once: true }
              );
            });
            return [];
          }
        }
      ]
    });
    const timedOutRes = await slowRouter.listModels('slow-prov');
    expect(timedOutRes.ok).toBe(false);
    expect(timedOutRes.errorCode).toBe('TIMEOUT');

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await slowRouter.listModels('slow-prov', preAborted.signal);
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.errorCode).toBe('ABORTED');
  });

  it('forwards bookId/chapterId/pipelineRunId metadata on embedding usage logs (success and failure)', async () => {
    const usageLogs: UsageRecordInput[] = [];
    let shouldFail = false;

    const router = new ModelRouter({
      providers: [PRIMARY_PROVIDER],
      adapters: [
        {
          supports: () => true,
          async generateText() { throw new Error('unused'); },
          async *generateStream() { throw new Error('unused'); },
          async generateStructuredJson() { throw new Error('unused'); },
          async embedContent(_provider, binding) {
            if (shouldFail) {
              throw Object.assign(new Error('401 bad embed key'), { status: 401 });
            }
            return {
              vectors: [new Float32Array([0.1, 0.2])],
              dimensions: 2,
              model: binding.model,
              providerId: PRIMARY_PROVIDER.id,
              usage: {
                promptTokens: 120,
                completionTokens: 0,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 120
              },
              costUsd: 0.001
            };
          }
        }
      ],
      usageRecorder: {
        recordUsage(input) {
          usageLogs.push(input);
        }
      }
    });

    const binding = { providerId: PRIMARY_PROVIDER.id, model: 'BAAI/bge-m3' };
    const bookClient = createModelRouterEmbeddingClient(router, binding, { bookId: 'book-embed-1' });
    await bookClient.embed(['测试文本'], 'RETRIEVAL_DOCUMENT');

    await router.embedContent(binding, {
      texts: ['章末索引'],
      taskType: 'RETRIEVAL_DOCUMENT',
      metadata: {
        bookId: 'book-embed-2',
        chapterId: 'ch-9',
        pipelineRunId: 'run-3'
      }
    });

    shouldFail = true;
    await expect(bookClient.embed(['失败文本'], 'RETRIEVAL_QUERY')).rejects.toMatchObject({
      code: 'AUTH_ERROR'
    });

    expect(usageLogs).toHaveLength(3);
    expect(usageLogs[0]).toMatchObject({
      agentRole: 'embedding',
      bookId: 'book-embed-1',
      chapterId: null,
      pipelineRunId: null,
      success: true
    });
    expect(usageLogs[1]).toMatchObject({
      agentRole: 'embedding',
      bookId: 'book-embed-2',
      chapterId: 'ch-9',
      pipelineRunId: 'run-3',
      success: true
    });
    expect(usageLogs[2]).toMatchObject({
      agentRole: 'embedding',
      bookId: 'book-embed-1',
      chapterId: null,
      pipelineRunId: null,
      success: false,
      errorCode: 'AUTH_ERROR'
    });
  });
});
