import type {
  BookRepositoryPort,
  MemoryRetrievalHit,
  MemoryRetrieverPort
} from '@main/domain/ports';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import { itemsBeforeChapter, visibleInventory } from '@main/domain/state/itemTimeline';
import { buildContinuityFrame } from './continuity';
import { buildPlantDirective } from '@main/domain/prompts/plantDirective';
import { getPlantTasks } from '@shared/utils/plantEvidence';
import {
  buildStyleAnchor,
  selectDynamicStyleSamples
} from '@main/domain/style/fewShotBuilder';
import { buildDnaHookProtectionDirective } from '@main/domain/style/narrativeDna';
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
  RetrievalMode
} from '@shared/types/domain';
import { packP2LoreAndSummaries } from './contextBudgetPacker';
import {
  buildAntiInfoLeakDirective,
  buildAntiMotifDirective,
  extractForeshadowingKeywords,
  formatCharacterBlock,
  formatWorldRulesCompact,
  importanceWeight,
  parseJsonSafe,
  parseStringArraySafe,
  type AssembledPromptVariables,
  type ContextAssemblyInput,
  type ContextAssemblyResult,
  type ParsedStyleProfile
} from './contextFormatters';
import { LoreMatcher, type TriggeredLoreItem } from './loreMatcher';
import {
  estimateTokenCount,
  resolveTokenModelFamily,
  truncateTextToTokenBudget,
  type EstimateTokenOptions
} from './tokenCounter';

export type {
  AssembledPromptVariables,
  ContextAssemblyInput,
  ContextAssemblyResult
};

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
    const tokenModelFamily = input.tokenModelId
      ? resolveTokenModelFamily(input.tokenModelId)
      : 'default';
    const tokenOpts: EstimateTokenOptions | undefined =
      tokenModelFamily !== 'default' ? { modelFamily: tokenModelFamily } : undefined;
    const countTokens = (text: string): number => estimateTokenCount(text, tokenOpts);
    let baselineUsedTotal = 0;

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
      fromTail: true,
      ...(tokenOpts ? tokenOpts : {})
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
              : countTokens(locked.content),
          dropReason: 'spoiler_locked'
        });
      }
    }

    let p0Tokens = 0;
    let p1Tokens = 0;
    let p2Tokens = 0;
    let p3Tokens = 0;

    // P0: System Rules, Style Anchor, Constant World Rules, Chapter Mission & Tail
    const styleProfile = parseJsonSafe<ParsedStyleProfile>(book.styleProfileJson, {});
    const allStyleSamples = this.repo.listStyleSamples?.() ?? [];
    const pinnedSampleTexts = allStyleSamples
      .filter((s) => s.enabled && s.pinned && s.content.trim())
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => s.content.trim());
    const styleAnchor = buildStyleAnchor({
      povMode: book.povMode,
      toneDescription: styleProfile.toneDescription,
      fewShotSamples: [...(styleProfile.fewShotSamples ?? []), ...pinnedSampleTexts],
      customBannedPhrases: styleProfile.bannedPhrases,
      maxSampleTokens: Math.max(250, Math.floor(totalBudget * 0.12))
    });
    p0Tokens += styleAnchor.tokenCount;
    baselineUsedTotal += styleAnchor.tokenCount;
    items.push({
      id: 'p0:style_anchor',
      tier: 'P0',
      sourceType: 'style_and_rules',
      label: '叙事视角/禁词表/文风样章',
      tokenCount: styleAnchor.tokenCount,
      reason: 'P0必保：防止人称飘移与AI套话'
    });

    const compactWorldRules = formatWorldRulesCompact(book.worldRulesJson);
    if (compactWorldRules) {
      const worldRuleTokens = countTokens(compactWorldRules);
      baselineUsedTotal += estimateTokenCount(compactWorldRules);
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
      const actualTokens = countTokens(rendered);
      baselineUsedTotal += estimateTokenCount(rendered);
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

    const volumes = this.repo.listVolumes(input.bookId);
    const currentVolume = chapterRecord
      ? volumes.find((v) => v.id === chapterRecord.volumeId)
      : volumes[volumes.length - 1];
    const plannedActions = chapterRecord
      ? resolveChapterArcMeta(chapterRecord, currentVolume).foreshadowingActions
      : [];
    const plantTasks = getPlantTasks(plannedActions);
    const plantDirective = buildPlantDirective(plantTasks);
    if (plantDirective) {
      const tokenCount = countTokens(plantDirective);
      p0Tokens += tokenCount;
      baselineUsedTotal += estimateTokenCount(plantDirective);
      items.push({
        id: `p0:plant:${input.chapterIndex}`, tier: 'P0', sourceType: 'chapter_mission',
        label: `本章埋设任务 · ${plantTasks.length} 条`, tokenCount,
        reason: 'P0必保：来自本章细纲，不作为既有伏笔入账'
      });
    }

    const chapterMissionText = [
      `第 ${input.chapterIndex} 章：《${chapterTitle}》`,
      chapterOutlineBrief ? `本章细纲：${chapterOutlineBrief}` : null,
      beatsText ? `场景节拍：\n${beatsText}` : null
    ]
      .filter(Boolean)
      .join('\n\n');
    const chapterMissionTokens = countTokens(chapterMissionText);
    baselineUsedTotal += estimateTokenCount(chapterMissionText);
    p0Tokens += chapterMissionTokens;
    items.push({
      id: `p0:chapter_mission:${input.chapterIndex}`,
      tier: 'P0',
      sourceType: 'chapter_mission',
      label: `第${input.chapterIndex}章细纲与节拍`,
      tokenCount: chapterMissionTokens,
      reason: 'P0必保：本章创作目标'
    });

    const tailTokens = countTokens(prevChapterTailProse);
    if (tailTokens > 0) {
      baselineUsedTotal += estimateTokenCount(prevChapterTailProse);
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

    // P1: Featured Characters (Core + Snapshot < K) & Volume Goal + Foreshadowing
    const featuredIdsSet = new Set<string>(input.featuredCharacterIds ?? []);
    for (const matched of loreMatch.matchedCharacters) {
      featuredIdsSet.add(matched.character.id);
    }
    if (featuredIdsSet.size === 0) {
      const protagonist = allCharacters.find(
        (c) => c.isActive && c.roleTier === 'protagonist'
      );
      if (protagonist) featuredIdsSet.add(protagonist.id);
    }

    const tierPriorityRank: Record<CharacterRecord['roleTier'], number> = {
      protagonist: 0, major: 1, supporting: 2, antagonist: 3
    };
    const featuredCharacters = Array.from(featuredIdsSet)
      .map((id) => charById.get(id))
      .filter((c): c is CharacterRecord => Boolean(c && c.isActive))
      .sort((a, b) => {
        const aExplicit = input.featuredCharacterIds?.includes(a.id) ? 0 : 1;
        const bExplicit = input.featuredCharacterIds?.includes(b.id) ? 0 : 1;
        if (aExplicit !== bExplicit) return aExplicit - bExplicit;
        const rankDiff = tierPriorityRank[a.roleTier] - tierPriorityRank[b.roleTier];
        return rankDiff !== 0 ? rankDiff : a.name.localeCompare(b.name);
      });

    const includedCharacterSnapshots: ContextManifest['includedCharacterSnapshots'] = [];
    const characterBlocks: string[] = [];
    const snapshotsByCharId = new Map<string, CharacterDynamicState | null>();
    for (const char of featuredCharacters) {
      snapshotsByCharId.set(char.id, stateService.getCharacterStateBeforeChapter(this.repo, char.id, input.chapterIndex));
    }
    const priorItems = itemsBeforeChapter(this.repo.listUniqueItems?.() ?? [], input.chapterIndex);
    const continuity = buildContinuityFrame({
      chapterIndex: input.chapterIndex, previousTail: prevChapterTailProse,
      namesById: nameById, snapshots: snapshotsByCharId, priorItems
    });
    const antiInfoLeakDirective = buildAntiInfoLeakDirective({
      featuredCharacters, snapshotsByCharId, uniqueItems: priorItems, nameById, continuity
    });
    if (antiInfoLeakDirective) {
      const tokenCount = countTokens(antiInfoLeakDirective);
      usedTotal += tokenCount;
      p0Tokens += tokenCount;
      baselineUsedTotal += estimateTokenCount(antiInfoLeakDirective);
      items.push({
        id: `p0:continuity:${input.chapterIndex}`, tier: 'P0', sourceType: 'style_and_rules',
        label: '认知边界与道具归属', tokenCount, reason: '保留章前事实；前文动作仅供核对'
      });
    }
    for (const char of featuredCharacters) {
      const snap = snapshotsByCharId.get(char.id) ?? null;
      const block = formatCharacterBlock(char,
        snap && { ...snap, inventory: visibleInventory(snap, priorItems) }, nameById);
      const blockTokens = countTokens(block);
      if (usedTotal + blockTokens <= totalBudget) {
        baselineUsedTotal += estimateTokenCount(block);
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
      const volTokens = countTokens(volText);
      if (usedTotal + volTokens <= totalBudget) {
        baselineUsedTotal += estimateTokenCount(volText);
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

    const ledgerActions = plannedActions.filter((a) => a.action !== 'plant');
    const activeForeshadowing = this.repo
      .listForeshadowing()
      .filter(
        (f) =>
          f.plantedChapterIndex < input.chapterIndex &&
          (f.status === 'open' || f.status === 'hinted')
      )
      .sort((a, b) => {
        const aPlanned = findMatchingForeshadowingAction(a.title, ledgerActions) ? 10 : 0;
        const bPlanned = findMatchingForeshadowingAction(b.title, ledgerActions) ? 10 : 0;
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
        if (bPriority !== aPriority) return bPriority - aPriority;
        const aStaleness = input.chapterIndex - a.lastReferencedChapter;
        const bStaleness = input.chapterIndex - b.lastReferencedChapter;
        return bStaleness !== aStaleness
          ? bStaleness - aStaleness
          : a.plantedChapterIndex - b.plantedChapterIndex;
      });

    const includedForeshadowingIds: string[] = [];
    for (const fs of activeForeshadowing) {
      const gap = input.chapterIndex - fs.lastReferencedChapter;
      const plannedMatch = findMatchingForeshadowingAction(fs.title, ledgerActions);
      const plannedTag = plannedMatch ? `[本章计划:${plannedMatch.action}] ` : '';
      const line = `- ${plannedTag}[${fs.importance}/${fs.status}] 《${fs.title}》（第${fs.plantedChapterIndex}章埋下，已${gap}章未提及）：${fs.description}${plannedMatch?.note ? `（计划说明：${plannedMatch.note}）` : ''}`;
      const lineTokens = countTokens(line);
      if (usedTotal + lineTokens <= totalBudget) {
        baselineUsedTotal += estimateTokenCount(line);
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

    // P2: 2-Layer Triggered Lorebook & 3-Tier Rolling Summaries
    const recentChaptersRaw = this.repo
      .listChaptersBefore(input.chapterIndex, recentChapterWindowSize)
      .filter((ch) => ch.summaryShort.trim().length > 0);
    const arcChunks = this.repo
      .listAllArcChunkSummaries()
      .filter((arc) => arc.endChapter < input.chapterIndex)
      .slice(-recentArcChunkCount);
    const pastVolumes = currentVolume
      ? volumes.filter(
          (v) => v.volumeIndex < currentVolume.volumeIndex && v.summaryText.trim().length > 0
        )
      : [];

    const p2Packed = packP2LoreAndSummaries({
      p2RemainingBudget: Math.max(0, totalBudget - usedTotal),
      dynamicEntries: loreMatch.dynamicEntries,
      includedLoreConstant,
      recentChaptersRaw,
      arcChunks,
      pastVolumes,
      items,
      droppedItems,
      ...(tokenOpts ? { tokenEstimateOptions: tokenOpts } : {})
    });
    usedTotal += p2Packed.p2TokensUsed;
    p2Tokens += p2Packed.p2TokensUsed;
    baselineUsedTotal += p2Packed.p2BaselineTokensUsed ?? p2Packed.p2TokensUsed;

    // P3: Distant Historical RAG Recall
    let retrievalMode: RetrievalMode = 'fts_fallback';
    let retrievalNotice: string | undefined;
    const ragManifest: ContextManifest['ragChunks'] = [];
    const ragBlocks: string[] = [];

    const recentWindowChapterSet = new Set<number>(p2Packed.includedRecentChapters);
    if (prevChapterTailProse && input.chapterIndex > 1) {
      recentWindowChapterSet.add(input.chapterIndex - 1);
    }
    const excludedLoreIds = new Set<string>(
      p2Packed.triggeredLoreManifest.map((item) => item.loreId)
    );
    for (const lockedId of loreMatch.spoilerLockedIds) excludedLoreIds.add(lockedId);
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
      for (const lore of p2Packed.triggeredLoreManifest) {
        entityTerms.push(lore.title, ...lore.matchedKeys.filter((k) => k !== '*constant*'));
      }

      const retrievalResult = await this.options.retriever.retrieve({
        queryText: [chapterTitle, chapterOutlineBrief, beatsText].filter(Boolean).join('\n'),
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
            .filter((name): name is string => Boolean(name)),
          keywords: extractForeshadowingKeywords(fs.title, fs.description)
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
            tokenCount: countTokens(hit.chunk.chunkText),
            dropReason: 'deduplicated'
          });
          continue;
        }
        const formattedHit = `[第${hit.chunk.chapterIndex}章 | ${hit.chunk.sourceType} | 匹配:${hit.reasons.join(';')}]\n${hit.chunk.chunkText}`;
        const hitTokens = countTokens(formattedHit);
        if (usedTotal + hitTokens <= totalBudget) {
          baselineUsedTotal += estimateTokenCount(formattedHit);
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

    const p0WorldRulesCombined = [
      compactWorldRules,
      includedLoreConstant.map((entry) => entry.text).join('\n\n')
    ]
      .filter(Boolean)
      .join('\n\n');

    const remainingBeforeDynamic = Math.max(0, totalBudget - usedTotal);
    const dynamicStyleMaxTokens =
      remainingBeforeDynamic >= 120
        ? Math.min(900, remainingBeforeDynamic, Math.max(200, Math.floor(remainingBeforeDynamic * 0.18)))
        : 120;
    const dynamicStyleSelection = selectDynamicStyleSamples({
      samples: allStyleSamples,
      seedText: [chapterTitle, chapterOutlineBrief, beatsText].filter(Boolean).join('\n'),
      maxCount: 2,
      maxTokens: dynamicStyleMaxTokens
    });
    const hasDynamicStyle =
      dynamicStyleSelection.tokenCount > 0 && Boolean(dynamicStyleSelection.formattedBlock);
    const includeDynamicStyle =
      hasDynamicStyle && usedTotal + dynamicStyleSelection.tokenCount <= totalBudget;
    if (includeDynamicStyle) {
      baselineUsedTotal += dynamicStyleSelection.tokenCount;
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

    const dnaHookProtectionDirective = styleProfile.narrativeDnaFingerprint
      ? buildDnaHookProtectionDirective(styleProfile.narrativeDnaFingerprint)
      : '';

    const recentProseForMotif: Array<{ chapterIndex: number; contentMd: string }> = [];
    const priorForMotif = this.repo.listChaptersBefore(input.chapterIndex, 6);
    for (const ch of priorForMotif) {
      if (!ch.activeVersionId) continue;
      const ver = this.repo.getChapterVersion(ch.activeVersionId);
      if (ver?.contentMd.trim()) {
        recentProseForMotif.push({ chapterIndex: ch.chapterIndex, contentMd: ver.contentMd });
      }
    }
    const antiMotifDirective = buildAntiMotifDirective({
      recentChapters: recentProseForMotif,
      requiredPlantTerms: plantTasks.flatMap((task) => task.requiredTerms),
      characters: allCharacters,
      loreEntries: allLore,
      bannedPhrases: styleAnchor.bannedPhrases
    });

    const promptVariables: AssembledPromptVariables = {
      pov_mode: book.povMode,
      banned_phrases_list: styleAnchor.bannedPhrases.join('、'),
      style_few_shot_samples: styleAnchor.fewShotBlock,
      ...(includeDynamicStyle ? { dynamic_style_samples: dynamicStyleSelection.formattedBlock } : {}),
      ...(dnaHookProtectionDirective
        ? { dna_hook_protection_directive: dnaHookProtectionDirective }
        : {}),
      ...(antiMotifDirective ? { anti_motif_directive: antiMotifDirective } : {}),
      ...(antiInfoLeakDirective ? { anti_info_leak_directive: antiInfoLeakDirective } : {}),
      ...(continuity.custody.length || continuity.unaware.length ? { continuity_frame: continuity } : {}),
      ...(plantTasks.length ? { plant_tasks: plantTasks } : {}),
      p0_world_rules: p0WorldRulesCombined || '（暂无额外世界铁律）',
      p1_character_cards_and_snapshots:
        characterBlocks.join('\n\n') || '（本章暂无指定出场角色档案）',
      p1_open_foreshadowing: p1ForeshadowLines.join('\n') || '（暂无待推进的活跃伏笔）',
      p2_triggered_lore:
        p2Packed.includedLoreTexts.join('\n\n') || '（本章未触发额外动态词条）',
      p2_rolling_summaries:
        p2Packed.summaryTextParts.join('\n\n') || '（尚无前情摘要，此为开篇阶段）',
      p3_rag_memories: ragBlocks.join('\n\n') || '（未召回额外远期片段）',
      prev_chapter_tail_prose: prevChapterTailProse || '（本书开篇首章，无前章尾段）',
      chapter_mission: chapterMissionText
    };

    return {
      manifest: {
        chapterIndex: input.chapterIndex,
        totalBudgetTokens: totalBudget,
        totalUsedTokens: usedTotal,
        retrievalMode,
        ...(retrievalNotice ? { retrievalNotice } : {}),
        ...(tokenModelFamily !== 'default'
          ? {
              tokenModelFamily,
              tokenBaselineUsedTokens: baselineUsedTotal
            }
          : {}),
        tierUsage: { p0: p0Tokens, p1: p1Tokens, p2: p2Tokens, p3: p3Tokens },
        includedCharacterSnapshots,
        triggeredLoreEntries: p2Packed.triggeredLoreManifest,
        rollingSummaries: {
          recentChapters: p2Packed.includedRecentChapters,
          arcChunks: p2Packed.includedArcChunks,
          volumeSummaries: p2Packed.includedVolumeSummaries
        },
        ragChunks: ragManifest,
        foreshadowingIds: includedForeshadowingIds,
        items,
        droppedItems
      },
      promptVariables
    };
  }

  private isDuplicateHit(
    hit: MemoryRetrievalHit,
    recentChapters: Set<number>,
    excludedLoreIds: Set<string>
  ): boolean {
    if (
      (hit.chunk.sourceType === 'chapter_prose' || hit.chunk.sourceType === 'chapter_summary') &&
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
