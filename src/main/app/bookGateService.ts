import type { BookRepositoryPort, LlmClientPort } from '@main/domain/ports';
import {
  buildArchitectBlueprintPrompt,
  buildVolumeChapterArcsPrompt
} from '@main/domain/prompts';
import { buildLongRangePlanningContext } from '@main/domain/pipeline/planningContext';
import {
  RollingReplanner,
  type GenerateReplanOutput,
  type ResolveReplanDecision,
  type ResolveReplanOutput
} from '@main/domain/pipeline/rollingReplanner';
import { CharacterStateService } from '@main/domain/state';
import {
  ArchitectBlueprintSchema,
  MasterOutlineSchema,
  VolumeChapterArcsSchema,
  WorldRulesSchema,
  type ArchitectBlueprint
} from '@shared/contracts/pipeline';
import {
  computeVolumeWaveGuidance,
  parseVolumeEstimatedChapters,
  recommendVolumeCount
} from '@shared/utils/volumeSizing';
import type {
  ApprovalStatus,
  BookRecord,
  ChapterRecord,
  PreviewVolumeChapterDraft,
  VolumeRecord
} from '@shared/types/domain';
import {
  commitBlueprintToRepo,
  commitVolumeChaptersToRepo,
  syncUpdatedChapterIntoVolumeOutline,
  type CommitVolumeChapterInput,
  type GenerateBlueprintOptions,
  type GenerateVolumeChaptersOptions
} from './bookGateHelpers';
import { PipelineGateError, PipelineStateError } from './pipelineErrors';

export type {
  CommitVolumeChapterInput,
  GenerateBlueprintOptions,
  GenerateVolumeChaptersOptions
};

export class BookGateService {
  private readonly replanner: RollingReplanner;

  constructor(
    private readonly llm: LlmClientPort,
    private readonly stateService: CharacterStateService = new CharacterStateService()
  ) {
    this.replanner = new RollingReplanner(llm, stateService);
  }

  async generateWorldAndMasterOutline(
    repo: BookRepositoryPort,
    bookId: string,
    options: GenerateBlueprintOptions
  ): Promise<{
    book: BookRecord;
    blueprint: ArchitectBlueprint;
    volumes: VolumeRecord[];
    createdCharacterCount: number;
    createdLoreCount: number;
    costUsd: number;
  }> {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }

    const estimatedVolumes =
      options.estimatedVolumes ??
      recommendVolumeCount(book.targetTotalWords, book.targetChapterWords);

    const prompt = buildArchitectBlueprintPrompt({
      bookTitle: book.title,
      genrePreset: book.genrePreset,
      povMode: book.povMode,
      targetTotalWords: book.targetTotalWords,
      estimatedVolumes,
      targetChapterWords: book.targetChapterWords,
      userPremise: options.userPremise
    });

    const response = await this.llm.generateStructuredJsonForRole('architect', {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: ArchitectBlueprintSchema,
      schemaName: 'architect_world_and_master_outline',
      schemaDescription:
        'Top-level world rules, core characters, and multi-volume master outline.',
      abortSignal: options.abortSignal,
      metadata: {
        bookId: book.id,
        agentRole: 'architect'
      }
    });

    const blueprint = response.data;
    const seenVolumeIndices = new Set<number>();
    for (const volPlan of blueprint.master_outline.volumes) {
      if (seenVolumeIndices.has(volPlan.volume_index)) {
        throw new PipelineStateError(
          `Blueprint contains duplicate volume_index ${volPlan.volume_index}.`
        );
      }
      seenVolumeIndices.add(volPlan.volume_index);
    }

    const committed = commitBlueprintToRepo(repo, book.id, blueprint);

    return {
      ...committed,
      blueprint,
      costUsd: response.costUsd
    };
  }

  updateMasterOutline(
    repo: BookRepositoryPort,
    bookId: string,
    patch: {
      worldRulesJson?: string;
      masterOutlineJson?: string;
      keepApproved?: boolean;
    }
  ): BookRecord {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }

    let parsedWorldRules: unknown;
    let parsedMasterOutline: unknown;
    if (patch.worldRulesJson !== undefined) {
      parsedWorldRules = JSON.parse(patch.worldRulesJson);
    }
    if (patch.masterOutlineJson !== undefined) {
      parsedMasterOutline = JSON.parse(patch.masterOutlineJson);
    }

    const nextStatus = patch.keepApproved ? book.masterOutlineStatus : 'draft';
    if (nextStatus === 'approved') {
      const outlineToCheck =
        parsedMasterOutline !== undefined
          ? parsedMasterOutline
          : (() => {
              try {
                return JSON.parse(book.masterOutlineJson);
              } catch {
                return null;
              }
            })();
      const outlineCheck = MasterOutlineSchema.safeParse(outlineToCheck);
      if (!outlineCheck.success) {
        throw new PipelineGateError(
          `全书总纲无效，无法保持已批准状态：${outlineCheck.error.issues[0]?.message ?? '缺少必要字段'}`
        );
      }
      if (parsedWorldRules !== undefined) {
        const rulesCheck = WorldRulesSchema.safeParse(parsedWorldRules);
        if (!rulesCheck.success) {
          throw new PipelineGateError(
            `世界观规则无效，无法保持已批准状态：${rulesCheck.error.issues[0]?.message ?? '缺少必要字段'}`
          );
        }
      }
    }

    return repo.updateBook(bookId, {
      ...(patch.worldRulesJson !== undefined
        ? { worldRulesJson: patch.worldRulesJson }
        : {}),
      ...(patch.masterOutlineJson !== undefined
        ? { masterOutlineJson: patch.masterOutlineJson }
        : {}),
      masterOutlineStatus: nextStatus
    });
  }

  approveMasterOutline(repo: BookRepositoryPort, bookId: string): BookRecord {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }

    let parsedOutline: unknown;
    try {
      parsedOutline = JSON.parse(book.masterOutlineJson);
    } catch {
      throw new PipelineGateError('全书总纲 JSON 无效，无法批准锁定。');
    }

    const validation = MasterOutlineSchema.safeParse(parsedOutline);
    if (!validation.success) {
      throw new PipelineGateError(
        `全书总纲尚未完善，无法批准锁定：${validation.error.issues[0]?.message ?? '缺少必要字段'}`
      );
    }

    const volumes = repo.listVolumes(bookId);
    if (volumes.length === 0) {
      throw new PipelineGateError('当前书籍尚无任何卷记录，无法批准总纲。');
    }

    return repo.updateBook(bookId, {
      masterOutlineStatus: 'approved'
    });
  }

  async generateVolumeChapters(
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string,
    options: GenerateVolumeChaptersOptions
  ): Promise<{
    volume: VolumeRecord;
    chapters: ChapterRecord[];
    previewChapters?: PreviewVolumeChapterDraft[];
    costUsd: number;
  }> {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }
    if (book.masterOutlineStatus !== 'approved') {
      throw new PipelineGateError(
        '全书总纲尚未获得人工批准，禁止生成或推进卷纲细纲。'
      );
    }

    const volume = repo.getVolume(volumeId);
    if (!volume || volume.bookId !== bookId) {
      throw new PipelineStateError(`Volume "${volumeId}" not found in book "${bookId}".`);
    }

    const allChapters = repo.listChaptersByBook(bookId);
    const existingVolumeChapters = allChapters.filter((c) => c.volumeId === volume.id);
    const startChapterIndex =
      options.startChapterIndex ??
      (allChapters.length > 0
        ? Math.max(...allChapters.map((c) => c.chapterIndex)) + 1
        : 1);

    const estimatedVolChapters =
      parseVolumeEstimatedChapters(volume.outlineJson) ??
      Math.max(
        existingVolumeChapters.length + options.chapterCount,
        Math.round(
          book.targetTotalWords /
            Math.max(recommendVolumeCount(book.targetTotalWords, book.targetChapterWords), 1) /
            Math.max(book.targetChapterWords, 300)
        )
      );
    const waveGuidance = computeVolumeWaveGuidance({
      existingVolumeChaptersCount: existingVolumeChapters.length,
      batchCount: options.chapterCount,
      estimatedVolumeChapters: estimatedVolChapters,
      pacingStyle: options.pacingStyle
    });

    const planningCtx = buildLongRangePlanningContext({
      repo,
      stateService: this.stateService,
      book,
      volume,
      anchorChapterIndex: Math.max(0, startChapterIndex - 1),
      includeTailProse: true
    });

    const prompt = buildVolumeChapterArcsPrompt({
      genrePreset: book.genrePreset,
      worldRulesCompact: planningCtx.worldRulesCompact,
      masterOutlineCompact: planningCtx.masterOutlineCompact,
      previousVolumesSummary: planningCtx.previousVolumesSummary,
      arcSummariesBlock: planningCtx.arcSummariesBlock,
      recentSummariesAndTimeline: planningCtx.recentSummariesAndTimeline,
      previousChapterAnchor: planningCtx.previousChapterAnchor,
      unlockedLoreBlock: planningCtx.unlockedLoreBlock,
      volumeIndex: volume.volumeIndex,
      volumeTitle: volume.title,
      startChapterIndex,
      chapterCount: options.chapterCount,
      targetChapterWords: book.targetChapterWords,
      volumeArcGoal: volume.arcGoal,
      transitionHook: options.transitionHook || planningCtx.transitionHook,
      volumePacingWave: waveGuidance.summaryLine,
      batchFocus: options.batchFocus,
      activeCharacterSnapshots: planningCtx.activeCharacterSnapshots,
      openForeshadowingList: planningCtx.foreshadowingLedgerBlock
    });

    const response = await this.llm.generateStructuredJsonForRole('architect', {
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      schema: VolumeChapterArcsSchema,
      schemaName: 'volume_chapter_arcs',
      schemaDescription: 'Sequential chapter outlines with hooks and foreshadowing actions.',
      abortSignal: options.abortSignal,
      metadata: {
        bookId: book.id,
        agentRole: 'architect'
      }
    });

    const drafts: PreviewVolumeChapterDraft[] = response.data.chapters.map((item, i) => {
      const targetIndex = startChapterIndex + i;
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
      }
      return {
        chapterIndex: targetIndex,
        title: item.title,
        outlineBrief: item.outline_brief,
        chapterHook: item.chapter_hook ?? '',
        featuredCharacterNames: item.featured_character_names ?? [],
        foreshadowingActions: item.foreshadowing_actions ?? [],
        mode: existing ? 'overwrite' : 'new',
        ...(existing ? { existingChapterId: existing.id } : {})
      };
    });

    if (options.previewOnly) {
      return {
        volume,
        chapters: [],
        previewChapters: drafts,
        costUsd: response.costUsd
      };
    }

    const committed = this.commitVolumeChapters(repo, bookId, volumeId, {
      chapters: drafts,
      keepApproved: false
    });

    return {
      ...committed,
      costUsd: response.costUsd
    };
  }

  commitVolumeChapters(
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string,
    input: {
      chapters: readonly CommitVolumeChapterInput[];
      keepApproved?: boolean;
    }
  ): {
    volume: VolumeRecord;
    chapters: ChapterRecord[];
  } {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }
    if (book.masterOutlineStatus !== 'approved') {
      throw new PipelineGateError(
        '全书总纲尚未获得人工批准，禁止并入卷纲细纲。'
      );
    }
    const volume = repo.getVolume(volumeId);
    if (!volume || volume.bookId !== bookId) {
      throw new PipelineStateError(`Volume "${volumeId}" not found in book "${bookId}".`);
    }

    return commitVolumeChaptersToRepo(repo, volume, input);
  }

  updateVolume(
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string,
    patch: {
      title?: string;
      arcGoal?: string;
      outlineJson?: string;
      outlineStatus?: ApprovalStatus;
      budgetLimitUsd?: number | null;
    }
  ): VolumeRecord {
    const volume = repo.getVolume(volumeId);
    if (!volume || volume.bookId !== bookId) {
      throw new PipelineStateError(`Volume "${volumeId}" not found in book "${bookId}".`);
    }
    if (patch.outlineJson !== undefined) {
      JSON.parse(patch.outlineJson);
    }
    if (patch.budgetLimitUsd !== undefined && patch.budgetLimitUsd !== null && patch.budgetLimitUsd < 0) {
      throw new PipelineStateError('budgetLimitUsd cannot be negative.');
    }
    if (patch.outlineStatus === 'completed' && volume.outlineStatus !== 'completed') {
      throw new PipelineGateError('卷状态仅在全卷章节完成后由流水线自动标记为 completed。');
    }
    if (patch.outlineStatus === 'approved' && volume.outlineStatus !== 'approved') {
      this.assertVolumeCanApprove(repo, bookId, volume);
    }
    const arcGoalChanged =
      patch.arcGoal !== undefined && patch.arcGoal.trim() !== volume.arcGoal.trim();
    const resolvedOutlineStatus: ApprovalStatus | undefined =
      patch.outlineStatus !== undefined
        ? patch.outlineStatus
        : arcGoalChanged && volume.outlineStatus === 'approved'
          ? 'draft'
          : undefined;

    return repo.updateVolume(volumeId, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.arcGoal !== undefined ? { arcGoal: patch.arcGoal } : {}),
      ...(patch.outlineJson !== undefined ? { outlineJson: patch.outlineJson } : {}),
      ...(resolvedOutlineStatus !== undefined
        ? { outlineStatus: resolvedOutlineStatus }
        : {}),
      ...(patch.budgetLimitUsd !== undefined
        ? { budgetLimitUsd: patch.budgetLimitUsd }
        : {})
    });
  }

  approveVolume(
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string
  ): VolumeRecord {
    const volume = repo.getVolume(volumeId);
    if (!volume || volume.bookId !== bookId) {
      throw new PipelineStateError(`Volume "${volumeId}" not found in book "${bookId}".`);
    }
    this.assertVolumeCanApprove(repo, bookId, volume);
    return repo.updateVolume(volumeId, {
      outlineStatus: 'approved'
    });
  }

  private assertVolumeCanApprove(
    repo: BookRepositoryPort,
    bookId: string,
    volume: VolumeRecord
  ): void {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }
    if (book.masterOutlineStatus !== 'approved') {
      throw new PipelineGateError('请先批准全书总纲，再批准卷纲进入流水线。');
    }

    const chapters = repo.listChaptersByVolume(volume.id);
    if (chapters.length === 0) {
      throw new PipelineGateError(
        `第 ${volume.volumeIndex} 卷尚无任何章纲，禁止批准进入流水线。`
      );
    }

    const missingBrief = chapters.find((c) => !c.outlineBrief.trim());
    if (missingBrief) {
      throw new PipelineGateError(
        `第 ${missingBrief.chapterIndex} 章《${missingBrief.title}》缺少单章细纲，请补全后再批准卷纲。`
      );
    }
  }

  updateChapterOutline(
    repo: BookRepositoryPort,
    chapterId: string,
    patch: {
      title?: string;
      outlineBrief?: string;
      chapterHook?: string;
      featuredCharactersJson?: string;
      foreshadowingActionsJson?: string;
      beatsJson?: string;
    }
  ): ChapterRecord {
    const chapter = repo.getChapter(chapterId);
    if (!chapter) {
      throw new PipelineStateError(`Chapter "${chapterId}" not found.`);
    }
    if (patch.beatsJson !== undefined) {
      const parsed = JSON.parse(patch.beatsJson);
      if (!Array.isArray(parsed)) {
        throw new PipelineStateError('beatsJson must be a JSON array.');
      }
    }
    if (patch.featuredCharactersJson !== undefined) {
      const parsed = JSON.parse(patch.featuredCharactersJson);
      if (!Array.isArray(parsed)) {
        throw new PipelineStateError('featuredCharactersJson must be a JSON array.');
      }
    }
    if (patch.foreshadowingActionsJson !== undefined) {
      const parsed = JSON.parse(patch.foreshadowingActionsJson);
      if (!Array.isArray(parsed)) {
        throw new PipelineStateError('foreshadowingActionsJson must be a JSON array.');
      }
    }
    return repo.transaction(() => {
      const updated = repo.updateChapter(chapterId, {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.outlineBrief !== undefined ? { outlineBrief: patch.outlineBrief } : {}),
        ...(patch.chapterHook !== undefined ? { chapterHook: patch.chapterHook } : {}),
        ...(patch.featuredCharactersJson !== undefined
          ? { featuredCharactersJson: patch.featuredCharactersJson }
          : {}),
        ...(patch.foreshadowingActionsJson !== undefined
          ? { foreshadowingActionsJson: patch.foreshadowingActionsJson }
          : {}),
        ...(patch.beatsJson !== undefined ? { beatsJson: patch.beatsJson } : {})
      });
      syncUpdatedChapterIntoVolumeOutline(repo, updated, patch);
      return updated;
    });
  }

  async generateReplanProposal(
    repo: BookRepositoryPort,
    options: {
      bookId: string;
      volumeId: string;
      triggerChapterIndex?: number;
      maxChapters?: number;
      userInstruction?: string;
      abortSignal?: AbortSignal;
    }
  ): Promise<GenerateReplanOutput> {
    try {
      return await this.replanner.generateProposal(repo, options);
    } catch (err) {
      if (err instanceof PipelineGateError || err instanceof PipelineStateError) {
        throw err;
      }
      throw new PipelineStateError(
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  resolveReplanProposal(
    repo: BookRepositoryPort,
    bookId: string,
    proposalId: string,
    decisions: readonly ResolveReplanDecision[]
  ): ResolveReplanOutput {
    try {
      return this.replanner.resolveProposal(repo, bookId, proposalId, decisions);
    } catch (err) {
      if (err instanceof PipelineGateError || err instanceof PipelineStateError) {
        throw err;
      }
      throw new PipelineStateError(
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  assertVolumeReadyForBatch(
    repo: BookRepositoryPort,
    bookId: string,
    volumeId: string,
    options: { allowCompleted?: boolean } = {}
  ): { book: BookRecord; volume: VolumeRecord; chapters: ChapterRecord[] } {
    const book = repo.getBook(bookId);
    if (!book) {
      throw new PipelineStateError(`Book "${bookId}" not found.`);
    }
    if (book.masterOutlineStatus !== 'approved') {
      throw new PipelineGateError(
        '硬卡点拦截：全书总纲尚未获得人工批准（master_outline_status != approved），禁止启动卷内批跑。'
      );
    }

    const volume = repo.getVolume(volumeId);
    if (!volume || volume.bookId !== bookId) {
      throw new PipelineStateError(`Volume "${volumeId}" not found in book "${bookId}".`);
    }

    const statusAllowed =
      volume.outlineStatus === 'approved' ||
      (options.allowCompleted === true && volume.outlineStatus === 'completed');
    if (!statusAllowed) {
      throw new PipelineGateError(
        `硬卡点拦截：第 ${volume.volumeIndex} 卷《${volume.title}》状态为 "${volume.outlineStatus}"，未点击「批准进入流水线」前禁止启动批量生成。`
      );
    }

    const chapters = repo.listChaptersByVolume(volumeId);
    if (chapters.length === 0) {
      throw new PipelineGateError(
        `第 ${volume.volumeIndex} 卷《${volume.title}》尚无章节细纲，无法启动流水线。`
      );
    }

    const missingBrief = chapters.find((c) => !c.outlineBrief.trim());
    if (missingBrief) {
      throw new PipelineGateError(
        `硬卡点拦截：第 ${missingBrief.chapterIndex} 章《${missingBrief.title}》缺少单章细纲，无法启动流水线。`
      );
    }

    return { book, volume, chapters };
  }
}
