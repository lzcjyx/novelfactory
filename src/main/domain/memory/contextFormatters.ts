import type {
  CharacterDynamicState,
  CharacterRecord,
  ContextManifest,
  ForeshadowingRecord,
  LoreEntryRecord,
  NarrativeDnaFingerprint,
  PovMode,
  UniqueItemRecord
} from '@shared/types/domain';
import { scanCrossChapterMotifs } from '@main/domain/style/styleGuardV2';
import type { PlantTask } from '@shared/utils/plantEvidence';
import type { ContinuityFrame } from './continuity';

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
  anti_motif_directive?: string;
  anti_info_leak_directive?: string;
  plant_tasks?: PlantTask[];
  continuity_frame?: ContinuityFrame;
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

/** A rolling summary can omit the exact handoff or observation the critic needs. */
export function criticPreviousContext(assembled: ContextAssemblyResult, summary: string): string {
  const tail = assembled.promptVariables.prev_chapter_tail_prose;
  if (!summary.trim()) return tail;
  // A planned hook may stand in for an unwritten chapter; never label it as prose.
  if (!assembled.manifest.items.some((item) => item.sourceType === 'prev_chapter_tail')) return summary;
  const excerpt = Array.from(tail).slice(-500).join('').trim();
  if (!excerpt || summary.includes(excerpt)) return summary;
  return `${summary}\n【上一章末尾原文节选（以原文为准，节选未提及不等于从未发生）】\n${excerpt}`;
}

/** Keep per-chapter constraints in the user message, outside the cached writer prefix. */
export function buildReviewFacts(vars: AssembledPromptVariables, includeWorldRules = true) {
  return {
    plantTasks: vars.plant_tasks,
    worldRulesAndLore: [
      includeWorldRules && vars.p0_world_rules,
      vars.p2_triggered_lore,
      vars.anti_motif_directive
    ].filter(Boolean).join('\n\n'),
    characterSnapshots: [
      vars.p1_character_cards_and_snapshots,
      vars.anti_info_leak_directive
    ].filter(Boolean).join('\n\n')
  };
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
    if (snapshot.permanentTraits && snapshot.permanentTraits.length > 0) {
      lines.push(`- 持久体貌/不可逆特征（严禁写反或无故消失）：${snapshot.permanentTraits.join('；')}`);
    }
    if (snapshot.asymmetricBeliefs && snapshot.asymmetricBeliefs.length > 0) {
      const beliefParts = snapshot.asymmetricBeliefs.map((b) => {
        const tag =
          b.beliefState === 'unaware'
            ? '不知情'
            : b.beliefState === 'false_belief'
              ? '误信'
              : '已知';
        return `${tag}「${b.topic}」${b.note ? `(${b.note})` : ''}`;
      });
      lines.push(`- 认知/信息差状态：${beliefParts.join('；')}`);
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

const FORESHADOW_STOP_WORDS = new Set([
  '的', '了', '与', '和', '或', '之', '中', '下', '上', '里', '后', '前', '是', '在',
  '被', '把', '有', '无', '不', '这', '那', '一个', '一些', '秘密', '真相', '伏笔',
  '线索', '暗藏', '发现', '似乎', '可能', '尚未', '已经', '关于', '以及'
]);

export function extractForeshadowingKeywords(title: string, description: string): string[] {
  const tokens = new Set<string>();
  const isCleanTerm = (term: string): boolean =>
    term.length >= 2 &&
    !FORESHADOW_STOP_WORDS.has(term) &&
    !/^[的了与和之在是有不]/.test(term) &&
    !/[的了与和之在是有不]$/.test(term);

  const addSegmented = (raw: string, isTitle: boolean) => {
    const pieces = raw
      .split(/[的了与和或之上下里后前是在被把有无不这那中，。、；：！？（）()「」『』\s/]+/)
      .map((s) => s.trim())
      .filter((s) => /^[\u4e00-\u9fff]{2,}$/.test(s));

    for (const piece of pieces) {
      if (piece.length <= 6 && isCleanTerm(piece)) {
        tokens.add(piece);
      }
      if (isTitle && piece.length === 4) {
        const left = piece.slice(0, 2);
        const right = piece.slice(2, 4);
        if (isCleanTerm(left)) tokens.add(left);
        if (isCleanTerm(right)) tokens.add(right);
      } else if (isTitle && piece.length > 2) {
        for (let i = 0; i <= piece.length - 2; i += 1) {
          const sub = piece.slice(i, i + 2);
          if (isCleanTerm(sub)) tokens.add(sub);
        }
      } else if (!isTitle && piece.length >= 4) {
        for (let i = 0; i + 2 <= piece.length; i += 2) {
          const pair = piece.slice(i, i + 2);
          if (isCleanTerm(pair)) tokens.add(pair);
        }
        if (piece.length % 2 === 1) {
          const tail = piece.slice(-2);
          if (isCleanTerm(tail)) tokens.add(tail);
        }
      }
    }
  };
  addSegmented(title, true);
  addSegmented(description, false);
  return [...tokens].slice(0, 14);
}

export function buildAntiInfoLeakDirective(params: {
  continuity?: ContinuityFrame;
  featuredCharacters: readonly CharacterRecord[];
  snapshotsByCharId: ReadonlyMap<string, CharacterDynamicState | null>;
  uniqueItems: readonly UniqueItemRecord[];
  nameById: ReadonlyMap<string, string>;
}): string {
  const lines: string[] = [];

  for (const char of params.featuredCharacters) {
    const snap = params.snapshotsByCharId.get(char.id);
    if (!snap) continue;
    for (const belief of snap.asymmetricBeliefs ?? []) {
      if (belief.beliefState === 'unaware') {
        lines.push(
          `- 信息差禁令：【${char.name}】当前尚不知晓「${belief.topic}」${belief.note ? `（${belief.note}）` : ''}，严禁在台词、判断或行动中提前点破。`
        );
      } else if (belief.beliefState === 'false_belief') {
        lines.push(
          `- 误信约束：【${char.name}】当前误信「${belief.topic}」${belief.note ? `（${belief.note}）` : ''}，须按其错误认知反应；若本章纠正，先写明其获得的反证。`
        );
      }
    }
    if (!snap.isAlive) {
      lines.push(`- 存活禁令：【${char.name}】已死亡，仅可出现在回忆或他人提及中，严禁直接登场互动。`);
    }
    for (const trait of snap.permanentTraits ?? []) {
      if (trait.trim()) {
        lines.push(`- 体貌硬约束：【${char.name}】保留不可逆特征「${trait.trim()}」，不得写反或凭空痊愈。`);
      }
    }
  }

  const leads = params.continuity?.custody.filter((c) => c.source === 'previous_tail') ?? [];
  for (const lead of leads) {
    lines.push(`- 上章动作线索（非账本，先核对原文）：${lead.holder}曾接触「${lead.item}」。若易主，先写清交接。`);
  }
  for (const item of params.uniqueItems) {
    if (!item.isUnique) continue;
    if (item.currentHolderId) {
      const holderName = params.nameById.get(item.currentHolderId) ?? item.currentHolderId;
      lines.push(
        `- 唯一道具归属：「${item.name}」当前仅由【${holderName}】持有${item.location ? `（位置：${item.location}）` : ''}；未发生明确拆封/交接描写前，他人不得凭空持有、查验或洞悉其内部隐藏细节。`
      );
    } else if (item.location) {
      lines.push(
        `- 唯一道具位置：「${item.name}」当前位于「${item.location}」（无持有人），须先抵达并取得后方可使用。`
      );
    }
  }

  if (lines.length === 0) {
    return '';
  }
  return [
    '【章前认知与物品状态（按事件先后核对）】',
    '读者知道不等于角色知道，误信不等于事实。可依线索试探，确认须先有可见或可听的依据；接触物品不等于看过内情。',
    ...lines.slice(0, 16)
  ].join('\n');
}

export function buildAntiMotifDirective(params: {
  recentChapters: ReadonlyArray<{ chapterIndex: number; contentMd: string }>;
  requiredPlantTerms?: readonly string[];
  characters: readonly CharacterRecord[];
  loreEntries: readonly LoreEntryRecord[];
  bannedPhrases: readonly string[];
}): string {
  const valid = params.recentChapters.filter((c) => c.contentMd.trim().length > 0);
  // Do not turn a recurring plot prop into a writing constraint after only two chapters.
  if (valid.length < 3) {
    return '';
  }
  const hits = scanCrossChapterMotifs(valid, {
    characters: params.characters,
    loreEntries: params.loreEntries,
    bannedPhrases: params.bannedPhrases,
    minChapterCount: 3,
    maxResults: 8
  }).filter((h) => !h.alreadyBanned && !params.requiredPlantTerms?.some((term) => term.includes(h.phrase)));

  if (hits.length === 0) {
    return '';
  }
  const lines = hits.map(
    (h) => `- 「${h.phrase}」（近 ${valid.length} 章中已在 ${h.chapterCount} 章出现共 ${h.totalCount} 次）`
  );
  return [
    `【跨章高频母题临时避让（近 ${valid.length} 章重复出现，本章请换用新鲜细节与动词表达，避免机械复读）】`,
    ...lines
  ].join('\n');
}
