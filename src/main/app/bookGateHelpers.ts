import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { buildDraftCharaCardV2Object } from '@main/domain/state';
import type { ArchitectBlueprint } from '@shared/contracts/pipeline';
import type {
  ApprovalStatus,
  BookRecord,
  ChapterForeshadowingAction,
  ChapterRecord,
  VolumePacingStyle,
  VolumeRecord
} from '@shared/types/domain';
import { PipelineStateError } from './pipelineErrors';

export interface GenerateBlueprintOptions {
  userPremise: string;
  estimatedVolumes?: number;
  abortSignal?: AbortSignal;
}

export interface GenerateVolumeChaptersOptions {
  chapterCount: number;
  startChapterIndex?: number;
  transitionHook?: string;
  pacingStyle?: VolumePacingStyle;
  batchFocus?: string;
  previewOnly?: boolean;
  abortSignal?: AbortSignal;
}

export interface CommitVolumeChapterInput {
  chapterIndex: number;
  title: string;
  outlineBrief: string;
  chapterHook?: string;
  featuredCharacterNames?: string[];
  foreshadowingActions?: ChapterForeshadowingAction[];
}

export function commitBlueprintToRepo(
  repo: BookRepositoryPort,
  bookId: string,
  blueprint: ArchitectBlueprint
): {
  book: BookRecord;
  volumes: VolumeRecord[];
  createdCharacterCount: number;
  createdLoreCount: number;
} {
  return repo.transaction(() => {
    const updatedBook = repo.updateBook(bookId, {
      worldRulesJson: JSON.stringify(blueprint.world_rules),
      masterOutlineJson: JSON.stringify(blueprint.master_outline),
      masterOutlineStatus: 'draft'
    });

    // Seed volumes (update existing draft volumes by index, or create missing)
    const existingVolumes = new Map(
      repo.listVolumes(bookId).map((v) => [v.volumeIndex, v])
    );
    const resultVolumes: VolumeRecord[] = [];
    for (const volPlan of blueprint.master_outline.volumes) {
      const existing = existingVolumes.get(volPlan.volume_index);
      if (existing) {
        const updatedVol = repo.updateVolume(existing.id, {
          title: volPlan.title,
          arcGoal: volPlan.arc_goal,
          outlineJson: JSON.stringify(volPlan),
          outlineStatus:
            existing.outlineStatus === 'completed' ? 'completed' : 'draft'
        });
        resultVolumes.push(updatedVol);
      } else {
        const created = repo.createVolume({
          id: randomUUID(),
          bookId,
          volumeIndex: volPlan.volume_index,
          title: volPlan.title,
          arcGoal: volPlan.arc_goal,
          outlineJson: JSON.stringify(volPlan),
          outlineStatus: 'draft',
          summaryText: '',
          budgetLimitUsd: null
        });
        resultVolumes.push(created);
      }
    }

    // Seed core characters + chapter-0 snapshots (deduped by exact name)
    const existingCharNames = new Set(
      repo.listCharacters().map((c) => c.name.trim().toLowerCase())
    );
    let createdCharacterCount = 0;

    for (const draft of blueprint.core_characters) {
      const normalized = draft.name.trim().toLowerCase();
      if (!normalized || existingCharNames.has(normalized)) {
        continue;
      }
      existingCharNames.add(normalized);
      const charId = randomUUID();
      const v2Card = buildDraftCharaCardV2Object({
        name: draft.name,
        aliases: draft.aliases,
        roleTier: draft.role_tier,
        personality: draft.personality,
        speechStyle: draft.speech_style,
        coreMotivation: draft.core_motivation,
        secret: draft.secret,
        arcGoal: draft.arc_goal
      });

      repo.upsertCharacter({
        id: charId,
        name: draft.name,
        aliasesJson: JSON.stringify(draft.aliases),
        roleTier: draft.role_tier,
        coreCardV2Json: JSON.stringify(v2Card),
        avatarPng: null,
        arcPlanJson: JSON.stringify({
          coreMotivation: draft.core_motivation,
          secret: draft.secret,
          arcGoal: draft.arc_goal
        }),
        isActive: true
      });

      repo.upsertCharacterSnapshot({
        id: randomUUID(),
        characterId: charId,
        effectiveChapterIndex: 0,
        location: draft.initial_location,
        powerRealm: draft.initial_power_realm,
        physicalMentalStatus: '正常',
        inventoryJson: '[]',
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        isAlive: true,
        sourceChapterId: null
      });
      createdCharacterCount += 1;
    }

    // Seed faction lore entries (deduped by normalized title)
    const existingLoreTitles = new Set(
      repo.listLoreEntries().map((l) => l.title.trim().toLowerCase())
    );
    let createdLoreCount = 0;

    for (const faction of blueprint.world_rules.factions) {
      const key = faction.name.trim().toLowerCase();
      if (!key || existingLoreTitles.has(key)) {
        continue;
      }
      existingLoreTitles.add(key);
      const content = `势力立场：${faction.alignment}\n核心诉求：${faction.core_interest}`;
      const keys = Array.from(new Set([faction.name, ...faction.keys]));
      repo.upsertLoreEntry({
        id: randomUUID(),
        category: 'faction',
        title: faction.name,
        keysJson: JSON.stringify(keys),
        secondaryKeysJson: '[]',
        content,
        constant: false,
        selective: true,
        insertionOrder: 50,
        tokenEstimate: estimateTokenCount(content),
        unlockedChapterIndex: 0,
        enabled: true
      });
      createdLoreCount += 1;
    }

    return {
      book: updatedBook,
      volumes: resultVolumes.sort((a, b) => a.volumeIndex - b.volumeIndex),
      createdCharacterCount,
      createdLoreCount
    };
  });
}

export function commitVolumeChaptersToRepo(
  repo: BookRepositoryPort,
  volume: VolumeRecord,
  input: {
    chapters: readonly CommitVolumeChapterInput[];
    keepApproved?: boolean;
  }
): {
  volume: VolumeRecord;
  chapters: ChapterRecord[];
} {
  return repo.transaction(() => {
    const savedChapters: ChapterRecord[] = [];
    for (const item of input.chapters) {
      const targetIndex = item.chapterIndex;
      const existing = repo.getChapterByIndex(targetIndex);
      if (existing) {
        if (existing.volumeId !== volume.id) {
          throw new PipelineStateError(
            `Chapter index ${targetIndex} already belongs to another volume.`
          );
        }
        if (existing.status === 'finalized') {
          throw new PipelineStateError(
            `Chapter ${targetIndex} is already finalized and cannot be overwritten by arc generation.`
          );
        }
        savedChapters.push(
          repo.updateChapter(existing.id, {
            title: item.title,
            outlineBrief: item.outlineBrief,
            chapterHook: item.chapterHook ?? '',
            featuredCharactersJson: JSON.stringify(item.featuredCharacterNames ?? []),
            foreshadowingActionsJson: JSON.stringify(item.foreshadowingActions ?? [])
          })
        );
      } else {
        savedChapters.push(
          repo.createChapter({
            id: randomUUID(),
            volumeId: volume.id,
            chapterIndex: targetIndex,
            title: item.title,
            outlineBrief: item.outlineBrief,
            chapterHook: item.chapterHook ?? '',
            featuredCharactersJson: JSON.stringify(item.featuredCharacterNames ?? []),
            foreshadowingActionsJson: JSON.stringify(item.foreshadowingActions ?? []),
            beatsJson: '[]',
            activeVersionId: null,
            status: 'planned',
            summaryShort: '',
            wordCount: 0
          })
        );
      }
    }

    let baseOutline: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(volume.outlineJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        baseOutline = parsed as Record<string, unknown>;
      }
    } catch {
      baseOutline = {};
    }
    const mergedByIndex = new Map<number, unknown>();
    if (Array.isArray(baseOutline.chapters)) {
      for (const entry of baseOutline.chapters) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { chapter_index?: unknown }).chapter_index === 'number'
        ) {
          mergedByIndex.set((entry as { chapter_index: number }).chapter_index, entry);
        }
      }
    }
    for (const item of input.chapters) {
      mergedByIndex.set(item.chapterIndex, {
        chapter_index: item.chapterIndex,
        title: item.title,
        outline_brief: item.outlineBrief,
        chapter_hook: item.chapterHook ?? '',
        featured_character_names: item.featuredCharacterNames ?? [],
        foreshadowing_actions: item.foreshadowingActions ?? []
      });
    }
    const mergedChapters = Array.from(mergedByIndex.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, val]) => val);

    const nextStatus: ApprovalStatus =
      input.keepApproved && volume.outlineStatus === 'approved'
        ? 'approved'
        : 'draft';

    const updatedVolume = repo.updateVolume(volume.id, {
      outlineJson: JSON.stringify({
        ...baseOutline,
        chapters: mergedChapters
      }),
      outlineStatus: nextStatus
    });

    return {
      volume: updatedVolume,
      chapters: savedChapters
    };
  });
}

export function syncUpdatedChapterIntoVolumeOutline(
  repo: BookRepositoryPort,
  updated: ChapterRecord,
  patch: {
    chapterHook?: string;
    featuredCharactersJson?: string;
    foreshadowingActionsJson?: string;
  }
): void {
  const vol = repo.getVolume(updated.volumeId);
  if (!vol) return;
  try {
    const parsedVol = JSON.parse(vol.outlineJson);
    if (parsedVol && typeof parsedVol === 'object' && Array.isArray(parsedVol.chapters)) {
      const list = parsedVol.chapters as Array<Record<string, unknown>>;
      let touched = false;
      const nextList = list.map((entry) => {
        if (entry.chapter_index !== updated.chapterIndex) return entry;
        touched = true;
        return {
          ...entry,
          title: updated.title,
          outline_brief: updated.outlineBrief,
          ...(patch.chapterHook !== undefined ? { chapter_hook: updated.chapterHook } : {}),
          ...(patch.featuredCharactersJson !== undefined
            ? { featured_character_names: JSON.parse(updated.featuredCharactersJson ?? '[]') }
            : {}),
          ...(patch.foreshadowingActionsJson !== undefined
            ? { foreshadowing_actions: JSON.parse(updated.foreshadowingActionsJson ?? '[]') }
            : {})
        };
      });
      if (touched) {
        repo.updateVolume(vol.id, {
          outlineJson: JSON.stringify({ ...parsedVol, chapters: nextList })
        });
      }
    }
  } catch {
    // ignore non-JSON volume outline text
  }
}
