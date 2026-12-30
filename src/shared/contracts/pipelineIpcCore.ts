import { z } from 'zod';
import { ModelBindingSchema, TokenUsageSchema } from './ai';
import {
  ChapterForeshadowingActionSchema,
  GenrePresetIdSchema,
  LoreCandidateStatusSchema,
  LoreCategorySchema,
  PipelineStageSchema,
  PovModeSchema,
  RoleTierSchema
} from './pipelineSchemas';

// =============================================================================
// IPC Request Validation Schemas (Core Workspace, Pipeline, Codex & Import)
// =============================================================================

export const StyleProfileInputSchema = z.object({
  toneDescription: z.string().optional(),
  fewShotSamples: z.array(z.string()).max(3).optional(),
  bannedPhrases: z.array(z.string()).optional()
});

export const SetDefaultBooksDirInputSchema = z.object({
  dirPath: z.string().trim().min(1).max(1024)
});

export const SelectFolderInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const SelectBookFileInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const OpenExistingBookInputSchema = z.object({
  path: z.string().trim().min(1).max(1024)
});

export const RevealPathInputSchema = z.object({
  path: z.string().trim().min(1).max(1024)
});

export const WindowSetThemeInputSchema = z.object({
  theme: z.enum(['dark', 'light'])
});

export const CreateBookInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  parentDir: z.string().trim().min(1).max(1024).optional(),
  genrePreset: GenrePresetIdSchema.default('cn_xuanhuan'),
  povMode: PovModeSchema.default('third_limited'),
  targetTotalWords: z.number().int().min(1000).max(50_000_000).default(500_000),
  targetChapterWords: z.number().int().min(300).max(20_000).default(5500),
  styleProfile: StyleProfileInputSchema.optional()
});

export const OpenBookInputSchema = z.object({
  bookId: z.string().min(1)
});

export const UpdateBookInputSchema = z.object({
  bookId: z.string().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  genrePreset: GenrePresetIdSchema.optional(),
  povMode: PovModeSchema.optional(),
  targetTotalWords: z.number().int().min(1000).max(50_000_000).optional(),
  targetChapterWords: z.number().int().min(300).max(20_000).optional(),
  styleProfile: StyleProfileInputSchema.optional()
});

export const GenerateBlueprintInputSchema = z.object({
  bookId: z.string().min(1),
  userPremise: z.string().trim().min(5),
  estimatedVolumes: z.number().int().min(1).max(50).optional()
});

export const UpdateMasterOutlineInputSchema = z.object({
  bookId: z.string().min(1),
  worldRulesJson: z.string().optional(),
  masterOutlineJson: z.string().optional(),
  keepApproved: z.boolean().optional()
});

export const ApproveMasterOutlineInputSchema = z.object({
  bookId: z.string().min(1)
});

export const VolumePacingStyleSchema = z.enum(['balanced', 'accelerate', 'breathe']);

export const GenerateVolumeChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  chapterCount: z.number().int().min(1).max(100),
  startChapterIndex: z.number().int().min(1).optional(),
  transitionHook: z.string().optional(),
  pacingStyle: VolumePacingStyleSchema.optional(),
  batchFocus: z.string().trim().max(500).optional(),
  previewOnly: z.boolean().optional()
});

export const CommitVolumeChapterItemSchema = z.object({
  chapterIndex: z.number().int().min(1),
  title: z.string().trim().min(1).max(200),
  outlineBrief: z.string().trim().min(1).max(4000),
  chapterHook: z.string().max(1000).default(''),
  featuredCharacterNames: z.array(z.string().min(1)).default([]),
  foreshadowingActions: z.array(ChapterForeshadowingActionSchema).default([])
});

export const CommitVolumeChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  chapters: z.array(CommitVolumeChapterItemSchema).min(1).max(100),
  keepApproved: z.boolean().optional()
});

export const UpdateVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  title: z.string().trim().min(1).optional(),
  arcGoal: z.string().optional(),
  outlineJson: z.string().optional(),
  outlineStatus: z.enum(['draft', 'approved', 'completed']).optional(),
  budgetLimitUsd: z.number().nonnegative().nullable().optional()
});

export const ApproveVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1)
});

export const UpdateChapterOutlineInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  title: z.string().trim().min(1).optional(),
  outlineBrief: z.string().optional(),
  chapterHook: z.string().max(1000).optional(),
  featuredCharactersJson: z.string().max(10_000).optional(),
  foreshadowingActionsJson: z.string().max(20_000).optional(),
  beatsJson: z.string().optional()
});

export const ListChaptersByVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1)
});

export const ChapterIdInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1)
});

export const SaveHumanEditInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  contentMd: z.string(),
  source: z.enum(['human_edit', 'partial_regen']).optional(),
  modelUsed: z.string().trim().min(1).max(200).optional(),
  tokenUsage: TokenUsageSchema.optional()
});

export const CreateVolumeInputSchema = z.object({
  bookId: z.string().min(1),
  volumeIndex: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(120),
  arcGoal: z.string().default(''),
  transitionHook: z.string().optional(),
  budgetLimitUsd: z.number().nonnegative().nullable().optional()
});

export const CreateChapterInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  chapterIndex: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(160),
  outlineBrief: z.string().default('')
});

export const PartialRewriteModeSchema = z.enum([
  'polish',
  'expand',
  'tighten',
  'vivid',
  'rewrite'
]);

export const PartialRewriteInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  fullContentMd: z.string(),
  selectedText: z.string().min(1),
  selectionStart: z.number().int().min(0),
  selectionEnd: z.number().int().min(1),
  mode: PartialRewriteModeSchema.default('rewrite'),
  instruction: z.string().default('')
});

export const ReextractChapterStateInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1)
});

export const ExportPlatformPresetSchema = z.enum([
  'standard',
  'qidian',
  'fanqie',
  'jinjiang'
]);

export const ExportManuscriptInputSchema = z
  .object({
    bookId: z.string().min(1),
    format: z.enum(['md', 'txt', 'epub', 'docx', 'pdf', 'opml', 'bible_md']),
    volumeId: z.string().min(1).optional(),
    includeUnwrittenOutline: z.boolean().optional(),
    splitByVolume: z.boolean().optional(),
    splitByChapter: z.boolean().optional(),
    indentParagraphs: z.boolean().optional(),
    platformPreset: ExportPlatformPresetSchema.optional(),
    authorName: z.string().trim().max(80).optional(),
    coverImageBase64: z.string().max(14_000_000).optional(),
    coverImageMimeType: z.enum(['image/png', 'image/jpeg']).optional()
  })
  .superRefine((data, ctx) => {
    if (data.splitByVolume && data.splitByChapter) {
      ctx.addIssue({
        code: 'custom',
        message: '按卷拆包与按章拆包不能同时启用。'
      });
    }
    if (data.splitByChapter && data.format !== 'txt') {
      ctx.addIssue({
        code: 'custom',
        message: '按章拆分压缩包仅支持纯文本 TXT 格式。'
      });
    }
    if (data.format === 'bible_md' && (data.splitByVolume || data.splitByChapter)) {
      ctx.addIssue({
        code: 'custom',
        message: '全书设定圣经仅支持导出单个 Markdown 文件。'
      });
    }
  });

export const BookBackupListInputSchema = z.object({
  bookId: z.string().min(1)
});

export const BookCreateBackupInputSchema = z.object({
  bookId: z.string().min(1),
  reason: z.literal('manual').optional()
});

export const BookRestoreBackupInputSchema = z.object({
  bookId: z.string().min(1),
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(
      /^novel-\d{8}-\d{6}-\d{3}-(manual|pre_batch|quit|pre_restore)-[0-9a-f]{6}\.sqlite$/,
      '备份文件名格式非法'
    )
});

export const SearchAcrossChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  query: z.string().min(1).max(200),
  matchCase: z.boolean().optional(),
  includeTitles: z.boolean().optional(),
  includeOutlines: z.boolean().optional()
});

export const ReplaceAcrossChaptersInputSchema = z.object({
  bookId: z.string().min(1),
  query: z.string().min(1).max(200),
  replaceWith: z.string().max(200),
  matchCase: z.boolean().optional(),
  includeTitles: z.boolean().optional(),
  includeOutlines: z.boolean().optional(),
  chapterIds: z.array(z.string().min(1)).min(1).max(500),
  expectedVersionIds: z.record(z.string(), z.string().nullable()).optional()
});

export const SaveEmbeddingBindingInputSchema = z.object({
  binding: ModelBindingSchema.nullable()
});

export const SwitchVersionInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  versionId: z.string().min(1)
});

export const RollbackChapterInputSchema = z.object({
  bookId: z.string().min(1),
  targetChapterIndex: z.number().int().min(1),
  resetChapters: z.boolean().optional(),
  deleteFutureVersions: z.boolean().optional()
});

export const ForceApproveChapterInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  runId: z.string().optional()
});

export const PipelineRuntimeOptionsSchema = z.object({
  passThreshold: z.number().min(0).max(100).optional(),
  maxCriticRetries: z.number().int().min(0).max(5).optional(),
  inputBudgetTokens: z.number().int().min(1000).max(200_000).optional(),
  segmentedThresholdWords: z.number().int().min(1000).max(30_000).optional(),
  wordToleranceRatio: z.number().min(0.05).max(1).optional(),
  autoExpandUnderLength: z.boolean().optional(),
  enforceMinWords: z.boolean().optional(),
  minChapterWords: z.number().int().min(100).max(30_000).optional(),
  interStageDelayMs: z.number().int().min(0).max(60_000).optional()
});

export const RunSingleChapterInputSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  startStage: PipelineStageSchema.optional(),
  humanFeedback: z.string().optional(),
  options: PipelineRuntimeOptionsSchema.optional()
});

export const StartPipelineInputSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().min(1),
  startChapterIndex: z.number().int().min(1),
  endChapterIndex: z.number().int().min(1),
  options: PipelineRuntimeOptionsSchema.optional()
});

export const PausePipelineInputSchema = z.object({
  bookId: z.string().min(1),
  runId: z.string().min(1)
});

export const ResumePipelineActionSchema = z.enum([
  'continue',
  'force_approve',
  'retry_critic',
  'retry_write'
]);

export const ResumePipelineInputSchema = z.object({
  bookId: z.string().min(1),
  runId: z.string().min(1),
  action: ResumePipelineActionSchema.optional(),
  humanFeedback: z.string().optional(),
  newBudgetLimitUsd: z.number().nonnegative().nullable().optional(),
  options: PipelineRuntimeOptionsSchema.optional()
});

export const PipelineRunLookupSchema = z.object({
  bookId: z.string().min(1),
  runId: z.string().min(1)
});

export const PipelineListRunsSchema = z.object({
  bookId: z.string().min(1),
  volumeId: z.string().optional()
});

export const UpsertCharacterInputSchema = z.object({
  bookId: z.string().min(1),
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1),
  aliasesJson: z.string().default('[]'),
  roleTier: RoleTierSchema.default('supporting'),
  coreCardV2Json: z.string().min(2),
  arcPlanJson: z.string().default('{}'),
  isActive: z.boolean().default(true),
  isDraft: z.boolean().optional(),
  sourceChapterIndex: z.number().int().min(0).nullable().optional()
});

export const PromoteCharacterDraftInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1)
});

export const DeleteCharacterDraftInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1)
});

export const CharacterIdInputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1)
});

export const ImportV2JsonInputSchema = z.object({
  bookId: z.string().min(1),
  jsonText: z.string().min(2),
  characterId: z.string().optional(),
  roleTier: RoleTierSchema.optional()
});

export const ImportV2PngInputSchema = z.object({
  bookId: z.string().min(1),
  pngBase64: z.string().min(4),
  characterId: z.string().optional(),
  roleTier: RoleTierSchema.optional()
});

export const ExportV2InputSchema = z.object({
  bookId: z.string().min(1),
  characterId: z.string().min(1),
  asOfChapterIndex: z.number().int().min(1).optional()
});

export const UpsertLoreInputSchema = z.object({
  bookId: z.string().min(1),
  id: z.string().min(1).optional(),
  category: LoreCategorySchema,
  title: z.string().trim().min(1),
  keysJson: z.string().default('[]'),
  secondaryKeysJson: z.string().default('[]'),
  content: z.string().min(1),
  constant: z.boolean().default(false),
  selective: z.boolean().default(true),
  insertionOrder: z.number().int().default(100),
  unlockedChapterIndex: z.number().int().min(0).default(0),
  enabled: z.boolean().default(true),
  ownerCharacterId: z.string().nullable().optional(),
  v2MetaJson: z.string().optional()
});

export const TestLoreMatchInputSchema = z.object({
  bookId: z.string().min(1),
  seedText: z.string(),
  currentChapterIndex: z.number().int().min(1)
});

export const ListLoreCandidatesInputSchema = z.object({
  bookId: z.string().min(1),
  status: LoreCandidateStatusSchema.optional()
});

export const ReviewLoreCandidateInputSchema = z.object({
  bookId: z.string().min(1),
  candidateId: z.string().min(1),
  action: z.enum(['approve', 'reject']),
  mergeIntoLoreId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
  category: LoreCategorySchema.optional(),
  keysJson: z.string().optional(),
  secondaryKeysJson: z.string().optional(),
  appendKeysJson: z.string().optional(),
  content: z.string().trim().min(1).optional(),
  constant: z.boolean().optional(),
  selective: z.boolean().optional(),
  insertionOrder: z.number().int().optional(),
  unlockedChapterIndex: z.number().int().min(0).optional(),
  reviewNote: z.string().max(500).optional()
});

export const CheckLoreCandidateSimilaritiesInputSchema = z.object({
  bookId: z.string().min(1),
  threshold: z.number().min(0.3).max(0.99).optional()
});

export const AuditConsistencyInputSchema = z.object({
  bookId: z.string().min(1),
  overdueChapterThreshold: z.number().int().min(1).max(200).optional()
});

export const ImportSourceModeSchema = z.enum(['auto', 'chapters', 'outline']);

export const ImportTextFileInputSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  content: z.string().max(5_000_000)
});

export const SelectTextFilesInputSchema = z
  .object({
    title: z.string().trim().max(120).optional(),
    defaultPath: z.string().trim().max(1024).optional()
  })
  .optional();

export const MAX_BOOK_IMPORT_TOTAL_BYTES = 5 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

function computeImportPayloadBytes(data: {
  files?: Array<{ content: string }>;
  rawText?: string;
}): number {
  let total = 0;
  if (data.rawText) {
    total += utf8Encoder.encode(data.rawText).byteLength;
  }
  if (data.files) {
    for (const file of data.files) {
      total += utf8Encoder.encode(file.content).byteLength;
    }
  }
  return total;
}

function refineImportTotalSize(
  data: { files?: Array<{ content: string }>; rawText?: string },
  ctx: z.RefinementCtx
): void {
  const totalBytes = computeImportPayloadBytes(data);
  if (totalBytes > MAX_BOOK_IMPORT_TOTAL_BYTES) {
    ctx.addIssue({
      code: 'custom',
      message: `导入文本总大小超过 5 MB 上限（当前 ${(totalBytes / (1024 * 1024)).toFixed(2)} MB），请分批或精简后再导入。`,
      path: ['files']
    });
  }
}

export const PreviewBookImportInputSchema = z
  .object({
    files: z.array(ImportTextFileInputSchema).max(50).optional(),
    rawText: z.string().max(5_000_000).optional(),
    mode: ImportSourceModeSchema.default('auto')
  })
  .superRefine(refineImportTotalSize);

export const ImportBookFromTextInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    parentDir: z.string().trim().min(1).max(1024).optional(),
    genrePreset: GenrePresetIdSchema.default('cn_xuanhuan'),
    povMode: PovModeSchema.default('third_limited'),
    targetTotalWords: z.number().int().min(1000).max(50_000_000).default(500_000),
    targetChapterWords: z.number().int().min(300).max(20_000).default(5500),
    files: z.array(ImportTextFileInputSchema).max(50).optional(),
    rawText: z.string().max(5_000_000).optional(),
    mode: ImportSourceModeSchema.default('auto'),
    upcomingChapterCount: z.number().int().min(0).max(30).default(5)
  })
  .superRefine(refineImportTotalSize);

export type CreateBookInput = z.infer<typeof CreateBookInputSchema>;
export type UpdateBookInput = z.infer<typeof UpdateBookInputSchema>;
export type GenerateBlueprintInput = z.infer<typeof GenerateBlueprintInputSchema>;
export type UpdateMasterOutlineInput = z.infer<typeof UpdateMasterOutlineInputSchema>;
export type GenerateVolumeChaptersInput = z.infer<typeof GenerateVolumeChaptersInputSchema>;
export type UpdateVolumeInput = z.infer<typeof UpdateVolumeInputSchema>;
export type UpdateChapterOutlineInput = z.infer<typeof UpdateChapterOutlineInputSchema>;
export type SaveHumanEditInput = z.infer<typeof SaveHumanEditInputSchema>;
export type RollbackChapterInput = z.infer<typeof RollbackChapterInputSchema>;
export type PipelineRuntimeOptions = z.infer<typeof PipelineRuntimeOptionsSchema>;
export type RunSingleChapterInput = z.infer<typeof RunSingleChapterInputSchema>;
export type StartPipelineInput = z.infer<typeof StartPipelineInputSchema>;
export type ResumePipelineAction = z.infer<typeof ResumePipelineActionSchema>;
export type ResumePipelineInput = z.infer<typeof ResumePipelineInputSchema>;
export type UpsertCharacterInput = z.infer<typeof UpsertCharacterInputSchema>;
export type UpsertLoreInput = z.infer<typeof UpsertLoreInputSchema>;
export type ReviewLoreCandidateInput = z.infer<typeof ReviewLoreCandidateInputSchema>;
export type PreviewBookImportInput = z.infer<typeof PreviewBookImportInputSchema>;
export type ImportBookFromTextInput = z.infer<typeof ImportBookFromTextInputSchema>;
