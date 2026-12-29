import type {
  ChapterRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ConsistencyAuditIssue,
  ConsistencyAuditReport,
  ForeshadowingRecord,
  LoreEntryRecord,
  PovMode,
  TimelineEventRecord,
  UniqueItemRecord,
  VolumeRecord
} from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { runExtendedConsistencyLintRules } from './consistencyLintRules';

export interface ConsistencyAuditInput {
  volumes: readonly VolumeRecord[];
  chapters: readonly ChapterRecord[];
  characters: readonly CharacterRecord[];
  snapshots: readonly CharacterSnapshotRecord[];
  loreEntries: readonly LoreEntryRecord[];
  foreshadowing: readonly ForeshadowingRecord[];
  uniqueItems?: readonly UniqueItemRecord[];
  timelineEvents?: readonly TimelineEventRecord[];
  chapterTexts?: Readonly<Record<string, string>>;
  povMode?: PovMode;
  overdueChapterThreshold?: number;
  nowMs?: number;
}

const DEFAULT_OVERDUE_CHAPTER_THRESHOLD = 10;
const CRITICAL_OVERDUE_CHAPTER_THRESHOLD = 20;
const CORE_ROLE_TIERS = new Set(['protagonist', 'major', 'antagonist']);
const PLACEHOLDER_VOICE_VALUES = new Set([
  '无',
  '暂无',
  '暂无对白',
  '暂无对白样本',
  '未知',
  '待补充',
  '待定',
  '略',
  'n/a',
  'none',
  'tbd',
  'todo',
  '-',
  '—',
  '...',
  '……'
]);
const RETROSPECTIVE_MARKERS =
  /死后|遗物|遗言|遗书|遗愿|墓|碑|牌位|灵位|祭奠|悼念|追忆|生前|旧物|亡魂|故去|已故/;

function parseStringArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findAllEntityMatches(text: string, term: string): number[] {
  const trimmed = term.trim();
  if (!trimmed || trimmed.length < 2) {
    return [];
  }
  const indices: number[] = [];
  const isAsciiWord = /^[A-Za-z0-9_]+$/.test(trimmed);
  if (isAsciiWord) {
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(trimmed)}(?![A-Za-z0-9_])`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      indices.push(match.index);
    }
    return indices;
  }
  const lowerText = text.toLowerCase();
  const lowerTerm = trimmed.toLowerCase();
  let offset = 0;
  while (offset < lowerText.length) {
    const idx = lowerText.indexOf(lowerTerm, offset);
    if (idx < 0) {
      break;
    }
    indices.push(idx);
    offset = idx + lowerTerm.length;
  }
  return indices;
}

function buildExcerpt(text: string, matchIndex: number, matchLen: number): string {
  const start = Math.max(0, matchIndex - 16);
  const end = Math.min(text.length, matchIndex + matchLen + 20);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

const CLAUSE_BREAK_RE = /[，。；！？、,.;!?\r\n]/;

function isRetrospectiveMention(text: string, matchIndex: number, matchLen: number): boolean {
  let start = Math.max(0, matchIndex - 8);
  for (let i = matchIndex - 1; i >= start; i -= 1) {
    if (CLAUSE_BREAK_RE.test(text[i]!)) {
      start = i + 1;
      break;
    }
  }
  let end = Math.min(text.length, matchIndex + matchLen + 8);
  for (let i = matchIndex + matchLen; i < end; i += 1) {
    if (CLAUSE_BREAK_RE.test(text[i]!)) {
      end = i;
      break;
    }
  }
  const windowText = text.slice(start, end);
  return RETROSPECTIVE_MARKERS.test(windowText);
}

function hasUsableVoiceSample(coreCardV2Json: string): boolean {
  try {
    const parsed = JSON.parse(coreCardV2Json) as {
      data?: {
        mes_example?: unknown;
        first_mes?: unknown;
      };
    };
    const candidates = [
      typeof parsed?.data?.mes_example === 'string' ? parsed.data.mes_example : '',
      typeof parsed?.data?.first_mes === 'string' ? parsed.data.first_mes : ''
    ];
    for (const raw of candidates) {
      const cleaned = raw
        .replace(/<START>/gi, '')
        .replace(/\{\{(?:user|char)\}\}\s*[:：]?/gi, '')
        .replace(/^（[^）]{0,12}）$/g, '')
        .replace(/^\([^)]{0,12}\)$/g, '')
        .trim();
      if (!cleaned) {
        continue;
      }
      if (PLACEHOLDER_VOICE_VALUES.has(cleaned.toLowerCase())) {
        continue;
      }
      if (cleaned.length >= 2) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function readFeaturedNamesFromVolumeOutline(
  volume: VolumeRecord | undefined,
  chapterIndex: number
): string[] {
  if (!volume?.outlineJson) {
    return [];
  }
  try {
    const parsed = JSON.parse(volume.outlineJson) as {
      chapters?: Array<{
        chapter_index?: unknown;
        featured_character_names?: unknown;
      }>;
    };
    if (!Array.isArray(parsed.chapters)) {
      return [];
    }
    const found = parsed.chapters.find((c) => c.chapter_index === chapterIndex);
    if (!found || !Array.isArray(found.featured_character_names)) {
      return [];
    }
    return found.featured_character_names
      .filter((name): name is string => typeof name === 'string')
      .map((name) => name.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readBeatText(beatsJson: string): string {
  try {
    const parsed = JSON.parse(beatsJson);
    if (!Array.isArray(parsed)) {
      return '';
    }
    return parsed
      .map((beat) => {
        if (!beat || typeof beat !== 'object') {
          return '';
        }
        const b = beat as {
          pov_character?: unknown;
          characters_present?: unknown;
          goal_and_conflict?: unknown;
        };
        const chars = Array.isArray(b.characters_present)
          ? b.characters_present.filter((c): c is string => typeof c === 'string').join('、')
          : '';
        return [
          typeof b.pov_character === 'string' ? b.pov_character : '',
          chars,
          typeof b.goal_and_conflict === 'string' ? b.goal_and_conflict : ''
        ]
          .filter(Boolean)
          .join(' ');
      })
      .filter(Boolean)
      .join(' ');
  } catch {
    return '';
  }
}

function getLatestSnapshotBefore(
  sortedSnapshots: readonly CharacterSnapshotRecord[],
  chapterIndex: number
): CharacterSnapshotRecord | null {
  let latest: CharacterSnapshotRecord | null = null;
  for (const snap of sortedSnapshots) {
    if (snap.effectiveChapterIndex < chapterIndex) {
      latest = snap;
    } else {
      break;
    }
  }
  return latest;
}

/**
 * Pure, zero-token cross-volume consistency auditor checking 4 local rules:
 * 1. Overdue main-arc foreshadowing items
 * 2. Deceased characters appearing in future unwritten chapter outlines
 * 3. Core characters missing dialogue/voice samples
 * 4. Enabled non-constant lorebook entries with zero trigger keys
 */
export function auditBookConsistency(
  input: ConsistencyAuditInput
): ConsistencyAuditReport {
  const overdueThreshold = Math.max(
    1,
    Math.floor(input.overdueChapterThreshold ?? DEFAULT_OVERDUE_CHAPTER_THRESHOLD)
  );
  const nowMs = input.nowMs ?? Date.now();
  const volById = new Map(input.volumes.map((v) => [v.id, v]));

  const writtenChapters = input.chapters.filter(
    (ch) => ch.status === 'finalized' || ch.wordCount > 0 || Boolean(ch.activeVersionId)
  );
  const latestChapterIndex =
    writtenChapters.length > 0
      ? Math.max(...writtenChapters.map((ch) => ch.chapterIndex))
      : 0;
  const latestChapter =
    latestChapterIndex > 0
      ? input.chapters.find((ch) => ch.chapterIndex === latestChapterIndex)
      : undefined;
  const currentVolumeIndex =
    (latestChapter ? volById.get(latestChapter.volumeId)?.volumeIndex : undefined) ??
    (input.volumes.length > 0 ? Math.min(...input.volumes.map((v) => v.volumeIndex)) : 1);

  const issues: ConsistencyAuditIssue[] = [];

  // 1. Overdue main_arc foreshadowing
  for (const item of input.foreshadowing) {
    if (item.importance !== 'main_arc') {
      continue;
    }
    if (item.status !== 'open' && item.status !== 'hinted') {
      continue;
    }
    if (latestChapterIndex <= 0) {
      continue;
    }
    const staleChapters = Math.max(0, latestChapterIndex - item.lastReferencedChapter);
    const overdueByVolume =
      item.targetResolveVolume !== null && currentVolumeIndex > item.targetResolveVolume;
    const overdueByChapters = staleChapters >= overdueThreshold;

    if (!overdueByVolume && !overdueByChapters) {
      continue;
    }

    const isCritical = overdueByVolume || staleChapters >= CRITICAL_OVERDUE_CHAPTER_THRESHOLD;
    const reasonParts: string[] = [];
    if (overdueByVolume) {
      reasonParts.push(
        `计划于第 ${item.targetResolveVolume} 卷回收，当前已推进至第 ${currentVolumeIndex} 卷`
      );
    }
    if (overdueByChapters) {
      reasonParts.push(
        `距上次提及（第 ${item.lastReferencedChapter} 章）已隔 ${staleChapters} 章（阈值 ${overdueThreshold} 章）`
      );
    }

    issues.push({
      id: `overdue-foreshadow:${item.id}`,
      kind: 'overdue_main_foreshadowing',
      severity: isCritical ? 'critical' : 'warning',
      title: `主线伏笔超期未回收：${formatCornerQuotedTitle(item.title)}`,
      description: `埋设于第 ${item.plantedChapterIndex} 章，状态仍为 ${item.status}；${reasonParts.join('，')}。`,
      suggestion: '请在「伏笔与时间线」台账更新推进/回收状态，或在「策划向导 → 滚动重规划」中安排回收章节。',
      chapterIndex: item.plantedChapterIndex,
      entityType: 'foreshadowing',
      entityId: item.id,
      excerpt: item.description.slice(0, 100)
    });
  }

  // 2. Dead characters appearing in future unwritten chapter outlines
  const snapshotsByChar = new Map<string, CharacterSnapshotRecord[]>();
  for (const snap of input.snapshots) {
    const bucket = snapshotsByChar.get(snap.characterId);
    if (bucket) {
      bucket.push(snap);
    } else {
      snapshotsByChar.set(snap.characterId, [snap]);
    }
  }
  for (const bucket of snapshotsByChar.values()) {
    bucket.sort((a, b) => a.effectiveChapterIndex - b.effectiveChapterIndex);
  }

  const futurePlannedChapters = input.chapters
    .filter((ch) => ch.status === 'planned' && !ch.activeVersionId && ch.wordCount === 0)
    .sort((a, b) => a.chapterIndex - b.chapterIndex);

  for (const chapter of futurePlannedChapters) {
    const volume = volById.get(chapter.volumeId);
    const featuredNames = readFeaturedNamesFromVolumeOutline(
      volume,
      chapter.chapterIndex
    );
    const beatText = readBeatText(chapter.beatsJson);
    const outlineText = [chapter.title, chapter.outlineBrief, beatText]
      .filter(Boolean)
      .join(' ');

    for (const char of input.characters) {
      const charSnapshots = snapshotsByChar.get(char.id);
      if (!charSnapshots || charSnapshots.length === 0) {
        continue;
      }
      const latestSnapBefore = getLatestSnapshotBefore(charSnapshots, chapter.chapterIndex);
      if (!latestSnapBefore || latestSnapBefore.isAlive) {
        continue;
      }

      const allTerms = Array.from(
        new Set([char.name.trim(), ...parseStringArraySafe(char.aliasesJson)])
      ).filter(Boolean);

      let matchedFeatured = false;
      const featuredSet = new Set(featuredNames.map((n) => n.toLowerCase()));
      for (const term of allTerms) {
        if (featuredSet.has(term.toLowerCase())) {
          matchedFeatured = true;
          break;
        }
      }

      let matchedTerm: string | null = null;
      let matchIdx = -1;
      let allMatchesRetrospective = true;
      for (const term of allTerms) {
        const hits = findAllEntityMatches(outlineText, term);
        if (hits.length === 0) {
          continue;
        }
        const activeHit = hits.find(
          (idx) => !isRetrospectiveMention(outlineText, idx, term.length)
        );
        if (activeHit !== undefined) {
          matchedTerm = term;
          matchIdx = activeHit;
          allMatchesRetrospective = false;
          break;
        }
        if (matchedTerm === null) {
          matchedTerm = term;
          matchIdx = hits[0]!;
        }
      }

      if (!matchedFeatured && matchedTerm === null) {
        continue;
      }

      const retrospectiveOnly =
        !matchedFeatured && matchedTerm !== null && allMatchesRetrospective;

      const excerpt =
        matchedTerm !== null
          ? buildExcerpt(outlineText, matchIdx, matchedTerm.length)
          : `出场名单：${featuredNames.join('、')}`;

      issues.push({
        id: `dead-char-outline:${char.id}:${chapter.id}`,
        kind: 'dead_character_in_future_outline',
        severity: retrospectiveOnly ? 'info' : 'critical',
        title: `已死亡角色出现在第 ${chapter.chapterIndex} 章未写细纲：${char.name}`,
        description: retrospectiveOnly
          ? `角色${formatCornerQuotedTitle(char.name)}自第 ${latestSnapBefore.effectiveChapterIndex} 章快照起已标记死亡，但在第 ${chapter.chapterIndex} 章《${chapter.title}》细纲中出现（疑似追忆/遗物提及，请人工复核）。`
          : `角色${formatCornerQuotedTitle(char.name)}自第 ${latestSnapBefore.effectiveChapterIndex} 章快照起已标记死亡，却仍出现在未写章节第 ${chapter.chapterIndex} 章《${chapter.title}》的${matchedFeatured ? '出场角色名单 / ' : ''}细纲中。`,
        suggestion: retrospectiveOnly
          ? '如确属回忆/遗物/悼念描写可忽略；否则请调整细纲或触发滚动重规划。'
          : '请修改该章细纲移除该角色，或在「策划向导」执行滚动重规划修正后续章节。',
        chapterIndex: chapter.chapterIndex,
        chapterId: chapter.id,
        volumeId: chapter.volumeId,
        entityType: 'character',
        entityId: char.id,
        excerpt
      });
    }
  }

  // 3. Core characters missing dialogue / voice samples
  for (const char of input.characters) {
    if (!char.isActive || !CORE_ROLE_TIERS.has(char.roleTier)) {
      continue;
    }
    if (hasUsableVoiceSample(char.coreCardV2Json)) {
      continue;
    }
    const tierLabel =
      char.roleTier === 'protagonist'
        ? '主角'
        : char.roleTier === 'antagonist'
          ? '主要反派'
          : '核心配角';
    issues.push({
      id: `missing-voice:${char.id}`,
      kind: 'missing_voice_sample',
      severity: 'warning',
      title: `核心角色缺少对白声线样本：${char.name}${char.isDraft ? '（草稿）' : ''}`,
      description: `${tierLabel}${formatCornerQuotedTitle(char.name)}的 V2 角色卡中对白样本（mes_example）与开场白（first_mes）均为空或占位文本，容易导致长篇对话趋同、人物失声。`,
      suggestion: '请在「角色卡」中补充 2–3 句代表性口癖或典型情境对白，并可顺便确认是否为草稿卡。',
      entityType: 'character',
      entityId: char.id
    });
  }

  // 4. Dead lorebook entries (enabled, non-constant, zero trigger keys)
  for (const entry of input.loreEntries) {
    if (!entry.enabled || entry.constant) {
      continue;
    }
    const keys = parseStringArraySafe(entry.keysJson);
    if (keys.length > 0) {
      continue;
    }
    issues.push({
      id: `dead-lore:${entry.id}`,
      kind: 'dead_lore_entry',
      severity: 'warning',
      title: `无触发词死词条：${formatCornerQuotedTitle(entry.title)}`,
      description: `词条${formatCornerQuotedTitle(entry.title)}处于启用状态且非常驻规则，但主触发词列表为空，流水线扫描时永远不会被动态命中。`,
      suggestion: '请在「世界书」中补齐至少 1 个主触发关键词，或勾选为「常驻核心规则」/ 设为禁用。',
      entityType: 'lore',
      entityId: entry.id,
      excerpt: entry.content.slice(0, 90)
    });
  }

  const extendedIssues = runExtendedConsistencyLintRules({
    chapters: input.chapters,
    characters: input.characters,
    snapshots: input.snapshots,
    foreshadowing: input.foreshadowing,
    uniqueItems: input.uniqueItems,
    timelineEvents: input.timelineEvents,
    chapterTexts: input.chapterTexts,
    povMode: input.povMode
  });
  const chapterByIndex = new Map(input.chapters.map((ch) => [ch.chapterIndex, ch]));
  for (const issue of extendedIssues) {
    if (!issue.chapterId && issue.chapterIndex !== undefined) {
      const target = chapterByIndex.get(issue.chapterIndex);
      if (target) {
        issues.push({
          ...issue,
          chapterId: target.id,
          volumeId: issue.volumeId ?? target.volumeId
        });
        continue;
      }
    }
    issues.push(issue);
  }

  const severityRank = { critical: 0, warning: 1, info: 2 } as const;
  issues.sort((a, b) => {
    const sDiff = severityRank[a.severity] - severityRank[b.severity];
    if (sDiff !== 0) {
      return sDiff;
    }
    if (a.kind !== b.kind) {
      return a.kind.localeCompare(b.kind);
    }
    return (a.chapterIndex ?? 0) - (b.chapterIndex ?? 0);
  });

  const summary = {
    totalIssues: issues.length,
    criticalCount: issues.filter((i) => i.severity === 'critical').length,
    warningCount: issues.filter((i) => i.severity === 'warning').length,
    infoCount: issues.filter((i) => i.severity === 'info').length,
    overdueMainForeshadowingCount: issues.filter(
      (i) => i.kind === 'overdue_main_foreshadowing'
    ).length,
    deadCharacterInOutlineCount: issues.filter(
      (i) => i.kind === 'dead_character_in_future_outline'
    ).length,
    missingVoiceSampleCount: issues.filter((i) => i.kind === 'missing_voice_sample')
      .length,
    deadLoreEntryCount: issues.filter((i) => i.kind === 'dead_lore_entry').length,
    uniqueItemMultiHolderCount: issues.filter(
      (i) => i.kind === 'unique_item_multi_holder'
    ).length,
    powerRealmRegressionCount: issues.filter(
      (i) => i.kind === 'power_realm_regression'
    ).length,
    locationTeleportCount: issues.filter((i) => i.kind === 'location_teleport').length,
    timelineRegressionCount: issues.filter((i) => i.kind === 'timeline_regression')
      .length,
    povDriftTrendCount: issues.filter((i) => i.kind === 'pov_drift_trend').length,
    deusExMachinaForeshadowingCount: issues.filter(
      (i) => i.kind === 'deus_ex_machina_foreshadowing'
    ).length,
    permanentTraitContradictionCount: issues.filter(
      (i) => i.kind === 'permanent_trait_contradiction'
    ).length
  };

  return {
    checkedAt: nowMs,
    latestChapterIndex,
    currentVolumeIndex,
    scannedChapters: input.chapters.length,
    scannedCharacters: input.characters.length,
    scannedLoreEntries: input.loreEntries.length,
    scannedForeshadowing: input.foreshadowing.length,
    summary,
    issues
  };
}
