import type { AssembledPromptVariables } from '@main/domain/memory/contextAssembler';
import type { CriticIssue, SceneBeat } from '@shared/contracts/pipeline';
import type { BookRecord, ChapterRecord, StyleSampleRecord, TokenUsage } from '@shared/types/domain';

export interface SceneWriterBeatResetInfo {
  beatIndex: number;
  totalBeats: number;
  attempt: number;
  maxAttempts: number;
  reason: string;
}

export interface SceneWriterCallbacks {
  onReasoningDelta?: (delta: string) => void;
  onTextDelta?: (delta: string, beatIndex?: number, totalBeats?: number) => void;
  onBeatReset?: (info: SceneWriterBeatResetInfo) => void;
  onStyleWarning?: (message: string) => void;
}

export interface SceneWriterInput {
  book: BookRecord;
  chapter: ChapterRecord;
  promptVariables: AssembledPromptVariables;
  beats: readonly SceneBeat[];
  povCharacterName?: string;
  nonPovCharacterNames?: readonly string[];
  customBannedPhrases?: readonly string[];
  styleSamples?: readonly StyleSampleRecord[];
  dynamicStyleMaxTokens?: number;
  wordToleranceRatio?: number;
  segmented?: boolean;
  segmentedThresholdWords?: number;
  autoExpandUnderLength?: boolean;
  minChapterWords?: number;
  interCallDelayMs?: number;
  humanFeedback?: string;
  writerCachedContentName?: string | null;
  runId?: string;
  abortSignal?: AbortSignal;
  callbacks?: SceneWriterCallbacks;
}

export interface CriticRepairInput {
  book: BookRecord;
  chapter: ChapterRecord;
  promptVariables: AssembledPromptVariables;
  beats: readonly SceneBeat[];
  originalDraft: string;
  criticIssues: readonly CriticIssue[];
  overallRepairPrompt: string | null;
  localRuleWarnings: readonly string[];
  povCharacterName?: string;
  nonPovCharacterNames?: readonly string[];
  customBannedPhrases?: readonly string[];
  wordToleranceRatio?: number;
  autoExpandUnderLength?: boolean;
  minChapterWords?: number;
  interCallDelayMs?: number;
  humanFeedback?: string;
  writerCachedContentName?: string | null;
  runId?: string;
  abortSignal?: AbortSignal;
  callbacks?: SceneWriterCallbacks;
}

export interface SceneWriterOutput {
  contentMd: string;
  reasoningText: string;
  model: string;
  providerId: string;
  usage: TokenUsage;
  costUsd: number;
  wordCount: number;
  styleWarnings: string[];
  segmented: boolean;
  repairMode?: 'targeted_patch' | 'full_rewrite';
}

export const MAX_BEAT_EXPAND_ATTEMPTS = 2;
export const MAX_BEAT_RETRY_ATTEMPTS = 2;
export const MAX_POST_ASSEMBLY_EXPAND_PASSES = 3;
export const BEAT_RETRY_BASE_DELAY_MS = 800;
export const RELAY_TAIL_CODEPOINTS = 1800;
export const OPENING_ANCHOR_CODEPOINTS = 350;
