import { describe, expect, it } from 'vitest';
import {
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import {
  compareUsageRoles,
  computeCacheHitRate,
  formatCacheHitRate
} from '@shared/utils/usageMetrics';

function createTempGlobalRepo() {
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, GLOBAL_MIGRATIONS);
  const clock = { nowMs: () => 1_700_000_000_000 };
  const vault = {
    isEncryptionAvailable: () => true,
    encrypt: (plain: string) => plain,
    decrypt: (cipher: string) => cipher
  };
  return { db, repo: new GlobalRepository(db, vault, clock) };
}

describe('P3 usage metrics helpers & per-role breakdown', () => {
  it('computes and formats cache hit rate safely with zero and over-report guards', () => {
    expect(computeCacheHitRate(0, 0)).toBeNull();
    expect(computeCacheHitRate(0, 500)).toBeNull();
    expect(computeCacheHitRate(-10, 5)).toBeNull();
    expect(computeCacheHitRate(1000, 0)).toBe(0);
    expect(computeCacheHitRate(1000, 625)).toBe(0.625);
    expect(computeCacheHitRate(1000, 1500)).toBe(1);
    expect(computeCacheHitRate(1000, -50)).toBe(0);

    expect(formatCacheHitRate(null)).toBe('—');
    expect(formatCacheHitRate(undefined)).toBe('—');
    expect(formatCacheHitRate(0)).toBe('0.0%');
    expect(formatCacheHitRate(0.6844)).toBe('68.4%');
    expect(formatCacheHitRate(1.5)).toBe('100.0%');

    expect(
      ['connection_test', 'writer', 'custom_legacy', 'architect', 'embedding', 'critic']
        .sort(compareUsageRoles)
    ).toEqual([
      'architect',
      'writer',
      'critic',
      'embedding',
      'connection_test',
      'custom_legacy'
    ]);
  });

  it('returns empty summary cleanly when usage_logs has no rows', () => {
    const { db, repo } = createTempGlobalRepo();
    try {
      expect(repo.getUsageSummary()).toEqual({
        totalCalls: 0,
        failedCalls: 0,
        promptTokens: 0,
        cachedTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        cacheHitRate: null,
        byRole: []
      });
    } finally {
      db.close();
    }
  });

  it('breaks down calls, tokens, cost, failures, and per-row clamped cache hit rate by role', () => {
    const { db, repo } = createTempGlobalRepo();
    try {
      const insert = db.prepare(`
        INSERT INTO usage_logs (
          id, book_id, chapter_id, pipeline_run_id, agent_role, provider_id, model,
          prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, total_tokens,
          cost_usd, duration_ms, success, error_code, created_at
        ) VALUES (?, ?, NULL, NULL, ?, 'p1', 'm1', ?, ?, ?, ?, ?, ?, 1000, ?, ?, ?)
      `);

      const tOld = 1_699_000_000_000;
      const tNew = 1_700_000_000_000;

      // Book A - old day
      insert.run('u1', 'book-a', 'architect', 2000, 1000, 400, 1000, 3400, 0.1, 1, null, tOld);
      // Book A - today
      insert.run('u2', 'book-a', 'writer', 4000, 2000, 500, 3000, 6500, 0.25, 1, null, tNew);
      // Proxy over-reported cached > prompt on u3, normal 0 on u4 -> effective hit rate MUST be 0.5, NOT 0.75
      insert.run('u3', 'book-a', 'critic', 1000, 500, 200, 1500, 1700, 0.05, 1, null, tNew);
      insert.run('u4', 'book-a', 'critic', 1000, 500, 0, 0, 1500, 0.05, 0, 'TIMEOUT', tNew);
      // Zero prompt tokens role
      insert.run('u5', 'book-a', 'connection_test', 0, 10, 0, 0, 10, 0.0, 1, null, tNew);
      // Book B - today
      insert.run('u6', 'book-b', 'planner', 1000, 400, 0, 200, 1400, 0.02, 1, null, tNew);
      insert.run('u7', 'book-b', 'extractor', 1500, 300, 0, 500, 1800, 0.03, 1, null, tNew);
      insert.run('u8', 'book-b', 'embedding', 500, 0, 0, 0, 500, 0.0, 1, null, tNew);

      const all = repo.getUsageSummary();
      expect(all.totalCalls).toBe(8);
      expect(all.failedCalls).toBe(1);
      expect(all.totalCostUsd).toBeCloseTo(0.5, 8);
      expect(all.byRole.map((r) => r.role)).toEqual([
        'architect',
        'planner',
        'writer',
        'critic',
        'extractor',
        'embedding',
        'connection_test'
      ]);

      const critic = all.byRole.find((r) => r.role === 'critic')!;
      expect(critic.totalCalls).toBe(2);
      expect(critic.failedCalls).toBe(1);
      expect(critic.promptTokens).toBe(2000);
      expect(critic.cachedTokens).toBe(1500);
      expect(critic.cacheHitRate).toBeCloseTo(0.5, 6);

      const conn = all.byRole.find((r) => r.role === 'connection_test')!;
      expect(conn.cacheHitRate).toBeNull();

      // Sum across roles matches top-level summary
      expect(all.byRole.reduce((s, r) => s + r.totalCalls, 0)).toBe(all.totalCalls);
      expect(all.byRole.reduce((s, r) => s + r.totalTokens, 0)).toBe(all.totalTokens);
      expect(all.byRole.reduce((s, r) => s + r.totalCostUsd, 0)).toBeCloseTo(
        all.totalCostUsd,
        8
      );

      // Total cache hit rate uses per-row clamped numerator:
      // (1000 + 3000 + 1000 + 0 + 0 + 200 + 500 + 0) / (2000 + 4000 + 1000 + 1000 + 0 + 1000 + 1500 + 500) = 5700 / 11000
      expect(all.cacheHitRate).toBeCloseTo(5700 / 11000, 6);

      // Scoped by bookId
      const bookA = repo.getUsageSummary({ bookId: 'book-a' });
      expect(bookA.totalCalls).toBe(5);
      expect(bookA.byRole.map((r) => r.role)).toEqual([
        'architect',
        'writer',
        'critic',
        'connection_test'
      ]);

      // Scoped by sinceMs
      const today = repo.getUsageSummary({ sinceMs: tNew });
      expect(today.totalCalls).toBe(7);
      expect(today.byRole.some((r) => r.role === 'architect')).toBe(false);
    } finally {
      db.close();
    }
  });
});
