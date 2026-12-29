import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import {
  extractNarrativeDnaZeroToken,
  validateNarrativeDnaPackJson
} from '@main/domain/style/narrativeDna';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type {
  NarrativeDnaSkillPack,
  StyleSkillPackRecord
} from '@shared/types/domain';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

const LlmDnaEnrichmentSchema = z.object({
  conflict_skeleton: z.array(z.string().min(1)).max(8),
  hook_patterns: z.array(z.string().min(1)).max(8),
  suggested_banned_phrases: z.array(z.string().min(2)).max(12)
});

export function listStyleSkillPacksImpl(
  globalRepo: GlobalRepositoryPort
): StyleSkillPackRecord[] {
  return globalRepo.listStyleSkillPacks?.() ?? [];
}

export async function deconstructNarrativeDnaImpl(params: {
  globalRepo: GlobalRepositoryPort;
  modelRouter?: ModelRouter;
  clock: ClockPort;
  name: string;
  sourceTitle: string;
  genreHint?: string;
  sourceText: string;
  useLlm?: boolean;
  bookId?: string | null;
}): Promise<StyleSkillPackRecord> {
  const id = randomUUID();
  let pack: NarrativeDnaSkillPack = extractNarrativeDnaZeroToken({
    id,
    name: params.name,
    sourceTitle: params.sourceTitle,
    genreHint: params.genreHint,
    sourceText: params.sourceText,
    nowMs: params.clock.nowMs()
  });

  if (params.useLlm && params.modelRouter) {
    try {
      const sampleText = params.sourceText.slice(0, 6000);
      const res = await params.modelRouter.generateStructuredJsonForRole(
        'extractor',
        {
          systemPrompt:
            '你是资深网文编辑与叙事拆书分析师。只输出结构化 JSON，总结所给参考文本的冲突推进骨架、章末钩子句式与需要避免的高频套话。',
          userPrompt: `书名：${params.sourceTitle}\n题材：${params.genreHint ?? '通用'}\n样本片段：\n${sampleText}`,
          schema: LlmDnaEnrichmentSchema,
          temperature: 0.2,
          metadata: params.bookId ? { bookId: params.bookId } : undefined
        }
      );
      pack = {
        ...pack,
        conflictSkeleton:
          res.data.conflict_skeleton.length > 0
            ? res.data.conflict_skeleton
            : pack.conflictSkeleton,
        hookPatterns:
          res.data.hook_patterns.length > 0
            ? res.data.hook_patterns
            : pack.hookPatterns,
        suggestedBannedPhrases: Array.from(
          new Set([
            ...pack.suggestedBannedPhrases,
            ...res.data.suggested_banned_phrases
          ])
        )
      };
    } catch {
      // Gracefully keep zero-token statistical DNA pack when LLM enrichment fails.
    }
  }

  return params.globalRepo.saveStyleSkillPack!({
    id: pack.id,
    name: pack.name,
    sourceTitle: pack.sourceTitle,
    genreHint: pack.genreHint,
    packJson: JSON.stringify(pack)
  });
}

export function importStyleSkillPackJsonImpl(
  globalRepo: GlobalRepositoryPort,
  rawJson: string
): StyleSkillPackRecord {
  const pack = validateNarrativeDnaPackJson(rawJson);
  return globalRepo.saveStyleSkillPack!({
    id: pack.id || randomUUID(),
    name: pack.name,
    sourceTitle: pack.sourceTitle,
    genreHint: pack.genreHint,
    packJson: JSON.stringify(pack)
  });
}

export function exportStyleSkillPackJsonImpl(
  globalRepo: GlobalRepositoryPort,
  packId: string
): { json: string; suggestedFileName: string } {
  const rec = globalRepo.getStyleSkillPack?.(packId);
  if (!rec) {
    throw new PipelineStateError(`Style skill pack "${packId}" not found.`);
  }
  const safeName = rec.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40) || 'dna';
  return {
    json: rec.packJson,
    suggestedFileName: `narrative-dna-${safeName}.json`
  };
}

export function mountStyleSkillPackToBookImpl(params: {
  globalRepo: GlobalRepositoryPort;
  ctx: OpenedBookContext;
  bookId: string;
  packId: string;
}): { addedSamples: number; mergedBannedPhrases: number } {
  const rec = params.globalRepo.getStyleSkillPack?.(params.packId);
  if (!rec) {
    throw new PipelineStateError(`Style skill pack "${params.packId}" not found.`);
  }
  const pack = validateNarrativeDnaPackJson(rec.packJson);
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }

  let addedSamples = 0;
  for (const sample of pack.samples) {
    params.ctx.repo.upsertStyleSample?.({
      id: randomUUID(),
      title: `[DNA] ${sample.title}`.slice(0, 80),
      sceneTag: sample.sceneTag,
      content: sample.content,
      sourceChapterIndex: null,
      pinned: addedSamples === 0,
      enabled: true
    });
    addedSamples += 1;
  }

  let parsedProfile: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(book.styleProfileJson);
    if (raw && typeof raw === 'object') {
      parsedProfile = raw as Record<string, unknown>;
    }
  } catch {
    parsedProfile = {};
  }
  const existingBanned = Array.isArray(parsedProfile.bannedPhrases)
    ? parsedProfile.bannedPhrases.filter((p): p is string => typeof p === 'string')
    : [];
  const nextBanned = Array.from(
    new Set([...existingBanned, ...pack.suggestedBannedPhrases])
  );
  const mergedBannedPhrases = Math.max(0, nextBanned.length - existingBanned.length);

  params.ctx.repo.updateBook(params.bookId, {
    styleProfileJson: JSON.stringify({
      ...parsedProfile,
      bannedPhrases: nextBanned,
      mountedSkillPackId: pack.id,
      mountedSkillPackName: pack.name,
      narrativeDnaFingerprint: pack.fingerprint
    })
  });

  return { addedSamples, mergedBannedPhrases };
}

export function deleteStyleSkillPackImpl(
  globalRepo: GlobalRepositoryPort,
  packId: string
): { ok: true } {
  globalRepo.deleteStyleSkillPack?.(packId);
  return { ok: true };
}
