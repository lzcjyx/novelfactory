import type {
  BookRepositoryPort,
  MemoryRetrievalHit,
  MemoryRetrieverPort
} from '@main/domain/ports';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import {
  buildStyleAnchor,
  selectDynamicStyleSamples
} from '@main/domain/style/fewShotBuilder';
import {
  findMatchingForeshadowingAction,
  resolveChapterArcMeta
} from '@shared/utils/chapterArcMeta';
import type {
  CharacterDynamicState,
  CharacterRecord,
  ContextManifest,
  ContextManifestDroppedItem,
  ContextManifestItem,
  ForeshadowingRecord,
  PovMode,
  RetrievalMode
} from '@shared/types/domain';
import { LoreMatcher, type TriggeredLoreItem } from './loreMatcher';
import { estimateTokenCount, truncateTextToTokenBudget } from './tokenCounter';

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
  abortSignal?: AbortSignal;
}

export interface AssembledPromptVariables {
  pov_mode: PovMode;
  banned_phrases_list: string;
  style_few_shot_samples: string;
  dynamic_style_samples?: string;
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

interface ParsedStyleProfile {
  toneDescription?: string;
  fewShotSamples?: string[];
  bannedPhrases?: string[];
}

interface ParsedCoreCard {
  data?: {
    description?: string;
    personality?: string;
    mes_example?: string;
  };
}

function parseJsonSafe<T>(raw: string | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseStringArraySafe(raw: string): string[] {
  const parsed = parseJsonSafe<unknown>(raw, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === 'string');
}

function formatCharacterBlock(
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

function formatWorldRulesCompact(worldRulesJson: string): string {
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

function importanceWeight(importance: ForeshadowingRecord['importance']): number {
  switch (importance) {
    case 'main_arc':
      return 3;
    case 'sub_plot':
      return 2;
    case 'flavor':
      return 1;
  }
}

export class ContextAssembler {
  constructor(
    private readonly repo: BookRepositoryPort,
    private readonly options: {
      retriever?: MemoryRetrieverPort | null;
      loreMatcher?: LoreMatcher;
      characterStateService?: CharacterStateService;
    } = {}
  ) {}

  async assemble(input: ContextAssemblyInput): Promise<ContextAssemblyResult> {
    if (!Number.isInteger(input.chapterIndex) || input.chapterIndex < 1) {
      throw new Error(
        `Invalid chapterIndex "${input.chapterIndex}" for ContextAssembler.`
      );
    }

    const totalBudget = Math.max(500, input.totalInputBudgetTokens ?? 16_000);
    const recentChapterWindowSize = Math.max(1, input.recentChapterWindowSize ?? 4);
    const recentArcChunkCount = Math.max(0, input.recentArcChunkCount ?? 2);
    const maxRagHits = Math.max(0, input.maxRagHits ?? 6);

    const loreMatcher = this.options.loreMatcher ?? new LoreMatcher();
    const stateService =
      this.options.characterStateService ?? new CharacterStateService();

    const book = this.repo.getBook(input.bookId);
    if (!book) {
      throw new Error(`Book "${input.bookId}" not found.`);
    }

    const chapterRecord = this.repo.getChapterByIndex(input.chapterIndex);
    const chapterTitle = input.chapterTitle ?? chapterRecord?.title ?? `第${input.chapterIndex}章`;
    const chapterOutlineBrief =
      input.chapterOutlineBrief ?? chapterRecord?.outlineBrief ?? '';
    const beatsText =
      typeof input.beats === 'string'
        ? input.beats
        : input.beats !== undefined
          ? JSON.stringify(input.beats, null, 2)
          : chapterRecord?.beatsJson && chapterRecord.beatsJson !== '[]'
            ? chapterRecord.beatsJson
            : '';

    let prevChapterTailProse = input.prevChapterTailProse ?? '';
    if (!prevChapterTailProse && input.chapterIndex > 1) {
      const prevChapter = this.repo.getChapterByIndex(input.chapterIndex - 1);
      if (prevChapter?.activeVersionId) {
        const prevVersion = this.repo.getChapterVersion(prevChapter.activeVersionId);
        if (prevVersion?.contentMd) {
          prevChapterTailProse = Array.from(prevVersion.contentMd).slice(-1500).join('');
        }
      }
    } else if (prevChapterTailProse) {
      const codepoints = Array.from(prevChapterTailProse);
      if (codepoints.length > 1500) {
        prevChapterTailProse = codepoints.slice(-1500).join('');
      }
    }
    const maxTailTokens = Math.min(2000, Math.max(300, Math.floor(totalBudget * 0.25)));
    prevChapterTailProse = truncateTextToTokenBudget(prevChapterTailProse, maxTailTokens, {
      fromTail: true
    });

    const allCharacters = this.repo.listCharacters();
    const charById = new Map(allCharacters.map((c) => [c.id, c]));
    const nameById = new Map(allCharacters.map((c) => [c.id, c.name]));
    const allLore = this.repo.listLoreEntries();

    const seedText = [
      chapterTitle,
      chapterOutlineBrief,
      beatsText,
      prevChapterTailProse
    ]
      .filter(Boolean)
      .join('\n\n');

    const activationHistory = this.repo.getLoreActivationStateMap?.() ?? undefined;
    const loreMatch = loreMatcher.scan({
      entries: allLore,
      seedText,
      currentChapterIndex: input.chapterIndex,
      characters: allCharacters,
      maxRecursionDepth: 2,
      ...(activationHistory ? { activationHistory } : {})
    });
    if (input.persistLoreActivationState && loreMatch.nextActivationState) {
      this.repo.saveLoreActivationStateMap?.(loreMatch.nextActivationState);
    }

    const items: ContextManifestItem[] = [];
    const droppedItems: ContextManifestDroppedItem[] = [];
    const loreById = new Map(allLore.map((l) => [l.id, l]));

    for (const lockedId of loreMatch.spoilerLockedIds) {
      const locked = loreById.get(lockedId);
      if (locked) {
        droppedItems.push({
          id: `lore:${locked.id}`,
          tier: locked.constant ? 'P0' : 'P2',
          sourceType: locked.constant ? 'lore_constant' : 'lore_triggered',
          label: locked.title,
          tokenCount:
            locked.tokenEstimate > 0
              ? locked.tokenEstimate
              : estimateTokenCount(locked.content),
          dropReason: 'spoiler_locked'
        });
      }
    }

    let p0Tokens = 0;
    let p1Tokens = 0;
    let p2Tokens = 0;
    let p3Tokens = 0;

    // -------------------------------------------------------------------------
    // P0: System Rules, Style Anchor, Constant World Rules, Chapter Mission & Tail
    // -------------------------------------------------------------------------
    const styleProfile = parseJsonSafe<ParsedStyleProfile>(book.styleProfileJson, {});
    const allStyleSamples = this.repo.listStyleSamples?.() ?? [];
    const pinnedSampleTexts = allStyleSamples
      .filter((s) => s.enabled && s.pinned && s.content.trim())
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => s.content.trim());
    const combinedPinnedFewShots = [
      ...(styleProfile.fewShotSamples ?? []),
      ...pinnedSampleTexts
    ];
    const styleAnchor = buildStyleAnchor({
      povMode: book.povMode,
      toneDescription: styleProfile.toneDescription,
      fewShotSamples: combinedPinnedFewShots,
      customBannedPhrases: styleProfile.bannedPhrases,
      maxSampleTokens: Math.max(250, Math.floor(totalBudget * 0.12))
    });
    const bannedPhrases = styleAnchor.bannedPhrases;
    const styleFewShotText = styleAnchor.fewShotBlock;
    const styleHeaderTokens = styleAnchor.tokenCount;

    p0Tokens += styleHeaderTokens;
    items.push({
      id: 'p0:style_anchor',
      tier: 'P0',
      sourceType: 'style_and_rules',
      label: '叙事视角/禁词表/文风样章',
      tokenCount: styleHeaderTokens,
      reason: 'P0必保：防止人称飘移与AI套话'
    });

    const compactWorldRules = formatWorldRulesCompact(book.worldRulesJson);
    if (compactWorldRules) {
      const worldRuleTokens = estimateTokenCount(compactWorldRules);
      p0Tokens += worldRuleTokens;
      items.push({
        id: 'p0:world_rules',
        tier: 'P0',
        sourceType: 'style_and_rules',
        label: '世界底层硬规则与铁律',
        tokenCount: worldRuleTokens,
        reason: 'P0必保：世界规则基座'
      });
    }

    const includedLoreConstant: Array<{ item: TriggeredLoreItem; tokens: number; text: string }> = [];
    for (const item of loreMatch.constantEntries) {
      const rendered = `【常驻规则：${item.entry.title}】\n${item.entry.content}`;
      const actualTokens = estimateTokenCount(rendered);
      p0Tokens += actualTokens;
      includedLoreConstant.push({ item, tokens: actualTokens, text: rendered });
      items.push({
        id: `lore:${item.entry.id}`,
        tier: 'P0',
        sourceType: 'lore_constant',
        label: item.entry.title,
        tokenCount: actualTokens,
        reason: 'P0常驻设定（constant=1）'
      });
    }

    const chapterMissionText = [
      `第 ${input.chapterIndex} 章：《${chapterTitle}》`,
      chapterOutlineBrief ? `本章细纲：${chapterOutlineBrief}` : null,
      beatsText ? `场景节拍：\n${beatsText}` : null
    ]
      .filter(Boolean)
      .join('\n\n');
    const chapterMissionTokens = estimateTokenCount(chapterMissionText);
    p0Tokens += chapterMissionTokens;
    items.push({
      id: `p0:chapter_mission:${input.chapterIndex}`,
      tier: 'P0',
      sourceType: 'chapter_mission',
      label: `第${input.chapterIndex}章细纲与节拍`,
      tokenCount: chapterMissionTokens,
      reason: 'P0必保：本章创作目标'
    });

    const tailTokens = estimateTokenCount(prevChapterTailProse);
    if (tailTokens > 0) {
      p0Tokens += tailTokens;
      items.push({
        id: `p0:prev_tail:${input.chapterIndex - 1}`,
        tier: 'P0',
        sourceType: 'prev_chapter_tail',
        label: `第${input.chapterIndex - 1}章末尾衔接原文`,
        tokenCount: tailTokens,
        reason: 'P0必保：保证动作与情绪无缝衔接'
      });
    }

    let usedTotal = p0Tokens;

    // -------------------------------------------------------------------------
    // P1: Featured Characters (Core + Snapshot < K) & Volume Goal + Foreshadowing
    // -------------------------------------------------------------------------
    const featuredIdsSet = new Set<string>(input.featuredCharacterIds ?? []);
    for (const matched of loreMatch.matchedCharacters) {
      featuredIdsSet.add(matched.character.id);
    }
    if (featuredIdsSet.size === 0) {
      const protagonist = allCharacters.find(
        (c) => c.isActive && c.roleTier === 'protagonist'
      );
      if (protagonist) {
        featuredIdsSet.add(protagonist.id);
      }
    }

    const tierPriorityRank: Record<CharacterRecord['roleTier'], number> = {
      protagonist: 0,
      major: 1,
      supporting: 2,
      antagonist: 3
    };

    const featuredCharacters = Array.from(featuredIdsSet)
      .map((id) => charById.get(id))
      .filter((c): c is CharacterRecord => Boolean(c && c.isActive))
      .sort((a, b) => {
        const aExplicit = input.featuredCharacterIds?.includes(a.id) ? 0 : 1;
        const bExplicit = input.featuredCharacterIds?.includes(b.id) ? 0 : 1;
        if (aExplicit !== bExplicit) {
          return aExplicit - bExplicit;
        }
        const rankDiff = tierPriorityRank[a.roleTier] - tierPriorityRank[b.roleTier];
        if (rankDiff !== 0) {
          return rankDiff;
        }
        return a.name.localeCompare(b.name);
      });

    const includedCharacterSnapshots: ContextManifest['includedCharacterSnapshots'] = [];
    const characterBlocks: string[] = [];

    for (const char of featuredCharacters) {
      const snap = stateService.getCharacterStateBeforeChapter(
        this.repo,
        char.id,
        input.chapterIndex
      );
      const block = formatCharacterBlock(char, snap, nameById);
      const blockTokens = estimateTokenCount(block);

      if (usedTotal + blockTokens <= totalBudget) {
        usedTotal += blockTokens;
        p1Tokens += blockTokens;
        characterBlocks.push(block);
        includedCharacterSnapshots.push({
          characterId: char.id,
          name: char.name,
          effectiveChapterIndex: snap?.effectiveChapterIndex ?? 0,
          tokenCount: blockTokens
        });
        items.push({
          id: `char:${char.id}`,
          tier: 'P1',
          sourceType: 'character_snapshot',
          label: `${char.name}（快照@第${snap?.effectiveChapterIndex ?? 0}章）`,
          tokenCount: blockTokens,
          reason: input.featuredCharacterIds?.includes(char.id)
            ? 'P1出场角色'
            : 'P1别名/关键词命中出场角色'
        });
      } else {
        droppedItems.push({
          id: `char:${char.id}`,
          tier: 'P1',
          sourceType: 'character_snapshot',
          label: char.name,
          tokenCount: blockTokens,
          dropReason: 'budget_exceeded'
        });
      }
    }

    const volumes = this.repo.listVolumes(input.bookId);
    const currentVolume = chapterRecord
      ? volumes.find((v) => v.id === chapterRecord.volumeId)
      : volumes[volumes.length - 1];
    const chapterArcMeta = chapterRecord
      ? resolveChapterArcMeta(chapterRecord, currentVolume)
      : null;

    if (!prevChapterTailProse && input.chapterIndex > 1) {
      const prevChapter = this.repo.getChapterByIndex(input.chapterIndex - 1);
      if (prevChapter) {
        const prevVol = volumes.find((v) => v.id === prevChapter.volumeId);
        const prevHook = resolveChapterArcMeta(prevChapter, prevVol).chapterHook;
        if (prevHook) {
          prevChapterTailProse = `（上一章暂无正文，参考预设章末钩子：${prevHook}）`;
        }
      }
    }

    const p1ForeshadowLines: string[] = [];
    if (currentVolume?.arcGoal.trim()) {
      const volText = `【当前卷核心目标】第${currentVolume.volumeIndex}卷《${currentVolume.title}》：${currentVolume.arcGoal.trim()}`;
      const volTokens = estimateTokenCount(volText);
      if (usedTotal + volTokens <= totalBudget) {
        usedTotal += volTokens;
        p1Tokens += volTokens;
        p1ForeshadowLines.push(volText);
        items.push({
          id: `vol:${currentVolume.id}`,
          tier: 'P1',
          sourceType: 'volume_goal',
          label: `第${currentVolume.volumeIndex}卷核心目标`,
          tokenCount: volTokens,
          reason: 'P1当前卷主线约束'
        });
      } else {
        droppedItems.push({
          id: `vol:${currentVolume.id}`,
          tier: 'P1',
          sourceType: 'volume_goal',
          label: `第${currentVolume.volumeIndex}卷核心目标`,
          tokenCount: volTokens,
          dropReason: 'budget_exceeded'
        });
      }
    }

    const plannedActions = chapterArcMeta?.foreshadowingActions ?? [];
    const activeForeshadowing = this.repo
      .listForeshadowing()
      .filter(
        (f) =>
          f.plantedChapterIndex < input.chapterIndex &&
          (f.status === 'open' || f.status === 'hinted')
      )
      .sort((a, b) => {
        const aPlanned = findMatchingForeshadowingAction(a.title, plannedActions) ? 10 : 0;
        const bPlanned = findMatchingForeshadowingAction(b.title, plannedActions) ? 10 : 0;
        const aLinked = parseStringArraySafe(a.relatedCharacterIdsJson).some((id) =>
          featuredIdsSet.has(id)
        )
          ? 2
          : 0;
        const bLinked = parseStringArraySafe(b.relatedCharacterIdsJson).some((id) =>
          featuredIdsSet.has(id)
        )
          ? 2
          : 0;
        const aPriority = importanceWeight(a.importance) + aLinked + aPlanned;
        const bPriority = importanceWeight(b.importance) + bLinked + bPlanned;
        if (bPriority !== aPriority) {
          return bPriority - aPriority;
        }
        const aStaleness = input.chapterIndex - a.lastReferencedChapter;
        const bStaleness = input.chapterIndex - b.lastReferencedChapter;
        if (bStaleness !== aStaleness) {
          return bStaleness - aStaleness;
        }
        return a.plantedChapterIndex - b.plantedChapterIndex;
      });

    const includedForeshadowingIds: string[] = [];
    for (const fs of activeForeshadowing) {
      const gap = input.chapterIndex - fs.lastReferencedChapter;
      const plannedMatch = findMatchingForeshadowingAction(fs.title, plannedActions);
      const plannedTag = plannedMatch
        ? `[本章计划:${plannedMatch.action}] `
        : '';
      const line = `- ${plannedTag}[${fs.importance}/${fs.status}] 《${fs.title}》（第${fs.plantedChapterIndex}章埋下，已${gap}章未提及）：${fs.description}${plannedMatch?.note ? `（计划说明：${plannedMatch.note}）` : ''}`;
      const lineTokens = estimateTokenCount(line);

      if (usedTotal + lineTokens <= totalBudget) {
        usedTotal += lineTokens;
        p1Tokens += lineTokens;
        p1ForeshadowLines.push(line);
        includedForeshadowingIds.push(fs.id);
        items.push({
          id: `foreshadow:${fs.id}`,
          tier: 'P1',
          sourceType: 'foreshadowing',
          label: fs.title,
          tokenCount: lineTokens,
          reason: `P1活跃伏笔（importance=${fs.importance}, 未提及${gap}章）`
        });
      } else {
        droppedItems.push({
          id: `foreshadow:${fs.id}`,
          tier: 'P1',
          sourceType: 'foreshadowing',
          label: fs.title,
          tokenCount: lineTokens,
          dropReason: 'budget_exceeded'
        });
      }
    }

    // -------------------------------------------------------------------------
    // P2: 2-Layer Triggered Lorebook & 3-Tier Rolling Summaries
    // -------------------------------------------------------------------------
    const p2RemainingBudget = Math.max(0, totalBudget - usedTotal);

    // Prepare P2 Lorebook candidates (already sorted by insertionOrder ASC)
    const loreCandidates = loreMatch.dynamicEntries.map((item) => {
      const text = `【${item.entry.title}】(${item.entry.category})\n${item.entry.content}`;
      return {
        item,
        text,
        tokens: estimateTokenCount(text)
      };
    });

    // Prepare P2 Rolling Summary candidates (ordered by recency priority)
    const recentChaptersRaw = this.repo
      .listChaptersBefore(input.chapterIndex, recentChapterWindowSize)
      .filter((ch) => ch.summaryShort.trim().length > 0);
    // Prioritize newest chapters first when packing, then render chronologically
    const recentChaptersByRecency = [...recentChaptersRaw].reverse();

    const arcChunksByRecency = this.repo
      .listAllArcChunkSummaries()
      .filter((arc) => arc.endChapter < input.chapterIndex)
      .slice(-recentArcChunkCount)
      .reverse();

    const pastVolumesByRecency = currentVolume
      ? volumes
          .filter(
            (v) =>
              v.volumeIndex < currentVolume.volumeIndex &&
              v.summaryText.trim().length > 0
          )
          .reverse()
      : [];

    type SummaryCandidate =
      | {
          kind: 'recent_chapter';
          id: string;
          label: string;
          chapterIndex: number;
          text: string;
          tokens: number;
        }
      | {
          kind: 'arc_chunk';
          id: string;
          label: string;
          startChapter: number;
          endChapter: number;
          text: string;
          tokens: number;
        }
      | {
          kind: 'volume';
          id: string;
          label: string;
          volumeIndex: number;
          text: string;
          tokens: number;
        };

    const summaryCandidates: SummaryCandidate[] = [
      ...recentChaptersByRecency.map((ch) => {
        const text = `第${ch.chapterIndex}章《${ch.title}》摘要：${ch.summaryShort.trim()}`;
        return {
          kind: 'recent_chapter' as const,
          id: `summary:ch:${ch.chapterIndex}`,
          label: `第${ch.chapterIndex}章摘要`,
          chapterIndex: ch.chapterIndex,
          text,
          tokens: estimateTokenCount(text)
        };
      }),
      ...arcChunksByRecency.map((arc) => {
        const text = `第${arc.startChapter}-${arc.endChapter}章中观阶段摘要：${arc.summaryText.trim()}`;
        return {
          kind: 'arc_chunk' as const,
          id: `summary:arc:${arc.startChapter}-${arc.endChapter}`,
          label: `第${arc.startChapter}-${arc.endChapter}章块摘要`,
          startChapter: arc.startChapter,
          endChapter: arc.endChapter,
          text,
          tokens: estimateTokenCount(text)
        };
      }),
      ...pastVolumesByRecency.map((vol) => {
        const text = `第${vol.volumeIndex}卷《${vol.title}》史实摘要：${vol.summaryText.trim()}`;
        return {
          kind: 'volume' as const,
          id: `summary:vol:${vol.volumeIndex}`,
          label: `第${vol.volumeIndex}卷摘要`,
          volumeIndex: vol.volumeIndex,
          text,
          tokens: estimateTokenCount(text)
        };
      })
    ];

    const selectedLoreSet = new Set<string>();
    const selectedSummarySet = new Set<string>();

    // Balanced Pass 1 within P2 (~55% Lore / ~45% Summaries), followed by spillover Pass 2
    const loreInitialCap = Math.floor(p2RemainingBudget * 0.56);
    const summaryInitialCap = Math.floor(p2RemainingBudget * 0.44);

    let loreUsed = 0;
    for (const candidate of loreCandidates) {
      if (loreUsed + candidate.tokens <= loreInitialCap) {
        selectedLoreSet.add(candidate.item.entry.id);
        loreUsed += candidate.tokens;
      }
    }

    let summaryUsed = 0;
    for (const candidate of summaryCandidates) {
      if (summaryUsed + candidate.tokens <= summaryInitialCap) {
        selectedSummarySet.add(candidate.id);
        summaryUsed += candidate.tokens;
      }
    }

    // Spillover Pass 2: fill any remaining P2 budget (Lorebook first by insertionOrder, then summaries)
    let p2CurrentUsed = loreUsed + summaryUsed;
    for (const candidate of loreCandidates) {
      if (selectedLoreSet.has(candidate.item.entry.id)) {
        continue;
      }
      if (p2CurrentUsed + candidate.tokens <= p2RemainingBudget) {
        selectedLoreSet.add(candidate.item.entry.id);
        p2CurrentUsed += candidate.tokens;
      }
    }
    for (const candidate of summaryCandidates) {
      if (selectedSummarySet.has(candidate.id)) {
        continue;
      }
      if (p2CurrentUsed + candidate.tokens <= p2RemainingBudget) {
        selectedSummarySet.add(candidate.id);
        p2CurrentUsed += candidate.tokens;
      }
    }

    const includedLoreTexts: string[] = [];
    const triggeredLoreManifest: ContextManifest['triggeredLoreEntries'] = [];
    for (const { item, tokens } of includedLoreConstant) {
      triggeredLoreManifest.push({
        loreId: item.entry.id,
        title: item.entry.title,
        depth: 0,
        matchedKeys: item.matchedKeys,
        constant: true,
        tokenCount: tokens
      });
    }

    for (const candidate of loreCandidates) {
      if (selectedLoreSet.has(candidate.item.entry.id)) {
        usedTotal += candidate.tokens;
        p2Tokens += candidate.tokens;
        includedLoreTexts.push(candidate.text);
        triggeredLoreManifest.push({
          loreId: candidate.item.entry.id,
          title: candidate.item.entry.title,
          depth: candidate.item.depth,
          matchedKeys: candidate.item.matchedKeys,
          constant: false,
          tokenCount: candidate.tokens
        });
        items.push({
          id: `lore:${candidate.item.entry.id}`,
          tier: 'P2',
          sourceType: 'lore_triggered',
          label: candidate.item.entry.title,
          tokenCount: candidate.tokens,
          reason: `P2第${candidate.item.depth}层递归触发（关键词：${candidate.item.matchedKeys.join(',')}）`
        });
      } else {
        droppedItems.push({
          id: `lore:${candidate.item.entry.id}`,
          tier: 'P2',
          sourceType: 'lore_triggered',
          label: candidate.item.entry.title,
          tokenCount: candidate.tokens,
          dropReason: 'budget_exceeded'
        });
      }
    }

    const includedRecentChapters: number[] = [];
    const includedArcChunks: Array<{ startChapter: number; endChapter: number }> = [];
    const includedVolumeSummaries: number[] = [];
    const selectedSummaryCandidates: SummaryCandidate[] = [];

    for (const candidate of summaryCandidates) {
      if (selectedSummarySet.has(candidate.id)) {
        usedTotal += candidate.tokens;
        p2Tokens += candidate.tokens;
        selectedSummaryCandidates.push(candidate);
        const sourceType =
          candidate.kind === 'recent_chapter'
            ? 'summary_recent_chapter'
            : candidate.kind === 'arc_chunk'
              ? 'summary_arc_chunk'
              : 'summary_volume';
        items.push({
          id: candidate.id,
          tier: 'P2',
          sourceType,
          label: candidate.label,
          tokenCount: candidate.tokens,
          reason: 'P2三级滚动摘要'
        });

        if (candidate.kind === 'recent_chapter') {
          includedRecentChapters.push(candidate.chapterIndex);
        } else if (candidate.kind === 'arc_chunk') {
          includedArcChunks.push({
            startChapter: candidate.startChapter,
            endChapter: candidate.endChapter
          });
        } else {
          includedVolumeSummaries.push(candidate.volumeIndex);
        }
      } else {
        const sourceType =
          candidate.kind === 'recent_chapter'
            ? 'summary_recent_chapter'
            : candidate.kind === 'arc_chunk'
              ? 'summary_arc_chunk'
              : 'summary_volume';
        droppedItems.push({
          id: candidate.id,
          tier: 'P2',
          sourceType,
          label: candidate.label,
          tokenCount: candidate.tokens,
          dropReason: 'budget_exceeded'
        });
      }
    }

    includedRecentChapters.sort((a, b) => a - b);
    includedArcChunks.sort((a, b) => a.startChapter - b.startChapter);
    includedVolumeSummaries.sort((a, b) => a - b);

    // Format summaries chronologically for reading clarity
    const summaryTextParts: string[] = [];
    const volSummaries = selectedSummaryCandidates
      .filter((s) => s.kind === 'volume')
      .sort((a, b) => a.volumeIndex - b.volumeIndex);
    const arcSummaries = selectedSummaryCandidates
      .filter((s) => s.kind === 'arc_chunk')
      .sort((a, b) => a.startChapter - b.startChapter);
    const chSummaries = selectedSummaryCandidates
      .filter((s) => s.kind === 'recent_chapter')
      .sort((a, b) => a.chapterIndex - b.chapterIndex);

    for (const s of [...volSummaries, ...arcSummaries, ...chSummaries]) {
      summaryTextParts.push(s.text);
    }

    // -------------------------------------------------------------------------
    // P3: Distant Historical RAG Recall (Deduplicating Recent Window & Included Lore)
    // -------------------------------------------------------------------------
    let retrievalMode: RetrievalMode = 'fts_fallback';
    let retrievalNotice: string | undefined;
    const ragManifest: ContextManifest['ragChunks'] = [];
    const ragBlocks: string[] = [];

    const recentWindowChapterSet = new Set<number>(includedRecentChapters);
    if (prevChapterTailProse && input.chapterIndex > 1) {
      recentWindowChapterSet.add(input.chapterIndex - 1);
    }
    const excludedLoreIds = new Set<string>(
      triggeredLoreManifest.map((item) => item.loreId)
    );
    for (const lockedId of loreMatch.spoilerLockedIds) {
      excludedLoreIds.add(lockedId);
    }
    for (const lore of allLore) {
      if (
        !lore.enabled ||
        lore.unlockedChapterIndex > input.chapterIndex ||
        (lore.ownerCharacterId && charById.get(lore.ownerCharacterId)?.isActive === false)
      ) {
        excludedLoreIds.add(lore.id);
      }
    }

    if (this.options.retriever && maxRagHits > 0 && input.chapterIndex > 1) {
      const entityTerms: string[] = [];
      for (const char of featuredCharacters) {
        entityTerms.push(char.name, ...parseStringArraySafe(char.aliasesJson));
      }
      for (const lore of triggeredLoreManifest) {
        entityTerms.push(lore.title, ...lore.matchedKeys.filter((k) => k !== '*constant*'));
      }

      const retrievalResult = await this.options.retriever.retrieve({
        queryText: [chapterTitle, chapterOutlineBrief, beatsText]
          .filter(Boolean)
          .join('\n'),
        currentChapterIndex: input.chapterIndex,
        excludeChapterIndices: Array.from(recentWindowChapterSet),
        excludeLoreIds: Array.from(excludedLoreIds),
        entityTerms,
        foreshadowingHints: activeForeshadowing.map((fs) => ({
          id: fs.id,
          title: fs.title,
          plantedChapterIndex: fs.plantedChapterIndex,
          lastReferencedChapter: fs.lastReferencedChapter,
          relatedEntityTerms: parseStringArraySafe(fs.relatedCharacterIdsJson)
            .map((id) => nameById.get(id))
            .filter((name): name is string => Boolean(name))
        })),
        topK: maxRagHits,
        abortSignal: input.abortSignal
      });

      retrievalMode = retrievalResult.mode;
      retrievalNotice = retrievalResult.notice;

      for (const hit of retrievalResult.hits) {
        if (this.isDuplicateHit(hit, recentWindowChapterSet, excludedLoreIds)) {
          droppedItems.push({
            id: `rag:${hit.chunk.id}`,
            tier: 'P3',
            sourceType: 'rag_chunk',
            label: `第${hit.chunk.chapterIndex}章记忆切片`,
            tokenCount: estimateTokenCount(hit.chunk.chunkText),
            dropReason: 'deduplicated'
          });
          continue;
        }

        const formattedHit = `[第${hit.chunk.chapterIndex}章 | ${hit.chunk.sourceType} | 匹配:${hit.reasons.join(';')}]\n${hit.chunk.chunkText}`;
        const hitTokens = estimateTokenCount(formattedHit);

        if (usedTotal + hitTokens <= totalBudget) {
          usedTotal += hitTokens;
          p3Tokens += hitTokens;
          ragBlocks.push(formattedHit);
          ragManifest.push({
            chunkId: hit.chunk.id,
            chapterIndex: hit.chunk.chapterIndex,
            sourceType: hit.chunk.sourceType,
            score: hit.score,
            tokenCount: hitTokens
          });
          items.push({
            id: `rag:${hit.chunk.id}`,
            tier: 'P3',
            sourceType: 'rag_chunk',
            label: `第${hit.chunk.chapterIndex}章召回（${hit.chunk.sourceType}）`,
            tokenCount: hitTokens,
            reason: `P3远期检索（${hit.reasons.join(', ') || `score=${hit.score.toFixed(3)}`}）`
          });
        } else {
          droppedItems.push({
            id: `rag:${hit.chunk.id}`,
            tier: 'P3',
            sourceType: 'rag_chunk',
            label: `第${hit.chunk.chapterIndex}章记忆切片`,
            tokenCount: hitTokens,
            dropReason: 'budget_exceeded'
          });
        }
      }
    }

    const constantLoreText = includedLoreConstant
      .map((entry) => entry.text)
      .join('\n\n');

    const p0WorldRulesCombined = [compactWorldRules, constantLoreText]
      .filter(Boolean)
      .join('\n\n');

    const remainingBeforeDynamic = Math.max(0, totalBudget - usedTotal);
    const dynamicStyleMaxTokens =
      remainingBeforeDynamic >= 120
        ? Math.min(
            900,
            remainingBeforeDynamic,
            Math.max(200, Math.floor(remainingBeforeDynamic * 0.18))
          )
        : 120;
    const dynamicStyleSelection = selectDynamicStyleSamples({
      samples: allStyleSamples,
      seedText: [chapterTitle, chapterOutlineBrief, beatsText].filter(Boolean).join('\n'),
      maxCount: 2,
      maxTokens: dynamicStyleMaxTokens
    });
    const hasDynamicStyle =
      dynamicStyleSelection.tokenCount > 0 &&
      Boolean(dynamicStyleSelection.formattedBlock);
    const includeDynamicStyle =
      hasDynamicStyle && usedTotal + dynamicStyleSelection.tokenCount <= totalBudget;
    if (includeDynamicStyle) {
      usedTotal += dynamicStyleSelection.tokenCount;
      p2Tokens += dynamicStyleSelection.tokenCount;
      items.push({
        id: 'p2:dynamic_style_samples',
        tier: 'P2',
        sourceType: 'style_and_rules',
        label: `动态场景样章（${dynamicStyleSelection.selected.map((s) => s.title).join(' / ')}）`,
        tokenCount: dynamicStyleSelection.tokenCount,
        reason: `按场景标签 [${dynamicStyleSelection.matchedTags.join(', ')}] 动态匹配（置于 userPrompt 不影响前缀缓存）`
      });
    } else if (hasDynamicStyle) {
      droppedItems.push({
        id: 'p2:dynamic_style_samples',
        tier: 'P2',
        sourceType: 'style_and_rules',
        label: `动态场景样章（${dynamicStyleSelection.selected.map((s) => s.title).join(' / ')}）`,
        tokenCount: dynamicStyleSelection.tokenCount,
        dropReason: 'budget_exceeded'
      });
    }

    const promptVariables: AssembledPromptVariables = {
      pov_mode: book.povMode,
      banned_phrases_list: bannedPhrases.join('、'),
      style_few_shot_samples: styleFewShotText,
      ...(includeDynamicStyle
        ? { dynamic_style_samples: dynamicStyleSelection.formattedBlock }
        : {}),
      p0_world_rules: p0WorldRulesCombined || '（暂无额外世界铁律）',
      p1_character_cards_and_snapshots:
        characterBlocks.join('\n\n') || '（本章暂无指定出场角色档案）',
      p1_open_foreshadowing:
        p1ForeshadowLines.join('\n') || '（暂无待推进的活跃伏笔）',
      p2_triggered_lore:
        includedLoreTexts.join('\n\n') || '（本章未触发额外动态词条）',
      p2_rolling_summaries:
        summaryTextParts.join('\n\n') || '（尚无前情摘要，此为开篇阶段）',
      p3_rag_memories:
        ragBlocks.join('\n\n') || '（未召回额外远期片段）',
      prev_chapter_tail_prose:
        prevChapterTailProse || '（本书开篇首章，无前章尾段）',
      chapter_mission: chapterMissionText
    };

    const manifest: ContextManifest = {
      chapterIndex: input.chapterIndex,
      totalBudgetTokens: totalBudget,
      totalUsedTokens: usedTotal,
      retrievalMode,
      ...(retrievalNotice ? { retrievalNotice } : {}),
      tierUsage: {
        p0: p0Tokens,
        p1: p1Tokens,
        p2: p2Tokens,
        p3: p3Tokens
      },
      includedCharacterSnapshots,
      triggeredLoreEntries: triggeredLoreManifest,
      rollingSummaries: {
        recentChapters: includedRecentChapters,
        arcChunks: includedArcChunks,
        volumeSummaries: includedVolumeSummaries
      },
      ragChunks: ragManifest,
      foreshadowingIds: includedForeshadowingIds,
      items,
      droppedItems
    };

    return {
      manifest,
      promptVariables
    };
  }

  private isDuplicateHit(
    hit: MemoryRetrievalHit,
    recentChapters: Set<number>,
    excludedLoreIds: Set<string>
  ): boolean {
    if (
      (hit.chunk.sourceType === 'chapter_prose' ||
        hit.chunk.sourceType === 'chapter_summary') &&
      recentChapters.has(hit.chunk.chapterIndex)
    ) {
      return true;
    }
    if (hit.chunk.sourceType === 'lore' && excludedLoreIds.has(hit.chunk.sourceId)) {
      return true;
    }
    return false;
  }
}
