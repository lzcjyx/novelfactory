import { randomUUID } from 'node:crypto';
import { ipcMain, type WebContents } from 'electron';
import {
  AI_RUNTIME_SETTINGS_KEY,
  AiRuntimeSettingsSchema,
  resolveAiRuntimeSettings,
  supportsEmbeddings
} from '@shared/contracts/ai';
import { IPC_CHANNELS } from '@shared/contracts/channels';
import {
  AddBannedPhraseInputSchema,
  AdoptChapterSwipeInputSchema,
  AgentRouteConfigSchema,
  ApplyPromptPresetInputSchema,
  ApproveMasterOutlineInputSchema,
  ApproveVolumeInputSchema,
  AuditConsistencyInputSchema,
  BatchReviewLoreCandidatesInputSchema,
  BookBackupListInputSchema,
  BookCreateBackupInputSchema,
  BookRestoreBackupInputSchema,
  CancelVectorIndexRebuildInputSchema,
  ChapterIdInputSchema,
  CharacterIdInputSchema,
  CheckLoreCandidateSimilaritiesInputSchema,
  CommitVolumeChaptersInputSchema,
  CreateBookInputSchema,
  CreateChapterInputSchema,
  CreateVolumeInputSchema,
  DeconstructNarrativeDnaInputSchema,
  DeleteCharacterDraftInputSchema,
  DeleteProviderInputSchema,
  DeleteStyleSampleInputSchema,
  DeleteUniqueItemInputSchema,
  ExportBookArchiveInputSchema,
  ExportCharacterV3JsonInputSchema,
  ExportGitMirrorInputSchema,
  ExportManuscriptInputSchema,
  ExportV2InputSchema,
  ForceApproveChapterInputSchema,
  GenerateBlueprintInputSchema,
  GenerateChapterSwipesInputSchema,
  GenerateReplanInputSchema,
  GenerateVolumeChaptersInputSchema,
  GhostCompleteProseInputSchema,
  ImportBookArchiveInputSchema,
  ImportBookFromTextInputSchema,
  ImportCharacterV3JsonInputSchema,
  ImportStyleSkillPackJsonInputSchema,
  ImportV2JsonInputSchema,
  ImportV2PngInputSchema,
  ListChaptersByVolumeInputSchema,
  ListLoreCandidatesInputSchema,
  ListModelsInputSchema,
  ListPromptHistoryInputSchema,
  ListPromptTemplatesInputSchema,
  ListReplanProposalsInputSchema,
  ListUniqueItemsInputSchema,
  McpStartInputSchema,
  MountStyleSkillPackInputSchema,
  OpenBookInputSchema,
  OpenExistingBookInputSchema,
  PackIdInputSchema,
  PartialRewriteInputSchema,
  PausePipelineInputSchema,
  PipelineListRunsSchema,
  PipelineRunLookupSchema,
  PreviewBookImportInputSchema,
  PromoteCharacterDraftInputSchema,
  ProviderConfigInputSchema,
  ReplaceAcrossChaptersInputSchema,
  ResetPromptTemplateInputSchema,
  ResolveReplanProposalInputSchema,
  ResumePipelineInputSchema,
  RevealPathInputSchema,
  ReviewLoreCandidateInputSchema,
  RollbackChapterInputSchema,
  RollbackPromptTemplateInputSchema,
  RunSingleChapterInputSchema,
  SaveEmbeddingBindingInputSchema,
  SaveHumanEditInputSchema,
  SavePricingInputSchema,
  SavePromptTemplateInputSchema,
  SearchAcrossChaptersInputSchema,
  SelectArchivePathInputSchema,
  SelectBookFileInputSchema,
  SelectFolderInputSchema,
  SelectTextFilesInputSchema,
  SetDefaultBooksDirInputSchema,
  StartPipelineInputSchema,
  StyleAuditV2InputSchema,
  SwitchVersionInputSchema,
  TestConnectionInputSchema,
  TestLoreMatchInputSchema,
  TimelineListInputSchema,
  UpdateBookInputSchema,
  UpdateChapterOutlineInputSchema,
  UpdateMasterOutlineInputSchema,
  UpdateVolumeInputSchema,
  UpsertCharacterInputSchema,
  UpsertForeshadowingInputSchema,
  UpsertStyleSampleInputSchema,
  UpsertUniqueItemInputSchema,
  VolumePacingInputSchema,
  AnfSkillExportInputSchema,
  AnfSkillImportInputSchema,
  BatchImportResultJsonlInputSchema,
  BatchJobExportInputSchema,
  ImageGenAssetInputSchema,
  OffPeakScheduleRunInputSchema,
  OptionalBookIdInputSchema,
  SeriesIdInputSchema,
  SeriesLinkBookInputSchema,
  SeriesSyncEntitiesInputSchema,
  ExportCharacterCharxInputSchema,
  ImportCharacterCharxInputSchema,
  SeriesUnlinkBookInputSchema,
  SeriesUpsertInputSchema,
  SetCharacterAvatarInputSchema,
  SwapChapterOrderInputSchema,
  UpdateCharacterRelationshipInputSchema,
  UpdateCharacterSnapshotMetaInputSchema,
  WebDavSaveConfigInputSchema,
  WebDavUploadBookInputSchema,
  WorkshopChatSendInputSchema,
  WorkshopCreateLoreCandidateInputSchema,
  WorkshopCreateOutlineProposalInputSchema,
  UpsertLoreInputSchema,
  UsageFilterInputSchema,
  VectorIndexStatusInputSchema,
  RebuildVectorIndexInputSchema,
  ReextractChapterStateInputSchema,
  WindowSetThemeInputSchema,
  type PipelineStreamEvent
} from '@shared/contracts/pipeline';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import { redactSecrets } from '@main/infra/security/logRedactor';
import type { HealthService } from '@main/app/healthService';
import type { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';

export interface IpcServices {
  healthService: HealthService;
  workspaceManager?: BookWorkspaceManager;
  globalRepo?: GlobalRepositoryPort;
  modelRouter?: ModelRouter;
  selectFolder?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectBookFile?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectTextFiles?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{
    canceled: boolean;
    files: Array<{ fileName: string; content: string; byteLength: number }>;
  }>;
  selectArchiveSavePath?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectArchiveOpenPath?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  revealPath?: (targetPath: string) => Promise<void> | void;
  setWindowTheme?: (theme: 'dark' | 'light') => void;
  renderHtmlToPdf?: (html: string) => Promise<Buffer>;
  autoUpdateService?: {
    getStatus: () => import('@shared/types/domain').AppUpdateStatus;
    checkForUpdates: () => Promise<import('@shared/types/domain').AppUpdateStatus>;
    quitAndInstall: () => Promise<{ ok: boolean; message: string }>;
  };
}

import type { VectorIndexRebuildProgressEvent } from '@shared/types/domain';

export function createVectorIndexProgressBroadcaster(
  getTargets: () => readonly WebContents[]
): (event: VectorIndexRebuildProgressEvent) => void {
  return (event) => {
    for (const target of getTargets()) {
      if (!target.isDestroyed()) {
        try {
          target.send(IPC_CHANNELS.BOOK_VECTOR_INDEX_PROGRESS, event);
        } catch {
          // Window may close between isDestroyed() and send()
        }
      }
    }
  };
}

export function createPipelineBroadcaster(
  getTargets: () => readonly WebContents[]
): (event: PipelineStreamEvent) => void {
  return (event) => {
    for (const target of getTargets()) {
      if (!target.isDestroyed()) {
        try {
          target.send(IPC_CHANNELS.PIPELINE_EVENT, event);
        } catch {
          // Window may close between isDestroyed() and send()
        }
      }
    }
  };
}

/**
 * Registers all main-process IPC handlers with strict Zod boundary validation
 * and secret redaction on error paths.
 */
export function registerIpcHandlers(services: IpcServices): void {
  const getSecrets = (): string[] => {
    if (!services.globalRepo) {
      return [];
    }
    try {
      return services.globalRepo
        .listProviders()
        .map((meta) => {
          try {
            return services.globalRepo?.getDecryptedProvider(meta.id)?.apiKey;
          } catch {
            return null;
          }
        })
        .filter((key): key is string => Boolean(key));
    } catch {
      return [];
    }
  };

  const handleSafe = (
    channel: string,
    handler: (payload: unknown) => unknown | Promise<unknown>
  ): void => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (_event, payload: unknown) => {
      try {
        return await handler(payload);
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const safeMessage = redactSecrets(raw, getSecrets());
        const sanitized = new Error(safeMessage);
        if (err instanceof Error && err.name) {
          sanitized.name = err.name;
        }
        throw sanitized;
      }
    });
  };

  const requireWorkspace = (): BookWorkspaceManager => {
    if (!services.workspaceManager) {
      throw new Error('BookWorkspaceManager is not initialized.');
    }
    return services.workspaceManager;
  };

  const requireGlobalRepo = (): GlobalRepositoryPort => {
    if (!services.globalRepo) {
      throw new Error('GlobalRepository is not initialized.');
    }
    return services.globalRepo;
  };

  const requireModelRouter = (): ModelRouter => {
    if (!services.modelRouter) {
      throw new Error('ModelRouter is not initialized.');
    }
    return services.modelRouter;
  };

  // Diagnostics & local storage / shell integration
  handleSafe(IPC_CHANNELS.HEALTH_PING, (payload) =>
    services.healthService.ping(payload as { clientTime: number })
  );
  handleSafe(IPC_CHANNELS.APP_INFO, () => services.healthService.getAppInfo());
  handleSafe(IPC_CHANNELS.STORAGE_GET_INFO, () => requireWorkspace().getStorageInfo());
  handleSafe(IPC_CHANNELS.STORAGE_SET_DEFAULT_DIR, (payload) => {
    const input = SetDefaultBooksDirInputSchema.parse(payload);
    return requireWorkspace().setDefaultBooksRootDir(input.dirPath);
  });
  handleSafe(IPC_CHANNELS.DIALOG_SELECT_FOLDER, async (payload) => {
    const input = SelectFolderInputSchema.parse(payload);
    if (!services.selectFolder) {
      throw new Error('Folder picker dialog is not available in this environment.');
    }
    return services.selectFolder(input);
  });
  handleSafe(IPC_CHANNELS.DIALOG_SELECT_BOOK_FILE, async (payload) => {
    const input = SelectBookFileInputSchema.parse(payload);
    if (!services.selectBookFile) {
      throw new Error('File picker dialog is not available in this environment.');
    }
    return services.selectBookFile(input);
  });
  handleSafe(IPC_CHANNELS.DIALOG_SELECT_TEXT_FILES, async (payload) => {
    const input = SelectTextFilesInputSchema.parse(payload);
    if (!services.selectTextFiles) {
      throw new Error('Text file picker dialog is not available in this environment.');
    }
    return services.selectTextFiles(input);
  });
  handleSafe(IPC_CHANNELS.DIALOG_SELECT_ARCHIVE_SAVE, async (payload) => {
    const input = SelectArchivePathInputSchema.parse(payload);
    if (!services.selectArchiveSavePath) {
      throw new Error('Archive save dialog is not available in this environment.');
    }
    return services.selectArchiveSavePath(input);
  });
  handleSafe(IPC_CHANNELS.DIALOG_SELECT_ARCHIVE_OPEN, async (payload) => {
    const input = SelectArchivePathInputSchema.parse(payload);
    if (!services.selectArchiveOpenPath) {
      throw new Error('Archive open dialog is not available in this environment.');
    }
    return services.selectArchiveOpenPath(input);
  });
  handleSafe(IPC_CHANNELS.SHELL_REVEAL_PATH, async (payload) => {
    const input = RevealPathInputSchema.parse(payload);
    if (!requireWorkspace().isAllowedRevealPath(input.path)) {
      throw new Error('出于安全限制，仅允许打开已注册的书籍目录或应用数据目录。');
    }
    if (!services.revealPath) {
      throw new Error('File explorer integration is not available in this environment.');
    }
    await services.revealPath(input.path);
    return { ok: true as const };
  });
  handleSafe(IPC_CHANNELS.WINDOW_SET_THEME, (payload) => {
    const input = WindowSetThemeInputSchema.parse(payload);
    services.setWindowTheme?.(input.theme);
    return { ok: true as const };
  });

  // Book workspace
  handleSafe(IPC_CHANNELS.BOOK_LIST, () => requireWorkspace().listBooks());
  handleSafe(IPC_CHANNELS.BOOK_CREATE, (payload) =>
    requireWorkspace().createBook(CreateBookInputSchema.parse(payload))
  );
  handleSafe(IPC_CHANNELS.BOOK_OPEN, (payload) => {
    const input = OpenBookInputSchema.parse(payload);
    return requireWorkspace().openBook(input.bookId);
  });
  handleSafe(IPC_CHANNELS.BOOK_OPEN_EXISTING, (payload) => {
    const input = OpenExistingBookInputSchema.parse(payload);
    return requireWorkspace().openExistingBook(input.path);
  });
  handleSafe(IPC_CHANNELS.BOOK_PREVIEW_IMPORT, (payload) => {
    const input = PreviewBookImportInputSchema.parse(payload);
    return requireWorkspace().previewBookImport(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_IMPORT_REVERSE, (payload) => {
    const input = ImportBookFromTextInputSchema.parse(payload);
    return requireWorkspace().importBookFromText(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_AUDIT_CONSISTENCY, (payload) => {
    const input = AuditConsistencyInputSchema.parse(payload);
    return requireWorkspace().auditConsistency(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_GET_STATE, (payload) => {
    const input = OpenBookInputSchema.parse(payload);
    return requireWorkspace().getBookState(input.bookId);
  });
  handleSafe(IPC_CHANNELS.BOOK_UPDATE, (payload) => {
    const input = UpdateBookInputSchema.parse(payload);
    const wm = requireWorkspace();
    const ctx = wm.ensureOpened(input.bookId);
    let nextStyleProfileJson: string | undefined;
    if (input.styleProfile !== undefined) {
      const currentBook = ctx.repo.getBook(input.bookId);
      let existingProfile: Record<string, unknown> = {};
      if (currentBook?.styleProfileJson) {
        try {
          const parsed = JSON.parse(currentBook.styleProfileJson);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            existingProfile = parsed as Record<string, unknown>;
          }
        } catch {
          existingProfile = {};
        }
      }
      const mergedProfile: Record<string, unknown> = { ...existingProfile };
      if (input.styleProfile.toneDescription !== undefined) {
        mergedProfile.toneDescription = input.styleProfile.toneDescription;
      }
      if (input.styleProfile.fewShotSamples !== undefined) {
        mergedProfile.fewShotSamples = input.styleProfile.fewShotSamples;
      }
      if (input.styleProfile.bannedPhrases !== undefined) {
        mergedProfile.bannedPhrases = input.styleProfile.bannedPhrases;
      }
      nextStyleProfileJson = JSON.stringify(mergedProfile);
    }
    const updated = ctx.repo.updateBook(input.bookId, {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.genrePreset !== undefined ? { genrePreset: input.genrePreset } : {}),
      ...(input.povMode !== undefined ? { povMode: input.povMode } : {}),
      ...(input.targetTotalWords !== undefined
        ? { targetTotalWords: input.targetTotalWords }
        : {}),
      ...(input.targetChapterWords !== undefined
        ? { targetChapterWords: input.targetChapterWords }
        : {}),
      ...(nextStyleProfileJson !== undefined
        ? { styleProfileJson: nextStyleProfileJson }
        : {})
    });
    wm.syncBookIndex(input.bookId);
    return updated;
  });
  handleSafe(IPC_CHANNELS.BOOK_EXPORT_MANUSCRIPT, async (payload) => {
    const input = ExportManuscriptInputSchema.parse(payload);
    if (input.format === 'pdf') {
      if (!services.renderHtmlToPdf) {
        throw new Error('当前环境不支持 PDF 渲染导出。');
      }
      const printable = requireWorkspace().buildPrintableHtml({
        bookId: input.bookId,
        volumeId: input.volumeId,
        includeUnwrittenOutline: input.includeUnwrittenOutline,
        authorName: input.authorName
      });
      const pdfBuf = await services.renderHtmlToPdf(printable.html);
      return {
        fileName: printable.fileName,
        mimeType: 'application/pdf',
        contentBase64: pdfBuf.toString('base64'),
        byteLength: pdfBuf.byteLength,
        chapterCount: printable.chapterCount,
        totalWords: printable.totalWords,
        format: 'pdf' as const,
        volumeCount: printable.volumeCount,
        fileCount: 1,
        isArchive: false
      };
    }
    return requireWorkspace().exportManuscript(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_LIST_BACKUPS, (payload) => {
    const input = BookBackupListInputSchema.parse(payload);
    return requireWorkspace().listBookBackups(input.bookId);
  });
  handleSafe(IPC_CHANNELS.BOOK_CREATE_BACKUP, (payload) => {
    const input = BookCreateBackupInputSchema.parse(payload);
    return requireWorkspace().createBookBackup(input.bookId, input.reason ?? 'manual');
  });
  handleSafe(IPC_CHANNELS.BOOK_RESTORE_BACKUP, (payload) => {
    const input = BookRestoreBackupInputSchema.parse(payload);
    return requireWorkspace().restoreBookBackup({
      bookId: input.bookId,
      fileName: input.fileName
    });
  });
  handleSafe(IPC_CHANNELS.BOOK_EXPORT_ARCHIVE, (payload) => {
    const input = ExportBookArchiveInputSchema.parse(payload);
    return requireWorkspace().exportBookArchive(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_IMPORT_ARCHIVE, (payload) => {
    const input = ImportBookArchiveInputSchema.parse(payload);
    return requireWorkspace().importBookArchive(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_SEARCH_CHAPTERS, (payload) => {
    const input = SearchAcrossChaptersInputSchema.parse(payload);
    return requireWorkspace().searchAcrossChapters(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_REPLACE_CHAPTERS, (payload) => {
    const input = ReplaceAcrossChaptersInputSchema.parse(payload);
    return requireWorkspace().replaceAcrossChapters(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_GET_VECTOR_INDEX_STATUS, (payload) => {
    const input = VectorIndexStatusInputSchema.parse(payload);
    return requireWorkspace().getVectorIndexStatus(input.bookId);
  });
  handleSafe(IPC_CHANNELS.BOOK_REBUILD_VECTOR_INDEX, (payload) => {
    const input = RebuildVectorIndexInputSchema.parse(payload);
    return requireWorkspace().rebuildVectorIndex(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_CANCEL_VECTOR_INDEX_REBUILD, (payload) => {
    const input = CancelVectorIndexRebuildInputSchema.parse(payload);
    return requireWorkspace().cancelVectorIndexRebuild(input.bookId);
  });
  handleSafe(IPC_CHANNELS.BOOK_GET_VOLUME_PACING, (payload) => {
    const input = VolumePacingInputSchema.parse(payload);
    return requireWorkspace().getVolumePacing(input);
  });

  // Architect & approval gates
  handleSafe(IPC_CHANNELS.ARCHITECT_GENERATE_BLUEPRINT, async (payload) => {
    const input = GenerateBlueprintInputSchema.parse(payload);
    const wm = requireWorkspace();
    const ctx = wm.ensureOpened(input.bookId);
    await ctx.gateService.generateWorldAndMasterOutline(ctx.repo, input.bookId, {
      userPremise: input.userPremise,
      estimatedVolumes: input.estimatedVolumes
    });
    return wm.getBookState(input.bookId);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_UPDATE_MASTER_OUTLINE, (payload) => {
    const input = UpdateMasterOutlineInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.gateService.updateMasterOutline(ctx.repo, input.bookId, {
      worldRulesJson: input.worldRulesJson,
      masterOutlineJson: input.masterOutlineJson,
      keepApproved: input.keepApproved
    });
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_APPROVE_MASTER_OUTLINE, (payload) => {
    const input = ApproveMasterOutlineInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.gateService.approveMasterOutline(ctx.repo, input.bookId);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_CREATE_VOLUME, (payload) => {
    const input = CreateVolumeInputSchema.parse(payload);
    return requireWorkspace().createVolume(input);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_GENERATE_VOLUME_CHAPTERS, async (payload) => {
    const input = GenerateVolumeChaptersInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    const res = await ctx.gateService.generateVolumeChapters(
      ctx.repo,
      input.bookId,
      input.volumeId,
      {
        chapterCount: input.chapterCount,
        startChapterIndex: input.startChapterIndex,
        transitionHook: input.transitionHook,
        pacingStyle: input.pacingStyle,
        batchFocus: input.batchFocus,
        previewOnly: input.previewOnly
      }
    );
    return {
      volume: res.volume,
      chapters: res.chapters,
      ...(res.previewChapters ? { previewChapters: res.previewChapters } : {})
    };
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_COMMIT_VOLUME_CHAPTERS, (payload) => {
    const input = CommitVolumeChaptersInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.gateService.commitVolumeChapters(
      ctx.repo,
      input.bookId,
      input.volumeId,
      {
        chapters: input.chapters,
        keepApproved: input.keepApproved
      }
    );
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_UPDATE_VOLUME, (payload) => {
    const input = UpdateVolumeInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.gateService.updateVolume(ctx.repo, input.bookId, input.volumeId, {
      title: input.title,
      arcGoal: input.arcGoal,
      outlineJson: input.outlineJson,
      outlineStatus: input.outlineStatus,
      budgetLimitUsd: input.budgetLimitUsd
    });
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_APPROVE_VOLUME, (payload) => {
    const input = ApproveVolumeInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.gateService.approveVolume(ctx.repo, input.bookId, input.volumeId);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_CREATE_CHAPTER, (payload) => {
    const input = CreateChapterInputSchema.parse(payload);
    return requireWorkspace().createChapter(input);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_UPDATE_CHAPTER_OUTLINE, (payload) => {
    const input = UpdateChapterOutlineInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.gateService.updateChapterOutline(ctx.repo, input.chapterId, {
      title: input.title,
      outlineBrief: input.outlineBrief,
      chapterHook: input.chapterHook,
      featuredCharactersJson: input.featuredCharactersJson,
      foreshadowingActionsJson: input.foreshadowingActionsJson,
      beatsJson: input.beatsJson
    });
  });

  // Studio & chapter operations
  handleSafe(IPC_CHANNELS.CHAPTER_LIST_BY_VOLUME, (payload) => {
    const input = ListChaptersByVolumeInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.repo.listChaptersByVolume(input.volumeId);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_GET_DETAIL, (payload) => {
    const input = ChapterIdInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    const chapter = ctx.repo.getChapter(input.chapterId);
    if (!chapter) {
      throw new Error(`Chapter "${input.chapterId}" not found.`);
    }
    const versions = ctx.repo.listChapterVersions(input.chapterId);
    const activeVersion = chapter.activeVersionId
      ? ctx.repo.getChapterVersion(chapter.activeVersionId)
      : null;
    return { chapter, activeVersion, versions };
  });
  handleSafe(IPC_CHANNELS.CHAPTER_LIST_VERSIONS, (payload) => {
    const input = ChapterIdInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.repo.listChapterVersions(input.chapterId);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_SAVE_HUMAN_EDIT, (payload) => {
    const input = SaveHumanEditInputSchema.parse(payload);
    const wm = requireWorkspace();
    const ctx = wm.ensureOpened(input.bookId);
    const result = ctx.repo.transaction(() => {
      if (ctx.pipelineRunner.isBookLocked(input.bookId)) {
        throw new Error('当前有运行中的流水线任务，请先暂停或等待完成后再保存或应用正文修订。');
      }
      const existingChapter = ctx.repo.getChapter(input.chapterId);
      if (!existingChapter) {
        throw new Error(`Chapter "${input.chapterId}" not found.`);
      }
      const priorActiveVersion =
        input.source === 'partial_regen' && existingChapter.activeVersionId
          ? ctx.repo.getChapterVersion(existingChapter.activeVersionId)
          : null;
      const version = ctx.repo.createChapterVersion({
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
      ctx.repo.setActiveChapterVersion(input.chapterId, version.id);
      const chapter = ctx.repo.getChapter(input.chapterId);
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
    const ctx = wm.ensureOpened(input.bookId);
    if (ctx.pipelineRunner.isBookLocked(input.bookId)) {
      throw new Error('当前有运行中的流水线任务，请先暂停或等待完成后再切换章节版本。');
    }
    ctx.repo.setActiveChapterVersion(input.chapterId, input.versionId);
    wm.syncBookIndex(input.bookId);
    const updated = ctx.repo.getChapter(input.chapterId);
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
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.pipelineRunner.forceApproveChapter(
      ctx.repo,
      input.bookId,
      input.chapterId,
      input.runId
    );
  });
  handleSafe(IPC_CHANNELS.CHAPTER_RUN_SINGLE, async (payload) => {
    const input = RunSingleChapterInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.pipelineRunner.runSingleChapter({
      repo: ctx.repo,
      bookId: input.bookId,
      chapterId: input.chapterId,
      startStage: input.startStage,
      humanFeedback: input.humanFeedback,
      options: input.options
    });
  });
  handleSafe(IPC_CHANNELS.CHAPTER_PARTIAL_REWRITE, async (payload) => {
    const input = PartialRewriteInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    const book = ctx.repo.getBook(input.bookId);
    const chapter = ctx.repo.getChapter(input.chapterId);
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
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.pipelineRunner.pauseRun(ctx.repo, input.bookId, input.runId);
  });
  handleSafe(IPC_CHANNELS.PIPELINE_RESUME, async (payload) => {
    const input = ResumePipelineInputSchema.parse(payload);
    const ctx = requireWorkspace().ensureOpened(input.bookId);
    return ctx.pipelineRunner.resumeRun({
      repo: ctx.repo,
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

  // AI providers, routes, pricing & usage
  handleSafe(IPC_CHANNELS.AI_LIST_PROVIDERS, () => requireGlobalRepo().listProviders());
  handleSafe(IPC_CHANNELS.AI_SAVE_PROVIDER, async (payload) => {
    const input = ProviderConfigInputSchema.parse(payload);
    const repo = requireGlobalRepo();
    const savePayload = {
      id: input.id,
      name: input.name,
      providerType: input.providerType,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      timeoutMs: input.timeoutMs,
      extraHeaders: input.extraHeaders,
      isEnabled: input.isEnabled
    };
    const saved = repo.saveProviderAsync
      ? await repo.saveProviderAsync(savePayload)
      : repo.saveProvider(savePayload);
    services.workspaceManager?.refreshAllEmbeddingClients();
    return saved;
  });
  handleSafe(IPC_CHANNELS.AI_DELETE_PROVIDER, (payload) => {
    const input = DeleteProviderInputSchema.parse(payload);
    requireGlobalRepo().deleteProvider(input.providerId);
    services.workspaceManager?.refreshAllEmbeddingClients();
    return { ok: true as const };
  });
  handleSafe(IPC_CHANNELS.AI_LIST_ROUTES, () => requireGlobalRepo().listAgentRoutes());
  handleSafe(IPC_CHANNELS.AI_SAVE_ROUTE, (payload) => {
    const route = AgentRouteConfigSchema.parse(payload);
    requireGlobalRepo().upsertAgentRoute(route);
    return route;
  });
  handleSafe(IPC_CHANNELS.AI_GET_EMBEDDING_BINDING, () => {
    if (services.workspaceManager) {
      return services.workspaceManager.getEmbeddingBindingStatus();
    }
    const repo = requireGlobalRepo();
    const binding = repo.getSetting<{ providerId?: string; model?: string } | null>(
      'embedding_binding'
    );
    if (!binding?.providerId || !binding?.model) {
      return {
        binding: null,
        effectiveMode: 'fts_fallback' as const,
        notice: '未配置 Embedding 模型，当前启用 Mode B 本地增强检索（FTS5）。'
      };
    }
    const provider = repo.getProviderMeta(binding.providerId);
    if (!provider?.isEnabled) {
      return {
        binding,
        effectiveMode: 'fts_fallback' as const,
        notice: 'Embedding 供应商不可用或已禁用，已降级为 Mode B（FTS5）。'
      };
    }
    if (provider.providerType && !supportsEmbeddings(provider.providerType)) {
      return {
        binding,
        effectiveMode: 'fts_fallback' as const,
        notice: `供应商 "${provider.name}"（${provider.providerType}）不支持 Embedding 接口，已降级为 Mode B（FTS5）。`
      };
    }
    return {
      binding,
      effectiveMode: 'hybrid' as const,
      notice: `已启用 Mode A 混合检索：${provider.name} / ${binding.model}`
    };
  });
  handleSafe(IPC_CHANNELS.AI_SAVE_EMBEDDING_BINDING, (payload) => {
    const input = SaveEmbeddingBindingInputSchema.parse(payload);
    if (services.workspaceManager) {
      return services.workspaceManager.saveEmbeddingBinding(input.binding);
    }
    const repo = requireGlobalRepo();
    let enabledProviderName: string | null = null;
    if (input.binding !== null) {
      const provider = repo.getProviderMeta(input.binding.providerId);
      if (!provider) {
        throw new Error(`Embedding provider "${input.binding.providerId}" does not exist.`);
      }
      if (provider.providerType && !supportsEmbeddings(provider.providerType)) {
        throw new Error(
          `供应商 "${provider.name}"（${provider.providerType}）不支持 Embedding 接口，请选择 SiliconFlow / OpenAI / Gemini / Ollama 或其他兼容供应商，或清除绑定以使用 Mode B。`
        );
      }
      if (provider.isEnabled) {
        enabledProviderName = provider.name;
      }
    }
    repo.setSetting('embedding_binding', input.binding);
    if (!input.binding) {
      return {
        binding: null,
        effectiveMode: 'fts_fallback' as const,
        notice: '已清除 Embedding 绑定，当前使用 Mode B（FTS5）。'
      };
    }
    if (!enabledProviderName) {
      return {
        binding: input.binding,
        effectiveMode: 'fts_fallback' as const,
        notice: 'Embedding 供应商已禁用，已降级为 Mode B（FTS5）。'
      };
    }
    return {
      binding: input.binding,
      effectiveMode: 'hybrid' as const,
      notice: `已启用 Mode A 混合检索：${enabledProviderName} / ${input.binding.model}`
    };
  });
  handleSafe(IPC_CHANNELS.AI_GET_RERANKER_BINDING, () => {
    if (services.workspaceManager) {
      return services.workspaceManager.getRerankerBindingStatus();
    }
    return { binding: null, enabled: false, providerName: null };
  });
  handleSafe(IPC_CHANNELS.AI_SAVE_RERANKER_BINDING, (payload) => {
    const input = SaveEmbeddingBindingInputSchema.parse(payload);
    if (services.workspaceManager) {
      return services.workspaceManager.saveRerankerBinding(input.binding);
    }
    requireGlobalRepo().setSetting('reranker_binding', input.binding);
    return { binding: input.binding, enabled: Boolean(input.binding), providerName: null };
  });
  handleSafe(IPC_CHANNELS.BOOK_AUDIT_STYLE_V2, (payload) => {
    const input = StyleAuditV2InputSchema.parse(payload);
    return requireWorkspace().auditStyleV2(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_ADD_BANNED_PHRASE, (payload) => {
    const input = AddBannedPhraseInputSchema.parse(payload);
    return requireWorkspace().addBannedPhrase(input.bookId, input.phrase);
  });
  handleSafe(IPC_CHANNELS.PROMPT_LIST, (payload) => {
    const input = ListPromptTemplatesInputSchema.parse(payload);
    return requireWorkspace().listPromptTemplates(input?.bookId ?? null);
  });
  handleSafe(IPC_CHANNELS.PROMPT_SAVE, (payload) => {
    const input = SavePromptTemplateInputSchema.parse(payload);
    return requireWorkspace().savePromptTemplate(input);
  });
  handleSafe(IPC_CHANNELS.PROMPT_RESET, (payload) => {
    const input = ResetPromptTemplateInputSchema.parse(payload);
    return requireWorkspace().resetPromptTemplate(input);
  });
  handleSafe(IPC_CHANNELS.PROMPT_APPLY_PRESET, (payload) => {
    const input = ApplyPromptPresetInputSchema.parse(payload);
    return requireWorkspace().applyPromptPreset(input);
  });
  handleSafe(IPC_CHANNELS.PROMPT_LIST_HISTORY, (payload) => {
    const input = ListPromptHistoryInputSchema.parse(payload);
    return requireWorkspace().listPromptHistory(input);
  });
  handleSafe(IPC_CHANNELS.PROMPT_ROLLBACK, (payload) => {
    const input = RollbackPromptTemplateInputSchema.parse(payload);
    return requireWorkspace().rollbackPromptTemplate(input);
  });
  handleSafe(IPC_CHANNELS.DNA_LIST_PACKS, () =>
    requireWorkspace().listStyleSkillPacks()
  );
  handleSafe(IPC_CHANNELS.DNA_DECONSTRUCT, (payload) => {
    const input = DeconstructNarrativeDnaInputSchema.parse(payload);
    return requireWorkspace().deconstructNarrativeDna(input);
  });
  handleSafe(IPC_CHANNELS.DNA_IMPORT_PACK, (payload) => {
    const input = ImportStyleSkillPackJsonInputSchema.parse(payload);
    return requireWorkspace().importStyleSkillPackJson(input.rawJson);
  });
  handleSafe(IPC_CHANNELS.DNA_EXPORT_PACK, (payload) => {
    const input = PackIdInputSchema.parse(payload);
    return requireWorkspace().exportStyleSkillPackJson(input.packId);
  });
  handleSafe(IPC_CHANNELS.DNA_MOUNT_TO_BOOK, (payload) => {
    const input = MountStyleSkillPackInputSchema.parse(payload);
    return requireWorkspace().mountStyleSkillPackToBook(input);
  });
  handleSafe(IPC_CHANNELS.DNA_DELETE_PACK, (payload) => {
    const input = PackIdInputSchema.parse(payload);
    return requireWorkspace().deleteStyleSkillPack(input.packId);
  });
  handleSafe(IPC_CHANNELS.ITEM_LIST, (payload) => {
    const input = ListUniqueItemsInputSchema.parse(payload);
    return requireWorkspace().listUniqueItems(input.bookId);
  });
  handleSafe(IPC_CHANNELS.ITEM_UPSERT, (payload) => {
    const input = UpsertUniqueItemInputSchema.parse(payload);
    return requireWorkspace().upsertUniqueItem(input.bookId, input.item);
  });
  handleSafe(IPC_CHANNELS.ITEM_DELETE, (payload) => {
    const input = DeleteUniqueItemInputSchema.parse(payload);
    return requireWorkspace().deleteUniqueItem(input.bookId, input.itemId);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_IMPORT_V3_JSON, (payload) => {
    const input = ImportCharacterV3JsonInputSchema.parse(payload);
    return requireWorkspace().importCharacterV3Json(input);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_EXPORT_V3_JSON, (payload) => {
    const input = ExportCharacterV3JsonInputSchema.parse(payload);
    return requireWorkspace().exportCharacterV3Json(input);
  });
  handleSafe(IPC_CHANNELS.MCP_GET_STATUS, () =>
    requireWorkspace().getMcpServerStatus()
  );
  handleSafe(IPC_CHANNELS.MCP_START, (payload) => {
    const input = McpStartInputSchema.parse(payload);
    return requireWorkspace().startMcpServer(input?.port ?? 0);
  });
  handleSafe(IPC_CHANNELS.MCP_STOP, () => requireWorkspace().stopMcpServer());
  handleSafe(IPC_CHANNELS.CHAPTER_GENERATE_SWIPES, (payload) => {
    const input = GenerateChapterSwipesInputSchema.parse(payload);
    return requireWorkspace().generateChapterSwipes(input);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_ADOPT_SWIPE, (payload) => {
    const input = AdoptChapterSwipeInputSchema.parse(payload);
    return requireWorkspace().adoptChapterSwipe(input);
  });
  handleSafe(IPC_CHANNELS.BOOK_EXPORT_GIT_MIRROR, (payload) => {
    const input = ExportGitMirrorInputSchema.parse(payload);
    return requireWorkspace().exportGitMirror(input.bookId);
  });
  handleSafe(IPC_CHANNELS.WORKSHOP_CHAT_SEND, (payload) => {
    const input = WorkshopChatSendInputSchema.parse(payload);
    return requireWorkspace().workshopChatSend(input);
  });
  handleSafe(IPC_CHANNELS.WORKSHOP_CREATE_LORE_CANDIDATE, (payload) => {
    const input = WorkshopCreateLoreCandidateInputSchema.parse(payload);
    return requireWorkspace().workshopCreateLoreCandidate(input);
  });
  handleSafe(IPC_CHANNELS.SERIES_LIST, () => requireWorkspace().listSeries());
  handleSafe(IPC_CHANNELS.SERIES_UPSERT, (payload) => {
    const input = SeriesUpsertInputSchema.parse(payload);
    return requireWorkspace().upsertSeries(input);
  });
  handleSafe(IPC_CHANNELS.SERIES_DELETE, (payload) => {
    const input = SeriesIdInputSchema.parse(payload);
    return requireWorkspace().deleteSeries(input.seriesId);
  });
  handleSafe(IPC_CHANNELS.SERIES_LINK_BOOK, (payload) => {
    const input = SeriesLinkBookInputSchema.parse(payload);
    return requireWorkspace().linkBookToSeries(input);
  });
  handleSafe(IPC_CHANNELS.SERIES_UNLINK_BOOK, (payload) => {
    const input = SeriesUnlinkBookInputSchema.parse(payload);
    return requireWorkspace().unlinkBookFromSeries(input.seriesId, input.bookId);
  });
  handleSafe(IPC_CHANNELS.SERIES_SYNC_ENTITIES, (payload) => {
    const input = SeriesSyncEntitiesInputSchema.parse(payload);
    return requireWorkspace().syncEntitiesBetweenBooks(input);
  });
  handleSafe(IPC_CHANNELS.OFFPEAK_GET_STATUS, () => requireWorkspace().getOffPeakStatus());
  handleSafe(IPC_CHANNELS.GEMINI_CACHE_LIST, (payload) => {
    const input = OptionalBookIdInputSchema.parse(payload);
    return requireWorkspace().listGeminiCaches(input?.bookId);
  });
  handleSafe(IPC_CHANNELS.GEMINI_CACHE_CLEANUP, () =>
    requireWorkspace().cleanupExpiredGeminiCaches()
  );
  handleSafe(IPC_CHANNELS.BATCH_JOB_LIST, (payload) => {
    const input = OptionalBookIdInputSchema.parse(payload);
    return requireWorkspace().listBatchJobs(input?.bookId);
  });
  handleSafe(IPC_CHANNELS.BATCH_JOB_EXPORT_JSONL, (payload) => {
    const input = BatchJobExportInputSchema.parse(payload);
    return requireWorkspace().exportVolumeBatchJsonl(input);
  });
  handleSafe(IPC_CHANNELS.ANFSKILL_EXPORT, (payload) => {
    const input = AnfSkillExportInputSchema.parse(payload);
    return requireWorkspace().exportAnfSkillPack(input);
  });
  handleSafe(IPC_CHANNELS.ANFSKILL_IMPORT, (payload) => {
    const input = AnfSkillImportInputSchema.parse(payload);
    return requireWorkspace().importAnfSkillPack(input);
  });
  handleSafe(IPC_CHANNELS.WEBDAV_GET_CONFIG, () => requireWorkspace().getWebDavConfig());
  handleSafe(IPC_CHANNELS.WEBDAV_SAVE_CONFIG, (payload) => {
    const input = WebDavSaveConfigInputSchema.parse(payload);
    return requireWorkspace().saveWebDavConfig(input);
  });
  handleSafe(IPC_CHANNELS.WEBDAV_TEST, () => requireWorkspace().testWebDavConnection());
  handleSafe(IPC_CHANNELS.WEBDAV_UPLOAD_BOOK, (payload) => {
    const input = WebDavUploadBookInputSchema.parse(payload);
    return requireWorkspace().uploadBookToWebDav(input.bookId);
  });
  handleSafe(IPC_CHANNELS.WEBDAV_LIST_FILES, () => requireWorkspace().listWebDavRemoteFiles());
  handleSafe(IPC_CHANNELS.IMAGE_GEN_ASSET, (payload) => {
    const input = ImageGenAssetInputSchema.parse(payload);
    return requireWorkspace().generateImageAsset(input);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_SNAPSHOT_UPDATE_REL, (payload) => {
    const input = UpdateCharacterRelationshipInputSchema.parse(payload);
    return requireWorkspace().updateCharacterRelationship(input);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_IMPORT_CHARX, (payload) => {
    const input = ImportCharacterCharxInputSchema.parse(payload);
    return requireWorkspace().importCharacterCharx(input);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_EXPORT_CHARX, (payload) => {
    const input = ExportCharacterCharxInputSchema.parse(payload);
    return requireWorkspace().exportCharacterCharx(input);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_SET_AVATAR, (payload) => {
    const input = SetCharacterAvatarInputSchema.parse(payload);
    return requireWorkspace().setCharacterAvatar(input);
  });
  handleSafe(IPC_CHANNELS.CHARACTER_SNAPSHOT_UPDATE_META, (payload) => {
    const input = UpdateCharacterSnapshotMetaInputSchema.parse(payload);
    return requireWorkspace().updateCharacterSnapshotMeta(input);
  });
  handleSafe(IPC_CHANNELS.UPDATE_GET_STATUS, () => {
    if (!services.autoUpdateService) {
      return {
        state: 'dev_disabled' as const,
        currentVersion: '0.0.0',
        availableVersion: null,
        message: '未启用自动更新服务'
      };
    }
    return services.autoUpdateService.getStatus();
  });
  handleSafe(IPC_CHANNELS.UPDATE_CHECK, () => {
    if (!services.autoUpdateService) {
      return {
        state: 'dev_disabled' as const,
        currentVersion: '0.0.0',
        availableVersion: null,
        message: '未启用自动更新服务'
      };
    }
    return services.autoUpdateService.checkForUpdates();
  });
  handleSafe(IPC_CHANNELS.UPDATE_INSTALL, () => {
    if (!services.autoUpdateService) {
      return { ok: false, message: '未启用自动更新服务' };
    }
    return services.autoUpdateService.quitAndInstall();
  });
  handleSafe(IPC_CHANNELS.WORKSHOP_CREATE_OUTLINE_PROPOSAL, (payload) => {
    const input = WorkshopCreateOutlineProposalInputSchema.parse(payload);
    return requireWorkspace().workshopCreateOutlineProposal(input);
  });
  handleSafe(IPC_CHANNELS.CHAPTER_SWAP_ORDER, (payload) => {
    const input = SwapChapterOrderInputSchema.parse(payload);
    return requireWorkspace().swapChapterOrder(input);
  });
  handleSafe(IPC_CHANNELS.BATCH_JOB_IMPORT_RESULT, (payload) => {
    const input = BatchImportResultJsonlInputSchema.parse(payload);
    return requireWorkspace().importBatchResultJsonl(input);
  });
  handleSafe(IPC_CHANNELS.OFFPEAK_GET_SCHEDULE, () =>
    requireWorkspace().getOffPeakSchedule()
  );
  handleSafe(IPC_CHANNELS.OFFPEAK_SCHEDULE_RUN, (payload) => {
    const input = OffPeakScheduleRunInputSchema.parse(payload);
    return requireWorkspace().scheduleOffPeakRun(input);
  });
  handleSafe(IPC_CHANNELS.OFFPEAK_CANCEL_RUN, () =>
    requireWorkspace().cancelOffPeakRun()
  );
  handleSafe(IPC_CHANNELS.STUDIO_GHOST_COMPLETE, (payload) => {
    const input = GhostCompleteProseInputSchema.parse(payload);
    return requireWorkspace().ghostCompleteProse(input);
  });
  handleSafe(IPC_CHANNELS.AI_GET_RUNTIME_SETTINGS, () => {
    const repo = requireGlobalRepo();
    return resolveAiRuntimeSettings(repo.getSetting(AI_RUNTIME_SETTINGS_KEY));
  });
  handleSafe(IPC_CHANNELS.AI_SAVE_RUNTIME_SETTINGS, (payload) => {
    const settings = AiRuntimeSettingsSchema.parse(payload);
    requireGlobalRepo().setSetting(AI_RUNTIME_SETTINGS_KEY, settings);
    return settings;
  });
  handleSafe(IPC_CHANNELS.AI_TEST_CONNECTION, async (payload) => {
    const input = TestConnectionInputSchema.parse(payload);
    return requireModelRouter().testConnection(input.binding);
  });
  handleSafe(IPC_CHANNELS.AI_LIST_MODELS, async (payload) => {
    const input = ListModelsInputSchema.parse(payload);
    return requireModelRouter().listModels(input.providerId);
  });
  handleSafe(IPC_CHANNELS.AI_LIST_PRICING, () => requireGlobalRepo().listPricing());
  handleSafe(IPC_CHANNELS.AI_SAVE_PRICING, (payload) => {
    const input = SavePricingInputSchema.parse(payload);
    requireGlobalRepo().upsertPricing(
      input.providerType,
      input.modelPattern,
      input.pricing
    );
    return { ok: true as const };
  });
  handleSafe(IPC_CHANNELS.AI_GET_USAGE_SUMMARY, (payload) => {
    const filter = payload ? UsageFilterInputSchema.parse(payload) : undefined;
    return requireGlobalRepo().getUsageSummary(
      filter ? { bookId: filter.bookId, sinceMs: filter.sinceMs } : undefined
    );
  });
  handleSafe(IPC_CHANNELS.AI_LIST_USAGE_LOGS, (payload) => {
    const filter = payload ? UsageFilterInputSchema.parse(payload) : undefined;
    return requireGlobalRepo().listUsageLogs(filter?.limit);
  });
}
