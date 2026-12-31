import { describe, expect, it } from 'vitest';
import { decideCriticPass } from '@main/domain/pipeline/criticDecision';
import { computeEvalSummary, formatEvalMarkdown } from '../eval/metrics';
import { summarizeOocIssues, validateCheckpointCompatibility } from '../eval/evalHarnessHelpers';

describe('V9 P2 production and eval quality rules', () => {
  it('blocks high-scoring leaks without upgrading other major issues or inflating critical counts', () => {
    const leak = decideCriticPass({
      total_score: 98,
      issues: [{ severity: 'major', category: 'info_leak' }]
    });
    expect(leak).toMatchObject({ passed: false, criticalCount: 0 });
    expect(leak.blockReason).toContain('major/info_leak');
    expect(decideCriticPass({ total_score: 98, issues: [{ severity: 'critical', category: 'ooc' }] }).passed).toBe(false);
    expect(decideCriticPass({ total_score: 79, issues: [] }, 80).passed).toBe(false);
    expect(decideCriticPass({ total_score: 80, issues: [
      { severity: 'major', category: 'ooc' },
      { severity: 'minor', category: 'info_leak' }
    ] }, 80)).toMatchObject({ passed: true, blockReason: null });
  });

  it('uses the inclusive writer range and re-scores baseline lengths instead of mixing thresholds', () => {
    const report = computeEvalSummary({
      label: 'range', mode: 'real', bannedPhrases: [],
      samples: [699, 700, 1100, 1101].map((length, index) => ({
        chapterIndex: index + 1, title: '测试', targetWords: 900, prose: '雪'.repeat(length),
        criticScore: 80, criticPassed: true, oocIssueCount: 0, betaReport: null,
        promptTokens: 0, cachedTokens: 0, costUsd: 0, durationMs: 0
      }))
    });
    expect(report.chapters.map((c) => c.wordHit)).toEqual([false, true, true, false]);
    expect(report.metrics.wordHitRate).toBe(0.5);
    expect(report.metrics.legacyWordHitRate).toBe(1);
    const baseline = { ...report, metrics: { ...report.metrics, wordHitRate: 1 } };
    expect(formatEvalMarkdown(report, baseline)).toContain('Word Hit Rate (700–1100) | 50.0% | 0% |');
  });

  it('counts issues separately from affected chapters', () => {
    const issue = { chapterIndex: 1, severity: 'minor', category: 'ooc', quote: '', explanation: '' };
    expect(summarizeOocIssues([issue, issue, { ...issue, chapterIndex: 2 }, {
      ...issue, severity: 'major', category: 'info_leak'
    }])).toEqual([
      { key: 'minor/ooc', count: 3, chapters: [1, 2] },
      { key: 'major/info_leak', count: 1, chapters: [1] }
    ]);
  });

  it('rejects resuming an old or differently configured eval into the current protocol', () => {
    const config = { model: 'mock', mode: 'mock' as const, totalChapters: 10 };
    const current = { ...config, protocol: 'v9p2:repair=true:rerank=off' };
    const checkpoint = {
      ...config, version: 1 as const, label: 'test', budgetLimitUsd: 1,
      updatedAt: new Date().toISOString(), completedChapters: []
    };
    expect(() => validateCheckpointCompatibility(checkpoint, current)).toThrow(/protocol mismatch/);
    expect(() => validateCheckpointCompatibility({ ...checkpoint, protocol: 'v9p2:repair=false:rerank=off' }, current)).toThrow(/protocol mismatch/);
    expect(() => validateCheckpointCompatibility({ ...checkpoint, ...current }, current)).not.toThrow();
  });
});
