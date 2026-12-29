import { randomUUID } from 'node:crypto';
import type { ClockPort, UsageRecordInput } from '@main/domain/ports';
import type {
  UsageLogRecord,
  UsageRoleBreakdown,
  UsageRoleKey,
  UsageSummary
} from '@shared/types/domain';
import {
  compareUsageRoles,
  computeCacheHitRate
} from '@shared/utils/usageMetrics';
import type { SqliteDatabase } from '../sqliteConnection';
import type { UsageLogRow } from './globalRowMappers';

export function recordUsageImpl(
  db: SqliteDatabase,
  clock: ClockPort,
  input: UsageRecordInput
): void {
  const now = clock.nowMs();
  db.prepare<
    [
      string,
      string | null,
      string | null,
      string | null,
      string,
      string,
      string,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      string | null,
      number
    ]
  >(
    `INSERT INTO usage_logs (
      id, book_id, chapter_id, pipeline_run_id, agent_role, provider_id, model,
      prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, total_tokens,
      cost_usd, duration_ms, success, error_code, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    randomUUID(),
    input.bookId ?? null,
    input.chapterId ?? null,
    input.pipelineRunId ?? null,
    input.agentRole,
    input.providerId,
    input.model,
    input.usage.promptTokens,
    input.usage.completionTokens,
    input.usage.reasoningTokens,
    input.usage.cachedTokens,
    input.usage.totalTokens,
    input.costUsd,
    input.durationMs,
    input.success ? 1 : 0,
    input.errorCode ?? null,
    now
  );
}

export function listUsageLogsImpl(
  db: SqliteDatabase,
  limit = 100
): UsageLogRecord[] {
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(10_000, Math.floor(limit)))
    : 100;
  const rows = db
    .prepare<[number], UsageLogRow>(
      'SELECT * FROM usage_logs ORDER BY created_at DESC LIMIT ?'
    )
    .all(safeLimit);
  return rows.map((row) => ({
    id: row.id,
    bookId: row.book_id,
    chapterId: row.chapter_id,
    pipelineRunId: row.pipeline_run_id,
    agentRole: row.agent_role as UsageLogRecord['agentRole'],
    providerId: row.provider_id,
    model: row.model,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    reasoningTokens: row.reasoning_tokens,
    cachedTokens: row.cached_tokens,
    totalTokens: row.total_tokens,
    costUsd: row.cost_usd,
    durationMs: row.duration_ms,
    success: row.success === 1,
    errorCode: row.error_code,
    createdAt: row.created_at
  }));
}

export function getUsageSummaryImpl(
  db: SqliteDatabase,
  filter?: { bookId?: string; sinceMs?: number }
): UsageSummary {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filter?.bookId) {
    clauses.push('book_id = ?');
    params.push(filter.bookId);
  }
  if (filter?.sinceMs !== undefined) {
    clauses.push('created_at >= ?');
    params.push(filter.sinceMs);
  }

  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare<
      unknown[],
      {
        agent_role: string;
        total_calls: number;
        failed_calls: number;
        prompt_tokens: number | null;
        cached_tokens: number | null;
        effective_cached_tokens: number | null;
        completion_tokens: number | null;
        reasoning_tokens: number | null;
        total_tokens: number | null;
        total_cost: number | null;
      }
    >(
      `SELECT
        agent_role,
        COUNT(*) AS total_calls,
        SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed_calls,
        SUM(prompt_tokens) AS prompt_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(CASE WHEN prompt_tokens > 0 THEN MAX(0, MIN(cached_tokens, prompt_tokens)) ELSE 0 END) AS effective_cached_tokens,
        SUM(completion_tokens) AS completion_tokens,
        SUM(reasoning_tokens) AS reasoning_tokens,
        SUM(total_tokens) AS total_tokens,
        SUM(cost_usd) AS total_cost
       FROM usage_logs ${whereClause}
       GROUP BY agent_role`
    )
    .all(...params);

  let totalCalls = 0;
  let failedCalls = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let effectiveCachedTokens = 0;
  let completionTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;

  const byRole: UsageRoleBreakdown[] = rows
    .map((row) => {
      const rCalls = row.total_calls ?? 0;
      const rFailed = row.failed_calls ?? 0;
      const rPrompt = row.prompt_tokens ?? 0;
      const rCached = row.cached_tokens ?? 0;
      const rEffectiveCached = row.effective_cached_tokens ?? 0;
      const rCompletion = row.completion_tokens ?? 0;
      const rReasoning = row.reasoning_tokens ?? 0;
      const rTotal = row.total_tokens ?? 0;
      const rCost = row.total_cost ?? 0;

      totalCalls += rCalls;
      failedCalls += rFailed;
      promptTokens += rPrompt;
      cachedTokens += rCached;
      effectiveCachedTokens += rEffectiveCached;
      completionTokens += rCompletion;
      reasoningTokens += rReasoning;
      totalTokens += rTotal;
      totalCostUsd += rCost;

      return {
        role: row.agent_role as UsageRoleKey,
        totalCalls: rCalls,
        failedCalls: rFailed,
        promptTokens: rPrompt,
        cachedTokens: rCached,
        completionTokens: rCompletion,
        reasoningTokens: rReasoning,
        totalTokens: rTotal,
        totalCostUsd: Number(rCost.toFixed(8)),
        cacheHitRate: computeCacheHitRate(rPrompt, rEffectiveCached)
      };
    })
    .sort((a, b) => compareUsageRoles(a.role, b.role));

  return {
    totalCalls,
    failedCalls,
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(8)),
    cacheHitRate: computeCacheHitRate(promptTokens, effectiveCachedTokens),
    byRole
  };
}
