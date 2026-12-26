import { estimateTokenCount, truncateTextToTokenBudget } from '@main/domain/memory/tokenCounter';
import { DEFAULT_BANNED_AI_PHRASES } from '@shared/presets/genres';
import type { PovMode, StyleSampleRecord, StyleSampleTag } from '@shared/types/domain';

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

const SCENE_TAG_KEYWORDS: ReadonlyArray<{
  tag: Exclude<StyleSampleTag, 'general'>;
  keywords: readonly string[];
}> = [
  {
    tag: 'action',
    keywords: ['打斗', '搏杀', '交手', '追击', '逃亡', '劈砍', '剑光', '拔刀', '伏击', '突围', '爆炸', '厮杀', '格挡', '反杀']
  },
  {
    tag: 'dialogue',
    keywords: ['对话', '质问', '冷笑', '对峙', '交锋', '谈判', '试探', '台词', '盘查', '反问', '争执', '低语', '开口']
  },
  {
    tag: 'psychology',
    keywords: ['心理', '回忆', '犹豫', '挣扎', '权衡', '恐惧', '自责', '念头', '心底', '独白', '顿悟', '执念']
  },
  {
    tag: 'environment',
    keywords: ['雨夜', '雪夜', '浓雾', '光影', '街巷', '矿坑', '渡口', '山门', '荒原', '寒风', '建筑', '景致', '气味', '陈设']
  },
  {
    tag: 'intrigue',
    keywords: ['算计', '布局', '情报', '朝堂', '暗桩', '契约', '账册', '栽赃', '密谋', '交换', '线索', '陷阱', '筹码']
  }
];

export function inferSceneTagsFromText(text: string): StyleSampleTag[] {
  const scored: Array<{ tag: Exclude<StyleSampleTag, 'general'>; score: number }> = [];
  for (const entry of SCENE_TAG_KEYWORDS) {
    let score = 0;
    for (const kw of entry.keywords) {
      if (text.includes(kw)) {
        score += 1;
      }
    }
    if (score > 0) {
      scored.push({ tag: entry.tag, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((item) => item.tag);
}

/**
 * Selects up to `maxCount` enabled non-pinned style samples matching the current
 * chapter/beat scene tags, strictly capped by `maxTokens`.
 * Pinned samples belong in systemPrompt for Prompt Caching stability; these dynamic
 * samples belong in userPrompt so switching scenes never invalidates systemPrompt cache.
 */
export function selectDynamicStyleSamples(params: {
  samples: readonly StyleSampleRecord[];
  seedText: string;
  maxCount?: number;
  maxTokens?: number;
}): {
  selected: StyleSampleRecord[];
  formattedBlock: string;
  tokenCount: number;
  matchedTags: StyleSampleTag[];
} {
  const maxCount = Math.max(0, params.maxCount ?? 2);
  const maxTokens = Math.max(120, params.maxTokens ?? 900);
  const candidates = params.samples.filter((s) => s.enabled && !s.pinned && s.content.trim());
  if (candidates.length === 0 || maxCount === 0) {
    return { selected: [], formattedBlock: '', tokenCount: 0, matchedTags: [] };
  }

  const inferred = inferSceneTagsFromText(params.seedText);
  const tagRank = new Map<StyleSampleTag, number>();
  inferred.forEach((tag, idx) => tagRank.set(tag, inferred.length - idx));

  const ranked = [...candidates]
    .map((sample) => {
      const rank =
        sample.sceneTag === 'general'
          ? 0.5
          : (tagRank.get(sample.sceneTag) ?? 0);
      return { sample, rank };
    })
    .filter((item) => item.rank > 0)
    .sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      if (b.sample.updatedAt !== a.sample.updatedAt) {
        return b.sample.updatedAt - a.sample.updatedAt;
      }
      return a.sample.id.localeCompare(b.sample.id);
    });

  const selected: StyleSampleRecord[] = [];
  const blocks: string[] = [];
  const matchedTags = new Set<StyleSampleTag>();
  let usedTokens = 0;

  for (const { sample } of ranked) {
    if (selected.length >= maxCount) break;
    const header = `【场景样章 · ${sample.title} (${sample.sceneTag})】\n`;
    const body = sample.content.trim();
    const full = `${header}${body}`;
    const fullTokens = estimateTokenCount(full);

    if (usedTokens + fullTokens <= maxTokens) {
      selected.push(sample);
      blocks.push(full);
      matchedTags.add(sample.sceneTag);
      usedTokens += fullTokens;
    } else if (selected.length === 0) {
      const remaining = maxTokens - estimateTokenCount(header);
      if (remaining >= 80) {
        const truncated = truncateTextToTokenBudget(body, remaining);
        if (truncated) {
          selected.push(sample);
          blocks.push(`${header}${truncated}`);
          matchedTags.add(sample.sceneTag);
          usedTokens += estimateTokenCount(`${header}${truncated}`);
        }
      }
      break;
    }
  }

  return {
    selected,
    formattedBlock: blocks.join('\n\n'),
    tokenCount: usedTokens,
    matchedTags: [...matchedTags]
  };
}
