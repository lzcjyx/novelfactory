import type { RoleTier } from '@shared/types/domain';

export interface DraftCharaCardInput {
  name: string;
  aliases?: string[];
  roleTier: RoleTier;
  description?: string;
  personality?: string;
  speechStyle?: string;
  coreMotivation?: string;
  secret?: string;
  arcGoal?: string;
  sourceChapterIndex?: number | null;
  autoExtracted?: boolean;
}

/**
 * Pure builder producing a SillyTavern CharaCard V2 compatible JSON payload
 * for architect-seeded or post-chapter auto-extracted draft characters.
 */
export function buildDraftCharaCardV2Object(input: DraftCharaCardInput): {
  spec: 'chara_card_v2';
  spec_version: '2.0';
  data: Record<string, unknown>;
} {
  const description =
    input.description?.trim() ||
    (input.coreMotivation?.trim() ? `核心动机：${input.coreMotivation.trim()}` : '');
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: input.name.trim(),
      description,
      personality: input.personality?.trim() ?? '',
      scenario: '',
      first_mes: '',
      mes_example: input.speechStyle?.trim() ?? '',
      creator_notes:
        input.arcGoal?.trim() ||
        (input.autoExtracted && input.sourceChapterIndex !== undefined && input.sourceChapterIndex !== null
          ? `由第 ${input.sourceChapterIndex} 章自动提取生成的草稿角色卡，待作者审核补充。`
          : ''),
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: [
        input.roleTier,
        ...(input.autoExtracted ? ['auto_draft'] : [])
      ],
      creator: 'AI Novel Factory',
      character_version: '1.0',
      extensions: {
        novelFactory: {
          aliases: input.aliases ?? [],
          roleTier: input.roleTier,
          ...(input.secret !== undefined ? { secret: input.secret } : {}),
          ...(input.arcGoal !== undefined ? { arcGoal: input.arcGoal } : {}),
          ...(input.autoExtracted
            ? {
                isDraft: true,
                sourceChapterIndex: input.sourceChapterIndex ?? null
              }
            : {})
        }
      }
    }
  };
}
