import { randomUUID } from 'node:crypto';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type {
  LoreCandidateRecord,
  LoreCategory,
  ReplanProposalItem,
  ReplanProposalRecord,
  WorkshopChatMessage,
  WorkshopChatMode
} from '@shared/types/domain';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

export async function workshopChatImpl(params: {
  ctx: OpenedBookContext;
  modelRouter: ModelRouter;
  bookId: string;
  mode: WorkshopChatMode;
  chapterIndex: number;
  characterId?: string | null;
  messages: readonly WorkshopChatMessage[];
}): Promise<{ reply: string; modelUsed: string; costUsd: number }> {
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }
  const latestUserMsg = [...params.messages].reverse().find((m) => m.role === 'user');
  if (!latestUserMsg || !latestUserMsg.content.trim()) {
    throw new PipelineStateError('请输入对话内容。');
  }

  let systemPrompt = '';
  if (params.mode === 'character_interview') {
    if (!params.characterId) {
      throw new PipelineStateError('角色访谈模式必须指定一位角色。');
    }
    const char = params.ctx.repo.getCharacter(params.characterId);
    if (!char) {
      throw new PipelineStateError(`Character "${params.characterId}" not found.`);
    }
    const snap = params.ctx.repo.getLatestSnapshotBeforeChapter(
      char.id,
      Math.max(1, params.chapterIndex)
    );
    systemPrompt = [
      `你现在必须严格扮演小说《${book.title}》中的角色「${char.name}」与作者对戏访谈。`,
      '【防剧透铁律】你只知道截至当前章之前已发生的事，严禁剧透或提及后续章剧情。',
      `角色静态档案：${char.coreCardV2Json.slice(0, 2000)}`,
      snap
        ? `当前状态快照（第${snap.effectiveChapterIndex}章）：地点=${snap.location}，境界=${snap.powerRealm}，状态=${snap.physicalMentalStatus}，存活=${snap.isAlive ? '是' : '否'}，已知秘密=${snap.knownSecretsJson}`
        : '当前尚无动态状态快照。',
      '请全程用符合角色性格与口癖的第一人称口吻回答。'
    ].join('\n');
  } else {
    const foreshadow = params.ctx.repo
      .listForeshadowing()
      .filter((f) => f.status !== 'resolved')
      .slice(0, 12)
      .map((f) => `- [${f.importance}] 第${f.plantedChapterIndex}章《${f.title}》：${f.description}`)
      .join('\n');
    const lore = params.ctx.repo
      .listLoreEntries()
      .filter((l) => l.enabled && l.unlockedChapterIndex <= params.chapterIndex)
      .slice(0, 15)
      .map((l) => `- 《${l.title}》：${l.content.slice(0, 160)}`)
      .join('\n');
    const chapter = params.ctx.repo.getChapterByIndex(params.chapterIndex);
    let ragBlock = '';
    if (params.ctx.retriever?.retrieve) {
      try {
        const rag = await params.ctx.retriever.retrieve({
          queryText: latestUserMsg.content,
          currentChapterIndex: params.chapterIndex,
          excludeChapterIndices: [params.chapterIndex],
          topK: 4
        });
        if (rag.hits.length > 0) {
          ragBlock = rag.hits
            .map(
              (h) =>
                `- [第${h.chunk.chapterIndex}章/${h.chunk.sourceType}] ${h.chunk.chunkText.slice(0, 180)}`
            )
            .join('\n');
        }
      } catch {
        // Best-effort RAG context; never fail Workshop Chat if retrieval degrades.
      }
    }
    systemPrompt = [
      `你是小说《${book.title}》的资深剧情策划编辑（Workshop Chat 共创模式）。`,
      `当前参考章：第${params.chapterIndex}章${chapter ? `《${chapter.title}》 细纲：${chapter.outlineBrief}` : ''}`,
      `世界铁律：${book.worldRulesJson.slice(0, 1200)}`,
      lore ? `已解锁世界书：\n${lore}` : '',
      foreshadow ? `未回收伏笔：\n${foreshadow}` : '',
      ragBlock ? `远期记忆 RAG 召回：\n${ragBlock}` : '',
      '请结合上述设定给出犀利、具体、可落地的冲突、反转或对白建议。'
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const res = await params.modelRouter.generateTextForRole(
    params.mode === 'brainstorm' ? 'architect' : 'writer',
    {
      systemPrompt,
      messages: params.messages.slice(-12).map((m) => ({
        role: m.role,
        content: m.content
      })),
      temperature: params.mode === 'character_interview' ? 0.85 : 0.72,
      metadata: { bookId: params.bookId }
    }
  );
  return {
    reply: res.text.trim(),
    modelUsed: res.model,
    costUsd: res.costUsd
  };
}

export async function ghostCompleteProseImpl(params: {
  ctx: OpenedBookContext;
  modelRouter: ModelRouter;
  bookId: string;
  chapterId: string;
  prefixText: string;
}): Promise<{ completion: string; modelUsed: string; costUsd: number }> {
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }
  const chapter = params.ctx.repo.getChapter(params.chapterId);
  const tail = params.prefixText.slice(-1200).trim();
  if (!tail) {
    return { completion: '', modelUsed: 'noop', costUsd: 0 };
  }
  const res = await params.modelRouter.generateTextForRole('writer', {
    systemPrompt:
      '你是沉浸式续写助手。紧接用户光标前的最后一个字直接续写 1–2 句自然衔接的中文小说正文（35–90 字），严禁复述前文、严禁加引号说明或任何元话语。',
    userPrompt: `视角：${book.povMode}\n章节：${chapter ? `第${chapter.chapterIndex}章《${chapter.title}》` : '当前章'}\n光标前原文：\n${tail}`,
    maxOutputTokens: 160,
    temperature: 0.78,
    metadata: { bookId: params.bookId, chapterId: params.chapterId }
  });
  return {
    completion: res.text.trim(),
    modelUsed: res.model,
    costUsd: res.costUsd
  };
}

export function workshopCreateLoreCandidateImpl(params: {
  ctx: OpenedBookContext;
  bookId: string;
  chapterIndex: number;
  chapterId?: string | null;
  title: string;
  category?: LoreCategory;
  content: string;
}): LoreCandidateRecord {
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }
  const cleanTitle = params.title.trim();
  const cleanContent = params.content.trim();
  if (!cleanTitle || !cleanContent) {
    throw new PipelineStateError('待审词条标题和内容不能为空。');
  }
  const safeChapterIdx = Math.max(1, params.chapterIndex);
  return params.ctx.repo.upsertLoreCandidate({
    id: `lc-ws-${randomUUID().slice(0, 12)}`,
    kind: 'new',
    targetLoreId: null,
    appendKeysJson: '[]',
    similarityScore: null,
    similarLoreId: null,
    similarLoreTitle: null,
    similarityModel: null,
    category: params.category ?? 'rule',
    title: cleanTitle,
    keysJson: JSON.stringify([cleanTitle]),
    secondaryKeysJson: '[]',
    content: cleanContent,
    sourceChapterId: params.chapterId ?? null,
    sourceChapterIndex: safeChapterIdx,
    status: 'pending',
    resolvedLoreId: null,
    reviewNote: '来自 Workshop 共创对话一键沉淀'
  });
}

export function workshopCreateOutlineProposalImpl(params: {
  ctx: OpenedBookContext;
  bookId: string;
  chapterId: string;
  proposedOutlineBrief: string;
  changeReason?: string;
}): ReplanProposalRecord {
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }
  const chapter = params.ctx.repo.getChapter(params.chapterId);
  if (!chapter) {
    throw new PipelineStateError(`Chapter "${params.chapterId}" not found.`);
  }
  const cleanBrief = params.proposedOutlineBrief.trim();
  if (!cleanBrief) {
    throw new PipelineStateError('细纲修订内容不能为空。');
  }
  const item: ReplanProposalItem = {
    chapterId: chapter.id,
    chapterIndex: chapter.chapterIndex,
    operation: 'update',
    originalTitle: chapter.title,
    proposedTitle: chapter.title,
    originalOutlineBrief: chapter.outlineBrief,
    proposedOutlineBrief: cleanBrief.slice(0, 1500),
    changeReason: (params.changeReason ?? '来自 Workshop 共创对话一键沉淀').trim(),
    featuredCharacterNames: [],
    chapterHook: chapter.chapterHook ?? '',
    foreshadowingActions: [],
    decision: 'pending'
  };
  return params.ctx.repo.upsertReplanProposal({
    id: `rp-ws-${randomUUID().slice(0, 12)}`,
    volumeId: chapter.volumeId,
    triggerChapterIndex: chapter.chapterIndex,
    startChapterIndex: chapter.chapterIndex,
    endChapterIndex: chapter.chapterIndex,
    rationale: 'Workshop 共创对话沉淀细纲修订建议',
    itemsJson: JSON.stringify([item]),
    status: 'pending'
  });
}
