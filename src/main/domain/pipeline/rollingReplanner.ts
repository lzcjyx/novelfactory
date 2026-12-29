import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, LlmClientPort } from '@main/domain/ports';
import { buildRollingReplanPrompt } from '@main/domain/prompts';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import {
  RollingReplanResultSchema
} from '@shared/contracts/pipeline';
import { buildLongRangePlanningContext } from './planningContext';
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

function computeProposalIndexRange(
  items: readonly ReplanProposalItem[]
): { startChapterIndex: number; endChapterIndex: number } {
  let start = items[0]!.chapterIndex;
  let end = items[0]!.chapterIndex;
  for (const item of items) {
    if (item.chapterIndex < start) {
      start = item.chapterIndex;
    }
    const itemEnd =
      item.operation === 'merge' ? item.chapterIndex + 1 : item.chapterIndex;
    if (itemEnd > end) {
      end = itemEnd;
    }
  }
  return { startChapterIndex: start, endChapterIndex: end };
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

    const planningCtx = buildLongRangePlanningContext({
      repo,
      stateService: this.stateService,
      book,
      volume,
      anchorChapterIndex: triggerChapterIndex,
      includeTailProse: false,
      recentSummaryLimit: 6,
      timelineEventLimit: 10
    });

    const upcomingChaptersBlock = targetChapters
      .map(
        (ch) =>
          `### 第 ${ch.chapterIndex} 章《${ch.title}》\n现有细纲：${ch.outlineBrief.trim() || '（空）'}`
      )
      .join('\n\n');

    const prompt = buildRollingReplanPrompt({
      genrePreset: book.genrePreset,
      worldRulesCompact: planningCtx.worldRulesCompact,
      volumeIndex: volume.volumeIndex,
      volumeTitle: volume.title,
      targetChapterWords: book.targetChapterWords,
      volumeArcGoal: volume.arcGoal,
      transitionHook: planningCtx.transitionHook,
      triggerChapterIndex,
      arcSummariesBlock: planningCtx.arcSummariesBlock,
      recentSummariesAndTimeline: planningCtx.recentSummariesAndTimeline,
      latestCharacterSnapshots: planningCtx.activeCharacterSnapshots,
      foreshadowingLedgerBlock: planningCtx.foreshadowingLedgerBlock,
      unlockedLoreBlock: planningCtx.unlockedLoreBlock,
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
    const claimedIndices = new Set<number>();
    const skippedChapterIndices: number[] = [];
    const items: ReplanProposalItem[] = [];

    for (const rev of response.data.revisions) {
      const target = targetByIndex.get(rev.chapter_index);
      if (!target) {
        skippedChapterIndices.push(rev.chapter_index);
        continue;
      }
      if (claimedIndices.has(rev.chapter_index)) {
        skippedChapterIndices.push(rev.chapter_index);
        continue;
      }

      const operation = rev.operation ?? 'update';
      const nextTitle = rev.title.trim();
      const nextBrief = rev.outline_brief.trim();
      let mergeTarget: ChapterRecord | undefined;

      if (operation === 'split') {
        if (!rev.secondary_title?.trim() || !rev.secondary_outline_brief?.trim()) {
          skippedChapterIndices.push(rev.chapter_index);
          continue;
        }
      } else if (operation === 'merge') {
        mergeTarget = targetByIndex.get(rev.chapter_index + 1);
        if (!mergeTarget || claimedIndices.has(rev.chapter_index + 1)) {
          skippedChapterIndices.push(rev.chapter_index);
          continue;
        }
      } else if (
        operation === 'update' &&
        nextTitle === target.title.trim() &&
        nextBrief === target.outlineBrief.trim()
      ) {
        continue;
      }

      claimedIndices.add(rev.chapter_index);
      if (mergeTarget) {
        claimedIndices.add(mergeTarget.chapterIndex);
      }

      items.push({
        chapterId: target.id,
        chapterIndex: target.chapterIndex,
        operation,
        originalTitle: target.title,
        proposedTitle: nextTitle,
        originalOutlineBrief: target.outlineBrief,
        proposedOutlineBrief: nextBrief,
        changeReason: rev.change_reason.trim(),
        featuredCharacterNames: rev.featured_character_names,
        chapterHook: rev.chapter_hook,
        foreshadowingActions: rev.foreshadowing_actions,
        ...(operation === 'split'
          ? {
              secondaryTitle: rev.secondary_title!.trim(),
              secondaryOutlineBrief: rev.secondary_outline_brief!.trim(),
              secondaryChapterHook: rev.secondary_chapter_hook ?? '',
              secondaryFeaturedCharacterNames: rev.secondary_featured_character_names ?? [],
              secondaryForeshadowingActions: rev.secondary_foreshadowing_actions ?? []
            }
          : {}),
        ...(operation === 'merge' && mergeTarget
          ? {
              mergedChapterId: mergeTarget.id,
              secondaryOriginalTitle: mergeTarget.title,
              secondaryOriginalOutlineBrief: mergeTarget.outlineBrief
            }
          : {}),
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
    const range = computeProposalIndexRange(items);
    const proposal = repo.upsertReplanProposal({
      id: randomUUID(),
      volumeId: volume.id,
      triggerChapterIndex,
      startChapterIndex: range.startChapterIndex,
      endChapterIndex: range.endChapterIndex,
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
      let didStructuralShift = false;

      const loadVolumeOutlineChapters = (vol: { outlineJson: string }): {
        baseOutline: Record<string, unknown>;
        chaptersList: Array<Record<string, unknown>>;
      } => {
        let baseOutline: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(vol.outlineJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            baseOutline = parsed as Record<string, unknown>;
          }
        } catch {
          baseOutline = {};
        }
        const chaptersList = Array.isArray(baseOutline.chapters)
          ? (baseOutline.chapters.filter(
              (entry) => entry && typeof entry === 'object'
            ) as Array<Record<string, unknown>>)
          : [];
        return { baseOutline, chaptersList };
      };

      const assertCanShiftAfter = (afterChapterIndex: number): void => {
        const blocking = repo
          .listChaptersByBook(bookId)
          .filter(
            (ch) =>
              ch.chapterIndex > afterChapterIndex &&
              (ch.status !== 'planned' || Boolean(ch.activeVersionId))
          );
        if (blocking.length > 0) {
          const sample = blocking[0]!;
          throw new Error(
            `第 ${afterChapterIndex} 章之后的第 ${sample.chapterIndex} 章《${sample.title}》已进入写作或定稿阶段（status=${sample.status}），禁止顺延章号，请手动调整或忽略该结构建议。`
          );
        }
        if (!repo.shiftChapterIndicesAfter) {
          throw new Error('当前仓储实现不支持原子顺延章号。');
        }
      };

      const shiftVolumeOutlinesAndOtherProposals = (params: {
        afterChapterIndex: number;
        delta: 1 | -1;
        insertedEntry?: Record<string, unknown>;
        removedChapterIndex?: number;
      }): void => {
        const { afterChapterIndex, delta, insertedEntry, removedChapterIndex } = params;
        const allVols = repo.listVolumes(bookId);
        for (const v of allVols) {
          const { baseOutline, chaptersList } = loadVolumeOutlineChapters(v);
          let touched =
            v.id === volume.id &&
            (Boolean(insertedEntry) || removedChapterIndex !== undefined);
          const nextList: Array<Record<string, unknown>> = [];
          for (const entry of chaptersList) {
            if (
              removedChapterIndex !== undefined &&
              v.id === volume.id &&
              entry.chapter_index === removedChapterIndex
            ) {
              touched = true;
              continue;
            }
            if (
              typeof entry.chapter_index === 'number' &&
              entry.chapter_index > afterChapterIndex
            ) {
              touched = true;
              nextList.push({ ...entry, chapter_index: entry.chapter_index + delta });
            } else {
              nextList.push(entry);
            }
          }
          if (v.id === volume.id && insertedEntry) {
            nextList.push(insertedEntry);
          }
          if (touched) {
            nextList.sort((a, b) => {
              const ai = typeof a.chapter_index === 'number' ? a.chapter_index : 0;
              const bi = typeof b.chapter_index === 'number' ? b.chapter_index : 0;
              return ai - bi;
            });
            repo.updateVolume(v.id, {
              outlineJson: JSON.stringify({ ...baseOutline, chapters: nextList })
            });
          }
        }

        for (const other of items) {
          if (other.chapterIndex > afterChapterIndex) {
            other.chapterIndex += delta;
          }
        }

        const otherProposals = repo
          .listReplanProposals()
          .filter((p) => p.id !== proposal.id && p.status === 'pending');
        for (const otherProp of otherProposals) {
          const rawOtherItems = parseProposalItems(otherProp.itemsJson);
          let propChanged = false;
          const nextOtherItems: ReplanProposalItem[] = [];
          for (const oi of rawOtherItems) {
            if (
              delta === -1 &&
              removedChapterIndex !== undefined &&
              oi.chapterIndex === removedChapterIndex
            ) {
              propChanged = true;
              continue;
            }
            if (oi.chapterIndex > afterChapterIndex) {
              oi.chapterIndex += delta;
              propChanged = true;
            }
            nextOtherItems.push(oi);
          }
          if (propChanged) {
            if (nextOtherItems.length === 0) {
              repo.upsertReplanProposal({
                ...otherProp,
                itemsJson: '[]',
                status: 'rejected'
              });
            } else {
              nextOtherItems.sort((a, b) => a.chapterIndex - b.chapterIndex);
              const otherRange = computeProposalIndexRange(nextOtherItems);
              repo.upsertReplanProposal({
                ...otherProp,
                startChapterIndex: otherRange.startChapterIndex,
                endChapterIndex: otherRange.endChapterIndex,
                itemsJson: JSON.stringify(nextOtherItems)
              });
            }
          }
        }
      };

      const upsertVolumeArcEntry = (entryData: Record<string, unknown>): void => {
        const currentVol = repo.getVolume(volume.id);
        if (!currentVol) return;
        const { baseOutline, chaptersList } = loadVolumeOutlineChapters(currentVol);
        const targetIdx = entryData.chapter_index;
        let replaced = false;
        const nextList = chaptersList.map((entry) => {
          if (entry.chapter_index === targetIdx) {
            replaced = true;
            return { ...entry, ...entryData };
          }
          return entry;
        });
        if (!replaced) {
          nextList.push(entryData);
        }
        nextList.sort((a, b) => {
          const ai = typeof a.chapter_index === 'number' ? a.chapter_index : 0;
          const bi = typeof b.chapter_index === 'number' ? b.chapter_index : 0;
          return ai - bi;
        });
        repo.updateVolume(currentVol.id, {
          outlineJson: JSON.stringify({ ...baseOutline, chapters: nextList })
        });
      };

      // Process rejects -> updates -> ascending structural ops so shifting stays consistent.
      const orderedDecisions = [...decisions].sort((a, b) => {
        if (a.action === 'reject' && b.action !== 'reject') return -1;
        if (b.action === 'reject' && a.action !== 'reject') return 1;
        const ia = itemByChapterId.get(a.chapterId)?.chapterIndex ?? 0;
        const ib = itemByChapterId.get(b.chapterId)?.chapterIndex ?? 0;
        const aStruct = (itemByChapterId.get(a.chapterId)?.operation ?? 'update') !== 'update' ? 1 : 0;
        const bStruct = (itemByChapterId.get(b.chapterId)?.operation ?? 'update') !== 'update' ? 1 : 0;
        if (aStruct !== bStruct) return aStruct - bStruct;
        return ia - ib;
      });

      for (const decision of orderedDecisions) {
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
        const operation = item.operation ?? 'update';
        const hasOutlineDrift =
          chapter.title.trim() !== item.originalTitle.trim() ||
          chapter.outlineBrief.trim() !== item.originalOutlineBrief.trim();
        if (operation !== 'insert_after' && hasOutlineDrift && !decision.forceOverwrite) {
          throw new Error(
            `第 ${chapter.chapterIndex} 章的标题或细纲在生成提案后已被手动修改，为避免覆盖最新修改，请确认差异后选择「覆盖采纳」或「忽略」。`
          );
        }

        const nextTitle = (decision.title ?? item.proposedTitle).trim();
        const nextBrief = (decision.outlineBrief ?? item.proposedOutlineBrief).trim();
        if (!nextTitle || !nextBrief) {
          throw new Error(`第 ${chapter.chapterIndex} 章修订后的标题和细纲均不能为空。`);
        }

        if (operation === 'insert_after') {
          assertCanShiftAfter(chapter.chapterIndex);
          repo.shiftChapterIndicesAfter!(bookId, chapter.chapterIndex, 1);
          const insertedIndex = chapter.chapterIndex + 1;
          const created = repo.createChapter({
            id: randomUUID(),
            volumeId: volume.id,
            chapterIndex: insertedIndex,
            title: nextTitle,
            outlineBrief: nextBrief,
            chapterHook: item.chapterHook ?? '',
            featuredCharactersJson: JSON.stringify(item.featuredCharacterNames ?? []),
            foreshadowingActionsJson: JSON.stringify(item.foreshadowingActions ?? []),
            beatsJson: '[]',
            activeVersionId: null,
            status: 'planned',
            summaryShort: '',
            wordCount: 0
          });
          updatedChapters.push(created);
          item.proposedTitle = nextTitle;
          item.proposedOutlineBrief = nextBrief;
          item.insertedChapterId = created.id;
          item.decision = 'applied';
          didStructuralShift = true;

          shiftVolumeOutlinesAndOtherProposals({
            afterChapterIndex: chapter.chapterIndex,
            delta: 1,
            insertedEntry: {
              chapter_index: insertedIndex,
              title: nextTitle,
              outline_brief: nextBrief,
              featured_character_names: item.featuredCharacterNames,
              chapter_hook: item.chapterHook,
              foreshadowing_actions: item.foreshadowingActions
            }
          });
          continue;
        }

        if (operation === 'split') {
          const secondTitle = (item.secondaryTitle ?? '').trim();
          const secondBrief = (item.secondaryOutlineBrief ?? '').trim();
          if (!secondTitle || !secondBrief) {
            throw new Error(`第 ${chapter.chapterIndex} 章拆分建议缺少后半章标题或细纲。`);
          }
          assertCanShiftAfter(chapter.chapterIndex);
          const updatedFirst = repo.updateChapter(chapter.id, {
            title: nextTitle,
            outlineBrief: nextBrief,
            chapterHook: item.chapterHook ?? '',
            featuredCharactersJson: JSON.stringify(item.featuredCharacterNames ?? []),
            foreshadowingActionsJson: JSON.stringify(item.foreshadowingActions ?? []),
            beatsJson: '[]'
          });
          repo.shiftChapterIndicesAfter!(bookId, chapter.chapterIndex, 1);
          const secondIndex = chapter.chapterIndex + 1;
          const secondChars = item.secondaryFeaturedCharacterNames ?? [];
          const secondActions = item.secondaryForeshadowingActions ?? [];
          const createdSecond = repo.createChapter({
            id: randomUUID(),
            volumeId: volume.id,
            chapterIndex: secondIndex,
            title: secondTitle,
            outlineBrief: secondBrief,
            chapterHook: item.secondaryChapterHook ?? '',
            featuredCharactersJson: JSON.stringify(secondChars),
            foreshadowingActionsJson: JSON.stringify(secondActions),
            beatsJson: '[]',
            activeVersionId: null,
            status: 'planned',
            summaryShort: '',
            wordCount: 0
          });
          updatedChapters.push(updatedFirst, createdSecond);
          item.proposedTitle = nextTitle;
          item.proposedOutlineBrief = nextBrief;
          item.insertedChapterId = createdSecond.id;
          item.decision = 'applied';
          didStructuralShift = true;

          upsertVolumeArcEntry({
            chapter_index: chapter.chapterIndex,
            title: nextTitle,
            outline_brief: nextBrief,
            featured_character_names: item.featuredCharacterNames,
            chapter_hook: item.chapterHook,
            foreshadowing_actions: item.foreshadowingActions
          });
          shiftVolumeOutlinesAndOtherProposals({
            afterChapterIndex: chapter.chapterIndex,
            delta: 1,
            insertedEntry: {
              chapter_index: secondIndex,
              title: secondTitle,
              outline_brief: secondBrief,
              featured_character_names: secondChars,
              chapter_hook: item.secondaryChapterHook ?? '',
              foreshadowing_actions: secondActions
            }
          });
          continue;
        }

        if (operation === 'merge') {
          const nextChapter = repo.getChapterByIndex(chapter.chapterIndex + 1);
          if (!nextChapter || nextChapter.volumeId !== proposal.volumeId) {
            throw new Error(
              `第 ${chapter.chapterIndex + 1} 章不存在或不属于当前卷，无法与第 ${chapter.chapterIndex} 章合并。`
            );
          }
          if (item.mergedChapterId && nextChapter.id !== item.mergedChapterId) {
            throw new Error(
              `第 ${chapter.chapterIndex + 1} 章在生成提案后已发生变更，无法安全合章，请重新生成滚动重规划提案。`
            );
          }
          if (nextChapter.status !== 'planned' || nextChapter.activeVersionId) {
            throw new Error(
              `第 ${nextChapter.chapterIndex} 章已进入写作或定稿阶段（status=${nextChapter.status}），禁止合章。`
            );
          }
          const conflictingApply = orderedDecisions.find(
            (d) => d.chapterId === nextChapter.id && d.action === 'apply'
          );
          if (conflictingApply) {
            throw new Error(
              `第 ${chapter.chapterIndex} 章与第 ${nextChapter.chapterIndex} 章存在重叠的修订采纳（合章将移除第 ${nextChapter.chapterIndex} 章），请先忽略其中一项。`
            );
          }
          const hasNextDrift =
            (item.secondaryOriginalTitle !== undefined &&
              nextChapter.title.trim() !== item.secondaryOriginalTitle.trim()) ||
            (item.secondaryOriginalOutlineBrief !== undefined &&
              nextChapter.outlineBrief.trim() !== item.secondaryOriginalOutlineBrief.trim());
          if (hasNextDrift && !decision.forceOverwrite) {
            throw new Error(
              `待合并的第 ${nextChapter.chapterIndex} 章标题或细纲在生成提案后已被手动修改，为避免覆盖最新修改，请确认差异后选择「覆盖采纳」或「忽略」。`
            );
          }
          assertCanShiftAfter(nextChapter.chapterIndex);
          if (!repo.deleteChapter) {
            throw new Error('当前仓储实现不支持删除待合并章节。');
          }

          const removedIndex = nextChapter.chapterIndex;
          const updatedMerged = repo.updateChapter(chapter.id, {
            title: nextTitle,
            outlineBrief: nextBrief,
            chapterHook: item.chapterHook ?? '',
            featuredCharactersJson: JSON.stringify(item.featuredCharacterNames ?? []),
            foreshadowingActionsJson: JSON.stringify(item.foreshadowingActions ?? []),
            beatsJson: '[]'
          });
          repo.deleteChapter(nextChapter.id);
          repo.shiftChapterIndicesAfter!(bookId, removedIndex, -1);

          updatedChapters.push(updatedMerged);
          item.proposedTitle = nextTitle;
          item.proposedOutlineBrief = nextBrief;
          item.mergedChapterId = nextChapter.id;
          item.decision = 'applied';
          didStructuralShift = true;

          upsertVolumeArcEntry({
            chapter_index: chapter.chapterIndex,
            title: nextTitle,
            outline_brief: nextBrief,
            featured_character_names: item.featuredCharacterNames,
            chapter_hook: item.chapterHook,
            foreshadowing_actions: item.foreshadowingActions
          });
          shiftVolumeOutlinesAndOtherProposals({
            afterChapterIndex: removedIndex,
            delta: -1,
            removedChapterIndex: removedIndex
          });
          continue;
        }

        const updated = repo.updateChapter(chapter.id, {
          title: nextTitle,
          outlineBrief: nextBrief,
          chapterHook: item.chapterHook ?? '',
          featuredCharactersJson: JSON.stringify(item.featuredCharacterNames ?? []),
          foreshadowingActionsJson: JSON.stringify(item.foreshadowingActions ?? []),
          // Reset stale beats so BeatPlanner generates beats matching the revised outline.
          beatsJson: '[]'
        });
        updatedChapters.push(updated);

        item.proposedTitle = nextTitle;
        item.proposedOutlineBrief = nextBrief;
        item.decision = 'applied';

        upsertVolumeArcEntry({
          chapter_index: chapter.chapterIndex,
          title: nextTitle,
          outline_brief: nextBrief,
          featured_character_names: item.featuredCharacterNames,
          chapter_hook: item.chapterHook,
          foreshadowing_actions: item.foreshadowingActions
        });
      }

      const nextStatus = computeProposalStatus(items);
      const sortedItems = [...items].sort((a, b) => a.chapterIndex - b.chapterIndex);
      const savedProposal = repo.upsertReplanProposal({
        ...proposal,
        ...(didStructuralShift && sortedItems.length > 0
          ? computeProposalIndexRange(sortedItems)
          : {}),
        itemsJson: JSON.stringify(sortedItems),
        status: nextStatus
      });

      return {
        proposal: savedProposal,
        updatedChapters
      };
    });
  }
}
