import type { BetaReaderReport } from '../../src/shared/types/domain';

export type { BetaReaderReport };

export interface EvalSampleResult {
  chapterIndex: number;
  title: string;
  wordCount: number;
  wordHit: boolean;
  bannedHits: number;
  oocIssues: number;
  criticScore: number;
  criticPassed: boolean;
  betaScore: number | null;
  durationMs: number;
  costUsd: number;
}
