import { randomUUID } from 'node:crypto';
import type { ClockPort } from '@main/domain/ports';
import { LoreMatcher } from '@main/domain/memory/loreMatcher';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { analyzeVolumePacing, auditBookConsistency } from '@main/domain/state';
import type {
  ChapterVersionRecord,
  ConsistencyAuditReport,
  LoreTestMatchResult,
  StyleSampleRecord,
  StyleSampleTag,
  VolumePacingReport
} from '@shared/types/domain';
import type { UpsertLoreInput } from '@shared/contracts/pipeline';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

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

export async function upsertLoreEntryImpl(
  ctx: OpenedBookContext,
  input: UpsertLoreInput
) {
  const saved = ctx.repo.upsertLoreEntry({
    id: input.id ?? randomUUID(),
    category: input.category,
    title: input.title,
    keysJson: input.keysJson,
    secondaryKeysJson: input.secondaryKeysJson,
    content: input.content,
    constant: input.constant,
    selective: input.selective,
    insertionOrder: input.insertionOrder,
    tokenEstimate: estimateTokenCount(input.content),
    unlockedChapterIndex: input.unlockedChapterIndex,
    enabled: input.enabled,
    ownerCharacterId: input.ownerCharacterId ?? null,
    v2MetaJson: input.v2MetaJson ?? '{}'
  });

  if (!saved.enabled) {
    ctx.repo.deleteMemoryChunksBySource('lore', saved.id);
    return saved;
  }

  const extraTerms = [
    saved.title,
    ...parseKeysSafe(saved.keysJson),
    ...parseKeysSafe(saved.secondaryKeysJson)
  ];

  await ctx.retriever.indexTextChunks({
    sourceType: 'lore',
    sourceId: saved.id,
    chapterIndex: saved.unlockedChapterIndex,
    text: `${saved.title}\n${saved.content}`,
    extraTerms,
    bestEffortEmbedding: true
  });
  return saved;
}

export function testLoreMatchImpl(
  ctx: OpenedBookContext,
  loreMatcher: LoreMatcher,
  input: {
    bookId: string;
    seedText: string;
    currentChapterIndex: number;
  }
): LoreTestMatchResult {
  const result = loreMatcher.scan({
    entries: ctx.repo.listLoreEntries(),
    seedText: input.seedText,
    currentChapterIndex: input.currentChapterIndex,
    characters: ctx.repo.listCharacters(),
    maxRecursionDepth: 2
  });
  return {
    constantEntries: result.constantEntries.map((item) => ({
      loreId: item.entry.id,
      title: item.entry.title,
      depth: item.depth,
      matchedKeys: item.matchedKeys,
      tokenCount: item.tokenCount
    })),
    dynamicEntries: result.dynamicEntries.map((item) => ({
      loreId: item.entry.id,
      title: item.entry.title,
      depth: item.depth,
      matchedKeys: item.matchedKeys,
      tokenCount: item.tokenCount
    })),
    spoilerLockedIds: result.spoilerLockedIds,
    matchedCharacters: result.matchedCharacters.map((m) => ({
      characterId: m.character.id,
      name: m.character.name,
      matchedTerms: m.matchedTerms
    }))
  };
}

export function auditConsistencyImpl(
  ctx: OpenedBookContext,
  clock: ClockPort,
  input: {
    bookId: string;
    overdueChapterThreshold?: number;
  }
): ConsistencyAuditReport {
  const book = ctx.repo.getBook(input.bookId);
  const chapters = ctx.repo.listChaptersByBook(input.bookId);
  const characters = ctx.repo.listCharacters();
  const snapshots = characters.flatMap((c) => ctx.repo.listCharacterSnapshots(c.id));
  const chapterTexts: Record<string, string> = {};
  for (const ch of chapters) {
    if (!ch.activeVersionId) continue;
    const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
    if (ver?.contentMd) {
      chapterTexts[String(ch.chapterIndex)] = ver.contentMd;
    }
  }
  return auditBookConsistency({
    volumes: ctx.repo.listVolumes(input.bookId),
    chapters,
    characters,
    snapshots,
    loreEntries: ctx.repo.listLoreEntries(),
    foreshadowing: ctx.repo.listForeshadowing(),
    uniqueItems: ctx.repo.listUniqueItems?.() ?? [],
    timelineEvents: ctx.repo.listTimelineEvents(),
    chapterTexts,
    povMode: book?.povMode,
    overdueChapterThreshold: input.overdueChapterThreshold,
    nowMs: clock.nowMs()
  });
}

export function getVolumePacingImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    volumeId: string;
    passThreshold?: number;
  }
): VolumePacingReport {
  const book = ctx.repo.getBook(input.bookId);
  const volume = ctx.repo.getVolume(input.volumeId);
  if (!book || !volume || volume.bookId !== input.bookId) {
    throw new PipelineStateError('未找到目标书籍或卷记录。');
  }
  const chapters = ctx.repo.listChaptersByVolume(volume.id);
  const versionsById = new Map<string, ChapterVersionRecord>();
  for (const ch of chapters) {
    if (ch.activeVersionId) {
      const ver = ctx.repo.getChapterVersion(ch.activeVersionId);
      if (ver) {
        versionsById.set(ver.id, ver);
      }
    }
  }
  const foreshadowing = ctx.repo.listForeshadowing();
  return analyzeVolumePacing({
    volumeId: volume.id,
    targetChapterWords: book.targetChapterWords,
    chapters,
    versionsById,
    foreshadowing,
    passThreshold: input.passThreshold
  });
}

export function upsertStyleSampleImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    id?: string;
    title: string;
    sceneTag: StyleSampleTag;
    content: string;
    sourceChapterIndex?: number | null;
    pinned?: boolean;
    enabled?: boolean;
  }
): StyleSampleRecord {
  return ctx.repo.upsertStyleSample({
    id: input.id ?? randomUUID(),
    title: input.title.trim(),
    sceneTag: input.sceneTag,
    content: input.content.trim(),
    sourceChapterIndex: input.sourceChapterIndex ?? null,
    pinned: Boolean(input.pinned),
    enabled: input.enabled ?? true
  });
}
