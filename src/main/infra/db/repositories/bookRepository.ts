import type { BookRepositoryPort, ClockPort } from '@main/domain/ports';
import type {
  ArcChunkSummaryRecord,
  BookRecord,
  ChapterRecord,
  ChapterStatus,
  ChapterVersionRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ForeshadowingRecord,
  LoreActivationState,
  LoreCandidateRecord,
  LoreCandidateStatus,
  LoreEntryRecord,
  MemoryChunkRecord,
  MemoryChunkSourceType,
  PipelineRunRecord,
  PromptPresetId,
  PromptTemplateHistoryRecord,
  PromptTemplateKey,
  PromptTemplateRecord,
  ReplanProposalRecord,
  ReplanProposalStatus,
  RollbackReport,
  StyleSampleRecord,
  TimelineEventRecord,
  UniqueItemRecord,
  VolumeRecord
} from '@shared/types/domain';
import { runInTransaction, type SqliteDatabase } from '../sqliteConnection';
import {
  mapBook,
  mapVolume,
  type BookRow,
  type VolumeRow
} from './bookRowMappers';
import { BookChapterRepo, countNonWhitespaceChars } from './bookChapterRepo';
import { BookCharacterRepo } from './bookCharacterRepo';
import { BookLoreAndPlanRepo } from './bookLoreAndPlanRepo';
import { BookMemoryRepo } from './bookMemoryRepo';
import { BookExtrasRepo } from './bookExtrasRepo';

export { countNonWhitespaceChars };

export class BookRepository implements BookRepositoryPort {
  private readonly chapterRepo: BookChapterRepo;
  private readonly charRepo: BookCharacterRepo;
  private readonly loreRepo: BookLoreAndPlanRepo;
  private readonly memRepo: BookMemoryRepo;
  private readonly extrasRepo: BookExtrasRepo;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly clock: ClockPort = { nowMs: () => Date.now() }
  ) {
    this.chapterRepo = new BookChapterRepo(db, clock);
    this.charRepo = new BookCharacterRepo(db, clock);
    this.loreRepo = new BookLoreAndPlanRepo(db, clock);
    this.memRepo = new BookMemoryRepo(db, clock, (charId) =>
      this.loreRepo.listLoreEntriesByCharacter(charId)
    );
    this.extrasRepo = new BookExtrasRepo(db, clock);
  }

  transaction<T>(fn: () => T): T {
    return runInTransaction(this.db, fn);
  }

  createBook(input: Omit<BookRecord, 'createdAt' | 'updatedAt'>): BookRecord {
    const now = this.clock.nowMs();
    this.db
      .prepare<
        [
          string,
          string,
          string,
          string,
          number,
          number,
          string,
          string,
          string,
          string,
          number,
          number
        ]
      >(
        `INSERT INTO books (
          id, title, genre_preset, pov_mode, target_total_words, target_chapter_words,
          world_rules_json, master_outline_json, master_outline_status, style_profile_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.title,
        input.genrePreset,
        input.povMode,
        input.targetTotalWords,
        input.targetChapterWords,
        input.worldRulesJson,
        input.masterOutlineJson,
        input.masterOutlineStatus,
        input.styleProfileJson,
        now,
        now
      );

    return { ...input, createdAt: now, updatedAt: now };
  }

  getBook(bookId: string): BookRecord | null {
    const row = this.db
      .prepare<[string], BookRow>('SELECT * FROM books WHERE id = ?')
      .get(bookId);
    return row ? mapBook(row) : null;
  }

  updateBook(
    bookId: string,
    patch: Partial<Omit<BookRecord, 'id' | 'createdAt'>>
  ): BookRecord {
    return this.transaction(() => {
      const existing = this.getBook(bookId);
      if (!existing) {
        throw new Error(`Book "${bookId}" not found`);
      }
      const now = patch.updatedAt ?? this.clock.nowMs();
      const next: BookRecord = { ...existing, ...patch, updatedAt: now };
      this.db
        .prepare<
          [
            string,
            string,
            string,
            number,
            number,
            string,
            string,
            string,
            string,
            number,
            string
          ]
        >(
          `UPDATE books SET
            title = ?,
            genre_preset = ?,
            pov_mode = ?,
            target_total_words = ?,
            target_chapter_words = ?,
            world_rules_json = ?,
            master_outline_json = ?,
            master_outline_status = ?,
            style_profile_json = ?,
            updated_at = ?
          WHERE id = ?`
        )
        .run(
          next.title,
          next.genrePreset,
          next.povMode,
          next.targetTotalWords,
          next.targetChapterWords,
          next.worldRulesJson,
          next.masterOutlineJson,
          next.masterOutlineStatus,
          next.styleProfileJson,
          next.updatedAt,
          bookId
        );
      return next;
    });
  }

  createVolume(volume: VolumeRecord): VolumeRecord {
    this.db
      .prepare<
        [string, string, number, string, string, string, string, string, number | null]
      >(
        `INSERT INTO volumes (
          id, book_id, volume_index, title, arc_goal,
          outline_json, outline_status, summary_text, budget_limit_usd
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        volume.id,
        volume.bookId,
        volume.volumeIndex,
        volume.title,
        volume.arcGoal,
        volume.outlineJson,
        volume.outlineStatus,
        volume.summaryText,
        volume.budgetLimitUsd
      );
    return volume;
  }

  getVolume(volumeId: string): VolumeRecord | null {
    const row = this.db
      .prepare<[string], VolumeRow>('SELECT * FROM volumes WHERE id = ?')
      .get(volumeId);
    return row ? mapVolume(row) : null;
  }

  listVolumes(bookId: string): VolumeRecord[] {
    const rows = this.db
      .prepare<[string], VolumeRow>(
        'SELECT * FROM volumes WHERE book_id = ? ORDER BY volume_index ASC'
      )
      .all(bookId);
    return rows.map((row) => mapVolume(row));
  }

  updateVolume(
    volumeId: string,
    patch: Partial<Omit<VolumeRecord, 'id' | 'bookId' | 'volumeIndex'>>
  ): VolumeRecord {
    return this.transaction(() => {
      const existing = this.getVolume(volumeId);
      if (!existing) {
        throw new Error(`Volume "${volumeId}" not found`);
      }
      const next: VolumeRecord = { ...existing, ...patch };
      this.db
        .prepare<[string, string, string, string, string, number | null, string]>(
          `UPDATE volumes SET
            title = ?,
            arc_goal = ?,
            outline_json = ?,
            outline_status = ?,
            summary_text = ?,
            budget_limit_usd = ?
          WHERE id = ?`
        )
        .run(
          next.title,
          next.arcGoal,
          next.outlineJson,
          next.outlineStatus,
          next.summaryText,
          next.budgetLimitUsd,
          volumeId
        );
      return next;
    });
  }

  // Chapter & chapter version delegates
  createChapter(chapter: Omit<ChapterRecord, 'createdAt' | 'updatedAt'>): ChapterRecord {
    return this.chapterRepo.createChapter(chapter);
  }
  getChapter(chapterId: string): ChapterRecord | null {
    return this.chapterRepo.getChapter(chapterId);
  }
  getChapterByIndex(chapterIndex: number): ChapterRecord | null {
    return this.chapterRepo.getChapterByIndex(chapterIndex);
  }
  listChaptersByVolume(volumeId: string): ChapterRecord[] {
    return this.chapterRepo.listChaptersByVolume(volumeId);
  }
  listChaptersByBook(bookId: string): ChapterRecord[] {
    return this.chapterRepo.listChaptersByBook(bookId);
  }
  listChaptersBefore(chapterIndex: number, limit?: number): ChapterRecord[] {
    return this.chapterRepo.listChaptersBefore(chapterIndex, limit);
  }
  updateChapter(
    chapterId: string,
    patch: Partial<
      Pick<
        ChapterRecord,
        | 'title'
        | 'outlineBrief'
        | 'chapterHook'
        | 'featuredCharactersJson'
        | 'foreshadowingActionsJson'
        | 'beatsJson'
        | 'activeVersionId'
        | 'status'
        | 'summaryShort'
        | 'wordCount'
      >
    >
  ): ChapterRecord {
    return this.chapterRepo.updateChapter(chapterId, patch);
  }
  updateChapterStatus(chapterId: string, status: ChapterStatus): void {
    this.chapterRepo.updateChapterStatus(chapterId, status);
  }
  deleteChapter(chapterId: string): number {
    return this.chapterRepo.deleteChapter(chapterId);
  }
  shiftChapterIndicesAfter(
    bookId: string,
    afterChapterIndex: number,
    delta: number
  ): Array<{ id: string; volumeId: string; oldIndex: number; newIndex: number }> {
    return this.chapterRepo.shiftChapterIndicesAfter(bookId, afterChapterIndex, delta);
  }
  setActiveChapterVersion(chapterId: string, versionId: string): void {
    this.chapterRepo.setActiveChapterVersion(chapterId, versionId);
  }
  createChapterVersion(
    version: Omit<ChapterVersionRecord, 'versionNo' | 'createdAt'> & { versionNo?: number }
  ): ChapterVersionRecord {
    return this.chapterRepo.createChapterVersion(version);
  }
  updateChapterVersionCriticReport(versionId: string, criticReportJson: string): void {
    this.chapterRepo.updateChapterVersionCriticReport(versionId, criticReportJson);
  }
  getChapterVersion(versionId: string): ChapterVersionRecord | null {
    return this.chapterRepo.getChapterVersion(versionId);
  }
  listChapterVersions(chapterId: string): ChapterVersionRecord[] {
    return this.chapterRepo.listChapterVersions(chapterId);
  }

  // Character & snapshot delegates
  upsertCharacter(character: Omit<CharacterRecord, 'createdAt' | 'updatedAt'>): CharacterRecord {
    return this.charRepo.upsertCharacter(character);
  }
  getCharacter(characterId: string): CharacterRecord | null {
    return this.charRepo.getCharacter(characterId);
  }
  listCharacters(): CharacterRecord[] {
    return this.charRepo.listCharacters();
  }
  deleteCharacter(characterId: string): number {
    return this.charRepo.deleteCharacter(characterId);
  }
  upsertCharacterSnapshot(snapshot: Omit<CharacterSnapshotRecord, 'createdAt'>): CharacterSnapshotRecord {
    return this.charRepo.upsertCharacterSnapshot(snapshot);
  }
  getLatestSnapshotBeforeChapter(characterId: string, chapterIndex: number): CharacterSnapshotRecord | null {
    return this.charRepo.getLatestSnapshotBeforeChapter(characterId, chapterIndex);
  }
  listCharacterSnapshots(characterId: string): CharacterSnapshotRecord[] {
    return this.charRepo.listCharacterSnapshots(characterId);
  }
  listLatestSnapshotsBeforeChapter(chapterIndex: number): CharacterSnapshotRecord[] {
    return this.charRepo.listLatestSnapshotsBeforeChapter(chapterIndex);
  }
  deleteCharacterSnapshotsByChapter(chapterIndex: number, sourceChapterId?: string): number {
    return this.charRepo.deleteCharacterSnapshotsByChapter(chapterIndex, sourceChapterId);
  }

  // Lore, replan, foreshadowing, timeline & arc summary delegates
  upsertLoreEntry(entry: LoreEntryRecord): LoreEntryRecord {
    return this.loreRepo.upsertLoreEntry(entry);
  }
  listLoreEntries(): LoreEntryRecord[] {
    return this.loreRepo.listLoreEntries();
  }
  listLoreEntriesByCharacter(characterId: string): LoreEntryRecord[] {
    return this.loreRepo.listLoreEntriesByCharacter(characterId);
  }
  deleteLoreEntriesByCharacter(characterId: string): number {
    return this.loreRepo.deleteLoreEntriesByCharacter(characterId);
  }
  upsertLoreCandidate(candidate: Omit<LoreCandidateRecord, 'createdAt' | 'updatedAt'>): LoreCandidateRecord {
    return this.loreRepo.upsertLoreCandidate(candidate);
  }
  getLoreCandidate(candidateId: string): LoreCandidateRecord | null {
    return this.loreRepo.getLoreCandidate(candidateId);
  }
  listLoreCandidates(status?: LoreCandidateStatus): LoreCandidateRecord[] {
    return this.loreRepo.listLoreCandidates(status);
  }
  deletePendingLoreCandidatesByChapter(chapterIndex: number, sourceChapterId?: string): number {
    return this.loreRepo.deletePendingLoreCandidatesByChapter(chapterIndex, sourceChapterId);
  }
  upsertReplanProposal(proposal: Omit<ReplanProposalRecord, 'createdAt' | 'updatedAt'>): ReplanProposalRecord {
    return this.loreRepo.upsertReplanProposal(proposal);
  }
  getReplanProposal(proposalId: string): ReplanProposalRecord | null {
    return this.loreRepo.getReplanProposal(proposalId);
  }
  listReplanProposals(filter?: { volumeId?: string; status?: ReplanProposalStatus }): ReplanProposalRecord[] {
    return this.loreRepo.listReplanProposals(filter);
  }
  upsertForeshadowing(entry: ForeshadowingRecord): ForeshadowingRecord {
    return this.loreRepo.upsertForeshadowing(entry);
  }
  listForeshadowing(): ForeshadowingRecord[] {
    return this.loreRepo.listForeshadowing();
  }
  createTimelineEvent(event: TimelineEventRecord): TimelineEventRecord {
    return this.loreRepo.createTimelineEvent(event);
  }
  listTimelineEvents(maxChapterIndex?: number): TimelineEventRecord[] {
    return this.loreRepo.listTimelineEvents(maxChapterIndex);
  }
  deleteTimelineEventsByChapter(chapterIndex: number): number {
    return this.loreRepo.deleteTimelineEventsByChapter(chapterIndex);
  }
  createArcChunkSummary(summary: Omit<ArcChunkSummaryRecord, 'createdAt'>): ArcChunkSummaryRecord {
    return this.loreRepo.createArcChunkSummary(summary);
  }
  listArcChunkSummaries(volumeId: string): ArcChunkSummaryRecord[] {
    return this.loreRepo.listArcChunkSummaries(volumeId);
  }
  listAllArcChunkSummaries(): ArcChunkSummaryRecord[] {
    return this.loreRepo.listAllArcChunkSummaries();
  }

  // Memory, rollback & pipeline run delegates
  upsertMemoryChunk(chunk: MemoryChunkRecord): MemoryChunkRecord {
    return this.memRepo.upsertMemoryChunk(chunk);
  }
  getMemoryChunk(chunkId: string): MemoryChunkRecord | null {
    return this.memRepo.getMemoryChunk(chunkId);
  }
  getMemoryChunksByIds(ids: string[]): MemoryChunkRecord[] {
    return this.memRepo.getMemoryChunksByIds(ids);
  }
  listMemoryChunks(filter?: {
    maxChapterIndex?: number;
    minChapterIndex?: number;
    sourceTypes?: MemoryChunkSourceType[];
  }): MemoryChunkRecord[] {
    return this.memRepo.listMemoryChunks(filter);
  }
  deleteMemoryChunksBySource(sourceType: MemoryChunkSourceType, sourceId: string): number {
    return this.memRepo.deleteMemoryChunksBySource(sourceType, sourceId);
  }
  rollbackToChapter(
    chapterIndex: number,
    options?: {
      resetChapters?: boolean;
      deleteFutureVersions?: boolean;
    }
  ): RollbackReport {
    return this.memRepo.rollbackToChapter(chapterIndex, options);
  }
  searchMemoryChunksFts(
    ftsQuery: string,
    limit?: number,
    filter?: {
      maxChapterIndex?: number;
      minChapterIndex?: number;
      excludeChapterIndices?: number[];
      excludeLoreIds?: string[];
      sourceTypes?: MemoryChunkSourceType[];
    }
  ): Array<{ chunkId: string; rank: number }> {
    return this.memRepo.searchMemoryChunksFts(ftsQuery, limit, filter);
  }
  upsertPipelineRun(run: Omit<PipelineRunRecord, 'createdAt' | 'updatedAt'>): PipelineRunRecord {
    return this.memRepo.upsertPipelineRun(run);
  }
  getPipelineRun(runId: string): PipelineRunRecord | null {
    return this.memRepo.getPipelineRun(runId);
  }
  listPipelineRuns(volumeId?: string): PipelineRunRecord[] {
    return this.memRepo.listPipelineRuns(volumeId);
  }

  // Style samples, prompt overrides, unique items & lore activation state delegates
  listStyleSamples(): StyleSampleRecord[] {
    return this.extrasRepo.listStyleSamples();
  }
  upsertStyleSample(sample: Omit<StyleSampleRecord, 'createdAt' | 'updatedAt'>): StyleSampleRecord {
    return this.extrasRepo.upsertStyleSample(sample);
  }
  deleteStyleSample(sampleId: string): number {
    return this.extrasRepo.deleteStyleSample(sampleId);
  }
  listPromptOverrides(): PromptTemplateRecord[] {
    return this.extrasRepo.listPromptOverrides();
  }
  getPromptOverride(promptKey: PromptTemplateKey): PromptTemplateRecord | null {
    return this.extrasRepo.getPromptOverride(promptKey);
  }
  savePromptOverride(input: {
    promptKey: PromptTemplateKey;
    presetId: PromptPresetId;
    systemTemplate: string;
    userTemplate: string;
    note?: string;
  }): PromptTemplateRecord {
    return this.extrasRepo.savePromptOverride(input);
  }
  deletePromptOverride(promptKey: PromptTemplateKey): number {
    return this.extrasRepo.deletePromptOverride(promptKey);
  }
  listPromptOverrideHistory(promptKey: PromptTemplateKey): PromptTemplateHistoryRecord[] {
    return this.extrasRepo.listPromptOverrideHistory(promptKey);
  }
  getPromptOverrideHistoryById(historyId: string): PromptTemplateHistoryRecord | null {
    return this.extrasRepo.getPromptOverrideHistoryById(historyId);
  }
  listUniqueItems(): UniqueItemRecord[] {
    return this.extrasRepo.listUniqueItems();
  }
  upsertUniqueItem(item: Omit<UniqueItemRecord, 'updatedAt'>): UniqueItemRecord {
    return this.extrasRepo.upsertUniqueItem(item);
  }
  deleteUniqueItem(itemId: string): number {
    return this.extrasRepo.deleteUniqueItem(itemId);
  }
  getLoreActivationStateMap(): Record<string, LoreActivationState> {
    return this.extrasRepo.getLoreActivationStateMap();
  }
  saveLoreActivationStateMap(state: Readonly<Record<string, LoreActivationState>>): void {
    return this.extrasRepo.saveLoreActivationStateMap(state);
  }
}
