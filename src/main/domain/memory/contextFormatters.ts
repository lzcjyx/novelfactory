import type {
  CharacterDynamicState,
  CharacterRecord,
  ContextManifest,
  ForeshadowingRecord,
  NarrativeDnaFingerprint,
  PovMode
} from '@shared/types/domain';

export interface ContextAssemblyInput {
  bookId: string;
  chapterIndex: number;
  chapterTitle?: string;
  chapterOutlineBrief?: string;
  beats?: unknown[] | string;
  featuredCharacterIds?: string[];
  prevChapterTailProse?: string;
  totalInputBudgetTokens?: number;
  recentChapterWindowSize?: number;
  recentArcChunkCount?: number;
  maxRagHits?: number;
  persistLoreActivationState?: boolean;
  tokenModelId?: string | null;
  abortSignal?: AbortSignal;
}

export interface AssembledPromptVariables {
  pov_mode: PovMode;
  banned_phrases_list: string;
  style_few_shot_samples: string;
  dynamic_style_samples?: string;
  dna_hook_protection_directive?: string;
  p0_world_rules: string;
  p1_character_cards_and_snapshots: string;
  p1_open_foreshadowing: string;
  p2_triggered_lore: string;
  p2_rolling_summaries: string;
  p3_rag_memories: string;
  prev_chapter_tail_prose: string;
  chapter_mission: string;
}

export interface ContextAssemblyResult {
  manifest: ContextManifest;
  promptVariables: AssembledPromptVariables;
}

export interface ParsedStyleProfile {
  toneDescription?: string;
  fewShotSamples?: string[];
  bannedPhrases?: string[];
  narrativeDnaFingerprint?: NarrativeDnaFingerprint;
}

interface ParsedCoreCard {
  data?: {
    description?: string;
    personality?: string;
    mes_example?: string;
  };
}

export function parseJsonSafe<T>(raw: string | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseStringArraySafe(raw: string): string[] {
  const parsed = parseJsonSafe<unknown>(raw, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === 'string');
}

export function formatCharacterBlock(
  character: CharacterRecord,
  snapshot: CharacterDynamicState | null,
  nameById: Map<string, string>
): string {
  const core = parseJsonSafe<ParsedCoreCard>(character.coreCardV2Json, {});
  const aliases = parseStringArraySafe(character.aliasesJson);
  const lines: string[] = [
    `### 角色：${character.name}${aliases.length > 0 ? `（别名：${aliases.join(' / ')}）` : ''} [${character.roleTier}]`
  ];

  const desc = core.data?.description?.trim();
  const personality = core.data?.personality?.trim();
  const mesExample = core.data?.mes_example?.trim();

  if (desc) {
    lines.push(`- 核心设定：${desc}`);
  }
  if (personality) {
    lines.push(`- 性格底线：${personality}`);
  }
  if (mesExample) {
    lines.push(`- 对白声线样本：${mesExample}`);
  }

  if (snapshot) {
    lines.push(
      `- 当前动态快照（截至第${snapshot.effectiveChapterIndex}章）：地点=${snapshot.location || '未知'}；境界/阶层=${snapshot.powerRealm || '未知'}；身心状态=${snapshot.physicalMentalStatus || '正常'}；存活=${snapshot.isAlive ? '是' : '已死亡'}`
    );
    if (snapshot.inventory.length > 0) {
      lines.push(`- 持有物品：${snapshot.inventory.join('、')}`);
    }
    if (snapshot.knownSecrets.length > 0) {
      lines.push(`- 已知情报边界：${snapshot.knownSecrets.join('；')}`);
    }
    if (snapshot.relationships.length > 0) {
      const relSummary = snapshot.relationships
        .map((rel) => {
          const targetName = nameById.get(rel.targetId) ?? rel.targetId;
          return `${targetName}(${rel.label || '关系'}:${rel.attitudeScore}${rel.note ? `,${rel.note}` : ''})`;
        })
        .join('；');
      lines.push(`- 人物关系：${relSummary}`);
    }
  } else {
    lines.push('- 当前动态快照：暂无前期快照（首次登场或初始状态）');
  }

  return lines.join('\n');
}

export function formatWorldRulesCompact(worldRulesJson: string): string {
  const parsed = parseJsonSafe<Record<string, unknown>>(worldRulesJson, {});
  if (Object.keys(parsed).length === 0) {
    return '';
  }

  const parts: string[] = [];
  if (typeof parsed.era_and_geography === 'string' && parsed.era_and_geography.trim()) {
    parts.push(`时代与版图：${parsed.era_and_geography.trim()}`);
  }
  if (Array.isArray(parsed.hard_taboos) && parsed.hard_taboos.length > 0) {
    const taboos = parsed.hard_taboos
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .map((t) => `- ${t.trim()}`);
    if (taboos.length > 0) {
      parts.push(`世界铁律：\n${taboos.join('\n')}`);
    }
  }
  if (Array.isArray(parsed.power_or_tech_system) && parsed.power_or_tech_system.length > 0) {
    const tiers = parsed.power_or_tech_system
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
      .map(
        (t) =>
          `${String(t.tier_order ?? '')}.${String(t.name ?? '')}（上限：${String(t.capability_boundary ?? '')}）`
      );
    if (tiers.length > 0) {
      parts.push(`力量/科技阶梯：${tiers.join(' -> ')}`);
    }
  }

  return parts.length > 0 ? parts.join('\n') : JSON.stringify(parsed);
}

export function importanceWeight(importance: ForeshadowingRecord['importance']): number {
  switch (importance) {
    case 'main_arc':
      return 3;
    case 'sub_plot':
      return 2;
    case 'flavor':
      return 1;
  }
}
