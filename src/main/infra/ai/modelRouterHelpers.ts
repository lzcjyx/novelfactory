import type {
  AiProviderAdapterPort,
  ClockPort,
  LlmBaseRequest,
  PricingLookupPort,
  ProviderRuntimeConfig,
  UsageRecorderPort
} from '@main/domain/ports';
import type {
  AgentRole,
  AgentRouteConfig,
  ModelBinding,
  ModelListSummary,
  ProviderType
} from '@shared/types/domain';
import { AiGatewayError, classifyAiError } from './errors';
import { ZERO_TOKEN_USAGE } from './pricing';
import type { RetryEventInfo, RetryPolicy } from './retryPolicy';

export interface ProviderResolverPort {
  getDecryptedProvider(id: string): ProviderRuntimeConfig | null;
}

export interface RouteResolverPort {
  getAgentRoute(role: AgentRole): AgentRouteConfig | null;
}

export interface ModelRouterConfig {
  providers?: ProviderRuntimeConfig[];
  routes?: AgentRouteConfig[];
  providerResolver?: ProviderResolverPort;
  routeResolver?: RouteResolverPort;
  pricingLookup?: PricingLookupPort;
  usageRecorder?: UsageRecorderPort;
  retryPolicy?: RetryPolicy;
  adapters?: AiProviderAdapterPort[];
  clock?: ClockPort;
  onRetry?: (info: RetryEventInfo & { role?: AgentRole }) => void;
}

export interface ConnectionTestResult {
  ok: boolean;
  providerId: string;
  model: string;
  latencyMs: number;
  replyPreview?: string;
  errorMessage?: string;
  errorCode?: string;
}

export const LIST_MODELS_TIMEOUT_MS = 30_000;

export interface RouterProbeDeps {
  clock: ClockPort;
  usageRecorder?: UsageRecorderPort;
  resolveEnabledProvider: (providerId: string) => ProviderRuntimeConfig;
  lookupProviderRaw: (providerId: string) => ProviderRuntimeConfig | null;
  resolveAdapter: (providerType: ProviderType, model: string) => AiProviderAdapterPort;
}

export async function runConnectionTest(
  deps: RouterProbeDeps,
  binding: ModelBinding,
  abortSignal?: AbortSignal
): Promise<ConnectionTestResult> {
  const startedAt = deps.clock.nowMs();
  try {
    const provider = deps.resolveEnabledProvider(binding.providerId);
    const adapter = deps.resolveAdapter(provider.providerType, binding.model);
    const thinkingEnabled = binding.thinking?.enabled === true;
    const highEffortThinking =
      thinkingEnabled &&
      (binding.thinking?.level === 'high' ||
        binding.thinking?.level === 'xhigh');
    const result = await adapter.generateText(provider, binding, {
      userPrompt: 'Reply with OK.',
      maxOutputTokens: highEffortThinking
        ? 4096
        : thinkingEnabled
          ? 2048
          : 512,
      temperature: 0,
      thinking: binding.thinking ?? { enabled: false },
      abortSignal
    });
    const latencyMs = Math.max(0, deps.clock.nowMs() - startedAt);
    const finishUpper = result.finishReason?.toUpperCase();

    if (finishUpper === 'LENGTH' || finishUpper === 'MAX_TOKENS') {
      deps.usageRecorder?.recordUsage({
        agentRole: 'connection_test',
        providerId: result.providerId,
        model: result.model,
        usage: result.usage,
        costUsd: result.costUsd,
        durationMs: latencyMs,
        success: false,
        errorCode: 'TRUNCATED_RESPONSE'
      });
      return {
        ok: false,
        providerId: provider.id,
        model: result.model,
        latencyMs,
        errorCode: 'TRUNCATED_RESPONSE',
        errorMessage: `模型输出被截断（finish_reason=${result.finishReason}），可能因思考耗尽 token 或 maxOutputTokens 过小。`
      };
    }

    const trimmedText = result.text.trim();
    if (!trimmedText) {
      deps.usageRecorder?.recordUsage({
        agentRole: 'connection_test',
        providerId: result.providerId,
        model: result.model,
        usage: result.usage,
        costUsd: result.costUsd,
        durationMs: latencyMs,
        success: false,
        errorCode: 'EMPTY_RESPONSE'
      });
      return {
        ok: false,
        providerId: provider.id,
        model: result.model,
        latencyMs,
        errorCode: 'EMPTY_RESPONSE',
        errorMessage: '模型返回了空内容，未收到有效响应文本。'
      };
    }

    deps.usageRecorder?.recordUsage({
      agentRole: 'connection_test',
      providerId: result.providerId,
      model: result.model,
      usage: result.usage,
      costUsd: result.costUsd,
      durationMs: latencyMs,
      success: true
    });

    return {
      ok: true,
      providerId: provider.id,
      model: result.model,
      latencyMs,
      replyPreview: trimmedText.slice(0, 80)
    };
  } catch (err) {
    const provider = deps.lookupProviderRaw(binding.providerId);
    const classified = classifyAiError(err, {
      providerId: binding.providerId,
      model: binding.model,
      abortSignal,
      secretsToRedact: [provider?.apiKey]
    });
    const latencyMs = Math.max(0, deps.clock.nowMs() - startedAt);
    deps.usageRecorder?.recordUsage({
      agentRole: 'connection_test',
      providerId: binding.providerId,
      model: binding.model,
      usage: classified.usage ?? ZERO_TOKEN_USAGE,
      costUsd: classified.costUsd ?? 0,
      durationMs: latencyMs,
      success: false,
      errorCode: classified.code
    });
    return {
      ok: false,
      providerId: binding.providerId,
      model: binding.model,
      latencyMs,
      errorCode: classified.code,
      errorMessage: classified.message
    };
  }
}

export async function runListModels(
  deps: RouterProbeDeps,
  providerId: string,
  abortSignal?: AbortSignal
): Promise<ModelListSummary> {
  const startedAt = deps.clock.nowMs();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;
  let timedOut = false;
  let effectiveTimeoutMs = LIST_MODELS_TIMEOUT_MS;

  try {
    const provider = deps.resolveEnabledProvider(providerId);
    const adapter = deps.resolveAdapter(provider.providerType, '');
    if (!adapter.listModels) {
      const latencyMs = Math.max(0, deps.clock.nowMs() - startedAt);
      return {
        ok: false,
        providerId,
        models: [],
        latencyMs,
        errorCode: 'UNSUPPORTED_OPERATION',
        errorMessage: `当前适配器（${provider.providerType}）不支持获取模型列表。`
      };
    }

    if (abortSignal?.aborted) {
      throw new AiGatewayError('AI model listing aborted by caller.', {
        code: 'ABORTED',
        retryable: false,
        providerId
      });
    }

    effectiveTimeoutMs =
      provider.timeoutMs > 0
        ? Math.min(provider.timeoutMs, LIST_MODELS_TIMEOUT_MS)
        : LIST_MODELS_TIMEOUT_MS;
    const controller = new AbortController();
    if (abortSignal) {
      onCallerAbort = () => controller.abort();
      abortSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeoutMs);

    const models = await adapter.listModels(
      { ...provider, timeoutMs: effectiveTimeoutMs },
      controller.signal
    );
    const latencyMs = Math.max(0, deps.clock.nowMs() - startedAt);
    return {
      ok: true,
      providerId,
      models,
      latencyMs
    };
  } catch (err) {
    const provider = deps.lookupProviderRaw(providerId);
    const effectiveError =
      timedOut && !abortSignal?.aborted
        ? new AiGatewayError(
            `获取模型列表超时（已超过 ${effectiveTimeoutMs}ms）。`,
            {
              code: 'TIMEOUT',
              retryable: true,
              providerId,
              cause: err,
              secretsToRedact: [provider?.apiKey]
            }
          )
        : err;
    const classified = classifyAiError(effectiveError, {
      providerId,
      abortSignal,
      treatUnabortedAbortAsTimeout: true,
      secretsToRedact: [provider?.apiKey]
    });
    const latencyMs = Math.max(0, deps.clock.nowMs() - startedAt);
    return {
      ok: false,
      providerId,
      models: [],
      latencyMs,
      errorCode: classified.code,
      errorMessage: classified.message
    };
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    if (abortSignal && onCallerAbort) {
      abortSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export function buildJsonRepairNotice(error: AiGatewayError, request: LlmBaseRequest): string {
  const cleanErrorMessage = error.message.replace(
    /\s*\((?=[^)]*(?:finish_reason=|preview="))[^)]*\)\s*$/,
    ''
  );
  const repairNotice = [
    '【JSON 修复重试】你上一次的输出未通过严格 JSON / Schema 校验，请只输出修复后的合法 JSON 对象（不要 Markdown 围栏、不要解释）。',
    `校验错误：${cleanErrorMessage}`,
    `上次输出片段：${error.rawPreview}`
  ].join('\n');
  return request.userPrompt
    ? `${request.userPrompt}\n\n${repairNotice}`
    : repairNotice;
}
