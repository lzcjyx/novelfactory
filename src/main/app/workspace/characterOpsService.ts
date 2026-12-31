import { randomUUID } from 'node:crypto';
import {
  charaCardV2ToInternal,
  exportCharacterToCharx,
  exportCharacterV2ToPng,
  importCharaCardV2PngToBook,
  importCharaCardV3ToBook,
  importCharxToBook,
  internalToCharaCardV2,
  internalToCharaCardV3,
  parseCharaCardV2Json
} from '@main/infra/formats';
import type { CharacterRecord } from '@shared/types/domain';
import type { UpsertCharacterInput } from '@shared/contracts/pipeline';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { PipelineLockError, PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

export function upsertCharacterImpl(ctx: OpenedBookContext, input: UpsertCharacterInput) {
  const id = input.id ?? randomUUID();
  const existing = input.id ? ctx.repo.getCharacter(input.id) : null;
  return ctx.repo.upsertCharacter({
    id,
    name: input.name,
    aliasesJson: input.aliasesJson,
    roleTier: input.roleTier,
    coreCardV2Json: input.coreCardV2Json,
    avatarPng: existing?.avatarPng ?? null,
    arcPlanJson: input.arcPlanJson,
    isActive: input.isActive,
    isDraft: input.isDraft ?? existing?.isDraft ?? false,
    sourceChapterIndex:
      input.sourceChapterIndex !== undefined
        ? input.sourceChapterIndex
        : existing?.sourceChapterIndex ?? null
  });
}

export function promoteCharacterDraftImpl(
  ctx: OpenedBookContext,
  input: { bookId: string; characterId: string }
) {
  const existing = ctx.repo.getCharacter(input.characterId);
  if (!existing) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  let nextCoreCardJson = existing.coreCardV2Json;
  try {
    const parsed = JSON.parse(existing.coreCardV2Json) as {
      data?: {
        tags?: unknown;
        extensions?: { novelFactory?: Record<string, unknown> };
      };
    };
    if (parsed && typeof parsed === 'object' && parsed.data) {
      if (Array.isArray(parsed.data.tags)) {
        parsed.data.tags = parsed.data.tags.filter((t) => t !== 'auto_draft');
      }
      if (parsed.data.extensions?.novelFactory) {
        parsed.data.extensions.novelFactory.isDraft = false;
      }
      nextCoreCardJson = JSON.stringify(parsed);
    }
  } catch {
    // keep existing JSON as-is
  }
  return ctx.repo.upsertCharacter({
    id: existing.id,
    name: existing.name,
    aliasesJson: existing.aliasesJson,
    roleTier: existing.roleTier,
    coreCardV2Json: nextCoreCardJson,
    avatarPng: existing.avatarPng,
    arcPlanJson: existing.arcPlanJson,
    isActive: true,
    isDraft: false,
    sourceChapterIndex: existing.sourceChapterIndex ?? null
  });
}

export function deleteCharacterDraftImpl(
  ctx: OpenedBookContext,
  input: { bookId: string; characterId: string }
): { ok: true; deletedCharacterId: string } {
  if (ctx.pipelineRunner.isBookLocked(input.bookId)) {
    throw new PipelineLockError(
      '当前有运行中的流水线任务，请先暂停或等待完成后再删除草稿角色卡。'
    );
  }
  const existing = ctx.repo.getCharacter(input.characterId);
  if (!existing) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  if (!existing.isDraft) {
    throw new PipelineStateError(
      `角色${formatCornerQuotedTitle(existing.name)}已是正式角色卡，仅允许直接删除自动提取的草稿卡。`
    );
  }
  ctx.repo.transaction(() => {
    const ownedLore = ctx.repo.listLoreEntriesByCharacter(existing.id);
    for (const lore of ownedLore) {
      ctx.repo.deleteMemoryChunksBySource('lore', lore.id);
    }
    ctx.repo.deleteCharacter(existing.id);
  });
  return { ok: true, deletedCharacterId: existing.id };
}

export function importCharacterV2JsonImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    jsonText: string;
    characterId?: string;
    roleTier?: UpsertCharacterInput['roleTier'];
  }
) {
  const card = parseCharaCardV2Json(JSON.parse(input.jsonText));
  const mapped = charaCardV2ToInternal(card, {
    characterId: input.characterId,
    roleTier: input.roleTier
  });
  return ctx.repo.transaction(() => {
    const existing = input.characterId ? ctx.repo.getCharacter(input.characterId) : null;
    const character = ctx.repo.upsertCharacter({
      ...mapped.character,
      avatarPng: existing?.avatarPng ?? mapped.character.avatarPng
    });
    ctx.repo.deleteLoreEntriesByCharacter(character.id);
    const savedLore = mapped.privateLoreEntries.map((entry) =>
      ctx.repo.upsertLoreEntry(entry)
    );
    if (mapped.initialSnapshot) {
      ctx.repo.upsertCharacterSnapshot(mapped.initialSnapshot);
    }
    return { character, importedLoreCount: savedLore.length };
  });
}

export function importCharacterV2PngImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    pngBase64: string;
    characterId?: string;
    roleTier?: UpsertCharacterInput['roleTier'];
  }
) {
  const bytes = Buffer.from(input.pngBase64, 'base64');
  const imported = importCharaCardV2PngToBook(ctx.repo, bytes, {
    characterId: input.characterId,
    roleTier: input.roleTier
  });
  return {
    character: imported.character,
    importedLoreCount: imported.privateLoreEntries.length
  };
}

export function exportCharacterV2JsonImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    characterId: string;
    asOfChapterIndex?: number;
  }
): { jsonText: string } {
  const character = ctx.repo.getCharacter(input.characterId);
  if (!character) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  const privateLoreEntries = ctx.repo.listLoreEntriesByCharacter(input.characterId);
  const snap =
    input.asOfChapterIndex !== undefined
      ? ctx.repo.getLatestSnapshotBeforeChapter(input.characterId, input.asOfChapterIndex)
      : null;
  const card = internalToCharaCardV2({
    character,
    privateLoreEntries,
    ...(snap && input.asOfChapterIndex !== undefined
      ? {
          snapshotOverlay: {
            chapterIndex: input.asOfChapterIndex,
            snapshot: snap,
            appendToScenario: true
          }
        }
      : {})
  });
  return { jsonText: JSON.stringify(card, null, 2) };
}

export function exportCharacterV2PngImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    characterId: string;
    asOfChapterIndex?: number;
  }
): { pngBase64: string } {
  const exported = exportCharacterV2ToPng(ctx.repo, input.characterId, {
    chapterIndex: input.asOfChapterIndex,
    includeDynamicSnapshot: input.asOfChapterIndex !== undefined,
    appendToScenario: true
  });
  return { pngBase64: Buffer.from(exported.pngBytes).toString('base64') };
}

export function importCharacterV3JsonImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    rawJson: string;
    unlockedChapterIndex?: number;
  }
): { character: CharacterRecord; importedLoreCount: number } {
  return importCharaCardV3ToBook(ctx.repo, input.rawJson, {
    unlockedChapterIndex: input.unlockedChapterIndex
  });
}

export function exportCharacterV3JsonImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    characterId: string;
    includeWorldBook?: boolean;
  }
): { json: string; suggestedFileName: string } {
  const character = ctx.repo.getCharacter(input.characterId);
  if (!character) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  const loreEntries = ctx.repo.listLoreEntriesByCharacter(character.id);
  const card = internalToCharaCardV3({
    character,
    loreEntries,
    includeWorldBook: input.includeWorldBook ?? true
  });
  const safeName =
    character.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 32) || 'character';
  return {
    json: JSON.stringify(card, null, 2),
    suggestedFileName: `${safeName}.ccv3.json`
  };
}

export function updateCharacterRelationshipImpl(
  ctx: Pick<OpenedBookContext, 'repo'>,
  input: {
    bookId: string;
    fromCharacterId: string;
    toCharacterId: string;
    asOfChapterIndex: number;
    label: string;
    attitudeScore: number;
  }
) {
  const char = ctx.repo.getCharacter(input.fromCharacterId);
  if (!char) {
    throw new PipelineStateError(`Character "${input.fromCharacterId}" not found.`);
  }
  const targetChar = ctx.repo.getCharacter(input.toCharacterId);
  if (!targetChar) {
    throw new PipelineStateError('目标角色已不存在，请刷新关系图。');
  }
  // Reading as of K can inherit an earlier state. A write at K must never change it.
  const chapterIndex = input.asOfChapterIndex;
  const existing = ctx.repo.getLatestSnapshotBeforeChapter(input.fromCharacterId, chapterIndex + 1);
  const exact = existing?.effectiveChapterIndex === chapterIndex ? existing : null;
  let rels: Array<{
    targetId: string;
    targetName?: string;
    attitudeScore: number;
    label: string;
  }> = [];
  if (existing) {
    try {
      rels = JSON.parse(existing.relationshipsJson);
    } catch {
      throw new PipelineStateError('角色关系快照无法解析，已取消保存以保护历史记录。');
    }
    if (!Array.isArray(rels) || rels.some((rel) => typeof rel?.targetId !== 'string')) {
      throw new PipelineStateError('角色关系快照格式异常，已取消保存以保护历史记录。');
    }
  }
  const idx = rels.findIndex((r) => r.targetId === input.toCharacterId);
  const updatedItem = {
    targetId: input.toCharacterId,
    targetName: targetChar.name,
    attitudeScore: input.attitudeScore,
    label: input.label
  };
  if (idx >= 0) {
    rels[idx] = { ...rels[idx], ...updatedItem };
  } else {
    rels.push(updatedItem);
  }
  return ctx.repo.upsertCharacterSnapshot({
    id: exact?.id ?? `snap-${randomUUID().slice(0, 12)}`,
    characterId: input.fromCharacterId,
    effectiveChapterIndex: chapterIndex,
    location: existing?.location ?? '',
    powerRealm: existing?.powerRealm ?? '',
    physicalMentalStatus: existing?.physicalMentalStatus ?? '',
    inventoryJson: existing?.inventoryJson ?? '[]',
    relationshipsJson: JSON.stringify(rels),
    knownSecretsJson: existing?.knownSecretsJson ?? '[]',
    asymmetricBeliefsJson: existing?.asymmetricBeliefsJson ?? '[]',
    permanentTraitsJson: existing?.permanentTraitsJson ?? '[]',
    isAlive: existing?.isAlive ?? true,
    sourceChapterId: exact?.sourceChapterId ?? null
  });
}

export function importCharacterCharxImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    base64: string;
    unlockedChapterIndex?: number;
  }
) {
  const bytes = Buffer.from(input.base64, 'base64');
  return importCharxToBook(ctx.repo, bytes, {
    unlockedChapterIndex: input.unlockedChapterIndex
  });
}

export function exportCharacterCharxImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    characterId: string;
    includeWorldBook?: boolean;
  }
) {
  const character = ctx.repo.getCharacter(input.characterId);
  if (!character) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  const loreEntries = ctx.repo.listLoreEntriesByCharacter(character.id);
  const out = exportCharacterToCharx({
    character,
    loreEntries,
    includeWorldBook: input.includeWorldBook ?? true
  });
  return {
    base64: out.buffer.toString('base64'),
    suggestedFileName: out.suggestedFileName,
    byteLength: out.buffer.byteLength
  };
}

export function setCharacterAvatarImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    characterId: string;
    pngBase64: string;
  }
) {
  const existing = ctx.repo.getCharacter(input.characterId);
  if (!existing) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  const buf = Buffer.from(input.pngBase64, 'base64');
  const isPng =
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;
  if (!isPng) {
    throw new PipelineStateError('头像必须是有效的 PNG 图片字节流。');
  }
  return ctx.repo.upsertCharacter({
    ...existing,
    avatarPng: new Uint8Array(buf)
  });
}

export function updateCharacterSnapshotMetaImpl(
  ctx: OpenedBookContext,
  input: {
    bookId: string;
    characterId: string;
    effectiveChapterIndex: number;
    permanentTraits: string[];
    asymmetricBeliefs: Array<{
      topic: string;
      beliefState: 'knows' | 'unaware' | 'false_belief';
      note: string;
    }>;
  }
) {
  const existingChar = ctx.repo.getCharacter(input.characterId);
  if (!existingChar) {
    throw new PipelineStateError(`Character "${input.characterId}" not found.`);
  }
  const chIdx = Math.max(0, input.effectiveChapterIndex);
  const allSnaps = ctx.repo.listCharacterSnapshots(input.characterId);
  const exact = allSnaps.find((s) => s.effectiveChapterIndex === chIdx);
  const fallback = allSnaps
    .filter((s) => s.effectiveChapterIndex <= chIdx)
    .sort((a, b) => b.effectiveChapterIndex - a.effectiveChapterIndex)[0];
  const base = exact ?? fallback;
  return ctx.repo.upsertCharacterSnapshot({
    id: exact?.id ?? `snap-${randomUUID().slice(0, 12)}`,
    characterId: input.characterId,
    effectiveChapterIndex: chIdx,
    location: base?.location ?? '',
    powerRealm: base?.powerRealm ?? '',
    physicalMentalStatus: base?.physicalMentalStatus ?? '',
    inventoryJson: base?.inventoryJson ?? '[]',
    relationshipsJson: base?.relationshipsJson ?? '[]',
    knownSecretsJson: base?.knownSecretsJson ?? '[]',
    permanentTraitsJson: JSON.stringify(input.permanentTraits),
    asymmetricBeliefsJson: JSON.stringify(input.asymmetricBeliefs),
    isAlive: base?.isAlive ?? true,
    sourceChapterId: exact?.sourceChapterId ?? null
  });
}
