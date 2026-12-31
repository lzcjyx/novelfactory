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
  AnfSkillExportInputSchema,
  AnfSkillImportInputSchema,
  ApplyPromptPresetInputSchema,
  BatchImportResultJsonlInputSchema,
  BatchJobExportInputSchema,
  DeconstructNarrativeDnaInputSchema,
  DeleteProviderInputSchema,
  DeleteUniqueItemInputSchema,
  ExportCharacterCharxInputSchema,
  ExportCharacterV3JsonInputSchema,
  ExportGitMirrorInputSchema,
  GenerateChapterSwipesInputSchema,
  GhostCompleteProseInputSchema,
  ImageGenAssetInputSchema,
  ImportCharacterCharxInputSchema,
  ImportCharacterV3JsonInputSchema,
  ImportStyleSkillPackJsonInputSchema,
  ListModelsInputSchema,
  ListPromptHistoryInputSchema,
  ListPromptTemplatesInputSchema,
  ListUniqueItemsInputSchema,
  McpStartInputSchema,
  MountStyleSkillPackInputSchema,
  OffPeakScheduleRunInputSchema,
  OptionalBookIdInputSchema,
  PackIdInputSchema,
  ProviderConfigInputSchema,
  ResetPromptTemplateInputSchema,
  RollbackPromptTemplateInputSchema,
  SaveEmbeddingBindingInputSchema,
  SavePricingInputSchema,
  SavePromptTemplateInputSchema,
  SeriesIdInputSchema,
  SeriesLinkBookInputSchema,
  SeriesSyncEntitiesInputSchema,
  SeriesUnlinkBookInputSchema,
  SeriesUpsertInputSchema,
  SetCharacterAvatarInputSchema,
  StyleAuditV2InputSchema,
  SwapChapterOrderInputSchema,
  TestConnectionInputSchema,
  UpdateCharacterRelationshipInputSchema,
  UpdateCharacterSnapshotMetaInputSchema,
  UpsertUniqueItemInputSchema,
  UsageFilterInputSchema,
  WebDavDownloadFileInputSchema,
  WebDavSaveConfigInputSchema,
  WebDavUploadBookInputSchema,
  WorkshopChatSendInputSchema,
  WorkshopCreateLoreCandidateInputSchema,
  WorkshopCreateOutlineProposalInputSchema
} from '@shared/contracts/pipeline';
import type { IpcHandlerContext } from './handlerContext';
import { LocalMirrorInputSchema, LocalMirrorStatusSchema } from '@shared/contracts/localMirror';
import {
  AdoptPromptTrialSchema, PreparePromptTrialSchema, PromptTrialPreviewSchema,
  PromptTrialRefSchema, PromptTrialResultSchema, RunPromptTrialSchema
} from '@shared/contracts/promptTrial';

export function registerAiAndEcosystemHandlers(ctx: IpcHandlerContext): void {
  const { services, handleSafe, requireWorkspace, requireGlobalRepo, requireModelRouter } = ctx;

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
  handleSafe(IPC_CHANNELS.PROMPT_TRIAL_PREPARE, async (payload) => {
    const input = PreparePromptTrialSchema.parse(payload);
    const wm = requireWorkspace();
    return PromptTrialPreviewSchema.parse(await wm.promptTrials.prepare(wm.ensureOpened(input.bookId), input));
  });
  handleSafe(IPC_CHANNELS.PROMPT_TRIAL_RUN, async (payload) => {
    const input = RunPromptTrialSchema.parse(payload);
    const wm = requireWorkspace();
    return PromptTrialResultSchema.parse(await wm.promptTrials.run(wm.ensureOpened(input.bookId), input));
  });
  handleSafe(IPC_CHANNELS.PROMPT_TRIAL_CANCEL, (payload) => {
    requireWorkspace().promptTrials.cancel(PromptTrialRefSchema.parse(payload));
  });
  handleSafe(IPC_CHANNELS.PROMPT_TRIAL_ADOPT, (payload) => {
    const input = AdoptPromptTrialSchema.parse(payload);
    const wm = requireWorkspace();
    return wm.promptTrials.adopt(wm.ensureOpened(input.bookId), input);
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
  handleSafe(IPC_CHANNELS.BOOK_LOCAL_MIRROR, async (payload) => {
    const { bookId, action } = LocalMirrorInputSchema.parse(payload);
    const wm = requireWorkspace();
    const source = wm.ensureOpened(bookId);
    const mirror = wm.localMirror;
    if (action === 'bind') {
      if (!services.selectFolder) throw new Error('当前环境无法打开目录选择器。');
      const title = source.repo.getBook(bookId)?.title;
      const pick = await services.selectFolder({ title: `为《${title}》选择父目录（将新建明文镜像）` });
      if (!pick.canceled && pick.path) {
        if (wm.ensureOpened(bookId) !== source) throw new Error('书籍已重新打开，请重新选择目录。');
        await mirror.bind(source, pick.path);
      }
    } else if (action === 'unbind') {
      mirror.unbind(bookId);
    } else if (action === 'sync') {
      await mirror.sync(bookId);
    } else if (action === 'reveal') {
      if (!services.revealPath) throw new Error('当前环境无法打开镜像目录。');
      await services.revealPath(mirror.revealDirectory(bookId));
    }
    return LocalMirrorStatusSchema.parse(mirror.status(bookId));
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
    return requireWorkspace().uploadBookToWebDav(input.bookId, input.format);
  });
  handleSafe(IPC_CHANNELS.WEBDAV_LIST_FILES, () => requireWorkspace().listWebDavRemoteFiles());
  handleSafe(IPC_CHANNELS.WEBDAV_DOWNLOAD_FILE, (payload) => {
    const input = WebDavDownloadFileInputSchema.parse(payload);
    return requireWorkspace().downloadWebDavFile(input);
  });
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
