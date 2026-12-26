import type { BookRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import { resolveChapterArcMeta } from '@shared/utils/chapterArcMeta';
import type { MasterOutline, WorldRules } from '@shared/contracts/pipeline';
import type {
  BookRecord,
  ChapterRecord,
  CharacterRecord,
  ForeshadowingRecord,
  VolumeRecord
} from '@shared/types/domain';

export interface LongRangePlanningContextInput {
  repo: BookRepositoryPort;
  stateService: CharacterStateService;
  book: BookRecord;
  volume: VolumeRecord;
  anchorChapterIndex: number;
  includeTailProse?: boolean;
  tailProseMaxChars?: number;
  maxContextTokens?: number;
  recentSummaryLimit?: number;
  timelineEventLimit?: number;
}

export interface LongRangePlanningContext {
  worldRulesCompact: string;
  masterOutlineCompact: string;
  previousVolumesSummary: string;
  arcSummariesBlock: string;
  recentSummariesAndTimeline: string;
  previousChapterAnchor: string;
  activeCharacterSnapshots: string;
  foreshadowingLedgerBlock: string;
  unlockedLoreBlock: string;
  transitionHook: string;
  estimatedTokens: number;
}

const DEFAULT_MAX_CONTEXT_TOKENS = 5_500;
const DEFAULT_TAIL_PROSE_MAX_CHARS = 600;
const OVERDUE_FORESHADOW_GAP = 8;

const IMPORTANCE_RANK: Record<ForeshadowingRecord['importance'], number> = {
  main_arc: 0,
  sub_plot: 1,
  flavor: 2
};

function truncateText(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars).trimEnd()}…`;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function extractTransitionHookFromOutline(outlineJson: string): string {
  const parsed = parseJsonObject(outlineJson);
  return typeof parsed?.transition_hook === 'string' ? parsed.transition_hook.trim() : '';
}

export function formatWorldRulesWithFactions(worldRulesJson: string): string {
  const parsed = parseJsonObject(worldRulesJson) as Partial<WorldRules> | null;
  if (!parsed) {
    return worldRulesJson.trim();
  }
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
  if (Array.isArray(parsed.factions) && parsed.factions.length > 0) {
    lines.push(
      `主要势力：${parsed.factions
        .map((f) => `${f.name}[${f.alignment || '中立'}：${f.core_interest || '未详'}]`)
        .join('；')}`
    );
  }
  if (Array.isArray(parsed.hard_taboos) && parsed.hard_taboos.length > 0) {
    lines.push(`世界铁律：${parsed.hard_taboos.join('；')}`);
  }
  return lines.join('\n') || worldRulesJson.trim();
}

function formatMasterOutlineCompact(
  masterOutlineJson: string,
  currentVolumeIndex: number
): string {
  const parsed = parseJsonObject(masterOutlineJson) as Partial<MasterOutline> | null;
  if (!parsed) {
    return '';
  }
  const lines: string[] = [];
  if (typeof parsed.logline === 'string' && parsed.logline.trim()) {
    lines.push(`核心主线：${parsed.logline.trim()}`);
  }
  if (typeof parsed.central_conflict === 'string' && parsed.central_conflict.trim()) {
    lines.push(`终极矛盾：${parsed.central_conflict.trim()}`);
  }
  if (Array.isArray(parsed.volumes)) {
    const nextVol = parsed.volumes.find((v) => v?.volume_index === currentVolumeIndex + 1);
    if (nextVol && typeof nextVol.title === 'string') {
      lines.push(
        `下一卷目标（第${nextVol.volume_index}卷《${nextVol.title}》）：${nextVol.arc_goal ?? ''}`.trim()
      );
    }
  }
  return lines.join('\n');
}

function extractCharacterPersonaSnippet(char: CharacterRecord): string {
  const bits: string[] = [];
  const arcPlan = parseJsonObject(char.arcPlanJson);
  if (typeof arcPlan?.coreMotivation === 'string' && arcPlan.coreMotivation.trim()) {
    bits.push(`动机=${truncateText(arcPlan.coreMotivation, 48)}`);
  }
  const card = parseJsonObject(char.coreCardV2Json);
  const data =
    card?.data && typeof card.data === 'object' && !Array.isArray(card.data)
      ? (card.data as Record<string, unknown>)
      : null;
  if (typeof data?.personality === 'string' && data.personality.trim()) {
    bits.push(`性格=${truncateText(data.personality, 48)}`);
  }
  const novelFactoryExt =
    data?.extensions &&
    typeof data.extensions === 'object' &&
    !Array.isArray(data.extensions) &&
    (data.extensions as Record<string, unknown>).novelFactory &&
    typeof (data.extensions as Record<string, unknown>).novelFactory === 'object'
      ? ((data.extensions as Record<string, unknown>).novelFactory as Record<string, unknown>)
      : null;
  if (typeof novelFactoryExt?.speechStyle === 'string' && novelFactoryExt.speechStyle.trim()) {
    bits.push(`声线=${truncateText(novelFactoryExt.speechStyle, 40)}`);
  }
  if (bits.length === 0 && typeof data?.description === 'string' && data.description.trim()) {
    bits.push(`简介=${truncateText(data.description, 80)}`);
  }
  return bits.join('，');
}

function buildPreviousChapterAnchor(input: {
  repo: BookRepositoryPort;
  volume: VolumeRecord;
  allChapters: readonly ChapterRecord[];
  anchorChapterIndex: number;
  includeTailProse: boolean;
  tailProseMaxChars: number;
}): string {
  if (input.anchorChapterIndex < 1) {
    return '';
  }
  const candidates = input.allChapters
    .filter((ch) => ch.chapterIndex <= input.anchorChapterIndex)
    .sort((a, b) => b.chapterIndex - a.chapterIndex);
  const lastChapter = candidates[0];
  if (!lastChapter) {
    return '';
  }

  const parts: string[] = [
    `衔接锚点：第${lastChapter.chapterIndex}章《${lastChapter.title}》（${lastChapter.status}）`
  ];
  const plannedHook = resolveChapterArcMeta(lastChapter, input.volume).chapterHook;
  if (plannedHook) {
    parts.push(`章节钩子：${plannedHook}`);
  }
  if (lastChapter.summaryShort.trim()) {
    parts.push(`本章精要：${truncateText(lastChapter.summaryShort, 220)}`);
  }
  if (input.includeTailProse && lastChapter.activeVersionId) {
    const version = input.repo.getChapterVersion(lastChapter.activeVersionId);
    if (version?.contentMd?.trim()) {
      const prose = version.contentMd.trim();
      const tail =
        prose.length > input.tailProseMaxChars
          ? `…${prose.slice(-input.tailProseMaxChars)}`
          : prose;
      parts.push(`尾段原文：\n${tail}`);
    }
  }
  return parts.join('\n');
}

function sumTokens(blocks: readonly string[]): number {
  let total = 0;
  for (const b of blocks) {
    if (b) total += estimateTokenCount(b);
  }
  return total;
}

/**
 * Shared pure-domain context assembler for long-range outline expansion (P2)
 * and rolling outline replanning (P8), bounded by an explicit token budget.
 * Trimming priority drops lowest-urgency lore/older summaries first while keeping
 * world rules, master outline, last chapter hook/tail prose, main-arc foreshadowing,
 * and active character snapshots intact.
 */
export function buildLongRangePlanningContext(
  input: LongRangePlanningContextInput
): LongRangePlanningContext {
  const { repo, stateService, book, volume } = input;
  const anchor = Math.max(0, input.anchorChapterIndex);
  const maxTokens = Math.max(800, input.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS);
  const recentSummaryLimit = Math.max(1, input.recentSummaryLimit ?? 10);
  const timelineEventLimit = Math.max(1, input.timelineEventLimit ?? 12);
  const tailProseMaxChars = Math.max(150, input.tailProseMaxChars ?? DEFAULT_TAIL_PROSE_MAX_CHARS);

  const worldRulesCompact = formatWorldRulesWithFactions(book.worldRulesJson);
  const masterOutlineCompact = formatMasterOutlineCompact(
    book.masterOutlineJson,
    volume.volumeIndex
  );
  const transitionHook = extractTransitionHookFromOutline(volume.outlineJson);

  const allVolumes = repo.listVolumes(book.id);
  const previousVolumesSummary = allVolumes
    .filter((v) => v.volumeIndex < volume.volumeIndex && v.summaryText.trim().length > 0)
    .map((v) => `第${v.volumeIndex}卷《${v.title}》：${v.summaryText.trim()}`)
    .join('\n\n');

  const arcRecords = repo
    .listAllArcChunkSummaries()
    .filter((arc) => arc.endChapter <= anchor)
    .sort((a, b) => a.startChapter - b.startChapter);
  let keptArcLines = arcRecords.map(
    (arc) => `【第${arc.startChapter}-${arc.endChapter}章阶段摘要】\n${arc.summaryText.trim()}`
  );

  const allBookChapters = repo.listChaptersByBook(book.id);
  const completedChapters = allBookChapters
    .filter((ch) => ch.chapterIndex <= anchor && (ch.status === 'finalized' || ch.summaryShort.trim().length > 0))
    .sort((a, b) => a.chapterIndex - b.chapterIndex);

  const currentVolChapterIds = new Set(
    allBookChapters.filter((ch) => ch.volumeId === volume.id).map((ch) => ch.id)
  );
  const recentSlice = completedChapters.slice(-recentSummaryLimit);
  let keptSummaryLines = recentSlice.map((ch) => {
    const scopeTag = currentVolChapterIds.has(ch.id) ? '本卷' : '前卷';
    return `- [${scopeTag}] 第${ch.chapterIndex}章《${ch.title}》：${ch.summaryShort.trim() || '（无摘要）'}`;
  });

  const timelineEvents = repo.listTimelineEvents(anchor).slice(-timelineEventLimit);
  let keptTimelineLines = timelineEvents.map(
    (ev) =>
      `- [第${ev.chapterIndex}章 | ${ev.storyTimeLabel} | ${ev.location || '未知地点'}] ${ev.eventSummary}`
  );

  const previousChapterAnchor = buildPreviousChapterAnchor({
    repo,
    volume,
    allChapters: allBookChapters,
    anchorChapterIndex: anchor,
    includeTailProse: Boolean(input.includeTailProse),
    tailProseMaxChars
  });

  // Character snapshots + static core persona (motivation / personality / speech style)
  const characters = repo.listCharacters();
  const charById = new Map(characters.map((c) => [c.id, c]));
  const latestSnapshots = stateService.getAllCharacterStatesBeforeChapter(repo, anchor + 1);
  const snapshotLines: string[] = Array.from(latestSnapshots.values()).map((snap) => {
    const char = charById.get(snap.characterId);
    const name = char?.name ?? snap.characterId;
    const draftTag = char?.isDraft ? '[草稿]' : '';
    const persona = char ? extractCharacterPersonaSnippet(char) : '';
    const relSummary = snap.relationships
      .map((r) => `${charById.get(r.targetId)?.name ?? r.targetId}:${r.label}(${r.attitudeScore})`)
      .join('、');
    return (
      `- ${name}${draftTag}：存活=${snap.isAlive ? '是' : '否'}，` +
      `地点=${snap.location || '未知'}，境界=${snap.powerRealm || '未知'}，` +
      `状态=${snap.physicalMentalStatus || '正常'}` +
      (snap.inventory.length > 0 ? `，道具=[${snap.inventory.join('、')}]` : '') +
      (snap.knownSecrets.length > 0 ? `，已知秘密=[${snap.knownSecrets.join('；')}]` : '') +
      (relSummary ? `，关系=[${relSummary}]` : '') +
      (persona ? `，人设=[${persona}]` : '')
    );
  });
  for (const char of characters) {
    if (
      !char.isDraft ||
      latestSnapshots.has(char.id) ||
      (char.sourceChapterIndex !== null &&
        char.sourceChapterIndex !== undefined &&
        char.sourceChapterIndex > anchor)
    ) {
      continue;
    }
    const persona = extractCharacterPersonaSnippet(char);
    snapshotLines.push(
      `- ${char.name}[草稿]：暂无动态快照${persona ? `，${persona}` : ''}`
    );
  }
  const activeCharacterSnapshots = snapshotLines.join('\n');

  // Foreshadowing ledger sorted main_arc -> sub_plot -> flavor with overdue gaps
  const allForeshadowing = repo
    .listForeshadowing()
    .filter((f) => f.plantedChapterIndex <= Math.max(anchor, 1));
  const openForeshadowing = allForeshadowing
    .filter((f) => f.status === 'open' || f.status === 'hinted')
    .sort((a, b) => {
      const rankDiff = IMPORTANCE_RANK[a.importance] - IMPORTANCE_RANK[b.importance];
      if (rankDiff !== 0) return rankDiff;
      return a.lastReferencedChapter - b.lastReferencedChapter;
    });
  const recentlyResolved = allForeshadowing.filter(
    (f) =>
      f.status === 'resolved' &&
      f.resolvedChapterIndex !== null &&
      f.resolvedChapterIndex >= Math.max(1, anchor - 5) &&
      f.resolvedChapterIndex <= anchor
  );
  const foreshadowLines = [
    ...openForeshadowing.map((f) => {
      const gap = anchor > 0 ? Math.max(0, anchor - f.lastReferencedChapter) : 0;
      const overdueTag = gap >= OVERDUE_FORESHADOW_GAP ? ` · 已隔${gap}章未提` : '';
      return `- [${f.importance}/${f.status}] 《${f.title}》（第${f.plantedChapterIndex}章埋下，最近提及第${f.lastReferencedChapter}章${overdueTag}）：${f.description}`;
    }),
    ...recentlyResolved.map(
      (f) => `- [已回收·第${f.resolvedChapterIndex}章] 《${f.title}》：${f.description}`
    )
  ];
  const foreshadowingLedgerBlock = foreshadowLines.join('\n');

  const unlockedLoreEntries = repo
    .listLoreEntries()
    .filter((l) => l.enabled && l.unlockedChapterIndex <= anchor)
    .sort((a, b) => {
      if (a.constant !== b.constant) {
        return a.constant ? -1 : 1;
      }
      return b.unlockedChapterIndex - a.unlockedChapterIndex;
    })
    .slice(0, 25);
  let keptLoreLines = unlockedLoreEntries.map(
    (l) => `- [${l.category}${l.constant ? '/常驻' : ''}] 《${l.title}》：${truncateText(l.content, 180)}`
  );

  const composeRecent = () =>
    [
      keptSummaryLines.length > 0 ? `【章节摘要】\n${keptSummaryLines.join('\n')}` : '',
      keptTimelineLines.length > 0 ? `【时间线】\n${keptTimelineLines.join('\n')}` : ''
    ]
      .filter(Boolean)
      .join('\n\n');

  const totalNow = () =>
    sumTokens([
      worldRulesCompact,
      masterOutlineCompact,
      previousVolumesSummary,
      keptArcLines.join('\n\n'),
      composeRecent(),
      previousChapterAnchor,
      activeCharacterSnapshots,
      foreshadowingLedgerBlock,
      keptLoreLines.join('\n')
    ]);

  // Progressive deterministic trimming to stay within maxContextTokens.
  while (totalNow() > maxTokens && keptLoreLines.length > 0) {
    keptLoreLines = keptLoreLines.slice(0, -1);
  }
  while (totalNow() > maxTokens && keptTimelineLines.length > 4) {
    keptTimelineLines = keptTimelineLines.slice(1);
  }
  while (totalNow() > maxTokens && keptArcLines.length > 1) {
    keptArcLines = keptArcLines.slice(1);
  }
  while (totalNow() > maxTokens && keptSummaryLines.length > 3) {
    keptSummaryLines = keptSummaryLines.slice(1);
  }

  const arcSummariesBlock = keptArcLines.join('\n\n');
  const recentSummariesAndTimeline = composeRecent();
  const unlockedLoreBlock = keptLoreLines.join('\n');

  return {
    worldRulesCompact,
    masterOutlineCompact,
    previousVolumesSummary,
    arcSummariesBlock,
    recentSummariesAndTimeline,
    previousChapterAnchor,
    activeCharacterSnapshots,
    foreshadowingLedgerBlock,
    unlockedLoreBlock,
    transitionHook,
    estimatedTokens: totalNow()
  };
}
