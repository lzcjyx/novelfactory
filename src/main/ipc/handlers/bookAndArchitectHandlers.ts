import { IPC_CHANNELS } from '@shared/contracts/channels';
import {
  ApproveMasterOutlineInputSchema,
  ApproveVolumeInputSchema,
  AuditConsistencyInputSchema,
  BookBackupListInputSchema,
  BookCreateBackupInputSchema,
  BookRestoreBackupInputSchema,
  CancelVectorIndexRebuildInputSchema,
  CommitVolumeChaptersInputSchema,
  CreateBookInputSchema,
  CreateChapterInputSchema,
  CreateVolumeInputSchema,
  ExportBookArchiveInputSchema,
  ExportManuscriptInputSchema,
  GenerateBlueprintInputSchema,
  GenerateVolumeChaptersInputSchema,
  ImportBookArchiveInputSchema,
  ImportBookFromTextInputSchema,
  OpenBookInputSchema,
  OpenExistingBookInputSchema,
  PreviewBookImportInputSchema,
  RebuildVectorIndexInputSchema,
  ReplaceAcrossChaptersInputSchema,
  RevealPathInputSchema,
  SearchAcrossChaptersInputSchema,
  SelectArchivePathInputSchema,
  SelectBookFileInputSchema,
  SelectFolderInputSchema,
  SelectTextFilesInputSchema,
  SetDefaultBooksDirInputSchema,
  UpdateBookInputSchema,
  UpdateChapterOutlineInputSchema,
  UpdateMasterOutlineInputSchema,
  UpdateVolumeInputSchema,
  VectorIndexStatusInputSchema,
  VolumePacingInputSchema,
  WindowSetThemeInputSchema
} from '@shared/contracts/pipeline';
import type { IpcHandlerContext } from './handlerContext';

export function registerBookAndArchitectHandlers(ctx: IpcHandlerContext): void {
  const { services, handleSafe, requireWorkspace } = ctx;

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
    const opened = wm.ensureOpened(input.bookId);
    let nextStyleProfileJson: string | undefined;
    if (input.styleProfile !== undefined) {
      const currentBook = opened.repo.getBook(input.bookId);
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
    const updated = opened.repo.updateBook(input.bookId, {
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
    const opened = wm.ensureOpened(input.bookId);
    await opened.gateService.generateWorldAndMasterOutline(opened.repo, input.bookId, {
      userPremise: input.userPremise,
      estimatedVolumes: input.estimatedVolumes
    });
    return wm.getBookState(input.bookId);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_UPDATE_MASTER_OUTLINE, (payload) => {
    const input = UpdateMasterOutlineInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.gateService.updateMasterOutline(opened.repo, input.bookId, {
      worldRulesJson: input.worldRulesJson,
      masterOutlineJson: input.masterOutlineJson,
      keepApproved: input.keepApproved
    });
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_APPROVE_MASTER_OUTLINE, (payload) => {
    const input = ApproveMasterOutlineInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.gateService.approveMasterOutline(opened.repo, input.bookId);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_CREATE_VOLUME, (payload) => {
    const input = CreateVolumeInputSchema.parse(payload);
    return requireWorkspace().createVolume(input);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_GENERATE_VOLUME_CHAPTERS, async (payload) => {
    const input = GenerateVolumeChaptersInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    const res = await opened.gateService.generateVolumeChapters(
      opened.repo,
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
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.gateService.commitVolumeChapters(
      opened.repo,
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
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.gateService.updateVolume(opened.repo, input.bookId, input.volumeId, {
      title: input.title,
      arcGoal: input.arcGoal,
      outlineJson: input.outlineJson,
      outlineStatus: input.outlineStatus,
      budgetLimitUsd: input.budgetLimitUsd
    });
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_APPROVE_VOLUME, (payload) => {
    const input = ApproveVolumeInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.gateService.approveVolume(opened.repo, input.bookId, input.volumeId);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_CREATE_CHAPTER, (payload) => {
    const input = CreateChapterInputSchema.parse(payload);
    return requireWorkspace().createChapter(input);
  });
  handleSafe(IPC_CHANNELS.ARCHITECT_UPDATE_CHAPTER_OUTLINE, (payload) => {
    const input = UpdateChapterOutlineInputSchema.parse(payload);
    const opened = requireWorkspace().ensureOpened(input.bookId);
    return opened.gateService.updateChapterOutline(opened.repo, input.chapterId, {
      title: input.title,
      outlineBrief: input.outlineBrief,
      chapterHook: input.chapterHook,
      featuredCharactersJson: input.featuredCharactersJson,
      foreshadowingActionsJson: input.foreshadowingActionsJson,
      beatsJson: input.beatsJson
    });
  });
}
