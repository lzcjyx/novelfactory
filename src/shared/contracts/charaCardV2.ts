import { z } from 'zod';

const NullableStringWithDefault = (fallback = '') =>
  z.preprocess((val) => (val === null || val === undefined ? fallback : val), z.string());

const NullableStringArrayWithDefault = () =>
  z.preprocess(
    (val) => (val === null || val === undefined ? [] : val),
    z.array(z.string())
  );

const NullableRecordWithDefault = () =>
  z.preprocess(
    (val) => (val === null || val === undefined ? {} : val),
    z.record(z.string(), z.unknown())
  );

export const CharacterBookEntryV2Schema = z
  .object({
    keys: z.preprocess(
      (val) => (val === null ? [] : val),
      z.array(z.string())
    ),
    content: NullableStringWithDefault(''),
    extensions: NullableRecordWithDefault().optional().default({}),
    enabled: z.preprocess((val) => (val === undefined || val === null ? true : val), z.boolean()),
    insertion_order: z.preprocess(
      (val) => (val === undefined || val === null ? 100 : val),
      z.number().finite()
    ),
    case_sensitive: z.boolean().nullish().transform((v) => v ?? undefined).optional(),
    name: z.string().nullish().transform((v) => v ?? undefined).optional(),
    priority: z.number().finite().nullish().transform((v) => v ?? undefined).optional(),
    id: z.union([z.number(), z.string()]).nullish().transform((v) => v ?? undefined).optional(),
    comment: z.string().nullish().transform((v) => v ?? undefined).optional(),
    selective: z.boolean().nullish().transform((v) => v ?? undefined).optional(),
    secondary_keys: z.array(z.string()).nullish().transform((v) => v ?? undefined).optional(),
    constant: z.boolean().nullish().transform((v) => v ?? undefined).optional(),
    position: z
      .union([z.string(), z.number().finite()])
      .nullish()
      .transform((v) => v ?? undefined)
      .optional()
  })
  .passthrough();

export const CharacterBookV2Schema = z
  .object({
    name: z.string().nullish().transform((v) => v ?? undefined).optional(),
    description: z.string().nullish().transform((v) => v ?? undefined).optional(),
    scan_depth: z.number().finite().nullish().transform((v) => v ?? undefined).optional(),
    token_budget: z.number().finite().nullish().transform((v) => v ?? undefined).optional(),
    recursive_scanning: z.boolean().nullish().transform((v) => v ?? undefined).optional(),
    extensions: NullableRecordWithDefault().optional().default({}),
    entries: z.preprocess(
      (val) => (val === null || val === undefined ? [] : val),
      z.array(CharacterBookEntryV2Schema)
    )
  })
  .passthrough();

export const NovelFactorySnapshotExportSchema = z.object({
  effectiveChapterIndex: z.number().int().min(0),
  location: z.string(),
  powerRealm: z.string(),
  physicalMentalStatus: z.string(),
  inventory: z.array(z.string()),
  relationships: z.array(
    z.object({
      targetId: z.string(),
      attitudeScore: z.number(),
      label: z.string(),
      note: z.string()
    })
  ),
  knownSecrets: z.array(z.string()),
  isAlive: z.boolean()
});

export const NovelFactoryCardExtensionSchema = z
  .object({
    aliases: z.array(z.string()).optional(),
    roleTier: z.enum(['protagonist', 'major', 'supporting', 'antagonist']).optional(),
    arcPlan: z.record(z.string(), z.unknown()).optional(),
    snapshot: NovelFactorySnapshotExportSchema.optional()
  })
  .passthrough();

export const CharaCardV2DataSchema = z
  .object({
    name: z.string().trim().min(1, 'Character card data.name must be non-empty'),
    description: NullableStringWithDefault(''),
    personality: NullableStringWithDefault(''),
    scenario: NullableStringWithDefault(''),
    first_mes: NullableStringWithDefault(''),
    mes_example: NullableStringWithDefault(''),
    creator_notes: NullableStringWithDefault('').optional().default(''),
    system_prompt: NullableStringWithDefault('').optional().default(''),
    post_history_instructions: NullableStringWithDefault('').optional().default(''),
    alternate_greetings: NullableStringArrayWithDefault().optional().default([]),
    character_book: z
      .preprocess(
        (val) => (val === null ? undefined : val),
        CharacterBookV2Schema.optional()
      ),
    tags: NullableStringArrayWithDefault().optional().default([]),
    creator: NullableStringWithDefault('').optional().default(''),
    character_version: NullableStringWithDefault('').optional().default(''),
    extensions: NullableRecordWithDefault().optional().default({})
  })
  .passthrough();

export const CharaCardV2Schema = z
  .object({
    spec: z.literal('chara_card_v2'),
    spec_version: z.literal('2.0'),
    data: CharaCardV2DataSchema
  })
  .passthrough();

export type CharacterBookEntryV2 = z.infer<typeof CharacterBookEntryV2Schema>;
export type CharacterBookV2 = z.infer<typeof CharacterBookV2Schema>;
export type CharaCardV2Data = z.infer<typeof CharaCardV2DataSchema>;
export type CharaCardV2 = z.infer<typeof CharaCardV2Schema>;
export type CharaCardV2Input = z.input<typeof CharaCardV2Schema>;
export type NovelFactoryCardExtension = z.infer<typeof NovelFactoryCardExtensionSchema>;
