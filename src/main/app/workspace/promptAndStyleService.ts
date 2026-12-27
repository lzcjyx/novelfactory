import type {
  ClockPort,
  GlobalRepositoryPort,
  PromptTemplateResolverPort
} from '@main/domain/ports';
import {
  PROMPT_KEY_ORDER,
  buildPresetTemplate,
  buildPromptLibraryViews,
  validatePromptTemplate
} from '@main/domain/prompts';
import {
  buildStyleAuditV2Report,
  mergeBannedPhrases
} from '@main/domain/style';
import { cosineSimilarity } from '@main/infra/retrieval/vectorMath';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type {
  ExportPlatformPreset,
  ModelBinding,
  PromptLibraryEntryView,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  StyleAuditV2Report
} from '@shared/types/domain';
import { supportsEmbeddings } from '@shared/contracts/ai';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

function parseStyleProfileBanned(styleProfileJson: string): {
  parsed: Record<string, unknown>;
  bannedPhrases: string[];
} {
  try {
    const parsed = JSON.parse(styleProfileJson) as Record<string, unknown>;
    const custom = Array.isArray(parsed?.bannedPhrases)
      ? parsed.bannedPhrases.filter((p): p is string => typeof p === 'string')
      : [];
    return {
      parsed: parsed && typeof parsed === 'object' ? parsed : {},
      bannedPhrases: mergeBannedPhrases(custom)
    };
  } catch {
    return {
      parsed: {},
      bannedPhrases: mergeBannedPhrases([])
    };
  }
}

export function createPromptResolverImpl(
  globalRepo: GlobalRepositoryPort,
  bookRepo: OpenedBookContext['repo']
): PromptTemplateResolverPort {
  return {
    resolve(promptKey: PromptTemplateKey) {
      const bookOverride = bookRepo.getPromptOverride?.(promptKey) ?? null;
      if (bookOverride) {
        return {
          systemTemplate: bookOverride.systemTemplate,
          userTemplate: bookOverride.userTemplate,
          presetId: bookOverride.presetId,
          scope: 'book' as const
        };
      }
      const globalOverride = globalRepo.getPromptTemplate?.(promptKey) ?? null;
      if (globalOverride) {
        return {
          systemTemplate: globalOverride.systemTemplate,
          userTemplate: globalOverride.userTemplate,
          presetId: globalOverride.presetId,
          scope: 'global' as const
        };
      }
      return null;
    }
  };
}

export function listPromptTemplatesImpl(
  globalRepo: GlobalRepositoryPort,
  ctx?: OpenedBookContext | null
): PromptLibraryEntryView[] {
  const globalOverrides = new Map<PromptTemplateKey, PromptTemplateRecord>();
  for (const rec of globalRepo.listPromptTemplates?.() ?? []) {
    globalOverrides.set(rec.promptKey, rec);
  }
  const bookOverrides = new Map<PromptTemplateKey, PromptTemplateRecord>();
  if (ctx) {
    for (const rec of ctx.repo.listPromptOverrides?.() ?? []) {
      bookOverrides.set(rec.promptKey, rec);
    }
  }
  return buildPromptLibraryViews({ globalOverrides, bookOverrides });
}

export function savePromptTemplateImpl(params: {
  globalRepo: GlobalRepositoryPort;
  ctx?: OpenedBookContext | null;
  scope: 'global' | 'book';
  promptKey: PromptTemplateKey;
  presetId: PromptPresetId;
  systemTemplate: string;
  userTemplate: string;
  note?: string;
}): PromptTemplateRecord {
  const validation = validatePromptTemplate(
    params.promptKey,
    params.systemTemplate,
    params.userTemplate
  );
  if (!validation.valid) {
    const unknown = [
      ...validation.unknownSystemVars.map((v) => `system:{{${v}}}`),
      ...validation.unknownUserVars.map((v) => `user:{{${v}}}`)
    ];
    throw new PipelineStateError(
      `模板包含未知占位符：${unknown.join('、')}，请使用右侧列出的允许变量。`
    );
  }
  if (params.scope === 'book') {
    if (!params.ctx) {
      throw new PipelineStateError('保存书籍级 Prompt 覆写前请先打开一本书。');
    }
    return params.ctx.repo.savePromptOverride!({
      promptKey: params.promptKey,
      presetId: params.presetId,
      systemTemplate: params.systemTemplate,
      userTemplate: params.userTemplate,
      note: params.note
    });
  }
  return params.globalRepo.savePromptTemplate!({
    promptKey: params.promptKey,
    presetId: params.presetId,
    systemTemplate: params.systemTemplate,
    userTemplate: params.userTemplate,
    note: params.note
  });
}

export function resetPromptTemplateImpl(params: {
  globalRepo: GlobalRepositoryPort;
  ctx?: OpenedBookContext | null;
  scope: 'global' | 'book';
  promptKey: PromptTemplateKey;
}): { ok: true } {
  if (params.scope === 'book') {
    if (!params.ctx) {
      throw new PipelineStateError('重置书籍级 Prompt 前请先打开一本书。');
    }
    params.ctx.repo.deletePromptOverride?.(params.promptKey);
    return { ok: true };
  }
  params.globalRepo.deletePromptTemplate?.(params.promptKey);
  return { ok: true };
}

export function applyPromptPresetImpl(params: {
  globalRepo: GlobalRepositoryPort;
  ctx?: OpenedBookContext | null;
  scope: 'global' | 'book';
  presetId: PromptPresetId;
}): { appliedCount: number } {
  if (params.scope === 'book' && !params.ctx) {
    throw new PipelineStateError('应用书籍级预设前请先打开一本书。');
  }
  if (params.presetId === 'baseline') {
    let count = 0;
    for (const key of PROMPT_KEY_ORDER) {
      const removed =
        params.scope === 'book'
          ? (params.ctx!.repo.deletePromptOverride?.(key) ?? 0)
          : (params.globalRepo.deletePromptTemplate?.(key) ?? 0);
      count += removed;
    }
    return { appliedCount: count };
  }
  let appliedCount = 0;
  for (const key of PROMPT_KEY_ORDER) {
    const built = buildPresetTemplate(key, params.presetId);
    if (params.scope === 'book') {
      params.ctx!.repo.savePromptOverride!({
        promptKey: key,
        presetId: params.presetId,
        systemTemplate: built.systemTemplate,
        userTemplate: built.userTemplate,
        note: `应用题材预设：${params.presetId}`
      });
    } else {
      params.globalRepo.savePromptTemplate!({
        promptKey: key,
        presetId: params.presetId,
        systemTemplate: built.systemTemplate,
        userTemplate: built.userTemplate,
        note: `应用题材预设：${params.presetId}`
      });
    }
    appliedCount += 1;
  }
  return { appliedCount };
}

export function listPromptHistoryImpl(params: {
  globalRepo: GlobalRepositoryPort;
  ctx?: OpenedBookContext | null;
  scope: 'global' | 'book';
  promptKey: PromptTemplateKey;
}): PromptTemplateHistoryRecord[] {
  if (params.scope === 'book') {
    if (!params.ctx) {
      throw new PipelineStateError('查看书籍级 Prompt 历史前请先打开一本书。');
    }
    return params.ctx.repo.listPromptOverrideHistory?.(params.promptKey) ?? [];
  }
  return params.globalRepo.listPromptTemplateHistory?.(params.promptKey) ?? [];
}

export function rollbackPromptTemplateImpl(params: {
  globalRepo: GlobalRepositoryPort;
  ctx?: OpenedBookContext | null;
  scope: 'global' | 'book';
  promptKey: PromptTemplateKey;
  historyId: string;
}): PromptTemplateRecord {
  const historyItem =
    params.scope === 'book'
      ? (params.ctx?.repo.getPromptOverrideHistoryById?.(params.historyId) ?? null)
      : (params.globalRepo.getPromptTemplateHistoryById?.(params.historyId) ?? null);
  if (!historyItem || historyItem.promptKey !== params.promptKey) {
    throw new PipelineStateError('未找到对应的历史 Prompt 版本。');
  }
  return savePromptTemplateImpl({
    globalRepo: params.globalRepo,
    ctx: params.ctx,
    scope: params.scope,
    promptKey: params.promptKey,
    presetId: historyItem.presetId,
    systemTemplate: historyItem.systemTemplate,
    userTemplate: historyItem.userTemplate,
    note: `回滚自 v${historyItem.versionNo}`
  });
}

export function addBannedPhraseImpl(
  ctx: OpenedBookContext,
  bookId: string,
  phrase: string
): { bannedPhrases: string[] } {
  const clean = phrase.trim();
  if (clean.length < 2) {
    throw new PipelineStateError('禁词长度至少为 2 个字符。');
  }
  const book = ctx.repo.getBook(bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${bookId}" not found.`);
  }
  const { parsed } = parseStyleProfileBanned(book.styleProfileJson);
  const existingCustom = Array.isArray(parsed.bannedPhrases)
    ? parsed.bannedPhrases.filter((p): p is string => typeof p === 'string')
    : [];
  const nextCustom = Array.from(new Set([...existingCustom, clean]));
  ctx.repo.updateBook(bookId, {
    styleProfileJson: JSON.stringify({
      ...parsed,
      bannedPhrases: nextCustom
    })
  });
  return {
    bannedPhrases: mergeBannedPhrases(nextCustom)
  };
}

export async function auditStyleV2Impl(params: {
  ctx: OpenedBookContext;
  bookId: string;
  globalRepo: GlobalRepositoryPort;
  modelRouter: ModelRouter;
  clock: ClockPort;
  recentChaptersLimit?: number;
  platformPreset?: ExportPlatformPreset;
}): Promise<StyleAuditV2Report> {
  const { ctx, bookId } = params;
  const book = ctx.repo.getBook(bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${bookId}" not found.`);
  }

  const limit = Math.max(1, Math.min(200, params.recentChaptersLimit ?? 30));
  const allChapters = ctx.repo
    .listChaptersByBook(bookId)
    .filter((ch) => Boolean(ch.activeVersionId))
    .sort((a, b) => a.chapterIndex - b.chapterIndex);
  const targetChapters = allChapters.slice(-limit);

  const chapterInputs = targetChapters
    .map((ch) => {
      const ver = ch.activeVersionId
        ? ctx.repo.getChapterVersion(ch.activeVersionId)
        : null;
      if (!ver || !ver.contentMd.trim()) {
        return null;
      }
      return {
        chapterIndex: ch.chapterIndex,
        title: ch.title,
        contentMd: ver.contentMd
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const { bannedPhrases } = parseStyleProfileBanned(book.styleProfileJson);
  const characters = ctx.repo.listCharacters();
  const loreEntries = ctx.repo.listLoreEntries();

  // Optional Mode A embedding similarity between latest chapter prose and pinned style samples
  let styleDriftSimilarity: number | null = null;
  const pinnedSamples = ctx.repo
    .listStyleSamples()
    .filter((s) => s.enabled && s.pinned && s.content.trim().length > 0);
  const embeddingBinding =
    params.globalRepo.getSetting<ModelBinding | null>('embedding_binding');
  if (
    chapterInputs.length > 0 &&
    pinnedSamples.length > 0 &&
    embeddingBinding?.providerId &&
    embeddingBinding?.model
  ) {
    const provider = params.globalRepo.getProviderMeta(embeddingBinding.providerId);
    if (provider?.isEnabled && supportsEmbeddings(provider.providerType)) {
      try {
        const latestSlice = chapterInputs[chapterInputs.length - 1]!.contentMd.slice(0, 2000);
        const sampleSlice = pinnedSamples
          .map((s) => s.content.trim())
          .join('\n\n')
          .slice(0, 2000);
        const res = await params.modelRouter.embedContent(embeddingBinding, {
          texts: [latestSlice, sampleSlice],
          taskType: 'SEMANTIC_SIMILARITY',
          metadata: { bookId }
        });
        if (res.vectors.length === 2 && res.vectors[0]!.length === res.vectors[1]!.length) {
          styleDriftSimilarity = Number(
            cosineSimilarity(res.vectors[0]!, res.vectors[1]!).toFixed(4)
          );
        }
      } catch {
        // Gracefully skip style drift embedding score when provider fails or is offline.
        styleDriftSimilarity = null;
      }
    }
  }

  return buildStyleAuditV2Report({
    bookId,
    chapters: chapterInputs,
    characters,
    loreEntries,
    bannedPhrases,
    platformPreset: params.platformPreset ?? 'standard',
    styleDriftSimilarity,
    nowMs: params.clock.nowMs()
  });
}
