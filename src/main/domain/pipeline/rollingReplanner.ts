import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, LlmClientPort } from '@main/domain/ports';
import { buildRollingReplanPrompt } from '@main/domain/prompts';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import {
  RollingReplanResultSchema,
  type WorldRules
} from '@shared/contracts/pipeline';
import type {
  ChapterRecord,
  ReplanProposalItem,
  ReplanProposalRecord,
  ReplanProposalStatus
} from '@shared/types/domain';

export interface GenerateReplanOptions {
  bookId: string;
  volumeId: string;
  triggerChapterIndex?: number;
  maxChapters?: number;
  userInstruction?: string;
  abortSignal?: AbortSignal;
}

export interface GenerateReplanOutput {
  proposal: ReplanProposalRecord | null;
  rationale: string;
  skippedChapterIndices: number[];
  costUsd: number;
}

export interface ResolveReplanDecision {
  chapterId: string;
  action: 'apply' | 'reject';
  title?: string;
  outlineBrief?: string;
  forceOverwrite?: boolean;
}

export interface ResolveReplanOutput {
  proposal: ReplanProposalRecord;
  updatedChapters: ChapterRecord[];
}

function formatWorldRulesCompact(worldRulesJson: string): string {
  try {
    const parsed = JSON.parse(worldRulesJson) as Partial<WorldRules>;
    const lines: string[] = [];
    if (parsed.era_and_geography) {
      lines.push(`时代与地理：${parsed.era_and_geography}`);
    }
    if (
      Array.isArray(parsed.power_or_tech_system) &&
      parsed.power_or_tech_system.length > 0
    ) {
      lines.push(
        `力量/科技阶梯：${parsed.power_or_tech_system
          .map((t) => `${t.tier_order}.${t.name}（上限：${t.capability_boundary}）`)
          .join(' -> ')}`
      );
    }
    if (Array.isArray(parsed.hard_taboos) && parsed.hard_taboos.length > 0) {
      lines.push(`世界铁律：${parsed.hard_taboos.join('；')}`);
    }
    return lines.join('\n') || worldRulesJson;
  } catch {
    return worldRulesJson;
  }
}

function extractTransitionHook(outlineJson: string): string {
  try {
    const parsed = JSON.parse(outlineJson) as { transition_hook?: unknown };
    return typeof parsed.transition_hook === 'string' ? parsed.transition_hook : '';
  } catch {
    return '';
  }
}

function parseProposalItems(raw: string): ReplanProposalItem[] {
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Replan proposal items_json is not a valid array.');
  }
  return parsed as ReplanProposalItem[];
}

function computeProposalStatus(items: readonly ReplanProposalItem[]): ReplanProposalStatus {
  if (items.length === 0) {
    return 'rejected';
  }
  const hasPending = items.some((item) => item.decision === 'pending');
  if (hasPending) {
    return 'pending';
  }
  const appliedCount = items.filter((item) => item.decision === 'applied').length;
  if (appliedCount === 0) {
    return 'rejected';
  }
  if (appliedCount === items.length) {
    return 'applied';
  }
  return 'partial';
}

export class RollingReplanner {
  constructor(
    private readonly llm: LlmClientPort,
    private readonly stateService: CharacterStateService = new CharacterStateService()
  ) {}

  async generateProposal(
    repo: BookRepositoryPort,
    options: GenerateReplanOptions
  ): Promise<GenerateReplanOutput> {
    const book = repo.getBook(options.bookId);
    if (!book) {
      throw new Error(`Book "${options.bookId}" not found.`);
    }
    const volume = repo.getVolume(options.volumeId);
    if (!volume || volume.bookId !== options.bookId) {
      throw new Error(`Volume "${options.volumeId}" not found in book "${options.bookId}".`);
    }

    const allBookChapters = repo.listChaptersByBook(options.bookId);
    const finalizedChapters = allBookChapters
      .filter((ch) => ch.status === 'finalized')
      .sort((a, b) => a.chapterIndex - b.chapterIndex);

    if (finalizedChapters.length === 0) {
      throw new Error('当前尚无已定稿章节，请至少定稿一章后再执行滚动重规划。');
    }

    const triggerChapterIndex =
      options.triggerChapterIndex ??
      finalizedChapters[finalizedChapters.length - 1]!.chapterIndex;

    const hasFinalizedAtOrBefore = finalizedChapters.some(
      (ch) => ch.chapterIndex <= triggerChapterIndex
    );
    if (!hasFinalizedAtOrBefore) {
      throw new Error(
        `截至第 ${triggerChapterIndex} 章尚无已定稿章节，请调整触发锚点后再执行滚动重规划。`
      );
    }

    const maxChapters = Math.max(1, Math.min(20, options.maxChapters ?? 5));
    const volumeChapters = repo.listChaptersByVolume(volume.id);
    const targetChapters = volumeChapters
      .filter(
        (ch) =>
          ch.chapterIndex > triggerChapterIndex &&
          ch.status === 'planned' &&
          !ch.activeVersionId
      )
      .sort((a, b) => a.chapterIndex - b.chapterIndex)
      .slice(0, maxChapters);

    if (targetChapters.length === 0) {
      throw new Error(
        `第 ${triggerChapterIndex} 章之后本卷暂无可修订的未写章节（仅修订状态为 planned 且无正文的章节）。`
      );
    }

    const arcSummariesBlock = repo
      .listAllArcChunkSummaries()
      .filter((arc) => arc.endChapter <= triggerChapterIndex)
      .map(
        (arc) =>
          `【第${arc.startChapter}-${arc.endChapter}章阶段摘要】\n${arc.summaryText.trim()}`
      )
      .join('\n\n');

    const recentFinalized = finalizedChapters
      .filter((ch) => ch.chapterIndex <= triggerChapterIndex)
      .slice(-6);
    const timelineEvents = repo
      .listTimelineEvents(triggerChapterIndex)
      .slice(-10);

    const summaryLines = recentFinalized.map(
      (ch) =>
        `- 第${ch.chapterIndex}章《${ch.title}》：${ch.summaryShort.trim() || '（无摘要）'}`
    );
    const timelineLines = timelineEvents.map(
      (ev) =>
        `- [第${ev.chapterIndex}章 | ${ev.storyTimeLabel} | ${ev.location || '未知地点'}] ${ev.eventSummary}`
    );
    const recentSummariesAndTimeline = [
      summaryLines.length > 0 ? `【章节摘要】\n${summaryLines.join('\n')}` : '',
      timelineLines.length > 0 ? `【时间线】\n${timelineLines.join('\n')}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');

    const characters = repo.listCharacters();
    const charById = new Map(characters.map((c) => [c.id, c]));
    const latestSnapshots = this.stateService.getAllCharacterStatesBeforeChapter(
      repo,
      triggerChapterIndex + 1
    );
    const snapshotLines = Array.from(latestSnapshots.values()).map((snap) => {
      const char = charById.get(snap.characterId);
      const name = char?.name ?? snap.characterId;
      const draftTag = char?.isDraft ? '[草稿]' : '';
      const relSummary = snap.relationships
        .map((r) => `${charById.get(r.targetId)?.name ?? r.targetId}:${r.label}(${r.attitudeScore})`)
        .join('、');
      return `- ${name}${draftTag}：存活=${snap.isAlive ? '是' : '否'}，地点=${snap.location || '未知'}，境界=${snap.powerRealm || '未知'}，状态=${snap.physicalMentalStatus || '正常'}，道具=[${snap.inventory.join('、')}]，已知秘密=[${snap.knownSecrets.join('；')}]${relSummary ? `，关系=[${relSummary}]` : ''}`;
    });
    for (const char of characters) {
      if (
        !char.isDraft ||
        latestSnapshots.has(char.id) ||
        (char.sourceChapterIndex !== null &&
          char.sourceChapterIndex !== undefined &&
          char.sourceChapterIndex > triggerChapterIndex)
      ) {
        continue;
      }
      let desc = '';
      try {
        const card = JSON.parse(char.coreCardV2Json) as { data?: { description?: unknown } };
        if (typeof card?.data?.description === 'string') {
          desc = card.data.description.trim();
        }
      } catch {
        desc = '';
      }
      snapshotLines.push(
        `- ${char.name}[草稿]：暂无动态快照${desc ? `，简介=${desc.slice(0, 120)}` : ''}`
      );
    }

    const allForeshadowing = repo
      .listForeshadowing()
      .filter((f) => f.plantedChapterIndex <= triggerChapterIndex);
    const openForeshadowing = allForeshadowing.filter(
      (f) => f.status === 'open' || f.status === 'hinted'
    );
    const recentlyResolved = allForeshadowing
      .filter(
        (f) =>
          f.status === 'resolved' &&
          f.resolvedChapterIndex !== null &&
          f.resolvedChapterIndex >= Math.max(1, triggerChapterIndex - 5) &&
          f.resolvedChapterIndex <= triggerChapterIndex
      );
    const foreshadowLines = [
      ...openForeshadowing.map(
        (f) =>
          `- [${f.importance}/${f.status}] 《${f.title}》（第${f.plantedChapterIndex}章埋下，最近提及第${f.lastReferencedChapter}章）：${f.description}`
      ),
      ...recentlyResolved.map(
        (f) =>
          `- [已回收·第${f.resolvedChapterIndex}章] 《${f.title}》：${f.description}`
      )
    ];

    const unlockedLore = repo
      .listLoreEntries()
      .filter((l) => l.enabled && l.unlockedChapterIndex <= triggerChapterIndex)
      .sort((a, b) => {
        if (a.constant !== b.constant) {
          return a.constant ? -1 : 1;
        }
        return b.unlockedChapterIndex - a.unlockedChapterIndex;
      })
      .slice(0, 25);
    const unlockedLoreBlock = unlockedLore
      .map(
        (l) =>
          `- [${l.category}${l.constant ? '/常驻' : ''}] 《${l.title}》：${l.content.slice(0, 180)}`
      )
      .join('\n');

    const upcomingChaptersBlock = targetChapters
      .map(
        (ch) =>
          `### 第 ${ch.chapterIndex} 章《${ch.title}》\n现有细纲：${ch.outlineBrief.trim() || '（空）'}`
      )
      .join('\n\n');

    const prompt = buildRollingReplanPrompt({
      genrePreset: book.genrePreset,
      worldRulesCompact: formatWorldRulesCompact(book.worldRulesJson),
      volumeIndex: volume.volumeIndex,
      volumeTitle: volume.title,
      targetChapterWords: book.targetChapterWords,
      volumeArcGoal: volume.arcGoal,
      transitionHook: extractTransitionHook(volume.outlineJson),
      triggerChapterIndex,
      arcSummariesBlock,
      recentSummariesAndTimeline,
      latestCharacterSnapshots: snapshotLines.join('\n'),
      foreshadowingLedgerBlock: foreshadowLines.join('\n'),
      unlockedLoreBlock,
      userInstruction: options.userInstruction ?? '',
      upcomingChaptersBlock
    });

    const response = await this.llm.generateStructuredJsonForRole('architect', {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: RollingReplanResultSchema,
      schemaName: 'rolling_outline_replanner',
      schemaDescription:
        'Proposed revisions to subsequent unwritten chapter outlines based on latest committed story state.',
      abortSignal: options.abortSignal,
      metadata: {
        bookId: book.id,
        agentRole: 'architect'
      }
    });

    const targetByIndex = new Map(targetChapters.map((ch) => [ch.chapterIndex, ch]));
    const seenIndices = new Set<number>();
    const skippedChapterIndices: number[] = [];
    const items: ReplanProposalItem[] = [];

    for (const rev of response.data.revisions) {
      const target = targetByIndex.get(rev.chapter_index);
      if (!target) {
        skippedChapterIndices.push(rev.chapter_index);
        continue;
      }
      if (seenIndices.has(rev.chapter_index)) {
        continue;
      }
      seenIndices.add(rev.chapter_index);

      const nextTitle = rev.title.trim();
      const nextBrief = rev.outline_brief.trim();
      if (
        nextTitle === target.title.trim() &&
        nextBrief === target.outlineBrief.trim()
      ) {
        continue;
      }

      items.push({
        chapterId: target.id,
        chapterIndex: target.chapterIndex,
        originalTitle: target.title,
        proposedTitle: nextTitle,
        originalOutlineBrief: target.outlineBrief,
        proposedOutlineBrief: nextBrief,
        changeReason: rev.change_reason.trim(),
        featuredCharacterNames: rev.featured_character_names,
        chapterHook: rev.chapter_hook,
        foreshadowingActions: rev.foreshadowing_actions,
        decision: 'pending'
      });
    }

    if (items.length === 0) {
      return {
        proposal: null,
        rationale: response.data.rationale.trim(),
        skippedChapterIndices,
        costUsd: response.costUsd
      };
    }

    items.sort((a, b) => a.chapterIndex - b.chapterIndex);
    const proposal = repo.upsertReplanProposal({
      id: randomUUID(),
      volumeId: volume.id,
      triggerChapterIndex,
      startChapterIndex: items[0]!.chapterIndex,
      endChapterIndex: items[items.length - 1]!.chapterIndex,
      rationale: response.data.rationale.trim(),
      itemsJson: JSON.stringify(items),
      status: 'pending'
    });

    return {
      proposal,
      rationale: proposal.rationale,
      skippedChapterIndices,
      costUsd: response.costUsd
    };
  }

  resolveProposal(
    repo: BookRepositoryPort,
    bookId: string,
    proposalId: string,
    decisions: readonly ResolveReplanDecision[]
  ): ResolveReplanOutput {
    return repo.transaction(() => {
      const proposal = repo.getReplanProposal(proposalId);
      if (!proposal) {
        throw new Error(`Replan proposal "${proposalId}" not found.`);
      }
      const volume = repo.getVolume(proposal.volumeId);
      if (!volume || volume.bookId !== bookId) {
        throw new Error(
          `Replan proposal "${proposalId}" does not belong to book "${bookId}".`
        );
      }

      const items = parseProposalItems(proposal.itemsJson);
      const itemByChapterId = new Map(items.map((item) => [item.chapterId, item]));
      const updatedChapters: ChapterRecord[] = [];
      const volumeArcPatches = new Map<
        number,
        {
          chapter_index: number;
          title: string;
          outline_brief: string;
          featured_character_names: string[];
          chapter_hook: string;
          foreshadowing_actions: ReplanProposalItem['foreshadowingActions'];
        }
      >();

      for (const decision of decisions) {
        const item = itemByChapterId.get(decision.chapterId);
        if (!item) {
          throw new Error(
            `Chapter "${decision.chapterId}" is not part of replan proposal "${proposalId}".`
          );
        }
        if (item.decision !== 'pending') {
          throw new Error(
            `第 ${item.chapterIndex} 章的修订建议已处理（当前状态：${item.decision}）。`
          );
        }

        if (decision.action === 'reject') {
          item.decision = 'rejected';
          continue;
        }

        const chapter = repo.getChapter(item.chapterId);
        if (!chapter || chapter.volumeId !== proposal.volumeId) {
          throw new Error(`Chapter "${item.chapterId}" no longer exists in this volume.`);
        }
        if (chapter.status !== 'planned' || chapter.activeVersionId) {
          throw new Error(
            `第 ${chapter.chapterIndex} 章已进入写作或定稿阶段（status=${chapter.status}），禁止应用滚动重规划覆写，请选择忽略。`
          );
        }
        const hasOutlineDrift =
          chapter.title.trim() !== item.originalTitle.trim() ||
          chapter.outlineBrief.trim() !== item.originalOutlineBrief.trim();
        if (hasOutlineDrift && !decision.forceOverwrite) {
          throw new Error(
            `第 ${chapter.chapterIndex} 章的标题或细纲在生成提案后已被手动修改，为避免覆盖最新修改，请确认差异后选择「覆盖采纳」或「忽略」。`
          );
        }

        const nextTitle = (decision.title ?? item.proposedTitle).trim();
        const nextBrief = (decision.outlineBrief ?? item.proposedOutlineBrief).trim();
        if (!nextTitle || !nextBrief) {
          throw new Error(`第 ${chapter.chapterIndex} 章修订后的标题和细纲均不能为空。`);
        }

        const updated = repo.updateChapter(chapter.id, {
          title: nextTitle,
          outlineBrief: nextBrief,
          // Reset stale beats so BeatPlanner generates beats matching the revised outline.
          beatsJson: '[]'
        });
        updatedChapters.push(updated);

        item.proposedTitle = nextTitle;
        item.proposedOutlineBrief = nextBrief;
        item.decision = 'applied';

        volumeArcPatches.set(chapter.chapterIndex, {
          chapter_index: chapter.chapterIndex,
          title: nextTitle,
          outline_brief: nextBrief,
          featured_character_names: item.featuredCharacterNames,
          chapter_hook: item.chapterHook,
          foreshadowing_actions: item.foreshadowingActions
        });
      }

      // Keep volume.outlineJson chapter array in sync when revisions are applied
      if (volumeArcPatches.size > 0) {
        let baseOutline: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(volume.outlineJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            baseOutline = parsed as Record<string, unknown>;
          }
        } catch {
          baseOutline = {};
        }
        if (Array.isArray(baseOutline.chapters)) {
          const existingList = baseOutline.chapters as Array<Record<string, unknown>>;
          const updatedList = existingList.map((entry) => {
            const idx =
              typeof entry.chapter_index === 'number' ? entry.chapter_index : null;
            const patch = idx !== null ? volumeArcPatches.get(idx) : undefined;
            return patch ? { ...entry, ...patch } : entry;
          });
          repo.updateVolume(volume.id, {
            outlineJson: JSON.stringify({
              ...baseOutline,
              chapters: updatedList
            })
          });
        }
      }

      const nextStatus = computeProposalStatus(items);
      const savedProposal = repo.upsertReplanProposal({
        ...proposal,
        itemsJson: JSON.stringify(items),
        status: nextStatus
      });

      return {
        proposal: savedProposal,
        updatedChapters
      };
    });
  }
}
