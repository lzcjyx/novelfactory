import { analyzeStyle, buildStyleAuditV2Report, countProseWords } from '../../src/main/domain/style';
import type { BetaReaderReport, EvalSampleResult } from './types';
import { EVAL_WORD_RANGE } from './fixture';

function hitsPromptRange(words: number): boolean {
  return words >= EVAL_WORD_RANGE.minWords && words <= EVAL_WORD_RANGE.maxWords;
}

export interface EvalChapterSampleInput {
  chapterIndex: number;
  title: string;
  targetWords: number;
  prose: string;
  criticScore: number;
  criticPassed: boolean;
  oocIssueCount: number;
  betaReport: BetaReaderReport | null;
  promptTokens: number;
  cachedTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface EvalSummaryReport {
  generatedAt: string;
  label: string;
  mode: 'mock' | 'real';
  chapterCount: number;
  totalWords: number;
  metrics: {
    oocRate: number;
    wordHitRate: number;
    legacyWordHitRate: number;
    bannedPhraseRate: number;
    crossChapterMotifCount: number;
    avgSentenceLengthStdDev: number;
    avgDialogueRatio: number;
    criticAvgScore: number;
    betaAvgScore: number | null;
    cacheHitRate: number;
    costPer10kWordsUsd: number;
    avgDurationMs: number;
  };
  chapters: EvalSampleResult[];
}

export function computeEvalSummary(params: {
  label: string;
  mode: 'mock' | 'real';
  bannedPhrases: readonly string[];
  samples: readonly EvalChapterSampleInput[];
}): EvalSummaryReport {
  const { samples } = params;
  const totalChapters = Math.max(1, samples.length);
  let totalWords = 0;
  let oocChapters = 0;
  let wordHits = 0;
  let legacyWordHits = 0;
  let bannedChapters = 0;
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalCostUsd = 0;
  let totalDurationMs = 0;
  let criticSum = 0;
  let betaSum = 0;
  let betaCount = 0;

  const chapterResults: EvalSampleResult[] = samples.map((s) => {
    const style = analyzeStyle({
      prose: s.prose,
      povMode: 'third_limited',
      customBannedPhrases: params.bannedPhrases,
      targetChapterWords: s.targetWords,
      wordToleranceRatio: 0.35
    });
    const actualWords = countProseWords(s.prose);
    totalWords += actualWords;
    if (s.oocIssueCount > 0) oocChapters += 1;
    const wordHit = hitsPromptRange(actualWords);
    if (wordHit) wordHits += 1;
    if (style.wordCountDeviation?.withinTolerance) legacyWordHits += 1;
    if (style.bannedPhraseHits.length > 0) bannedChapters += 1;
    totalPromptTokens += s.promptTokens;
    totalCachedTokens += s.cachedTokens;
    totalCostUsd += s.costUsd;
    totalDurationMs += s.durationMs;
    criticSum += s.criticScore;
    if (s.betaReport) {
      betaSum += s.betaReport.total_score;
      betaCount += 1;
    }

    return {
      chapterIndex: s.chapterIndex,
      title: s.title,
      wordCount: actualWords,
      wordHit,
      bannedHits: style.bannedPhraseHits.reduce((a, b) => a + b.count, 0),
      oocIssues: s.oocIssueCount,
      criticScore: s.criticScore,
      criticPassed: s.criticPassed,
      betaScore: s.betaReport?.total_score ?? null,
      durationMs: s.durationMs,
      costUsd: s.costUsd
    };
  });

  const auditV2 = buildStyleAuditV2Report({
    bookId: 'eval',
    chapters: samples.map((s) => ({
      chapterIndex: s.chapterIndex,
      title: s.title,
      contentMd: s.prose
    })),
    bannedPhrases: params.bannedPhrases,
    platformPreset: 'standard'
  });

  return {
    generatedAt: new Date().toISOString(),
    label: params.label,
    mode: params.mode,
    chapterCount: samples.length,
    totalWords,
    metrics: {
      oocRate: Number((oocChapters / totalChapters).toFixed(3)),
      wordHitRate: Number((wordHits / totalChapters).toFixed(3)),
      legacyWordHitRate: Number((legacyWordHits / totalChapters).toFixed(3)),
      bannedPhraseRate: Number((bannedChapters / totalChapters).toFixed(3)),
      crossChapterMotifCount: auditV2.motifs.filter((m) => m.suggestedBan).length,
      avgSentenceLengthStdDev: auditV2.fingerprint.sentenceLengthStdDev,
      avgDialogueRatio: auditV2.fingerprint.dialogueRatio,
      criticAvgScore: Number((criticSum / totalChapters).toFixed(1)),
      betaAvgScore: betaCount > 0 ? Number((betaSum / betaCount).toFixed(1)) : null,
      cacheHitRate:
        totalPromptTokens > 0
          ? Number((totalCachedTokens / totalPromptTokens).toFixed(3))
          : 0,
      costPer10kWordsUsd:
        totalWords > 0
          ? Number(((totalCostUsd / totalWords) * 10_000).toFixed(4))
          : 0,
      avgDurationMs: Math.round(totalDurationMs / totalChapters)
    },
    chapters: chapterResults
  };
}

export function formatEvalMarkdown(
  report: EvalSummaryReport,
  baseline?: EvalSummaryReport | null
): string {
  const delta = (curr: number | null, prev: number | null | undefined, digits = 2): string => {
    if (curr === null || prev === null || prev === undefined) return '—';
    const d = curr - prev;
    if (Math.abs(d) < 1e-6) return '0';
    return `${d > 0 ? '+' : ''}${d.toFixed(digits)}`;
  };
  const m = report.metrics;
  const b = baseline?.metrics;
  // Old reports used ±35%. Rescore their raw chapter counts, not their old pass flags.
  const oldStrictPercent = baseline?.chapters?.length
    ? 100 * baseline.chapters.filter((ch) => hitsPromptRange(ch.wordCount)).length / baseline.chapters.length
    : null;
  const lines = [
    `# Eval Benchmark Report · ${report.label}`,
    '',
    `- Mode: \`${report.mode}\``,
    `- Generated: \`${report.generatedAt}\``,
    `- Chapters: **${report.chapterCount}** · Total Words: **${report.totalWords}**`,
    '',
    '| Metric | Current | Baseline Delta |',
    '| :--- | ---: | ---: |',
    `| OOC or info leak (chapters) | ${(m.oocRate * 100).toFixed(1)}% | ${delta(m.oocRate * 100, b ? b.oocRate * 100 : null, 1)}% |`,
    `| Word Hit Rate (${EVAL_WORD_RANGE.minWords}–${EVAL_WORD_RANGE.maxWords}) | ${(m.wordHitRate * 100).toFixed(1)}% | ${delta(m.wordHitRate * 100, oldStrictPercent, 1)}% |`,
    `| Legacy Word Hit Rate (±35%) | ${(m.legacyWordHitRate * 100).toFixed(1)}% | ${delta(m.legacyWordHitRate * 100, b ? (b.legacyWordHitRate ?? b.wordHitRate) * 100 : null, 1)}% |`,
    `| Banned Phrase Rate | ${(m.bannedPhraseRate * 100).toFixed(1)}% | ${delta(m.bannedPhraseRate * 100, b ? b.bannedPhraseRate * 100 : null, 1)}% |`,
    `| Cross-Chapter Motifs | ${m.crossChapterMotifCount} | ${delta(m.crossChapterMotifCount, b?.crossChapterMotifCount, 0)} |`,
    `| Sentence Length StdDev | ${m.avgSentenceLengthStdDev} | ${delta(m.avgSentenceLengthStdDev, b?.avgSentenceLengthStdDev, 2)} |`,
    `| Dialogue Ratio | ${(m.avgDialogueRatio * 100).toFixed(1)}% | ${delta(m.avgDialogueRatio * 100, b ? b.avgDialogueRatio * 100 : null, 1)}% |`,
    `| Critic Avg Score | ${m.criticAvgScore} | ${delta(m.criticAvgScore, b?.criticAvgScore, 1)} |`,
    `| Beta Reader Avg Score | ${m.betaAvgScore ?? 'N/A'} | ${delta(m.betaAvgScore, b?.betaAvgScore, 1)} |`,
    `| Cache Hit Rate | ${(m.cacheHitRate * 100).toFixed(1)}% | ${delta(m.cacheHitRate * 100, b ? b.cacheHitRate * 100 : null, 1)}% |`,
    `| Cost / 10k Words (USD) | $${m.costPer10kWordsUsd.toFixed(4)} | ${delta(m.costPer10kWordsUsd, b?.costPer10kWordsUsd, 4)} |`,
    `| Avg Duration (ms) | ${m.avgDurationMs} | ${delta(m.avgDurationMs, b?.avgDurationMs, 0)} |`,
    '',
    '## Per-Chapter Breakdown',
    '',
    '| # | Title | Words | Hit | Banned | OOC | Critic | Beta | Cost ($) |',
    '| :-: | :--- | ---: | :-: | ---: | ---: | ---: | ---: | ---: |',
    ...report.chapters.map(
      (c) =>
        `| ${c.chapterIndex} | ${c.title} | ${c.wordCount} | ${c.wordHit ? 'OK' : 'MISS'} | ${c.bannedHits} | ${c.oocIssues} | ${c.criticScore} | ${c.betaScore ?? '—'} | $${c.costUsd.toFixed(4)} |`
    )
  ];
  return lines.join('\n');
}
