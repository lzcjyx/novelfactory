import type {
  AiProviderAdapterPort,
  ClockPort,
  GlobalRepositoryPort,
  LlmBaseRequest,
  LlmEmbedRequest,
  LlmEmbedResponse,
  LlmStreamEvent,
  LlmStructuredJsonRequest,
  LlmStructuredJsonResponse,
  LlmTextResponse,
  PricingLookupPort,
  ProviderRuntimeConfig,
  UsageRecorderPort
} from '@main/domain/ports';
import type {
  AgentRole,
  AgentRouteConfig,
  ModelBinding,
  ModelListSummary,
  ProviderType,
  TokenUsage
} from '@shared/types/domain';
import {
  AI_RUNTIME_SETTINGS_KEY,
  resolveAiRuntimeSettings
} from '@shared/contracts/ai';
import { AiGatewayError, classifyAiError } from './errors';
import { GeminiAdapter } from './geminiAdapter';
import { OpenAICompatAdapter } from './openAiCompatAdapter';
import { ZERO_TOKEN_USAGE } from './pricing';
import { RetryPolicy, type RetryEventInfo } from './retryPolicy';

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

const LIST_MODELS_TIMEOUT_MS = 30_000;

export class ModelRouter {
  private readonly staticProviders = new Map<string, ProviderRuntimeConfig>();
  private readonly staticRoutes = new Map<AgentRole, AgentRouteConfig>();
  private readonly providerResolver?: ProviderResolverPort;
  private readonly routeResolver?: RouteResolverPort;
  private readonly usageRecorder?: UsageRecorderPort;
  private readonly retryPolicy: RetryPolicy;
  private readonly adapters: AiProviderAdapterPort[];
  private readonly clock: ClockPort;
  private readonly onRetry?: (info: RetryEventInfo & { role?: AgentRole }) => void;

  constructor(config: ModelRouterConfig = {}) {
    for (const provider of config.providers ?? []) {
      this.staticProviders.set(provider.id, provider);
    }
    for (const route of config.routes ?? []) {
      this.staticRoutes.set(route.role, route);
    }

    this.providerResolver = config.providerResolver;
    this.routeResolver = config.routeResolver;
    this.usageRecorder = config.usageRecorder;
    this.retryPolicy = config.retryPolicy ?? new RetryPolicy();
    this.clock = config.clock ?? { nowMs: () => Date.now() };
    this.onRetry = config.onRetry;

    if (config.adapters && config.adapters.length > 0) {
      this.adapters = [...config.adapters];
    } else {
      this.adapters = [
        new GeminiAdapter({ pricingLookup: config.pricingLookup }),
        new OpenAICompatAdapter({ pricingLookup: config.pricingLookup })
      ];
    }
  }

  static fromGlobalRepository(
    repo: GlobalRepositoryPort,
    options: Omit<
      ModelRouterConfig,
      'providerResolver' | 'routeResolver' | 'pricingLookup' | 'usageRecorder'
    > = {}
  ): ModelRouter {
    const retryPolicy =
      options.retryPolicy ??
      new RetryPolicy(
        {},
        {
          getSessionLimitCooldownMs: () =>
            resolveAiRuntimeSettings(repo.getSetting(AI_RUNTIME_SETTINGS_KEY))
              .sessionLimitCooldownMs
        }
      );
    return new ModelRouter({
      ...options,
      retryPolicy,
      providerResolver: repo,
      routeResolver: repo,
      pricingLookup: repo,
      usageRecorder: repo
    });
  }

  setProvider(provider: ProviderRuntimeConfig): void {
    this.staticProviders.set(provider.id, provider);
  }

  setRoute(route: AgentRouteConfig): void {
    this.staticRoutes.set(route.role, route);
  }

  async generateTextForRole(
    role: AgentRole,
    request: LlmBaseRequest
  ): Promise<LlmTextResponse> {
    const bindings = this.resolveRoleBindings(role);
    return this.executeWithFallback(
      role,
      bindings,
      request,
      (adapter, provider, binding) =>
        adapter.generateText(provider, binding, request),
      (result, durationMs) => {
        this.recordSuccess(role, result.providerId, result.model, result.usage, result.costUsd, durationMs, request);
      }
    );
  }

  async generateStructuredJsonForRole<T>(
    role: AgentRole,
    request: LlmStructuredJsonRequest<T>
  ): Promise<LlmStructuredJsonResponse<T>> {
    const bindings = this.resolveRoleBindings(role);
    return this.executeWithFallback(
      role,
      bindings,
      request,
      (adapter, provider, binding) =>
        adapter.generateStructuredJson(provider, binding, request),
      (result, durationMs) => {
        this.recordSuccess(role, result.providerId, result.model, result.usage, result.costUsd, durationMs, request);
      },
      async (adapter, provider, binding, error) => {
        const finishUpper = error.finishReason?.toUpperCase();
        if (
          error.code !== 'INVALID_JSON' ||
          finishUpper === 'LENGTH' ||
          finishUpper === 'MAX_TOKENS' ||
          !error.rawPreview?.trim()
        ) {
          return null;
        }
        const cleanErrorMessage = error.message.replace(
          /\s*\((?=[^)]*(?:finish_reason=|preview="))[^)]*\)\s*$/,
          ''
        );
        const repairNotice = [
          '【JSON 修复重试】你上一次的输出未通过严格 JSON / Schema 校验，请只输出修复后的合法 JSON 对象（不要 Markdown 围栏、不要解释）。',
          `校验错误：${cleanErrorMessage}`,
          `上次输出片段：${error.rawPreview}`
        ].join('\n');
        const repairRequest: LlmStructuredJsonRequest<T> = {
          ...request,
          userPrompt: request.userPrompt
            ? `${request.userPrompt}\n\n${repairNotice}`
            : repairNotice
        };
        const repaired = await adapter.generateStructuredJson(
          provider,
          binding,
          repairRequest
        );
        return { ...repaired, repaired: true };
      }
    );
  }

  async *generateStreamForRole(
    role: AgentRole,
    request: LlmBaseRequest
  ): AsyncIterable<LlmStreamEvent> {
    const bindings = this.resolveRoleBindings(role);
    let primaryError: AiGatewayError | undefined;

    for (let i = 0; i < bindings.length; i += 1) {
      const binding = bindings[i]!;
      let provider: ProviderRuntimeConfig | undefined;
      let hasEmittedContent = false;
      const startedAt = this.clock.nowMs();
      let activeIter: AsyncIterator<LlmStreamEvent> | undefined;

      try {
        provider = this.resolveEnabledProvider(binding.providerId);
        const activeProvider = provider;
        const adapter = this.resolveAdapter(
          activeProvider.providerType,
          binding.model
        );

        // Retry only when the stream fails before yielding any text/reasoning token downstream.
        const iterator = await this.retryPolicy.execute(
          async () => {
            const iterable = adapter.generateStream(
              activeProvider,
              binding,
              request
            );
            const iter = iterable[Symbol.asyncIterator]();
            try {
              const first = await iter.next();
              return { iter, first };
            } catch (err) {
              await iter.return?.().catch(() => undefined);
              throw err;
            }
          },
          {
            abortSignal: request.abortSignal,
            providerId: activeProvider.id,
            model: binding.model,
            secretsToRedact: [activeProvider.apiKey],
            onRetry: (info) => this.onRetry?.({ ...info, role })
          }
        );

        activeIter = iterator.iter;
        let step = iterator.first;
        while (!step.done) {
          const event = step.value;
          if (event.type === 'text' || event.type === 'reasoning') {
            hasEmittedContent = true;
          }
          if (event.type === 'done') {
            const durationMs = Math.max(0, this.clock.nowMs() - startedAt);
            this.recordSuccess(
              role,
              event.result.providerId,
              event.result.model,
              event.result.usage,
              event.result.costUsd,
              durationMs,
              request
            );
          }
          yield event;
          step = await iterator.iter.next();
        }
        return;
      } catch (err) {
        const classified = classifyAiError(err, {
          providerId: provider?.id ?? binding.providerId,
          model: binding.model,
          abortSignal: request.abortSignal,
          secretsToRedact: [provider?.apiKey]
        });

        const durationMs = Math.max(0, this.clock.nowMs() - startedAt);
        this.recordFailure(
          role,
          provider?.id ?? binding.providerId,
          binding.model,
          durationMs,
          classified.code,
          request
        );

        if (classified.code === 'ABORTED' || hasEmittedContent) {
          throw classified;
        }
        if (i === 0) {
          primaryError = classified;
        }
        if (i === bindings.length - 1) {
          if (bindings.length === 1) {
            throw classified;
          }
          throw new AiGatewayError(
            `All providers failed for role "${role}". Primary: ${
              primaryError?.message ?? 'unknown'
            }. Fallback: ${classified.message}`,
            {
              code: 'ALL_PROVIDERS_FAILED',
              retryable: false,
              providerId: provider?.id ?? binding.providerId,
              model: binding.model,
              cause: classified,
              secretsToRedact: [provider?.apiKey]
            }
          );
        }
      } finally {
        await activeIter?.return?.().catch(() => undefined);
      }
    }

    throw new AiGatewayError(`No usable model binding succeeded for role "${role}".`, {
      code: 'ALL_PROVIDERS_FAILED',
      retryable: false
    });
  }

  async embedContent(
    binding: ModelBinding,
    request: LlmEmbedRequest
  ): Promise<LlmEmbedResponse> {
    const provider = this.resolveEnabledProvider(binding.providerId);
    const adapter = this.resolveAdapter(provider.providerType, binding.model);
    const startedAt = this.clock.nowMs();

    try {
      const response = await this.retryPolicy.execute(
        () => adapter.embedContent(provider, binding, request),
        {
          abortSignal: request.abortSignal,
          providerId: provider.id,
          model: binding.model,
          secretsToRedact: [provider.apiKey],
          onRetry: (info) => this.onRetry?.(info)
        }
      );

      const durationMs = Math.max(0, this.clock.nowMs() - startedAt);
      this.usageRecorder?.recordUsage({
        bookId: request.metadata?.bookId ?? null,
        chapterId: request.metadata?.chapterId ?? null,
        pipelineRunId: request.metadata?.pipelineRunId ?? null,
        agentRole: 'embedding',
        providerId: response.providerId,
        model: response.model,
        usage: response.usage,
        costUsd: response.costUsd,
        durationMs,
        success: true
      });

      return response;
    } catch (err) {
      const classified = classifyAiError(err, {
        providerId: provider.id,
        model: binding.model,
        abortSignal: request.abortSignal,
        secretsToRedact: [provider.apiKey]
      });
      const durationMs = Math.max(0, this.clock.nowMs() - startedAt);
      this.usageRecorder?.recordUsage({
        bookId: request.metadata?.bookId ?? null,
        chapterId: request.metadata?.chapterId ?? null,
        pipelineRunId: request.metadata?.pipelineRunId ?? null,
        agentRole: 'embedding',
        providerId: provider.id,
        model: binding.model,
        usage: classified.usage ?? ZERO_TOKEN_USAGE,
        costUsd: classified.costUsd ?? 0,
        durationMs,
        success: false,
        errorCode: classified.code
      });
      throw classified;
    }
  }

  async testConnection(
    binding: ModelBinding,
    abortSignal?: AbortSignal
  ): Promise<ConnectionTestResult> {
    const startedAt = this.clock.nowMs();
    try {
      const provider = this.resolveEnabledProvider(binding.providerId);
      const adapter = this.resolveAdapter(provider.providerType, binding.model);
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
      const latencyMs = Math.max(0, this.clock.nowMs() - startedAt);
      const finishUpper = result.finishReason?.toUpperCase();

      if (finishUpper === 'LENGTH' || finishUpper === 'MAX_TOKENS') {
        this.usageRecorder?.recordUsage({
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
        this.usageRecorder?.recordUsage({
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

      this.usageRecorder?.recordUsage({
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
      const provider = this.lookupProviderRaw(binding.providerId);
      const classified = classifyAiError(err, {
        providerId: binding.providerId,
        model: binding.model,
        abortSignal,
        secretsToRedact: [provider?.apiKey]
      });
      const latencyMs = Math.max(0, this.clock.nowMs() - startedAt);
      this.usageRecorder?.recordUsage({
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

  async listModels(
    providerId: string,
    abortSignal?: AbortSignal
  ): Promise<ModelListSummary> {
    const startedAt = this.clock.nowMs();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;
    let timedOut = false;
    let effectiveTimeoutMs = LIST_MODELS_TIMEOUT_MS;

    try {
      const provider = this.resolveEnabledProvider(providerId);
      const adapter = this.resolveAdapter(provider.providerType, '');
      if (!adapter.listModels) {
        const latencyMs = Math.max(0, this.clock.nowMs() - startedAt);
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
      const latencyMs = Math.max(0, this.clock.nowMs() - startedAt);
      return {
        ok: true,
        providerId,
        models,
        latencyMs
      };
    } catch (err) {
      const provider = this.lookupProviderRaw(providerId);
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
      const latencyMs = Math.max(0, this.clock.nowMs() - startedAt);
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

  private async executeWithFallback<TResult extends { costUsd: number }>(
    role: AgentRole,
    bindings: ModelBinding[],
    request: LlmBaseRequest,
    invoke: (
      adapter: AiProviderAdapterPort,
      provider: ProviderRuntimeConfig,
      binding: ModelBinding
    ) => Promise<TResult>,
    onSuccess: (result: TResult, durationMs: number) => void,
    repairOnce?: (
      adapter: AiProviderAdapterPort,
      provider: ProviderRuntimeConfig,
      binding: ModelBinding,
      error: AiGatewayError
    ) => Promise<TResult | null>
  ): Promise<TResult> {
    let primaryError: AiGatewayError | undefined;
    let accumulatedFailedCostUsd = 0;

    for (let i = 0; i < bindings.length; i += 1) {
      const binding = bindings[i]!;
      const provider = this.resolveEnabledProvider(binding.providerId);
      const adapter = this.resolveAdapter(provider.providerType, binding.model);
      let attemptStartedAt = this.clock.nowMs();

      try {
        const result = await this.retryPolicy.execute(
          () => invoke(adapter, provider, binding),
          {
            abortSignal: request.abortSignal,
            providerId: provider.id,
            model: binding.model,
            secretsToRedact: [provider.apiKey],
            onRetry: (info) => this.onRetry?.({ ...info, role })
          }
        );

        const durationMs = Math.max(0, this.clock.nowMs() - attemptStartedAt);
        onSuccess(result, durationMs);
        return accumulatedFailedCostUsd > 0
          ? {
              ...result,
              costUsd: Number((result.costUsd + accumulatedFailedCostUsd).toFixed(10))
            }
          : result;
      } catch (err) {
        let classified = classifyAiError(err, {
          providerId: provider.id,
          model: binding.model,
          abortSignal: request.abortSignal,
          secretsToRedact: [provider.apiKey]
        });

        const firstDurationMs = Math.max(0, this.clock.nowMs() - attemptStartedAt);
        if (classified.costUsd && classified.costUsd > 0) {
          accumulatedFailedCostUsd += classified.costUsd;
        }
        this.recordFailure(
          role,
          provider.id,
          binding.model,
          firstDurationMs,
          classified.code,
          request,
          classified.usage,
          classified.costUsd
        );

        if (classified.code === 'ABORTED') {
          throw classified;
        }

        if (repairOnce && classified.code === 'INVALID_JSON') {
          const repairStartedAt = this.clock.nowMs();
          attemptStartedAt = repairStartedAt;
          try {
            const repaired = await this.retryPolicy.execute(
              () => repairOnce(adapter, provider, binding, classified),
              {
                abortSignal: request.abortSignal,
                providerId: provider.id,
                model: binding.model,
                secretsToRedact: [provider.apiKey],
                onRetry: (info) => this.onRetry?.({ ...info, role })
              }
            );
            if (repaired !== null) {
              const repairDurationMs = Math.max(0, this.clock.nowMs() - repairStartedAt);
              onSuccess(repaired, repairDurationMs);
              return accumulatedFailedCostUsd > 0
                ? {
                    ...repaired,
                    costUsd: Number((repaired.costUsd + accumulatedFailedCostUsd).toFixed(10))
                  }
                : repaired;
            }
          } catch (repairErr) {
            classified = classifyAiError(repairErr, {
              providerId: provider.id,
              model: binding.model,
              abortSignal: request.abortSignal,
              secretsToRedact: [provider.apiKey]
            });
            const repairDurationMs = Math.max(0, this.clock.nowMs() - repairStartedAt);
            if (classified.costUsd && classified.costUsd > 0) {
              accumulatedFailedCostUsd += classified.costUsd;
            }
            this.recordFailure(
              role,
              provider.id,
              binding.model,
              repairDurationMs,
              classified.code,
              request,
              classified.usage,
              classified.costUsd
            );
            if (classified.code === 'ABORTED') {
              throw classified;
            }
          }
        }

        if (i === 0) {
          primaryError = classified;
        }
        if (i === bindings.length - 1) {
          if (bindings.length === 1) {
            throw classified;
          }
          throw new AiGatewayError(
            `All providers failed for role "${role}". Primary: ${
              primaryError?.message ?? 'unknown'
            }. Fallback: ${classified.message}`,
            {
              code: 'ALL_PROVIDERS_FAILED',
              retryable: false,
              providerId: provider.id,
              model: binding.model,
              cause: classified,
              usage: classified.usage,
              costUsd:
                accumulatedFailedCostUsd > 0
                  ? Number(accumulatedFailedCostUsd.toFixed(10))
                  : classified.costUsd,
              finishReason: classified.finishReason,
              rawPreview: classified.rawPreview,
              secretsToRedact: [provider.apiKey]
            }
          );
        }
      }
    }

    throw new AiGatewayError(`No configured provider for role "${role}".`, {
      code: 'NO_PROVIDER',
      retryable: false
    });
  }

  private resolveRoleBindings(role: AgentRole): ModelBinding[] {
    const route =
      this.staticRoutes.get(role) ?? this.routeResolver?.getAgentRoute(role) ?? null;

    if (!route) {
      throw new AiGatewayError(`No model route configured for role "${role}".`, {
        code: 'NO_PROVIDER',
        retryable: false
      });
    }

    const bindings: ModelBinding[] = [];
    const primaryProvider = this.lookupProviderRaw(route.primary.providerId);
    if (primaryProvider?.isEnabled) {
      bindings.push(route.primary);
    }

    if (route.fallback) {
      const fallbackProvider = this.lookupProviderRaw(route.fallback.providerId);
      if (fallbackProvider?.isEnabled) {
        bindings.push(route.fallback);
      }
    }

    if (bindings.length === 0) {
      throw new AiGatewayError(
        `Configured provider(s) for role "${role}" are missing or disabled.`,
        {
          code: 'NO_PROVIDER',
          retryable: false,
          providerId: route.primary.providerId,
          model: route.primary.model
        }
      );
    }

    return bindings;
  }

  private lookupProviderRaw(providerId: string): ProviderRuntimeConfig | null {
    return (
      this.staticProviders.get(providerId) ??
      this.providerResolver?.getDecryptedProvider(providerId) ??
      null
    );
  }

  private resolveEnabledProvider(providerId: string): ProviderRuntimeConfig {
    const provider = this.lookupProviderRaw(providerId);
    if (!provider) {
      throw new AiGatewayError(`Provider "${providerId}" not found.`, {
        code: 'NO_PROVIDER',
        retryable: false,
        providerId
      });
    }
    if (!provider.isEnabled) {
      throw new AiGatewayError(`Provider "${providerId}" is disabled.`, {
        code: 'NO_PROVIDER',
        retryable: false,
        providerId
      });
    }
    return provider;
  }

  private resolveAdapter(
    providerType: ProviderType,
    model: string
  ): AiProviderAdapterPort {
    const adapter = this.adapters.find((candidate) =>
      candidate.supports(providerType)
    );
    if (!adapter) {
      throw new AiGatewayError(
        `No AI adapter registered for provider type "${providerType}".`,
        {
          code: 'UNSUPPORTED_OPERATION',
          retryable: false,
          model
        }
      );
    }
    return adapter;
  }

  private recordSuccess(
    role: AgentRole,
    providerId: string,
    model: string,
    usage: LlmTextResponse['usage'],
    costUsd: number,
    durationMs: number,
    request: LlmBaseRequest
  ): void {
    this.usageRecorder?.recordUsage({
      bookId: request.metadata?.bookId ?? null,
      chapterId: request.metadata?.chapterId ?? null,
      pipelineRunId: request.metadata?.pipelineRunId ?? null,
      agentRole: request.metadata?.agentRole ?? role,
      providerId,
      model,
      usage,
      costUsd,
      durationMs,
      success: true
    });
  }

  private recordFailure(
    role: AgentRole,
    providerId: string,
    model: string,
    durationMs: number,
    errorCode: string,
    request: LlmBaseRequest,
    usage: TokenUsage = ZERO_TOKEN_USAGE,
    costUsd = 0
  ): void {
    this.usageRecorder?.recordUsage({
      bookId: request.metadata?.bookId ?? null,
      chapterId: request.metadata?.chapterId ?? null,
      pipelineRunId: request.metadata?.pipelineRunId ?? null,
      agentRole: request.metadata?.agentRole ?? role,
      providerId,
      model,
      usage,
      costUsd,
      durationMs,
      success: false,
      errorCode
    });
  }
}
