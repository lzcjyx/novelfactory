import { randomUUID } from 'node:crypto';
import type { ClockPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { normalizeLoreTitleKey } from '@main/domain/pipeline';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import type {
  LoreCandidateRecord,
  LoreEntryRecord,
  LoreSimilarityCheckResult
} from '@shared/types/domain';
import type {
  BatchReviewLoreCandidatesInput,
  ReviewLoreCandidateInput
} from '@shared/contracts/pipeline';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

function parseKeysStrict(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new PipelineStateError('关键词字段必须为 JSON 字符串数组。');
    }
    return Array.from(
      new Set(
        parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      )
    );
  } catch (err) {
    if (err instanceof PipelineStateError) {
      throw err;
    }
    throw new PipelineStateError('关键词 JSON 格式无效。');
  }
}

function parseKeysSafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export async function reviewLoreCandidateImpl(
  ctx: OpenedBookContext,
  clock: ClockPort,
  input: ReviewLoreCandidateInput
): Promise<{
  candidate: LoreCandidateRecord;
  loreEntry: LoreEntryRecord | null;
}> {
  const existing = ctx.repo.getLoreCandidate(input.candidateId);
  if (!existing) {
    throw new PipelineStateError(
      `Lore candidate "${input.candidateId}" not found.`
    );
  }
  if (existing.status !== 'pending') {
    throw new PipelineStateError(
      `词条候选${formatCornerQuotedTitle(existing.title)}已审核（当前状态：${existing.status}）。`
    );
  }

  if (input.action === 'reject') {
    const rejected = ctx.repo.upsertLoreCandidate({
      id: existing.id,
      kind: existing.kind ?? 'new',
      targetLoreId: existing.targetLoreId ?? null,
      appendKeysJson: existing.appendKeysJson ?? '[]',
      similarityScore: existing.similarityScore ?? null,
      similarLoreId: existing.similarLoreId ?? null,
      similarLoreTitle: existing.similarLoreTitle ?? null,
      similarityModel: existing.similarityModel ?? null,
      category: existing.category,
      title: existing.title,
      keysJson: existing.keysJson,
      secondaryKeysJson: existing.secondaryKeysJson,
      content: existing.content,
      sourceChapterId: existing.sourceChapterId,
      sourceChapterIndex: existing.sourceChapterIndex,
      status: 'rejected',
      resolvedLoreId: null,
      reviewNote: input.reviewNote?.trim() ?? existing.reviewNote
    });
    return { candidate: rejected, loreEntry: null };
  }

  if (existing.kind === 'update' && !existing.targetLoreId && !input.mergeIntoLoreId) {
    throw new PipelineStateError(
      '目标正式词条不存在或已被删除，无法执行增补；请驳回该提案或手动新建词条。'
    );
  }

  const mergeTargetLoreId =
    existing.kind === 'update'
      ? existing.targetLoreId ?? input.mergeIntoLoreId ?? null
      : input.mergeIntoLoreId ?? null;

  if (mergeTargetLoreId) {
    const targetBefore = ctx.repo
      .listLoreEntries()
      .find((entry) => entry.id === mergeTargetLoreId);
    if (!targetBefore) {
      throw new PipelineStateError(
        '目标正式词条不存在或已被删除，无法执行增补；请驳回该提案或改用新建入库。'
      );
    }
    const additionContent = (input.content ?? existing.content).trim();
    if (!additionContent) {
      throw new PipelineStateError('增补内容不能为空。');
    }
    const extraKeysRaw =
      input.appendKeysJson !== undefined
        ? input.appendKeysJson
        : existing.kind === 'update'
          ? existing.appendKeysJson ?? '[]'
          : input.keysJson ?? existing.keysJson;
    const incomingExtraKeys = parseKeysStrict(extraKeysRaw);
    const existingTargetKeys = parseKeysStrict(targetBefore.keysJson);
    const mergedKeys = Array.from(
      new Set([
        ...existingTargetKeys,
        ...incomingExtraKeys.filter(
          (k) => !existingTargetKeys.some((ek) => ek.toLowerCase() === k.toLowerCase())
        )
      ])
    );
    const existingNorm = targetBefore.content.replace(/\s+/g, '');
    const addNorm = additionContent.replace(/\s+/g, '');
    const nextContent =
      addNorm && existingNorm.includes(addNorm)
        ? targetBefore.content
        : `${targetBefore.content.trimEnd()}\n\n【补充·${
            existing.sourceChapterIndex > 0
              ? `第${existing.sourceChapterIndex}章`
              : '人工审核'
          }】\n${additionContent}`;

    let nextMetaObj: Record<string, unknown> = {};
    try {
      const parsedMeta = JSON.parse(targetBefore.v2MetaJson || '{}');
      if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
        nextMetaObj = parsedMeta as Record<string, unknown>;
      }
    } catch {
      nextMetaObj = {};
    }
    const prevHistory = Array.isArray(nextMetaObj.appendHistory)
      ? nextMetaObj.appendHistory.slice(-19)
      : [];
    nextMetaObj.appendHistory = [
      ...prevHistory,
      {
        candidateId: existing.id,
        sourceChapterIndex: existing.sourceChapterIndex,
        at: clock.nowMs()
      }
    ];

    const chunks = await ctx.retriever.prepareTextChunks({
      sourceType: 'lore',
      sourceId: targetBefore.id,
      chapterIndex: targetBefore.unlockedChapterIndex,
      text: `${targetBefore.title}\n${nextContent}`,
      extraTerms: [
        targetBefore.title,
        ...mergedKeys,
        ...parseKeysStrict(targetBefore.secondaryKeysJson)
      ],
      bestEffortEmbedding: true
    });

    return ctx.repo.transaction(() => {
      const latestCand = ctx.repo.getLoreCandidate(existing.id);
      if (!latestCand || latestCand.status !== 'pending') {
        throw new PipelineStateError(
          `词条候选${formatCornerQuotedTitle(existing.title)}状态已变更，请刷新后重试。`
        );
      }
      const latestTarget = ctx.repo
        .listLoreEntries()
        .find((entry) => entry.id === mergeTargetLoreId);
      if (!latestTarget) {
        throw new PipelineStateError('目标正式词条不存在或已被删除，无法执行增补。');
      }
      const latestTargetKeys = parseKeysStrict(latestTarget.keysJson);
      const finalMergedKeys = Array.from(
        new Set([
          ...latestTargetKeys,
          ...incomingExtraKeys.filter(
            (k) => !latestTargetKeys.some((ek) => ek.toLowerCase() === k.toLowerCase())
          )
        ])
      );
      const finalContent =
        addNorm && latestTarget.content.replace(/\s+/g, '').includes(addNorm)
          ? latestTarget.content
          : `${latestTarget.content.trimEnd()}\n\n【补充·${
              existing.sourceChapterIndex > 0
                ? `第${existing.sourceChapterIndex}章`
                : '人工审核'
            }】\n${additionContent}`;
      const updatedLore = ctx.repo.upsertLoreEntry({
        ...latestTarget,
        keysJson: JSON.stringify(finalMergedKeys),
        content: finalContent,
        tokenEstimate: estimateTokenCount(finalContent),
        v2MetaJson: JSON.stringify(nextMetaObj)
      });
      if (chunks.length > 0 && updatedLore.enabled) {
        ctx.repo.deleteMemoryChunksBySource('lore', updatedLore.id);
        for (const chunk of chunks) {
          ctx.repo.upsertMemoryChunk(chunk);
        }
      }
      const mergedNoteBase = input.reviewNote?.trim() ?? existing.reviewNote;
      const mergeSuffix =
        existing.kind !== 'update'
          ? `已并入${formatCornerQuotedTitle(updatedLore.title)}`
          : '';
      const finalReviewNote =
        mergeSuffix && !mergedNoteBase.includes(mergeSuffix)
          ? mergedNoteBase
            ? `${mergedNoteBase} · ${mergeSuffix}`
            : mergeSuffix
          : mergedNoteBase;
      const candidate = ctx.repo.upsertLoreCandidate({
        id: existing.id,
        kind: existing.kind ?? 'new',
        targetLoreId: existing.targetLoreId ?? updatedLore.id,
        appendKeysJson: JSON.stringify(incomingExtraKeys),
        similarityScore: existing.similarityScore ?? null,
        similarLoreId: existing.similarLoreId ?? null,
        similarLoreTitle: existing.similarLoreTitle ?? null,
        similarityModel: existing.similarityModel ?? null,
        category: existing.kind === 'update' ? updatedLore.category : existing.category,
        title: existing.kind === 'update' ? updatedLore.title : existing.title,
        keysJson: existing.keysJson,
        secondaryKeysJson: existing.secondaryKeysJson,
        content: additionContent,
        sourceChapterId: existing.sourceChapterId,
        sourceChapterIndex: existing.sourceChapterIndex,
        status: 'approved',
        resolvedLoreId: updatedLore.id,
        reviewNote: finalReviewNote
      });
      return { candidate, loreEntry: updatedLore };
    });
  }

  const finalTitle = (input.title ?? existing.title).trim();
  const finalCategory = input.category ?? existing.category;
  const finalKeysJson = input.keysJson ?? existing.keysJson;
  const finalSecondaryKeysJson =
    input.secondaryKeysJson ?? existing.secondaryKeysJson;
  const finalContent = (input.content ?? existing.content).trim();
  if (!finalTitle) {
    throw new PipelineStateError('词条标题不能为空。');
  }
  if (!finalContent) {
    throw new PipelineStateError('词条内容不能为空。');
  }
  const finalConstant = input.constant ?? false;
  const finalSelective = input.selective ?? true;
  const finalInsertionOrder = input.insertionOrder ?? 100;
  const finalUnlockedChapterIndex =
    input.unlockedChapterIndex ?? existing.sourceChapterIndex;

  const primaryKeys = parseKeysStrict(finalKeysJson);
  const secondaryKeys = parseKeysStrict(finalSecondaryKeysJson);
  const normalizedTitleKey = normalizeLoreTitleKey(finalTitle);
  const isDuplicateTitle = (existingTitle: string): boolean => {
    if (normalizedTitleKey) {
      return normalizeLoreTitleKey(existingTitle) === normalizedTitleKey;
    }
    return existingTitle.trim().toLowerCase() === finalTitle.toLowerCase();
  };

  const hasDupBeforeAsync = ctx.repo
    .listLoreEntries()
    .some((entry) => isDuplicateTitle(entry.title));
  if (hasDupBeforeAsync) {
    throw new PipelineStateError(
      `正式世界书中已存在同名词条${formatCornerQuotedTitle(finalTitle)}，请修改标题后再批准或驳回该候选。`
    );
  }

  const loreId = randomUUID();
  const chunks = await ctx.retriever.prepareTextChunks({
    sourceType: 'lore',
    sourceId: loreId,
    chapterIndex: finalUnlockedChapterIndex,
    text: `${finalTitle}\n${finalContent}`,
    extraTerms: [finalTitle, ...primaryKeys, ...secondaryKeys],
    bestEffortEmbedding: true
  });

  return ctx.repo.transaction(() => {
    const latest = ctx.repo.getLoreCandidate(existing.id);
    if (!latest || latest.status !== 'pending') {
      throw new PipelineStateError(
        `词条候选${formatCornerQuotedTitle(existing.title)}状态已变更，请刷新后重试。`
      );
    }
    const hasDup = ctx.repo
      .listLoreEntries()
      .some((entry) => isDuplicateTitle(entry.title));
    if (hasDup) {
      throw new PipelineStateError(
        `正式世界书中已存在同名词条${formatCornerQuotedTitle(finalTitle)}，请修改标题后再批准或驳回该候选。`
      );
    }

    const loreEntry = ctx.repo.upsertLoreEntry({
      id: loreId,
      category: finalCategory,
      title: finalTitle,
      keysJson: JSON.stringify(primaryKeys.length > 0 ? primaryKeys : [finalTitle]),
      secondaryKeysJson: JSON.stringify(secondaryKeys),
      content: finalContent,
      constant: finalConstant,
      selective: finalSelective,
      insertionOrder: finalInsertionOrder,
      tokenEstimate: estimateTokenCount(finalContent),
      unlockedChapterIndex: finalUnlockedChapterIndex,
      enabled: true,
      ownerCharacterId: null,
      v2MetaJson: JSON.stringify({
        source: 'lore_candidate',
        sourceChapterIndex: existing.sourceChapterIndex
      })
    });

    if (chunks.length > 0) {
      ctx.repo.deleteMemoryChunksBySource('lore', loreEntry.id);
      for (const chunk of chunks) {
        ctx.repo.upsertMemoryChunk(chunk);
      }
    }

    const candidate = ctx.repo.upsertLoreCandidate({
      id: existing.id,
      kind: existing.kind ?? 'new',
      targetLoreId: existing.targetLoreId ?? null,
      appendKeysJson: existing.appendKeysJson ?? '[]',
      similarityScore: existing.similarityScore ?? null,
      similarLoreId: existing.similarLoreId ?? null,
      similarLoreTitle: existing.similarLoreTitle ?? null,
      similarityModel: existing.similarityModel ?? null,
      category: finalCategory,
      title: finalTitle,
      keysJson: loreEntry.keysJson,
      secondaryKeysJson: loreEntry.secondaryKeysJson,
      content: finalContent,
      sourceChapterId: existing.sourceChapterId,
      sourceChapterIndex: existing.sourceChapterIndex,
      status: 'approved',
      resolvedLoreId: loreEntry.id,
      reviewNote: input.reviewNote?.trim() ?? existing.reviewNote
    });

    return { candidate, loreEntry };
  });
}

export async function checkLoreCandidateSimilaritiesImpl(
  ctx: OpenedBookContext,
  threshold?: number
): Promise<LoreSimilarityCheckResult> {
  if (!ctx.retriever.hasEmbeddingClient()) {
    return {
      mode: 'fts_fallback',
      checkedCount: 0,
      flaggedCount: 0,
      notice: '当前未启用 Embedding（Mode B），已跳过语义相似度去重检测；审核主流程不受影响。',
      candidates: ctx.repo.listLoreCandidates()
    };
  }

  const pendingNew = ctx.repo
    .listLoreCandidates('pending')
    .filter((c) => (c.kind ?? 'new') === 'new');

  if (pendingNew.length === 0) {
    return {
      mode: 'hybrid',
      checkedCount: 0,
      flaggedCount: 0,
      notice: '当前没有待审核的新增候选词条。',
      candidates: ctx.repo.listLoreCandidates()
    };
  }

  const simResult = await ctx.retriever.checkSimilarFormalLore(
    pendingNew.map((c) => ({
      title: c.title,
      content: c.content,
      keys: parseKeysSafe(c.keysJson)
    })),
    {
      threshold,
      embedMissingFormalLore: true
    }
  );

  if (simResult.degraded) {
    const enabledLoreIds = new Set(
      ctx.repo.listLoreEntries().filter((e) => e.enabled).map((e) => e.id)
    );
    const retainedFlags = pendingNew.filter(
      (c) =>
        c.similarityScore !== null &&
        c.similarityScore !== undefined &&
        c.similarLoreId &&
        enabledLoreIds.has(c.similarLoreId)
    ).length;
    return {
      mode: 'hybrid',
      degraded: true,
      checkedCount: 0,
      flaggedCount: retainedFlags,
      notice: `Embedding 语义查重调用失败，已安全降级并保留原有查重标记${simResult.reason ? `（${simResult.reason}）` : ''}；审核主流程不受影响。`,
      candidates: ctx.repo.listLoreCandidates()
    };
  }

  let flaggedCount = 0;
  ctx.repo.transaction(() => {
    for (let i = 0; i < pendingNew.length; i += 1) {
      const cand = pendingNew[i]!;
      const latest = ctx.repo.getLoreCandidate(cand.id);
      if (!latest || latest.status !== 'pending' || (latest.kind ?? 'new') !== 'new') {
        continue;
      }
      const match = simResult.matches[i] ?? null;
      if (match) {
        flaggedCount += 1;
      }
      ctx.repo.upsertLoreCandidate({
        ...latest,
        similarityScore: match ? match.score : null,
        similarLoreId: match ? match.loreId : null,
        similarLoreTitle: match ? match.title : null,
        similarityModel: match ? match.model : null
      });
    }
  });

  return {
    mode: 'hybrid',
    degraded: false,
    checkedCount: pendingNew.length,
    flaggedCount,
    notice:
      flaggedCount > 0
        ? `已完成语义查重，发现 ${flaggedCount} 条候选疑似与正式词条重复。`
        : `已完成语义查重（检测 ${pendingNew.length} 条），未发现高相似度重复词条。`,
    candidates: ctx.repo.listLoreCandidates()
  };
}

export async function batchReviewLoreCandidatesImpl(
  ctx: OpenedBookContext,
  clock: ClockPort,
  input: BatchReviewLoreCandidatesInput
): Promise<{
  reviewedCount: number;
  createdLoreCount: number;
  skipped: Array<{ candidateId: string; reason: string }>;
}> {
  const uniqueIds = Array.from(new Set(input.candidateIds));
  let reviewedCount = 0;
  let createdLoreCount = 0;
  const skipped: Array<{ candidateId: string; reason: string }> = [];

  for (const candidateId of uniqueIds) {
    try {
      if (input.action === 'approve') {
        const existing = ctx.repo.getLoreCandidate(candidateId);
        if (
          existing &&
          existing.status === 'pending' &&
          (existing.kind ?? 'new') === 'new' &&
          existing.similarityScore !== null &&
          existing.similarityScore !== undefined &&
          existing.similarLoreId &&
          existing.similarLoreTitle
        ) {
          const targetStillActive = ctx.repo
            .listLoreEntries()
            .some((e) => e.id === existing.similarLoreId && e.enabled);
          if (targetStillActive) {
            skipped.push({
              candidateId,
              reason: `疑似与${formatCornerQuotedTitle(existing.similarLoreTitle)}重复（${Math.round(existing.similarityScore * 100)}%），请单独审核或转为增补。`
            });
            continue;
          }
        }
      }
      const res = await reviewLoreCandidateImpl(ctx, clock, {
        bookId: input.bookId,
        candidateId,
        action: input.action,
        reviewNote: input.reviewNote
      });
      reviewedCount += 1;
      if (res.loreEntry && (res.candidate.kind ?? 'new') === 'new') {
        createdLoreCount += 1;
      }
    } catch (err) {
      skipped.push({
        candidateId,
        reason: err instanceof Error ? err.message : String(err)
      });
    }
  }

  return { reviewedCount, createdLoreCount, skipped };
}
