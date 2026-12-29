export {
  buildStyleAnchor,
  getPovHardLockInstruction,
  mergeBannedPhrases,
  type BuiltStyleAnchor,
  type StyleAnchorInput
} from './fewShotBuilder';
export {
  analyzeStyle,
  countProseWords,
  stripQuotedDialogue,
  type StyleGuardInput
} from './styleGuard';
export {
  buildStyleAuditV2Report,
  computeStyleFingerprint,
  scanCrossChapterMotifs,
  type StyleAuditChapterInput
} from './styleGuardV2';
export {
  chunkSourceForDeconstruction,
  extractNarrativeDnaZeroToken,
  NarrativeDnaSkillPackSchema,
  validateNarrativeDnaPackJson,
  type DeconstructChunk
} from './narrativeDna';
