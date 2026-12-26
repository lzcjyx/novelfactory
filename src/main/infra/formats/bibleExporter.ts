import type { BookRepositoryPort } from '@main/domain/ports';
import { GENRE_PRESETS } from '@shared/presets/genres';
import type {
  CharacterRecord,
  CharacterSnapshotRecord,
  ForeshadowingImportance,
  ForeshadowingStatus,
  LoreCategory,
  ManuscriptExportResult,
  PovMode,
  RoleTier
} from '@shared/types/domain';

const POV_LABELS: Record<PovMode, string> = {
  third_limited: '第三人称限制视角',
  first_person: '第一人称视角',
  third_omniscient: '第三人称全知视角'
};

const ROLE_TIER_ORDER: readonly RoleTier[] = [
  'protagonist',
  'major',
  'supporting',
  'antagonist'
];

const ROLE_TIER_LABELS: Record<RoleTier, string> = {
  protagonist: '主角',
  major: '核心配角',
  supporting: '次要角色',
  antagonist: '反派'
};

const LORE_CATEGORY_ORDER: readonly LoreCategory[] = [
  'rule',
  'magic_tech',
  'faction',
  'location',
  'item',
  'history'
];

const LORE_CATEGORY_LABELS: Record<LoreCategory, string> = {
  rule: '铁律规则',
  magic_tech: '修炼 / 科技体系',
  faction: '势力组织',
  location: '地点舆图',
  item: '法宝 / 道具',
  history: '历史秘闻'
};

const FORESHADOW_IMPORTANCE_LABELS: Record<ForeshadowingImportance, string> = {
  main_arc: '主线伏笔',
  sub_plot: '支线伏笔',
  flavor: '风味细节'
};

const FORESHADOW_STATUS_LABELS: Record<ForeshadowingStatus, string> = {
  open: '未回收',
  hinted: '已暗示',
  resolved: '已回收',
  abandoned: '已废弃'
};

function sanitizeSlug(title: string, maxLen = 60): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[_.\s]+|[_.\s]+$/g, '')
    .slice(0, maxLen)
    .replace(/[_.\s]+$/g, '');
  return cleaned || 'novel';
}

function safeParseObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function safeParseRelationships(
  raw: string | null | undefined
): Array<{ targetId?: string; attitudeScore?: number; label?: string; note?: string }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function escapeMdTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function extractCardData(char: CharacterRecord): {
  description: string;
  personality: string;
  scenario: string;
  firstMes: string;
  mesExample: string;
} {
  const obj = safeParseObject(char.coreCardV2Json);
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;
  const pickStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return {
    description: pickStr(data.description),
    personality: pickStr(data.personality),
    scenario: pickStr(data.scenario),
    firstMes: pickStr(data.first_mes),
    mesExample: pickStr(data.mes_example)
  };
}

function getLatestSnapshot(
  snapshots: readonly CharacterSnapshotRecord[]
): CharacterSnapshotRecord | null {
  if (snapshots.length === 0) return null;
  let latest = snapshots[0]!;
  for (const snap of snapshots.slice(1)) {
    if (
      snap.effectiveChapterIndex > latest.effectiveChapterIndex ||
      (snap.effectiveChapterIndex === latest.effectiveChapterIndex &&
        snap.createdAt > latest.createdAt)
    ) {
      latest = snap;
    }
  }
  return latest;
}

/**
 * Generates a comprehensive, zero-LLM Markdown "Story Bible" (全书设定圣经)
 * directly from the book SQLite repository.
 */
export function exportBookBibleMarkdown(
  repo: BookRepositoryPort,
  options: { bookId: string; authorName?: string }
): ManuscriptExportResult {
  const book = repo.getBook(options.bookId);
  if (!book) {
    throw new Error(`Book "${options.bookId}" not found.`);
  }

  const volumes = repo
    .listVolumes(options.bookId)
    .slice()
    .sort((a, b) => a.volumeIndex - b.volumeIndex);
  const chapters = repo
    .listChaptersByBook(options.bookId)
    .slice()
    .sort((a, b) => a.chapterIndex - b.chapterIndex);
  const characters = repo.listCharacters();
  const loreEntries = repo.listLoreEntries();
  const foreshadowing = repo
    .listForeshadowing()
    .slice()
    .sort((a, b) => a.plantedChapterIndex - b.plantedChapterIndex);
  const timelineEvents = repo
    .listTimelineEvents()
    .slice()
    .sort((a, b) => a.chapterIndex - b.chapterIndex);
  const arcChunks = repo
    .listAllArcChunkSummaries()
    .slice()
    .sort((a, b) => a.startChapter - b.startChapter);

  const authorName = options.authorName?.trim() || 'AI Novel Factory';
  const charNameById = new Map(characters.map((c) => [c.id, c.name]));
  const writtenChapters = chapters.filter((c) => Boolean(c.activeVersionId));
  const writtenWords = chapters.reduce((acc, c) => acc + c.wordCount, 0);
  const exportedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

  const lines: string[] = [
    `# 《${book.title}》全书设定圣经（Story Bible）`,
    '',
    '## 1. 书目概览',
    '',
    `- **书名**：${book.title}`,
    `- **作者**：${authorName}`,
    `- **体裁预设**：${GENRE_PRESETS[book.genrePreset]?.label ?? book.genrePreset}（\`${book.genrePreset}\`）`,
    `- **叙事视角**：${POV_LABELS[book.povMode] ?? book.povMode}`,
    `- **目标总字数**：${book.targetTotalWords.toLocaleString()} 字（单章目标 ${book.targetChapterWords.toLocaleString()} 字）`,
    `- **当前进度**：${volumes.length} 卷 / 共 ${chapters.length} 章（已写 ${writtenChapters.length} 章，约 ${writtenWords.toLocaleString()} 字）`,
    `- **总纲状态**：${book.masterOutlineStatus === 'approved' ? '已批准' : '草稿'}`,
    `- **导出时间**：${exportedAt}`,
    '',
    '---',
    ''
  ];

  // 2. World rules
  const worldRules = safeParseObject(book.worldRulesJson);
  lines.push('## 2. 世界观与核心规则', '');
  const era =
    typeof worldRules.era_and_geography === 'string'
      ? worldRules.era_and_geography.trim()
      : '';
  if (era) {
    lines.push(`### 时代与地理`, '', era, '');
  }
  const tiers = Array.isArray(worldRules.power_or_tech_system)
    ? (worldRules.power_or_tech_system as Array<Record<string, unknown>>)
    : [];
  if (tiers.length > 0) {
    lines.push(
      '### 力量 / 科技体系',
      '',
      '| 阶次 | 名称 | 能力边界 | 稀缺资源 |',
      '| --- | --- | --- | --- |'
    );
    for (const t of tiers) {
      lines.push(
        `| ${String(t.tier_order ?? '-')} | ${escapeMdTableCell(String(t.name ?? ''))} | ${escapeMdTableCell(String(t.capability_boundary ?? ''))} | ${escapeMdTableCell(String(t.scarce_resource ?? ''))} |`
      );
    }
    lines.push('');
  }
  const factions = Array.isArray(worldRules.factions)
    ? (worldRules.factions as Array<Record<string, unknown>>)
    : [];
  if (factions.length > 0) {
    lines.push('### 核心势力', '');
    for (const f of factions) {
      const fName = String(f.name ?? '未命名势力');
      const alignment = String(f.alignment ?? '中立');
      const interest = String(f.core_interest ?? '');
      const fKeys = Array.isArray(f.keys)
        ? f.keys.filter((k): k is string => typeof k === 'string')
        : [];
      lines.push(
        `- **${fName}**（${alignment}）${interest ? `：${interest}` : ''}${fKeys.length > 0 ? ` · 关键词：${fKeys.join('、')}` : ''}`
      );
    }
    lines.push('');
  }
  const taboos = Array.isArray(worldRules.hard_taboos)
    ? worldRules.hard_taboos.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  if (taboos.length > 0) {
    lines.push('### 硬性禁忌', '');
    for (const taboo of taboos) {
      lines.push(`- ${taboo}`);
    }
    lines.push('');
  }
  if (!era && tiers.length === 0 && factions.length === 0 && taboos.length === 0) {
    lines.push('（尚未录入世界观规则）', '');
  }

  // 3. Style profile
  const styleProfile = safeParseObject(book.styleProfileJson);
  const tone =
    typeof styleProfile.toneDescription === 'string'
      ? styleProfile.toneDescription.trim()
      : '';
  const banned = Array.isArray(styleProfile.bannedPhrases)
    ? styleProfile.bannedPhrases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const fewShotCount = Array.isArray(styleProfile.fewShotSamples)
    ? styleProfile.fewShotSamples.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).length
    : 0;
  lines.push('## 3. 文风与禁词规范', '');
  lines.push(`- **文风基调**：${tone || '（未填写）'}`);
  lines.push(`- **Few-Shot 样文**：${fewShotCount} 段`);
  if (banned.length > 0) {
    lines.push(`- **禁用词清单（${banned.length}）**：${banned.join('、')}`);
  }
  lines.push('', '---', '');

  // 4. Master outline
  const masterOutline = safeParseObject(book.masterOutlineJson);
  lines.push('## 4. 全书总纲', '');
  const logline =
    typeof masterOutline.logline === 'string' ? masterOutline.logline.trim() : '';
  const conflict =
    typeof masterOutline.central_conflict === 'string'
      ? masterOutline.central_conflict.trim()
      : '';
  if (logline) lines.push(`- **一句话梗概**：${logline}`);
  if (conflict) lines.push(`- **核心冲突**：${conflict}`);
  const plannedVols = Array.isArray(masterOutline.volumes)
    ? (masterOutline.volumes as Array<Record<string, unknown>>)
    : [];
  if (plannedVols.length > 0) {
    lines.push('', '### 规划分卷', '');
    for (const v of plannedVols) {
      lines.push(
        `- **第${String(v.volume_index ?? '?')}卷 ${String(v.title ?? '未命名')}**（预计 ${String(v.estimated_chapters ?? '-')} 章）：${String(v.arc_goal ?? '')}`
      );
      if (typeof v.transition_hook === 'string' && v.transition_hook.trim()) {
        lines.push(`  - 卷末衔接钩子：${v.transition_hook.trim()}`);
      }
    }
  }
  if (!logline && !conflict && plannedVols.length === 0) {
    lines.push('（尚未录入全书总纲）');
  }
  lines.push('', '---', '');

  // 5. Volumes & chapters
  lines.push('## 5. 卷章结构与进度', '');
  if (volumes.length === 0) {
    lines.push('（尚未创建分卷）', '');
  } else {
    for (const vol of volumes) {
      const volChapters = chapters.filter((c) => c.volumeId === vol.id);
      lines.push(
        `### 第${vol.volumeIndex}卷 ${vol.title}（${vol.outlineStatus} · ${volChapters.length} 章）`,
        ''
      );
      if (vol.arcGoal.trim()) lines.push(`- **本卷目标**：${vol.arcGoal.trim()}`);
      if (vol.summaryText.trim()) lines.push(`- **卷摘要**：${vol.summaryText.trim()}`);
      lines.push('');
      if (volChapters.length > 0) {
        lines.push('| 章节 | 状态 | 字数 | 摘要 / 细纲 |', '| --- | --- | ---: | --- |');
        for (const ch of volChapters) {
          const desc = ch.summaryShort.trim() || ch.outlineBrief.trim() || '—';
          lines.push(
            `| 第${ch.chapterIndex}章 ${escapeMdTableCell(ch.title)} | ${ch.status} | ${ch.wordCount} | ${escapeMdTableCell(desc.slice(0, 120))} |`
          );
        }
        lines.push('');
      }
    }
  }
  lines.push('---', '');

  // 6. Characters + latest snapshots
  lines.push(`## 6. 人物档案（共 ${characters.length} 人）`, '');
  if (characters.length === 0) {
    lines.push('（尚未创建角色卡）', '');
  } else {
    for (const tier of ROLE_TIER_ORDER) {
      const group = characters.filter((c) => c.roleTier === tier);
      if (group.length === 0) continue;
      lines.push(`### ${ROLE_TIER_LABELS[tier]}（${group.length}）`, '');
      for (const char of group) {
        const aliases = safeParseStringArray(char.aliasesJson);
        const card = extractCardData(char);
        const latestSnap = getLatestSnapshot(repo.listCharacterSnapshots(char.id));
        const flags: string[] = [];
        if (char.isDraft) flags.push('待审草稿');
        if (!char.isActive) flags.push('已归档');
        lines.push(
          `#### ${char.name}${flags.length > 0 ? `【${flags.join(' · ')}】` : ''}`,
          ''
        );
        if (aliases.length > 0) lines.push(`- **别名**：${aliases.join('、')}`);
        if (card.description) lines.push(`- **人物简介**：${card.description}`);
        if (card.personality) lines.push(`- **性格特质**：${card.personality}`);
        if (card.scenario) lines.push(`- **初登场场景**：${card.scenario}`);
        if (card.firstMes) lines.push(`- **代表台词**：${card.firstMes}`);
        if (card.mesExample) {
          const runs = card.mesExample.match(/`+/g);
          const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
          const fence = '`'.repeat(Math.max(3, maxRun + 1));
          lines.push('- **对白声线样本**：', '', `${fence}text`, card.mesExample, fence);
        }
        if (latestSnap) {
          const inv = safeParseStringArray(latestSnap.inventoryJson);
          const secrets = safeParseStringArray(latestSnap.knownSecretsJson);
          const rels = safeParseRelationships(latestSnap.relationshipsJson);
          lines.push(
            `- **最新动态快照（截至第${latestSnap.effectiveChapterIndex}章）**：${latestSnap.isAlive ? '存活' : '已死亡'}` +
              `${latestSnap.location ? ` · 位置：${latestSnap.location}` : ''}` +
              `${latestSnap.powerRealm ? ` · 境界：${latestSnap.powerRealm}` : ''}` +
              `${latestSnap.physicalMentalStatus ? ` · 状态：${latestSnap.physicalMentalStatus}` : ''}`
          );
          if (inv.length > 0) lines.push(`  - 随身物品：${inv.join('、')}`);
          if (secrets.length > 0) lines.push(`  - 已知秘密：${secrets.join('；')}`);
          if (rels.length > 0) {
            const relParts = rels.map((r) => {
              const targetName = r.targetId ? (charNameById.get(r.targetId) ?? r.targetId) : '未知';
              const score = typeof r.attitudeScore === 'number' ? `(${r.attitudeScore})` : '';
              return `${targetName}${score}${r.label ? `：${r.label}` : ''}`;
            });
            lines.push(`  - 人物关系：${relParts.join('；')}`);
          }
        }
        lines.push('');
      }
    }
  }
  lines.push('---', '');

  // 7. Lorebook
  lines.push(`## 7. 世界书词条（共 ${loreEntries.length} 条）`, '');
  if (loreEntries.length === 0) {
    lines.push('（尚未收录世界书词条）', '');
  } else {
    for (const cat of LORE_CATEGORY_ORDER) {
      const group = loreEntries.filter((e) => e.category === cat);
      if (group.length === 0) continue;
      lines.push(`### ${LORE_CATEGORY_LABELS[cat]}（${group.length}）`, '');
      for (const entry of group) {
        const keys = safeParseStringArray(entry.keysJson);
        const secKeys = safeParseStringArray(entry.secondaryKeysJson);
        const tags: string[] = [];
        if (entry.constant) tags.push('常驻注入');
        if (entry.selective) tags.push('选择性');
        if (entry.unlockedChapterIndex > 0) tags.push(`第${entry.unlockedChapterIndex}章解锁`);
        if (!entry.enabled) tags.push('已禁用');
        lines.push(
          `#### ${entry.title}${tags.length > 0 ? `（${tags.join(' · ')}）` : ''}`,
          ''
        );
        if (keys.length > 0) {
          lines.push(
            `- **触发词**：${keys.join('、')}${secKeys.length > 0 ? `（辅助词：${secKeys.join('、')}）` : ''}`
          );
        }
        lines.push('', entry.content.trim() || '（无正文内容）', '');
      }
    }
  }
  lines.push('---', '');

  // 8. Foreshadowing ledger
  lines.push(`## 8. 伏笔台账（共 ${foreshadowing.length} 条）`, '');
  if (foreshadowing.length === 0) {
    lines.push('（尚未记录伏笔）', '');
  } else {
    lines.push(
      '| 伏笔 | 级别 | 状态 | 埋设章 | 计划回收卷 | 最后提及 | 实际回收 | 说明 |',
      '| --- | --- | --- | ---: | ---: | ---: | ---: | --- |'
    );
    for (const f of foreshadowing) {
      lines.push(
        `| ${escapeMdTableCell(f.title)} | ${FORESHADOW_IMPORTANCE_LABELS[f.importance] ?? f.importance} | ${FORESHADOW_STATUS_LABELS[f.status] ?? f.status} | 第${f.plantedChapterIndex}章 | ${f.targetResolveVolume !== null ? `第${f.targetResolveVolume}卷` : '—'} | 第${f.lastReferencedChapter}章 | ${f.resolvedChapterIndex !== null ? `第${f.resolvedChapterIndex}章` : '—'} | ${escapeMdTableCell(f.description)} |`
      );
    }
    lines.push('');
  }
  lines.push('---', '');

  // 9. Timeline events
  lines.push(`## 9. 事件时间线（共 ${timelineEvents.length} 条）`, '');
  if (timelineEvents.length === 0) {
    lines.push('（尚未记录时间线事件）', '');
  } else {
    lines.push('| 章节 | 故事时间 | 地点 | 参与人物 | 事件摘要 |', '| --- | --- | --- | --- | --- |');
    for (const evt of timelineEvents) {
      const pIds = safeParseStringArray(evt.participantsJson);
      const pNames = pIds.map((id) => charNameById.get(id) ?? id).join('、');
      lines.push(
        `| 第${evt.chapterIndex}章 | ${escapeMdTableCell(evt.storyTimeLabel)} | ${escapeMdTableCell(evt.location)} | ${escapeMdTableCell(pNames || '—')} | ${escapeMdTableCell(evt.eventSummary)} |`
      );
    }
    lines.push('');
  }

  // 10. Arc chunk summaries
  if (arcChunks.length > 0) {
    lines.push('', '---', '', `## 10. 分块剧情摘要（共 ${arcChunks.length} 段）`, '');
    for (const chunk of arcChunks) {
      lines.push(`### 第${chunk.startChapter}–${chunk.endChapter}章`, '', chunk.summaryText.trim(), '');
    }
  }

  const content = lines.join('\n') + '\n';
  const buf = Buffer.from(content, 'utf8');
  return {
    fileName: `${sanitizeSlug(book.title)}-bible.md`,
    mimeType: 'text/markdown; charset=utf-8',
    contentBase64: buf.toString('base64'),
    byteLength: buf.byteLength,
    chapterCount: chapters.length,
    totalWords: content.replace(/\s+/g, '').length,
    format: 'bible_md',
    volumeCount: volumes.length,
    fileCount: 1,
    isArchive: false,
    bibleStats: {
      characterCount: characters.length,
      loreCount: loreEntries.length,
      foreshadowingCount: foreshadowing.length,
      timelineCount: timelineEvents.length
    }
  };
}
