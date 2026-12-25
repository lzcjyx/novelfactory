import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort, LlmClientPort } from '@main/domain/ports';
import {
  buildArchitectBlueprintPrompt,
  buildVolumeChapterArcsPrompt
} from '@main/domain/prompts';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import {
  RollingReplanner,
  type GenerateReplanOutput,
  type ResolveReplanDecision,
  type ResolveReplanOutput
} from '@main/domain/pipeline/rollingReplanner';
import {
  buildDraftCharaCardV2Object,
  CharacterStateService
} from '@main/domain/state';
import {
  ArchitectBlueprintSchema,
  MasterOutlineSchema,
  VolumeChapterArcsSchema,
  WorldRulesSchema,
  type ArchitectBlueprint,
  type WorldRules
} from '@shared/contracts/pipeline';
import type {
  ApprovalStatus,
  BookRecord,
  ChapterRecord,
  VolumeRecord
} from '@shared/types/domain';
import { PipelineGateError, PipelineStateError } from './pipelineErrors';

export interface GenerateBlueprintOptions {
  userPremise: string;
  estimatedVolumes?: number;
  abortSignal?: AbortSignal;
}

export interface GenerateVolumeChaptersOptions {
  chapterCount: number;
  startChapterIndex?: number;
  transitionHook?: string;
  abortSignal?: AbortSignal;
}

function formatWorldRulesSummary(worldRulesJson: string): string {
  try {
    const parsed = JSON.parse(worldRulesJson) as Partial<WorldRules>;
    const lines: string[] = [];
    if (parsed.era_and_geography) {
      lines.push(`时代与地理：${parsed.era_and_geography}`);
    }
    if (Array.isArray(parsed.power_or_tech_system) && parsed.power_or_tech_system.length > 0) {
      lines.push(
        `力量/科技阶梯：${parsed.power_or_tech_system
          .map((t) => `${t.tier_order}.${t.name}（上限：${t.capability_boundary}）`)
          .join(' -> ')}`
      );
    }
    if (Array.isArray(parsed.hard_taboos) && parsed.hard_taboos.length > 0) {
      lines.push(`世界铁律：${parsed.hard_taboos.join('；')}`);
    }
    return lines.join('\n') || worldRulesJson;
  } catch {
    return worldRulesJson;
  }
}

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
      Math.max(
        1,
        Math.min(
          20,
          Math.ceil(book.targetTotalWords / Math.max(book.targetChapterWords * 40, 60_000))
        )
      );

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

    const committed = repo.transaction(() => {
      const updatedBook = repo.updateBook(book.id, {
        worldRulesJson: JSON.stringify(blueprint.world_rules),
        masterOutlineJson: JSON.stringify(blueprint.master_outline),
        masterOutlineStatus: 'draft'
      });

      // Seed volumes (update existing draft volumes by index, or create missing)
      const existingVolumes = new Map(
        repo.listVolumes(book.id).map((v) => [v.volumeIndex, v])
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
            bookId: book.id,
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

    const allVolumes = repo.listVolumes(bookId);
    const previousSummaries = allVolumes
      .filter(
        (v) => v.volumeIndex < volume.volumeIndex && v.summaryText.trim().length > 0
      )
      .map((v) => `第${v.volumeIndex}卷《${v.title}》：${v.summaryText.trim()}`)
      .join('\n\n');

    const allChapters = repo.listChaptersByBook(bookId);
    const startChapterIndex =
      options.startChapterIndex ??
      (allChapters.length > 0
        ? Math.max(...allChapters.map((c) => c.chapterIndex)) + 1
        : 1);

    const characters = repo.listCharacters();
    const charNameById = new Map(characters.map((c) => [c.id, c.name]));
    const latestSnapshots = this.stateService.getAllCharacterStatesBeforeChapter(
      repo,
      startChapterIndex
    );
    const snapshotText = Array.from(latestSnapshots.values())
      .map((snap) => {
        const name = charNameById.get(snap.characterId) ?? snap.characterId;
        return `- ${name}：地点=${snap.location || '未知'}，境界=${snap.powerRealm || '未知'}，状态=${snap.physicalMentalStatus || '正常'}，存活=${snap.isAlive ? '是' : '否'}`;
      })
      .join('\n');

    const openForeshadowing = repo
      .listForeshadowing()
      .filter((f) => f.status === 'open' || f.status === 'hinted')
      .map(
        (f) =>
          `- [${f.importance}/${f.status}] 《${f.title}》（第${f.plantedChapterIndex}章埋下）：${f.description}`
      )
      .join('\n');

    let transitionHook = options.transitionHook ?? '';
    if (!transitionHook) {
      try {
        const outlineObj = JSON.parse(volume.outlineJson) as {
          transition_hook?: unknown;
        };
        if (typeof outlineObj.transition_hook === 'string') {
          transitionHook = outlineObj.transition_hook;
        }
      } catch {
        // Ignore non-JSON outline text
      }
    }

    const prompt = buildVolumeChapterArcsPrompt({
      genrePreset: book.genrePreset,
      worldRulesCompact: formatWorldRulesSummary(book.worldRulesJson),
      previousVolumesSummary: previousSummaries,
      volumeIndex: volume.volumeIndex,
      volumeTitle: volume.title,
      startChapterIndex,
      chapterCount: options.chapterCount,
      targetChapterWords: book.targetChapterWords,
      volumeArcGoal: volume.arcGoal,
      transitionHook,
      activeCharacterSnapshots: snapshotText,
      openForeshadowingList: openForeshadowing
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

    const committed = repo.transaction(() => {
      const savedChapters: ChapterRecord[] = [];
      for (let i = 0; i < response.data.chapters.length; i += 1) {
        const item = response.data.chapters[i]!;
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
          savedChapters.push(
            repo.updateChapter(existing.id, {
              title: item.title,
              outlineBrief: item.outline_brief
            })
          );
        } else {
          savedChapters.push(
            repo.createChapter({
              id: randomUUID(),
              volumeId: volume.id,
              chapterIndex: targetIndex,
              title: item.title,
              outlineBrief: item.outline_brief,
              beatsJson: '[]',
              activeVersionId: null,
              status: 'planned',
              summaryShort: '',
              wordCount: 0
            })
          );
        }
      }

      // Merge generated chapter arcs into volume.outlineJson while preserving volume plan fields (e.g. transition_hook)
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
      for (let i = 0; i < response.data.chapters.length; i += 1) {
        const item = response.data.chapters[i]!;
        const targetIndex = startChapterIndex + i;
        mergedByIndex.set(targetIndex, { ...item, chapter_index: targetIndex });
      }
      const mergedChapters = Array.from(mergedByIndex.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, val]) => val);

      const updatedVolume = repo.updateVolume(volume.id, {
        outlineJson: JSON.stringify({
          ...baseOutline,
          chapters: mergedChapters
        }),
        outlineStatus: 'draft'
      });

      return {
        volume: updatedVolume,
        chapters: savedChapters
      };
    });

    return {
      ...committed,
      costUsd: response.costUsd
    };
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
      // Enforce the exact same approval gate checks as approveVolume()
      this.assertVolumeCanApprove(repo, bookId, volume);
    }
    return repo.updateVolume(volumeId, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.arcGoal !== undefined ? { arcGoal: patch.arcGoal } : {}),
      ...(patch.outlineJson !== undefined ? { outlineJson: patch.outlineJson } : {}),
      ...(patch.outlineStatus !== undefined
        ? { outlineStatus: patch.outlineStatus }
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
    return repo.updateChapter(chapterId, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.outlineBrief !== undefined ? { outlineBrief: patch.outlineBrief } : {}),
      ...(patch.beatsJson !== undefined ? { beatsJson: patch.beatsJson } : {})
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
