import { z } from 'zod';
import { ContinuitySignalSchema } from './continuity';
import { PromptPresetIdSchema, SavePromptTemplateInputSchema } from './pipelineIpcExtra';

const source = z.union([z.literal('draft'), z.literal('active'), PromptPresetIdSchema]);
const draft = SavePromptTemplateInputSchema.pick({
  presetId: true, systemTemplate: true, userTemplate: true
}).strict();

export const PreparePromptTrialSchema = z.object({
  bookId: z.string().min(1),
  chapterId: z.string().min(1),
  inputBudgetTokens: z.number().int().min(1000).max(200_000),
  a: source,
  b: source,
  draft: draft.optional()
}).strict();

// Neither the model, price nor the chosen template can be replaced at confirmation time.
export const PromptTrialRefSchema = z.object({ bookId: z.string().min(1), trialId: z.string().uuid() }).strict();
export const RunPromptTrialSchema = PromptTrialRefSchema.extend({ confirmed: z.literal(true) });
export const AdoptPromptTrialSchema = PromptTrialRefSchema.extend({ side: z.enum(['a', 'b']) });

const candidate = z.object({ label: z.string(), inputTokens: z.number(), active: z.boolean() });
export const PromptTrialPreviewSchema = PromptTrialRefSchema.extend({
  chapterIndex: z.number(), chapterTitle: z.string(), versionNo: z.number().nullable(),
  targetWords: z.number(), beatCount: z.number(), memoryCount: z.number(),
  provider: z.string(), model: z.string(), temperature: z.number().nullable(),
  thinking: z.string().nullable(),
  maxOutputTokens: z.number(), estimatedUsd: z.number().nullable(),
  a: candidate, b: candidate
});

const outcome = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true), prose: z.string(), model: z.string(), truncated: z.boolean(),
    words: z.number(), avgSentenceLength: z.number(), dialogueRatio: z.number(),
    banned: z.array(z.object({ phrase: z.string(), count: z.number() })),
    continuitySignals: z.array(ContinuitySignalSchema),
    plantEvidence: z.array(z.object({
      title: z.string(), status: z.enum(['manual', 'matched', 'missing']),
      matchedTerms: z.array(z.string()), missingTerms: z.array(z.string())
    })),
    inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number().nullable(), elapsedMs: z.number()
  }),
  z.object({ ok: z.literal(false), error: z.string(), costUsd: z.number().nullable() })
]);
export const PromptTrialResultSchema = z.object({ a: outcome, b: outcome, cancelled: z.boolean() });

export type TrialSource = z.infer<typeof source>;
export type TrialTemplate = z.infer<typeof draft>;
export type PreparePromptTrial = z.infer<typeof PreparePromptTrialSchema>;
export type PromptTrialRef = z.infer<typeof PromptTrialRefSchema>;
export type RunPromptTrial = z.infer<typeof RunPromptTrialSchema>;
export type AdoptPromptTrial = z.infer<typeof AdoptPromptTrialSchema>;
export type PromptTrialPreview = z.infer<typeof PromptTrialPreviewSchema>;
export type TrialOutcome = z.infer<typeof outcome>;
export type PromptTrialResult = z.infer<typeof PromptTrialResultSchema>;
