import { describe, expect, it } from 'vitest';
import type {
  AiProviderAdapterPort,
  ProviderRuntimeConfig,
  UsageRecordInput
} from '@main/domain/ports';
import { AiGatewayError } from '@main/infra/ai/errors';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import { RetryPolicy } from '@main/infra/ai/retryPolicy';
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
});
