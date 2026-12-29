import { randomUUID } from 'node:crypto';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import type { SeriesRecord, SeriesWithBooks } from '@shared/types/domain';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

export function listSeriesImpl(globalRepo: GlobalRepositoryPort): SeriesWithBooks[] {
  return globalRepo.listSeries?.() ?? [];
}

export function upsertSeriesImpl(
  globalRepo: GlobalRepositoryPort,
  input: {
    id?: string;
    name: string;
    description?: string;
    sharedTimelineJson?: string;
  }
): SeriesRecord {
  if (!globalRepo.upsertSeries) {
    throw new PipelineStateError('当前数据库不支持系列宇宙持久化。');
  }
  const cleanName = input.name.trim();
  if (!cleanName) {
    throw new PipelineStateError('系列宇宙名称不能为空。');
  }
  return globalRepo.upsertSeries({
    id: input.id ?? `series-${randomUUID().slice(0, 10)}`,
    name: cleanName,
    description: (input.description ?? '').trim(),
    sharedTimelineJson: input.sharedTimelineJson ?? '[]'
  });
}

export function deleteSeriesImpl(
  globalRepo: GlobalRepositoryPort,
  seriesId: string
): { ok: true } {
  globalRepo.deleteSeries?.(seriesId);
  return { ok: true };
}

export function linkBookToSeriesImpl(
  globalRepo: GlobalRepositoryPort,
  input: {
    seriesId: string;
    bookId: string;
    readingOrder?: number;
    roleLabel?: string;
  }
): { ok: true } {
  if (!globalRepo.linkBookToSeries) {
    throw new PipelineStateError('当前数据库不支持系列关联。');
  }
  globalRepo.linkBookToSeries({
    seriesId: input.seriesId,
    bookId: input.bookId,
    readingOrder: input.readingOrder ?? 1,
    roleLabel: (input.roleLabel ?? '主线').trim() || '主线'
  });
  return { ok: true };
}

export function unlinkBookFromSeriesImpl(
  globalRepo: GlobalRepositoryPort,
  seriesId: string,
  bookId: string
): { ok: true } {
  globalRepo.unlinkBookFromSeries?.(seriesId, bookId);
  return { ok: true };
}

export function syncEntitiesBetweenBooksImpl(params: {
  sourceCtx: OpenedBookContext;
  targetCtx: OpenedBookContext;
  characterIds?: string[];
  loreIds?: string[];
}): { syncedCharacters: number; syncedLore: number; skippedDuplicates: number } {
  if (params.sourceCtx.bookId === params.targetCtx.bookId) {
    throw new PipelineStateError('源书与目标书不能相同。');
  }
  const srcChars = params.sourceCtx.repo.listCharacters();
  const targetCharNames = new Set(
    params.targetCtx.repo.listCharacters().map((c) => c.name.trim())
  );
  const srcLore = params.sourceCtx.repo.listLoreEntries();
  const targetLoreTitles = new Set(
    params.targetCtx.repo.listLoreEntries().map((l) => l.title.trim())
  );

  const selectedChars =
    params.characterIds && params.characterIds.length > 0
      ? srcChars.filter((c) => params.characterIds!.includes(c.id))
      : srcChars;
  const selectedLore =
    params.loreIds && params.loreIds.length > 0
      ? srcLore.filter((l) => params.loreIds!.includes(l.id))
      : srcLore;

  let syncedCharacters = 0;
  let syncedLore = 0;
  let skippedDuplicates = 0;

  params.targetCtx.repo.transaction(() => {
    for (const ch of selectedChars) {
      if (targetCharNames.has(ch.name.trim())) {
        skippedDuplicates += 1;
        continue;
      }
      params.targetCtx.repo.upsertCharacter({
        id: `chr-${randomUUID().slice(0, 12)}`,
        name: ch.name,
        aliasesJson: ch.aliasesJson,
        roleTier: ch.roleTier,
        coreCardV2Json: ch.coreCardV2Json,
        avatarPng: ch.avatarPng,
        arcPlanJson: ch.arcPlanJson,
        isActive: ch.isActive,
        isDraft: false
      });
      targetCharNames.add(ch.name.trim());
      syncedCharacters += 1;
    }

    for (const lore of selectedLore) {
      if (targetLoreTitles.has(lore.title.trim())) {
        skippedDuplicates += 1;
        continue;
      }
      params.targetCtx.repo.upsertLoreEntry({
        id: `lore-${randomUUID().slice(0, 12)}`,
        category: lore.category,
        title: lore.title,
        keysJson: lore.keysJson,
        secondaryKeysJson: lore.secondaryKeysJson,
        content: lore.content,
        constant: lore.constant,
        selective: lore.selective,
        insertionOrder: lore.insertionOrder,
        tokenEstimate: lore.tokenEstimate,
        unlockedChapterIndex: 0,
        enabled: lore.enabled,
        ownerCharacterId: null,
        v2MetaJson: lore.v2MetaJson
      });
      targetLoreTitles.add(lore.title.trim());
      syncedLore += 1;
    }
  });

  return { syncedCharacters, syncedLore, skippedDuplicates };
}
