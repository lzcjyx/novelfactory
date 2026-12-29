import { randomUUID } from 'node:crypto';
import { IPC_CHANNELS } from '@shared/contracts/channels';
import {
  BatchReviewLoreCandidatesInputSchema,
  ChapterIdInputSchema,
  CharacterIdInputSchema,
  CheckLoreCandidateSimilaritiesInputSchema,
  DeleteCharacterDraftInputSchema,
  DeleteStyleSampleInputSchema,
  ExportV2InputSchema,
  ForceApproveChapterInputSchema,
  GenerateReplanInputSchema,
  ImportV2JsonInputSchema,
  ImportV2PngInputSchema,
  ListChaptersByVolumeInputSchema,
  ListLoreCandidatesInputSchema,
  ListReplanProposalsInputSchema,
  OpenBookInputSchema,
  PartialRewriteInputSchema,
  PausePipelineInputSchema,
  PipelineListRunsSchema,
  PipelineRunLookupSchema,
  PromoteCharacterDraftInputSchema,
  ReextractChapterStateInputSchema,
  ResolveReplanProposalInputSchema,
  ResumePipelineInputSchema,
  ReviewLoreCandidateInputSchema,
  RollbackChapterInputSchema,
  RunSingleChapterInputSchema,
  SaveHumanEditInputSchema,
  StartPipelineInputSchema,
  SwitchVersionInputSchema,
  TestLoreMatchInputSchema,
  TimelineListInputSchema,
  UpsertCharacterInputSchema,
  UpsertForeshadowingInputSchema,
  UpsertLoreInputSchema,
  UpsertStyleSampleInputSchema
} from '@shared/contracts/pipeline';
import type { IpcHandlerContext } from './handlerContext';

export function registerStudioAndCodexHandlers(ctx: IpcHandlerContext): void {
  const { handleSafe, requireWorkspace, requireModelRouter } = ctx;

  // Studio & chapter operations
  handleSafe(IPC_CHANNELS.CHAPTER_LIST_BY_VOLUME, (payload) => {
    const input = ListChaptersByVolumeInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.repo.listChaptersByVolume(input.volumeId);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_GET_DETAIL, (payload) => {
    const input = ChapterIdInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    const chapter = opened.repo.getChapter(input.chapterId);
    if (!chapter) {
      throw new Error(`Chapter "${input.chapterId}" not found.`);
    }
    const versions = opened.repo.listChapterVersions(input.chapterId);
    const activeVersion = chapter.activeVersionId
      ? opened.repo.getChapterVersion(chapter.activeVersionId)
      : null;
    return { chapter, activeVersion, versions };
  });
  handleSafe(IPC_CHANNELS.CHAPTER_LIST_VERSIONS, (payload) => {
    const input = ChapterIdInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.repo.listChapterVersions(input.chapterId);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_SAVE_HUMAN_EDIT, (payload) => {
    const input = SaveHumanEditInputSchema.parse(payload);
    const wm = requireWorkspace();
    const opened = wm.ensureOpened(input.bookId);
    const result = opened.repo.transaction(() => {
      if (opened.pipelineRunner.isBookLocked(input.bookId)) {
        throw new Error('当前有运行中的流水线任务，请先暂停或等待完成后再保存或应用正文修订。');
      }
      const existingChapter = opened.repo.getChapter(input.chapterId);
      if (!existingChapter) {
        throw new Error(`Chapter "${input.chapterId}" not found.`);
      }
      const priorActiveVersion =
        input.source === 'partial_regen' && existingChapter.activeVersionId
          ? opened.repo.getChapterVersion(existingChapter.activeVersionId)
          : null;
      const version = opened.repo.createChapterVersion({
        id: randomUUID(),
        chapterId: input.chapterId,
        source: input.source ?? 'human_edit',
        contentMd: input.contentMd,
        contextManifestJson: priorActiveVersion?.contextManifestJson ?? '{}',
        criticReportJson: null,
        modelUsed:
          input.source === 'partial_regen' && input.modelUsed
            ? input.modelUsed
            : 'human',
        tokenUsageJson: JSON.stringify(
          input.source === 'partial_regen' && input.tokenUsage
            ? input.tokenUsage
            : {
                promptTokens: 0,
                completionTokens: 0,
                reasoningTokens: 0,
                cachedTokens: 0,
                totalTokens: 0
              }
        )
      });
      opened.repo.setActiveChapterVersion(input.chapterId, version.id);
      const chapter = opened.repo.getChapter(input.chapterId);
      if (!chapter) {
        throw new Error(`Chapter "${input.chapterId}" not found.`);
      }
      return { chapter, version };
    });
    wm.notifyWebDavBookChanged?.(input.bookId);
    wm.syncBookIndex(input.bookId);
    return result;
  });
  handleSafe(IPC_CHANNELS.CHAPTER_SWITCH_VERSION, (payload) => {
    const input = SwitchVersionInputSchema.parse(payload);
    const wm = requireWorkspace();
    const opened = wm.ensureOpened(input.bookId);
    if (opened.pipelineRunner.isBookLocked(input.bookId)) {
      throw new Error('当前有运行中的流水线任务，请先暂停或等待完成后再切换章节版本。');
    }
    opened.repo.setActiveChapterVersion(input.chapterId, input.versionId);
    wm.syncBookIndex(input.bookId);
    const updated = opened.repo.getChapter(input.chapterId);
    if (!updated) {
      throw new Error(`Chapter "${input.chapterId}" not found.`);
    }
    return updated;
  });
  handleSafe(IPC_CHANNELS.CHAPTER_ROLLBACK_TO, (payload) => {
    const input = RollbackChapterInputSchema.parse(payload);
    return requireWorkspace().rollbackToChapter(input);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_FORCE_APPROVE, (payload) => {
    const input = ForceApproveChapterInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.pipelineRunner.forceApproveChapter(
      opened.repo,
      input.bookId,
      input.chapterId,
      input.runId
    );
  });
  handleSafe(IPC_CHANNELS.CHAPTER_RUN_SINGLE, async (payload) => {
    const input = RunSingleChapterInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.pipelineRunner.runSingleChapter({
      repo: opened.repo,
      bookId: input.bookId,
      chapterId: input.chapterId,
      startStage: input.startStage,
      humanFeedback: input.humanFeedback,
      options: input.options
    });
  });
  handleSafe(IPC_CHANNELS.CHAPTER_PARTIAL_REWRITE, async (payload) => {
    const input = PartialRewriteInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    const book = opened.repo.getBook(input.bookId);
    const chapter = opened.repo.getChapter(input.chapterId);
    if (!book || !chapter) {
      throw new Error('Book or chapter not found.');
    }
    if (input.selectionEnd <= input.selectionStart || input.selectionEnd > input.fullContentMd.length) {
      throw new Error('Invalid text selection bounds.');
    }
    if (!input.selectedText.trim()) {
      throw new Error('Selected text cannot be empty or whitespace only.');
    }
    const sliced = input.fullContentMd.slice(input.selectionStart, input.selectionEnd);
    if (sliced !== input.selectedText) {
      throw new Error('Selection offsets do not match selectedText; please re-select text and try again.');
    }

    const modeLabel =
      input.mode === 'polish'
        ? '精细润色（去 AI 味：保持原意与事件顺序，消除廉价套话、大纲腔与总结陈词，增强自然呼吸感与对白潜台词）'
        : input.mode === 'expand'
          ? '扩写展开（在不破坏上下文因果的前提下增加环境细节、动作拆解、心理微动作与潜台词）'
          : input.mode === 'tighten'
            ? '压缩节奏（保留全部核心信息、关键动作与伏笔线索，删去冗长形容、重复动作与拖沓过场，提升推进密度）'
            : input.mode === 'vivid'
              ? '增强画面感（强化五感锚点、空间光影与动作张力，把抽象情绪转化为具象可见的肢体与环境细节）'
              : '定向重写（严格依据作者指令重构选中段落）';

    let bannedList: string[] = [];
    try {
      const profile = JSON.parse(book.styleProfileJson) as { bannedPhrases?: unknown };
      if (Array.isArray(profile.bannedPhrases)) {
        bannedList = profile.bannedPhrases.filter((item): item is string => typeof item === 'string');
      }
    } catch {
      bannedList = [];
    }

    const beforeCtx = input.fullContentMd.slice(Math.max(0, input.selectionStart - 350), input.selectionStart);
    const afterCtx = input.fullContentMd.slice(
      input.selectionEnd,
      Math.min(input.fullContentMd.length, input.selectionEnd + 350)
    );

    const response = await requireModelRouter().generateTextForRole('writer', {
      systemPrompt: [
        '你是一位资深长篇小说修订编辑与执笔作家。',
        `必须严格保持叙事视角：${book.povMode}。`,
        bannedList.length > 0 ? `禁用 AI 套话黑名单：${bannedList.join('、')}。` : '',
        '只输出替换选中片段后的纯正文文本，绝不要包含解释、标题、前后文重复内容或 Markdown 代码围栏。'
      ]
        .filter(Boolean)
        .join('\n'),
      userPrompt: [
        `【章节】第${chapter.chapterIndex}章《${chapter.title}》`,
        `【任务模式】${modeLabel}`,
        input.instruction.trim() ? `【作者补充指令】${input.instruction.trim()}` : '',
        `【前文衔接（仅供语境参考，勿重复输出）】\n${beforeCtx || '（段首）'}`,
        `【需要改写的选中原文】\n${input.selectedText}`,
        `【后文衔接（仅供语境参考，勿重复输出）】\n${afterCtx || '（段尾）'}`,
        '请直接输出替换【需要改写的选中原文】的新文本：'
      ]
        .filter(Boolean)
        .join('\n\n'),
      metadata: {
        bookId: input.bookId,
        chapterId: input.chapterId,
        agentRole: 'writer'
      }
    });

    const rawRewritten = response.text.trim();
    const fenceMatch = !input.selectedText.includes('```')
      ? rawRewritten.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/)
      : null;
    const rewrittenText = fenceMatch ? fenceMatch[1]!.trim() : rawRewritten;

    return {
      rewrittenText,
      modelUsed: `${response.providerId}/${response.model}`,
      usage: response.usage,
      costUsd: response.costUsd
    };
  });
  handleSafe(IPC_CHANNELS.CHAPTER_REEXTRACT_STATE, (payload) => {
    const input = ReextractChapterStateInputSchema.parse(payload);
    return requireWorkspace().reextractChapterState(input);
  });

  // Codex, V2 character cards & ledgers
  handleSafe(IPC_CHANNELS.CHARACTER_LIST, (payload) => {
    const input = OpenBookInputSchema.parse(payload);
    return requireWorkspace().ensureOpened(input.bookId).repo.listCharacters();
  });
  handleSafe(IPC_CHANNELS.CHARACTER_UPSERT, (payload) =>
    requireWorkspace().upsertCharacter(UpsertCharacterInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.CHARACTER_PROMOTE_DRAFT, (payload) =>
    requireWorkspace().promoteCharacterDraft(
      PromoteCharacterDraftInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.CHARACTER_DELETE_DRAFT, (payload) =>
    requireWorkspace().deleteCharacterDraft(
      DeleteCharacterDraftInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.CHARACTER_GET_SNAPSHOTS, (payload) => {
    const input = CharacterIdInputSchema.parse(payload);
    return requireWorkspace()
      .ensureOpened(input.bookId)
      .repo.listCharacterSnapshots(input.characterId);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_IMPORT_V2_JSON, (payload) =>
    requireWorkspace().importCharacterV2Json(ImportV2JsonInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.CHARACTER_IMPORT_V2_PNG, (payload) =>
    requireWorkspace().importCharacterV2Png(ImportV2PngInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.CHARACTER_EXPORT_V2_JSON, (payload) =>
    requireWorkspace().exportCharacterV2Json(ExportV2InputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.CHARACTER_EXPORT_V2_PNG, (payload) =>
    requireWorkspace().exportCharacterV2Png(ExportV2InputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.LORE_LIST, (payload) => {
    const input = OpenBookInputSchema.parse(payload);
    return requireWorkspace().ensureOpened(input.bookId).repo.listLoreEntries();
  });
  handleSafe(IPC_CHANNELS.LORE_UPSERT, (payload) =>
    requireWorkspace().upsertLoreEntry(UpsertLoreInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.LORE_TEST_MATCH, (payload) =>
    requireWorkspace().testLoreMatch(TestLoreMatchInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.LORE_CANDIDATE_LIST, (payload) =>
    requireWorkspace().listLoreCandidates(
      ListLoreCandidatesInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.LORE_CANDIDATE_REVIEW, (payload) =>
    requireWorkspace().reviewLoreCandidate(
      ReviewLoreCandidateInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.LORE_CANDIDATE_BATCH_REVIEW, (payload) =>
    requireWorkspace().batchReviewLoreCandidates(
      BatchReviewLoreCandidatesInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.LORE_CANDIDATE_CHECK_SIMILARITY, (payload) =>
    requireWorkspace().checkLoreCandidateSimilarities(
      CheckLoreCandidateSimilaritiesInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.REPLAN_GENERATE, (payload) =>
    requireWorkspace().generateReplanProposal(
      GenerateReplanInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.REPLAN_LIST, (payload) =>
    requireWorkspace().listReplanProposals(
      ListReplanProposalsInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.REPLAN_RESOLVE, (payload) =>
    requireWorkspace().resolveReplanProposal(
      ResolveReplanProposalInputSchema.parse(payload)
    )
  );
  handleSafe(IPC_CHANNELS.FORESHADOWING_LIST, (payload) => {
    const input = OpenBookInputSchema.parse(payload);
    return requireWorkspace().ensureOpened(input.bookId).repo.listForeshadowing();
  });
  handleSafe(IPC_CHANNELS.FORESHADOWING_UPSERT, (payload) =>
    requireWorkspace().upsertForeshadowing(UpsertForeshadowingInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.TIMELINE_LIST, (payload) => {
    const input = TimelineListInputSchema.parse(payload);
    return requireWorkspace()
      .ensureOpened(input.bookId)
      .repo.listTimelineEvents(input.maxChapterIndex);
  });
  handleSafe(IPC_CHANNELS.STYLE_SAMPLE_LIST, (payload) => {
    const input = OpenBookInputSchema.parse(payload);
    return requireWorkspace().listStyleSamples(input.bookId);
  });
  handleSafe(IPC_CHANNELS.STYLE_SAMPLE_UPSERT, (payload) =>
    requireWorkspace().upsertStyleSample(UpsertStyleSampleInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.STYLE_SAMPLE_DELETE, (payload) =>
    requireWorkspace().deleteStyleSample(DeleteStyleSampleInputSchema.parse(payload))
  );

  // Batch pipeline runner
  handleSafe(IPC_CHANNELS.PIPELINE_START, async (payload) => {
    const input = StartPipelineInputSchema.parse(payload);
    return requireWorkspace().startPipelineWithBackup(input);
  });
  handleSafe(IPC_CHANNELS.PIPELINE_PAUSE, (payload) => {
    const input = PausePipelineInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.pipelineRunner.pauseRun(opened.repo, input.bookId, input.runId);
  });
  handleSafe(IPC_CHANNELS.PIPELINE_RESUME, async (payload) => {
    const input = ResumePipelineInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.pipelineRunner.resumeRun({
      repo: opened.repo,
      bookId: input.bookId,
      runId: input.runId,
      action: input.action,
      humanFeedback: input.humanFeedback,
      newBudgetLimitUsd: input.newBudgetLimitUsd,
      options: input.options
    });
  });
  handleSafe(IPC_CHANNELS.PIPELINE_GET_RUN, (payload) => {
    const input = PipelineRunLookupSchema.parse(payload);
    return requireWorkspace()
      .ensureOpened(input.bookId)
      .repo.getPipelineRun(input.runId);
  });
  handleSafe(IPC_CHANNELS.PIPELINE_LIST_RUNS, (payload) => {
    const input = PipelineListRunsSchema.parse(payload);
    return requireWorkspace()
      .ensureOpened(input.bookId)
      .repo.listPipelineRuns(input.volumeId);
  });
}
