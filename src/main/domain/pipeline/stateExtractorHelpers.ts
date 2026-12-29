import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort } from '@main/domain/ports';
import type { StateExtraction } from '@shared/contracts/pipeline';
import type {
  ArcChunkSummaryRecord,
  BookRecord,
  ChapterRecord,
  LoreCategory,
  TokenUsage,
  VolumeRecord
} from '@shared/types/domain';

export interface StateExtractorInput {
  repo: BookRepositoryPort;
  book: BookRecord;
  volume: VolumeRecord;
  chapter: ChapterRecord;
  versionId: string;
  finalProse: string;
  runId?: string;
  abortSignal?: AbortSignal;
  arcChunkSize?: number;
  enableVolumeSummary?: boolean;
  interCallDelayMs?: number;
  onCostAccrued?: (costUsd: number) => void;
  onCommitInTransaction?: (committed: { wordCount: number; versionId: string }) => void;
}

export interface StateExtractorOutput {
  extraction: StateExtraction;
  chapter: ChapterRecord;
  updatedSnapshotCount: number;
  createdDraftCharacterCount: number;
  plantedForeshadowingCount: number;
  updatedForeshadowingCount: number;
  createdLoreCount: number;
  createdLoreCandidateCount: number;
  createdLoreUpdateCandidateCount?: number;
  indexedChunkCount: number;
  arcSummaryCreated: ArcChunkSummaryRecord | null;
  volumeSummaryCreated: boolean;
  skippedReferences: string[];
  costUsd: number;
  usage: TokenUsage;
}

export interface PendingLoreCandidate {
  id: string;
  titleKey: string;
  category: LoreCategory;
  title: string;
  keys: string[];
  content: string;
}

export interface PendingLoreUpdate {
  id: string;
  targetLoreId: string;
  category: LoreCategory;
  title: string;
  appendKeys: string[];
  contents: string[];
  reasons: string[];
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens
  };
}

export function normalizeTitleKey(title: string): string {
  return title.trim().toLowerCase();
}

export function normalizeLoreTitleKey(title: string): string {
  return title
    .trim()
    .replace(/[《》「」『』“”"'‘’【】\[\]\s]+/g, '')
    .toLowerCase();
}

export function parseStringArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

export function formatExistingLoreSummary(
  repo: BookRepositoryPort,
  chapterIndex: number,
  chapterId: string,
  finalProse: string
): string {
  const proseLower = finalProse.toLowerCase();
  const matchesProse = (title: string, keys: readonly string[]): boolean => {
    const cleanTitle = normalizeLoreTitleKey(title);
    if (cleanTitle && proseLower.includes(cleanTitle)) {
      return true;
    }
    return keys.some((k) => {
      const normalized = k.trim().toLowerCase();
      return normalized.length >= 2 && proseLower.includes(normalized);
    });
  };

  const formalEntries = repo.listLoreEntries().map((entry) => {
    const keys = parseStringArraySafe(entry.keysJson);
    return { entry, keys, hit: matchesProse(entry.title, keys) };
  });
  formalEntries.sort((a, b) => {
    if (a.hit !== b.hit) return a.hit ? -1 : 1;
    if (a.entry.constant !== b.entry.constant) return a.entry.constant ? -1 : 1;
    return b.entry.unlockedChapterIndex - a.entry.unlockedChapterIndex;
  });

  const seenFormalKeys = new Set<string>();
  for (const { entry } of formalEntries) {
    const key = normalizeLoreTitleKey(entry.title);
    if (key) seenFormalKeys.add(key);
  }

  const lines: string[] = [];
  for (const { entry, keys } of formalEntries.slice(0, 60)) {
    const keyHint = keys.length > 0 ? `（关键词：${keys.slice(0, 4).join('/')}）` : '';
    lines.push(`- [正式/${entry.category}] ${entry.title}${keyHint} [id=${entry.id}]`);
  }

  const candidateEntries = repo
    .listLoreCandidates()
    .filter((c) => {
      const sameChapter =
        c.sourceChapterIndex === chapterIndex && c.sourceChapterId === chapterId;
      if (c.status === 'pending') return true;
      if (c.status === 'rejected' && sameChapter) return true;
      if (c.status === 'approved' && (c.kind ?? 'new') === 'new') {
        return !seenFormalKeys.has(normalizeLoreTitleKey(c.title));
      }
      return false;
    })
    .map((candidate) => {
      const keys = parseStringArraySafe(candidate.keysJson);
      return {
        candidate,
        keys,
        hit: matchesProse(candidate.title, keys),
        sameChapter:
          candidate.sourceChapterIndex === chapterIndex &&
          candidate.sourceChapterId === chapterId
      };
    });
  candidateEntries.sort((a, b) => {
    if (a.hit !== b.hit) return a.hit ? -1 : 1;
    return b.candidate.sourceChapterIndex - a.candidate.sourceChapterIndex;
  });

  for (const { candidate, keys, sameChapter } of candidateEntries.slice(0, 40)) {
    const isUpdate = candidate.kind === 'update';
    const tag = isUpdate
      ? candidate.status === 'rejected'
        ? '本章已驳回增补'
        : sameChapter
          ? '本章待审增补'
          : '待审增补'
      : candidate.status === 'rejected'
        ? '本章已驳回'
        : candidate.status === 'approved'
          ? '已批准'
          : sameChapter
            ? '本章待审'
            : '待审';
    const keyHint = keys.length > 0 ? `（关键词：${keys.slice(0, 4).join('/')}）` : '';
    lines.push(`- [${tag}/${candidate.category}] ${candidate.title}${keyHint}`);
  }

  return lines.join('\n');
}

export function preparePendingLoreCandidates(
  extraction: StateExtraction
): PendingLoreCandidate[] {
  const seenBatchLoreKeys = new Set<string>();
  const pendingLoreCandidates: PendingLoreCandidate[] = [];

  for (const candidate of extraction.new_lore_candidates) {
    const key = normalizeLoreTitleKey(candidate.title);
    if (!key || seenBatchLoreKeys.has(key)) {
      continue;
    }
    seenBatchLoreKeys.add(key);
    const trimmedTitle = candidate.title.trim();
    const trimmedKeys = Array.from(
      new Set(
        (candidate.keys.length > 0 ? candidate.keys : [trimmedTitle])
          .map((k) => k.trim())
          .filter(Boolean)
      )
    );
    pendingLoreCandidates.push({
      id: randomUUID(),
      titleKey: key,
      category: candidate.category as LoreCategory,
      title: trimmedTitle,
      keys: trimmedKeys.length > 0 ? trimmedKeys : [trimmedTitle],
      content: candidate.content.trim()
    });
  }

  return pendingLoreCandidates;
}

export function preparePendingLoreUpdates(
  repo: BookRepositoryPort,
  extraction: StateExtraction
): {
  pendingUpdateByTargetId: Map<string, PendingLoreUpdate>;
  preSkippedUpdateReasons: string[];
} {
  const formalLoreMapForPrep = new Map(
    repo.listLoreEntries().map((entry) => [entry.id, entry])
  );
  const pendingUpdateByTargetId = new Map<string, PendingLoreUpdate>();
  const preSkippedUpdateReasons: string[] = [];

  for (const upd of extraction.update_lore_candidates ?? []) {
    const target = formalLoreMapForPrep.get(upd.target_lore_id);
    if (!target) {
      preSkippedUpdateReasons.push(
        `忽略未知正式词条ID "${upd.target_lore_id}" 的增补提案`
      );
      continue;
    }
    const addition = upd.additional_content.trim();
    if (!addition) continue;
    const normalizedAdd = addition.replace(/\s+/g, '');
    const normalizedExisting = target.content.replace(/\s+/g, '');
    if (normalizedAdd && normalizedExisting.includes(normalizedAdd)) {
      continue;
    }
    const existingKeys = new Set(
      parseStringArraySafe(target.keysJson).map((k) => k.trim().toLowerCase())
    );
    const extraKeys = upd.new_keys
      .map((k) => k.trim())
      .filter((k) => k && !existingKeys.has(k.toLowerCase()));
    const bucket = pendingUpdateByTargetId.get(target.id);
    if (bucket) {
      const seenContent = bucket.contents.some(
        (c) => c.replace(/\s+/g, '') === normalizedAdd
      );
      if (!seenContent) bucket.contents.push(addition);
      for (const k of extraKeys) {
        if (!bucket.appendKeys.some((ek) => ek.toLowerCase() === k.toLowerCase())) {
          bucket.appendKeys.push(k);
        }
      }
      const cleanReason = upd.reason.trim();
      if (cleanReason && !bucket.reasons.includes(cleanReason)) {
        bucket.reasons.push(cleanReason);
      }
    } else {
      pendingUpdateByTargetId.set(target.id, {
        id: randomUUID(),
        targetLoreId: target.id,
        category: target.category,
        title: target.title,
        appendKeys: Array.from(new Set(extraKeys)),
        contents: [addition],
        reasons: upd.reason.trim() ? [upd.reason.trim()] : []
      });
    }
  }

  return { pendingUpdateByTargetId, preSkippedUpdateReasons };
}
