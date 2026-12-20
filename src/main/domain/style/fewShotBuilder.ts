import { estimateTokenCount, truncateTextToTokenBudget } from '@main/domain/memory/tokenCounter';
import { DEFAULT_BANNED_AI_PHRASES } from '@shared/presets/genres';
import type { PovMode } from '@shared/types/domain';

export interface StyleAnchorInput {
  povMode: PovMode;
  toneDescription?: string;
  fewShotSamples?: readonly string[];
  customBannedPhrases?: readonly string[];
  maxSampleTokens?: number;
}

export interface BuiltStyleAnchor {
  povInstruction: string;
  bannedPhrases: string[];
  fewShotBlock: string;
  combinedText: string;
  tokenCount: number;
}

export function getPovHardLockInstruction(povMode: PovMode): string {
  switch (povMode) {
    case 'third_limited':
      return '第三人称限制视角（third_limited）：严格以当前视角人物的感官、认知与所知情报为边界，严禁越界描写其他角色的心理活动或叙事者全知评价，正文叙述中严禁混用第一人称“我”。';
    case 'first_person':
      return '第一人称视角（first_person）：全程以“我”的感官和认知推进，严禁窥探他人未说出口的内心独白。';
    case 'third_omniscient':
      return '第三人称全知视角（third_omniscient）：允许合理切换视角展示多方动向，但须保持冷静节制的叙述腔调，杜绝说教式总结。';
  }
}

export function mergeBannedPhrases(
  customBannedPhrases: readonly string[] = []
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const phrase of [...DEFAULT_BANNED_AI_PHRASES, ...customBannedPhrases]) {
    const clean = phrase.trim();
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    merged.push(clean);
  }

  return merged;
}

export function buildStyleAnchor(input: StyleAnchorInput): BuiltStyleAnchor {
  const povInstruction = getPovHardLockInstruction(input.povMode);
  const bannedPhrases = mergeBannedPhrases(input.customBannedPhrases);
  const maxSampleTokens = Math.max(200, input.maxSampleTokens ?? 1800);

  const rawSamples = (input.fewShotSamples ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);

  const formattedSamples: string[] = [];
  let sampleTokens = 0;

  for (let i = 0; i < rawSamples.length; i += 1) {
    const header = `【文风样章 ${i + 1}】\n`;
    const body = rawSamples[i]!;
    const full = `${header}${body}`;
    const fullTokens = estimateTokenCount(full);

    if (sampleTokens + fullTokens <= maxSampleTokens) {
      formattedSamples.push(full);
      sampleTokens += fullTokens;
    } else {
      const remaining = maxSampleTokens - sampleTokens;
      if (remaining >= 120) {
        const truncated = truncateTextToTokenBudget(body, remaining - estimateTokenCount(header));
        if (truncated) {
          formattedSamples.push(`${header}${truncated}`);
        }
      }
      break;
    }
  }

  const fewShotBlock =
    formattedSamples.length > 0
      ? formattedSamples.join('\n\n')
      : '（暂无自定义文风样章，请以具象动作、微表情与短句潜台词推进场景）';

  const combinedText = [
    `【叙事视角铁律】\n${povInstruction}`,
    input.toneDescription?.trim()
      ? `【目标语调】\n${input.toneDescription.trim()}`
      : null,
    `【高频AI套话禁词黑名单】\n${bannedPhrases.join('、')}`,
    `【文风标杆样章】\n${fewShotBlock}`
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    povInstruction,
    bannedPhrases,
    fewShotBlock,
    combinedText,
    tokenCount: estimateTokenCount(combinedText)
  };
}
