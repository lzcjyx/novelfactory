import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ClockPort, GlobalRepositoryPort } from '@main/domain/ports';
import { parseManuscriptImportSource } from '@main/domain/import';
import { normalizeLoreTitleKey } from '@main/domain/pipeline';
import { buildReverseImportPrompt } from '@main/domain/prompts';
import { buildDraftCharaCardV2Object } from '@main/domain/state';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import { HybridRetriever } from '@main/infra/retrieval';
import type {
  BookWorkspaceState,
  MemoryChunkRecord,
  ReverseBookImportResult
} from '@shared/types/domain';
import {
  ReverseBookImportResultSchema,
  type ImportBookFromTextInput
} from '@shared/contracts/pipeline';
import {
  buildBookSlug,
  validateAndEnsureWritableDir,
  type OpenedBookContext
} from './types';

export interface ReverseImportServiceCallbacks {
  globalRepo: GlobalRepositoryPort;
  modelRouter: ModelRouter;
  clock: ClockPort;
  getDefaultBooksRootDir: () => string;
  refreshEmbeddingClient: (retriever: HybridRetriever, bookId: string) => void;
  registerContext: (
    bookId: string,
    dbPath: string,
    db: SqliteDatabase,
    repo: BookRepository
  ) => OpenedBookContext;
  removeOpenedContext: (bookId: string) => void;
  readWorkspaceState: (ctx: OpenedBookContext) => BookWorkspaceState;
}

export async function importBookFromTextImpl(
  callbacks: ReverseImportServiceCallbacks,
  input: ImportBookFromTextInput
): Promise<ReverseBookImportResult> {
  const parsed = parseManuscriptImportSource({
    files: input.files,
    rawText: input.rawText,
    mode: input.mode
  });
  const rootDir = input.parentDir
    ? validateAndEnsureWritableDir(input.parentDir)
    : validateAndEnsureWritableDir(callbacks.getDefaultBooksRootDir());

  const importedChapterCount = parsed.chapters.length;
  const nextChapterIndex = importedChapterCount + 1;
  const upcomingTargetCount = input.upcomingChapterCount;

  const prompt = buildReverseImportPrompt({
    bookTitle: input.title,
    genrePreset: input.genrePreset,
    povMode: input.povMode,
    targetTotalWords: input.targetTotalWords,
    targetChapterWords: input.targetChapterWords,
    detectedMode: parsed.detectedMode,
    importedChapterCount,
    nextChapterIndex,
    upcomingChapterCount: upcomingTargetCount,
    sourceContent: parsed.analysisText
  });

  // Strictly run LLM reverse extraction BEFORE creating any folder/SQLite file on disk
  // so failed extraction never leaves orphan directories or pollutes existing books.
  const extractRes = await callbacks.modelRouter.generateStructuredJsonForRole(
    'architect',
    {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: ReverseBookImportResultSchema,
      schemaName: 'reverse_book_import_blueprint',
      schemaDescription:
        'Reverse-extracted world rules, draft characters, pending lore candidates, timeline events, foreshadowing, and upcoming chapter outlines.',
      metadata: {
        agentRole: 'architect'
      }
    }
  );

  const payload = extractRes.data;
  const bookId = randomUUID();
  const slug = buildBookSlug(input.title, bookId);
  const bookDir = join(rootDir, slug);
  const dbPath = join(bookDir, 'novel.sqlite');

  let db: SqliteDatabase | null = null;
  let dirCreated = false;
  let committedToIndex = false;

  try {
    dirCreated = !existsSync(bookDir);
    mkdirSync(bookDir, { recursive: true });
    db = openSqliteDatabase(dbPath);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db, callbacks.clock);
    const retriever = new HybridRetriever(repo);
    callbacks.refreshEmbeddingClient(retriever, bookId);

    const summaryByChapterIndex = new Map<number, string>();
    for (const s of payload.chapter_summaries) {
      if (!summaryByChapterIndex.has(s.chapter_index)) {
        summaryByChapterIndex.set(s.chapter_index, s.summary_short.trim());
      }
    }

    const entityTerms = payload.characters
      .flatMap((c) => [c.name.trim(), ...c.aliases.map((a) => a.trim())])
      .filter(Boolean);

    const preparedChapterIds = parsed.chapters.map(() => randomUUID());
    const chunksToInsert: MemoryChunkRecord[] = [];
    for (let i = 0; i < parsed.chapters.length; i += 1) {
      const ch = parsed.chapters[i]!;
      const chId = preparedChapterIds[i]!;
      const proseChunks = await retriever.prepareTextChunks({
        sourceType: 'chapter_prose',
        sourceId: chId,
        chapterIndex: ch.chapterIndex,
        text: ch.contentMd,
        extraTerms: entityTerms,
        bestEffortEmbedding: true
      });
      chunksToInsert.push(...proseChunks);
      const summaryText = summaryByChapterIndex.get(ch.chapterIndex);
      if (summaryText) {
        const sumChunks = await retriever.prepareTextChunks({
          sourceType: 'chapter_summary',
          sourceId: chId,
          chapterIndex: ch.chapterIndex,
          text: summaryText,
          extraTerms: entityTerms,
          bestEffortEmbedding: true
        });
        chunksToInsert.push(...sumChunks);
      }
    }

    const counts = repo.transaction(() => {
      repo.createBook({
        id: bookId,
        title: input.title,
        genrePreset: input.genrePreset,
        povMode: input.povMode,
        targetTotalWords: input.targetTotalWords,
        targetChapterWords: input.targetChapterWords,
        worldRulesJson: JSON.stringify(payload.world_rules),
        masterOutlineJson: JSON.stringify(payload.master_outline),
        masterOutlineStatus: 'draft',
        styleProfileJson: JSON.stringify({})
      });

      const firstPlanVol = payload.master_outline.volumes[0];
      const plannedUpcoming = payload.upcoming_chapters.slice(
        0,
        Math.max(0, upcomingTargetCount)
      );
      const volumeOutlinePayload = {
        ...(firstPlanVol ?? {}),
        chapters: plannedUpcoming.map((item, i) => ({
          chapter_index: nextChapterIndex + i,
          title: item.title,
          outline_brief: item.outline_brief,
          featured_character_names: item.featured_character_names,
          chapter_hook: item.chapter_hook,
          foreshadowing_actions: []
        }))
      };
      const volumeId = randomUUID();
      repo.createVolume({
        id: volumeId,
        bookId,
        volumeIndex: 1,
        title: payload.volume_title.trim() || firstPlanVol?.title || '第一卷',
        arcGoal: payload.volume_arc_goal.trim() || firstPlanVol?.arc_goal || '',
        outlineJson: JSON.stringify(volumeOutlinePayload),
        outlineStatus: 'draft',
        summaryText: '',
        budgetLimitUsd: null
      });

      const chapterIdByIndex = new Map<number, string>();
      let importedWordsTotal = 0;
      for (let i = 0; i < parsed.chapters.length; i += 1) {
        const ch = parsed.chapters[i]!;
        const chId = preparedChapterIds[i]!;
        const versionId = randomUUID();
        const summaryShort = summaryByChapterIndex.get(ch.chapterIndex) ?? '';
        repo.createChapter({
          id: chId,
          volumeId,
          chapterIndex: ch.chapterIndex,
          title: ch.title,
          outlineBrief: summaryShort || `导入自 ${ch.sourceFileName}`,
          beatsJson: '[]',
          activeVersionId: null,
          status: 'finalized',
          summaryShort,
          wordCount: ch.wordCount
        });
        repo.createChapterVersion({
          id: versionId,
          chapterId: chId,
          source: 'human_edit',
          contentMd: ch.contentMd,
          contextManifestJson: '{}',
          criticReportJson: null,
          modelUsed: 'imported',
          tokenUsageJson: JSON.stringify({
            promptTokens: 0,
            completionTokens: 0,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 0
          })
        });
        repo.setActiveChapterVersion(chId, versionId);
        chapterIdByIndex.set(ch.chapterIndex, chId);
        importedWordsTotal += ch.wordCount;
      }

      let upcomingChapterCount = 0;
      for (let i = 0; i < plannedUpcoming.length; i += 1) {
        const item = plannedUpcoming[i]!;
        const assignedIndex = nextChapterIndex + i;
        repo.createChapter({
          id: randomUUID(),
          volumeId,
          chapterIndex: assignedIndex,
          title: item.title,
          outlineBrief: item.outline_brief,
          beatsJson: '[]',
          activeVersionId: null,
          status: 'planned',
          summaryShort: '',
          wordCount: 0
        });
        upcomingChapterCount += 1;
      }

      const charIdByName = new Map<string, string>();
      let draftCharacterCount = 0;
      const snapshotEffectiveIndex = importedChapterCount;
      for (const ch of payload.characters) {
        const nameKey = ch.name.trim().toLowerCase();
        if (!nameKey || charIdByName.has(nameKey)) {
          continue;
        }
        const charId = randomUUID();
        const cleanAliases = Array.from(
          new Set(
            ch.aliases
              .map((a) => a.trim())
              .filter((a) => a && a.toLowerCase() !== nameKey)
          )
        );
        const v2Card = buildDraftCharaCardV2Object({
          name: ch.name.trim(),
          aliases: cleanAliases,
          roleTier: ch.role_tier,
          description: ch.description,
          personality: ch.personality,
          speechStyle: ch.speech_style,
          arcGoal: ch.arc_goal,
          sourceChapterIndex: snapshotEffectiveIndex,
          autoExtracted: true
        });
        repo.upsertCharacter({
          id: charId,
          name: ch.name.trim(),
          aliasesJson: JSON.stringify(cleanAliases),
          roleTier: ch.role_tier,
          coreCardV2Json: JSON.stringify(v2Card),
          avatarPng: null,
          arcPlanJson: JSON.stringify({
            importedReverse: true,
            arcGoal: ch.arc_goal
          }),
          isActive: true,
          isDraft: true,
          sourceChapterIndex: snapshotEffectiveIndex
        });
        charIdByName.set(nameKey, charId);
        for (const alias of cleanAliases) {
          const aliasKey = alias.toLowerCase();
          if (!charIdByName.has(aliasKey)) {
            charIdByName.set(aliasKey, charId);
          }
        }
        repo.upsertCharacterSnapshot({
          id: randomUUID(),
          characterId: charId,
          effectiveChapterIndex: snapshotEffectiveIndex,
          location: ch.initial_location.trim(),
          powerRealm: ch.initial_power_realm.trim(),
          physicalMentalStatus: ch.physical_mental_status.trim(),
          inventoryJson: JSON.stringify(
            ch.inventory.map((i) => i.trim()).filter(Boolean)
          ),
          relationshipsJson: '[]',
          knownSecretsJson: JSON.stringify(
            ch.known_secrets.map((s) => s.trim()).filter(Boolean)
          ),
          isAlive: ch.is_alive,
          sourceChapterId:
            snapshotEffectiveIndex > 0
              ? chapterIdByIndex.get(snapshotEffectiveIndex) ?? null
              : null
        });
        draftCharacterCount += 1;
      }

      const seenLoreKeys = new Set<string>();
      let loreCandidateCount = 0;
      for (const item of payload.lore_candidates) {
        const normKey = normalizeLoreTitleKey(item.title);
        if (!normKey || seenLoreKeys.has(normKey)) {
          continue;
        }
        seenLoreKeys.add(normKey);
        const boundedChapter =
          importedChapterCount > 0
            ? Math.max(0, Math.min(importedChapterCount, item.source_chapter_index))
            : 0;
        const cleanKeys = Array.from(
          new Set(
            (item.keys.length > 0 ? item.keys : [item.title])
              .map((k) => k.trim())
              .filter(Boolean)
          )
        );
        repo.upsertLoreCandidate({
          id: randomUUID(),
          kind: 'new',
          targetLoreId: null,
          appendKeysJson: '[]',
          similarityScore: null,
          similarLoreId: null,
          similarLoreTitle: null,
          similarityModel: null,
          category: item.category,
          title: item.title.trim(),
          keysJson: JSON.stringify(cleanKeys),
          secondaryKeysJson: '[]',
          content: item.content.trim(),
          sourceChapterId:
            boundedChapter > 0 ? chapterIdByIndex.get(boundedChapter) ?? null : null,
          sourceChapterIndex: boundedChapter,
          status: 'pending',
          resolvedLoreId: null,
          reviewNote: '逆向建书导入，待人工审核入库'
        });
        loreCandidateCount += 1;
      }

      let timelineEventCount = 0;
      for (const evt of payload.timeline_events) {
        const participants = Array.from(
          new Set(
            evt.participant_names
              .map((name) => charIdByName.get(name.trim().toLowerCase()))
              .filter((id): id is string => Boolean(id))
          )
        );
        const boundedEvtChapter =
          importedChapterCount > 0
            ? Math.max(1, Math.min(importedChapterCount, evt.chapter_index))
            : Math.max(1, evt.chapter_index);
        repo.createTimelineEvent({
          id: randomUUID(),
          chapterIndex: boundedEvtChapter,
          storyTimeLabel: evt.story_time_label.trim() || '开篇',
          location: evt.location.trim(),
          eventSummary: evt.event_summary.trim(),
          participantsJson: JSON.stringify(participants)
        });
        timelineEventCount += 1;
      }

      let foreshadowingCount = 0;
      for (const item of payload.foreshadowing) {
        const relatedIds = Array.from(
          new Set(
            item.related_character_names
              .map((name) => charIdByName.get(name.trim().toLowerCase()))
              .filter((id): id is string => Boolean(id))
          )
        );
        const planted =
          importedChapterCount > 0
            ? Math.max(1, Math.min(importedChapterCount, item.planted_chapter_index))
            : Math.max(1, item.planted_chapter_index);
        repo.upsertForeshadowing({
          id: randomUUID(),
          title: item.title.trim(),
          description: item.description.trim(),
          importance: item.importance,
          plantedChapterIndex: planted,
          targetResolveVolume: item.target_resolve_volume ?? null,
          resolvedChapterIndex: null,
          status: 'open',
          relatedCharacterIdsJson: JSON.stringify(relatedIds),
          lastReferencedChapter: planted
        });
        foreshadowingCount += 1;
      }

      for (const chunk of chunksToInsert) {
        repo.upsertMemoryChunk(chunk);
      }

      return {
        importedWordsTotal,
        draftCharacterCount,
        loreCandidateCount,
        timelineEventCount,
        foreshadowingCount,
        upcomingChapterCount
      };
    });

    const now = callbacks.clock.nowMs();
    callbacks.globalRepo.upsertBookIndex({
      id: bookId,
      title: input.title,
      slug,
      dbPath,
      genrePreset: input.genrePreset,
      targetTotalWords: input.targetTotalWords,
      wordCount: counts.importedWordsTotal,
      lastOpenedAt: now,
      createdAt: now,
      updatedAt: now
    });

    const ctx = callbacks.registerContext(bookId, dbPath, db, repo);
    const workspace = callbacks.readWorkspaceState(ctx);
    committedToIndex = true;
    return {
      workspace,
      detectedMode: parsed.detectedMode,
      importedChapterCount,
      draftCharacterCount: counts.draftCharacterCount,
      loreCandidateCount: counts.loreCandidateCount,
      timelineEventCount: counts.timelineEventCount,
      foreshadowingCount: counts.foreshadowingCount,
      upcomingChapterCount: counts.upcomingChapterCount,
      truncatedForAnalysis: parsed.truncatedForAnalysis,
      warnings: parsed.warnings,
      costUsd: extractRes.costUsd
    };
  } catch (error) {
    if (!committedToIndex) {
      callbacks.removeOpenedContext(bookId);
      try {
        callbacks.globalRepo.deleteBookIndex(bookId);
      } catch {
        // ignore cleanup failure
      }
      if (db?.open) {
        db.close();
      }
      if (dirCreated) {
        try {
          rmSync(bookDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }
    throw error;
  }
}
