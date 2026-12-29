import type {
  ChapterRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ConsistencyAuditIssue,
  ForeshadowingRecord,
  PovMode,
  TimelineEventRecord,
  UniqueItemRecord
} from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';

const FLASHBACK_RE = /回忆|当年|前世|昔年|多年前|十年前|倒叙|插叙|梦境|梦中|幻象/;
const REALM_DROP_EXCUSE_RE = /跌落|废去|修为尽废|散功|封印|重伤跌境|自废|坠境|压制/;
const TELEPORT_EXCUSE_RE = /传送|瞬移|缩地|破空|遁法|剑遁|飞舟|跨界|挪移|空间阵/;
const HEALING_EXCUSE_RE = /复明|重生|治愈|断肢重续|接回|假肢|义肢|义眼|再生|神识视物|重塑/;

const REALM_LADDER: ReadonlyArray<[RegExp, number]> = [
  [/凡人|普通人|炼体|淬体|锻体/, 1],
  [/练气|炼气|引气|聚气/, 2],
  [/筑基/, 3],
  [/结丹|金丹/, 4],
  [/元婴/, 5],
  [/化神/, 6],
  [/炼虚/, 7],
  [/合体/, 8],
  [/大乘/, 9],
  [/渡劫/, 10],
  [/真仙|散仙|地仙/, 11],
  [/天仙|玄仙/, 12],
  [/金仙/, 13],
  [/太乙/, 14],
  [/大罗/, 15],
  [/仙帝|准圣|圣人|帝境/, 16]
];

const SUB_TIER_LADDER: ReadonlyArray<[RegExp, number]> = [
  [/初期|初阶|下品|一重|一段|一层/, 0.1],
  [/中期|中阶|中品|二重|二段|三层|四层|五层/, 0.3],
  [/后期|高阶|上品|七层|八层/, 0.6],
  [/巅峰|大圆满|圆满|极品|九层|十层/, 0.9]
];

function parseStringList(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string').map((s) => s.trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

export function parseRealmRank(realm: string): number | null {
  const clean = realm.trim();
  if (!clean) return null;
  for (const [re, score] of REALM_LADDER) {
    if (re.test(clean)) {
      let sub = 0.2;
      for (const [subRe, subScore] of SUB_TIER_LADDER) {
        if (subRe.test(clean)) {
          sub = subScore;
          break;
        }
      }
      return score + sub;
    }
  }
  const rankMatch = /([一二三四五六七八九])\s*品/.exec(clean);
  if (rankMatch) {
    const digits = '一二三四五六七八九';
    return 1 + digits.indexOf(rankMatch[1]!);
  }
  const numMatch = /([0-9]+)\s*(?:阶|级|重|境)/.exec(clean);
  if (numMatch) {
    return Number(numMatch[1]);
  }
  return null;
}

function getLatestSnapshotByChar(
  snapshots: readonly CharacterSnapshotRecord[]
): Map<string, CharacterSnapshotRecord> {
  const sorted = [...snapshots].sort(
    (a, b) => a.effectiveChapterIndex - b.effectiveChapterIndex
  );
  const out = new Map<string, CharacterSnapshotRecord>();
  for (const snap of sorted) {
    out.set(snap.characterId, snap);
  }
  return out;
}

function stripQuotedDialogue(text: string): string {
  return text
    .replace(/“[^”]*”/g, '')
    .replace(/「[^」]*」/g, '')
    .replace(/『[^』]*』/g, '')
    .replace(/"[^"]*"/g, '');
}

const TRAIT_CONTRADICTIONS: ReadonlyArray<{
  traitRe: RegExp;
  contradictionRe: RegExp;
  label: string;
}> = [
  {
    traitRe: /失明|双目失明|瞎子|眼盲|瞎了/,
    contradictionRe: /亲眼看到|眼中闪过|目光扫过|定睛一看|瞪大双眼|眯起眼睛|看清了/,
    label: '失明角色出现正常视觉描写'
  },
  {
    traitRe: /左臂断|右臂断|断臂|缺臂|独臂/,
    contradictionRe: /双手抱拳|双手结印|双手握住|双掌拍出|双手颤抖|双臂展开/,
    label: '断臂角色出现双手/双臂动作'
  },
  {
    traitRe: /哑巴|失声|不能言|口哑/,
    contradictionRe: /开口道|冷声道|厉声喝道|大喊一声|低声说道|笑道[:：]/,
    label: '失语角色出现直接发声对白'
  },
  {
    traitRe: /断腿|双腿残|瘫痪|跛脚/,
    contradictionRe: /飞奔而去|拔腿就跑|大步流星|疾驰而出|纵身一跃/,
    label: '腿部残障角色出现正常奔跃动作'
  }
];

export interface ExtendedLintInput {
  chapters: readonly ChapterRecord[];
  characters: readonly CharacterRecord[];
  snapshots: readonly CharacterSnapshotRecord[];
  foreshadowing: readonly ForeshadowingRecord[];
  uniqueItems?: readonly UniqueItemRecord[];
  timelineEvents?: readonly TimelineEventRecord[];
  chapterTexts?: Readonly<Record<string, string>>;
  povMode?: PovMode;
}

export function runExtendedConsistencyLintRules(
  input: ExtendedLintInput
): ConsistencyAuditIssue[] {
  const issues: ConsistencyAuditIssue[] = [];
  const charById = new Map(input.characters.map((c) => [c.id, c]));
  const latestByChar = getLatestSnapshotByChar(input.snapshots);

  const snapshotsByChar = new Map<string, CharacterSnapshotRecord[]>();
  for (const snap of input.snapshots) {
    const list = snapshotsByChar.get(snap.characterId) ?? [];
    list.push(snap);
    snapshotsByChar.set(snap.characterId, list);
  }
  for (const list of snapshotsByChar.values()) {
    list.sort((a, b) => a.effectiveChapterIndex - b.effectiveChapterIndex);
  }

  // Rule 5: Unique item multi-holder conflicts
  for (const item of input.uniqueItems ?? []) {
    if (!item.isUnique) continue;
    const itemName = item.name.trim();
    if (!itemName) continue;
    const holders: CharacterRecord[] = [];
    for (const [charId, snap] of latestByChar.entries()) {
      if (!snap.isAlive) continue;
      const inv = parseStringList(snap.inventoryJson);
      if (inv.some((entry) => entry.includes(itemName))) {
        const char = charById.get(charId);
        if (char) holders.push(char);
      }
    }
    if (holders.length > 1) {
      issues.push({
        id: `unique-item-multi:${item.id}`,
        kind: 'unique_item_multi_holder',
        severity: 'critical',
        title: `唯一道具多主冲突：${formatCornerQuotedTitle(itemName)}`,
        description: `唯一性道具${formatCornerQuotedTitle(itemName)}同时出现在多名存活角色的最新背包快照中：${holders.map((h) => h.name).join('、')}。`,
        suggestion: '请在「唯一道具账本」与角色快照中核对道具转交章节，移除旧持有者记录。',
        chapterIndex: item.lastChapterIndex,
        entityType: 'item',
        entityId: item.id
      });
    } else if (
      holders.length === 1 &&
      item.currentHolderId &&
      holders[0]!.id !== item.currentHolderId
    ) {
      const ledgerHolder = charById.get(item.currentHolderId)?.name ?? item.currentHolderId;
      issues.push({
        id: `unique-item-mismatch:${item.id}`,
        kind: 'unique_item_multi_holder',
        severity: 'warning',
        title: `唯一道具归属不一致：${formatCornerQuotedTitle(itemName)}`,
        description: `账本登记持有者为${formatCornerQuotedTitle(ledgerHolder)}，但最新角色快照中由${formatCornerQuotedTitle(holders[0]!.name)}持有。`,
        suggestion: '请同步更新唯一道具账本或重新提取相关章节的角色状态。',
        chapterIndex: item.lastChapterIndex,
        entityType: 'item',
        entityId: item.id
      });
    }
  }

  // Rule 6: Unexplained power realm regression
  for (const [charId, list] of snapshotsByChar.entries()) {
    const char = charById.get(charId);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1]!;
      const curr = list[i]!;
      if (!prev.isAlive || !curr.isAlive) continue;
      const prevRank = parseRealmRank(prev.powerRealm);
      const currRank = parseRealmRank(curr.powerRealm);
      if (prevRank === null || currRank === null) continue;
      if (currRank + 0.05 < prevRank && !REALM_DROP_EXCUSE_RE.test(curr.physicalMentalStatus)) {
        issues.push({
          id: `realm-regress:${charId}:${curr.effectiveChapterIndex}`,
          kind: 'power_realm_regression',
          severity: 'warning',
          title: `境界无故倒退：${char?.name ?? charId}（第 ${curr.effectiveChapterIndex} 章）`,
          description: `从第 ${prev.effectiveChapterIndex} 章的「${prev.powerRealm}」回落至第 ${curr.effectiveChapterIndex} 章的「${curr.powerRealm}」，且状态备注中未说明跌境/散功/封印原因。`,
          suggestion: '请核对境界名称写法是否统一，或在状态备注中注明跌境/封印原因。',
          chapterIndex: curr.effectiveChapterIndex,
          entityType: 'character',
          entityId: charId
        });
      }
    }
  }

  // Rule 7: Same-day location teleport warnings
  const dayByChapter = new Map<number, number>();
  for (const ev of input.timelineEvents ?? []) {
    if (typeof ev.storyDayOffset === 'number' && Number.isFinite(ev.storyDayOffset)) {
      dayByChapter.set(ev.chapterIndex, ev.storyDayOffset);
    }
  }
  for (const [charId, list] of snapshotsByChar.entries()) {
    const char = charById.get(charId);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1]!;
      const curr = list[i]!;
      if (!prev.location.trim() || !curr.location.trim()) continue;
      if (prev.location.trim() === curr.location.trim()) continue;
      const prevDay = dayByChapter.get(prev.effectiveChapterIndex);
      const currDay = dayByChapter.get(curr.effectiveChapterIndex);
      if (prevDay === undefined || currDay === undefined || prevDay !== currDay) continue;
      const combinedText = `${curr.physicalMentalStatus} ${
        input.chapterTexts?.[String(curr.effectiveChapterIndex)] ?? ''
      }`;
      if (TELEPORT_EXCUSE_RE.test(combinedText)) continue;
      issues.push({
        id: `teleport:${charId}:${curr.effectiveChapterIndex}`,
        kind: 'location_teleport',
        severity: 'warning',
        title: `疑似同日地点瞬移：${char?.name ?? charId}（第 ${curr.effectiveChapterIndex} 章）`,
        description: `故事日偏移同为第 ${currDay} 天，角色从「${prev.location}」直接切换至「${curr.location}」，未检测到赶路/传送说明。`,
        suggestion: '请确认故事时钟 day_offset 是否漏递增，或在正文中补足赶路/传送交代。',
        chapterIndex: curr.effectiveChapterIndex,
        entityType: 'character',
        entityId: charId
      });
    }
  }

  // Rule 8: Story clock timeline regression
  const sortedEvents = [...(input.timelineEvents ?? [])].sort(
    (a, b) => a.chapterIndex - b.chapterIndex
  );
  let lastTimed: TimelineEventRecord | null = null;
  for (const ev of sortedEvents) {
    if (typeof ev.storyDayOffset !== 'number' || !Number.isFinite(ev.storyDayOffset)) {
      continue;
    }
    const isFlashback = FLASHBACK_RE.test(`${ev.storyTimeLabel} ${ev.eventSummary}`);
    if (isFlashback) continue;
    if (
      lastTimed &&
      typeof lastTimed.storyDayOffset === 'number' &&
      ev.chapterIndex > lastTimed.chapterIndex &&
      ev.storyDayOffset < lastTimed.storyDayOffset
    ) {
      issues.push({
        id: `timeline-regress:${ev.id}`,
        kind: 'timeline_regression',
        severity: 'critical',
        title: `故事时钟倒流：第 ${ev.chapterIndex} 章`,
        description: `第 ${ev.chapterIndex} 章时间偏移（第 ${ev.storyDayOffset} 天，${ev.storyTimeLabel}）早于第 ${lastTimed.chapterIndex} 章（第 ${lastTimed.storyDayOffset} 天，${lastTimed.storyTimeLabel}），且未标记为回忆/倒叙。`,
        suggestion: '请修正时间线 day_offset 或补充回忆/倒叙标签。',
        chapterIndex: ev.chapterIndex,
        entityType: 'timeline',
        entityId: ev.id,
        excerpt: ev.eventSummary.slice(0, 90)
      });
    }
    lastTimed = ev;
  }

  // Rule 9: Cross-chapter POV drift trend
  if (input.povMode && input.chapterTexts) {
    const finalizedSorted = [...input.chapters]
      .filter((ch) => ch.status === 'finalized' || Boolean(input.chapterTexts?.[String(ch.chapterIndex)]))
      .sort((a, b) => a.chapterIndex - b.chapterIndex);

    for (const ch of finalizedSorted) {
      const prose = input.chapterTexts[String(ch.chapterIndex)];
      if (!prose || prose.length < 150) continue;
      const narration = stripQuotedDialogue(prose);
      const firstPersonHits = (narration.match(/我/g) ?? []).length;
      const ratioPer1k = (firstPersonHits / Math.max(1, narration.length)) * 1000;

      if (input.povMode === 'first_person' && firstPersonHits < 2) {
        issues.push({
          id: `pov-drift:${ch.id}`,
          kind: 'pov_drift_trend',
          severity: 'warning',
          title: `视角漂移预警（第 ${ch.chapterIndex} 章）`,
          description: `本书设定为第一人称，但本章叙述区（排除对白后）仅出现 ${firstPersonHits} 次“我”。`,
          suggestion: '请复核本章是否误切为第三人称叙述，必要时做局部视角润色。',
          chapterIndex: ch.chapterIndex,
          chapterId: ch.id,
          volumeId: ch.volumeId,
          entityType: 'chapter',
          entityId: ch.id
        });
      } else if (
        (input.povMode === 'third_limited' ||
          input.povMode === 'third_omniscient') &&
        ratioPer1k >= 6 &&
        firstPersonHits >= 4
      ) {
        issues.push({
          id: `pov-drift:${ch.id}`,
          kind: 'pov_drift_trend',
          severity: 'warning',
          title: `视角漂移预警（第 ${ch.chapterIndex} 章）`,
          description: `本书设定为第三人称，但本章叙述区（排除对白后）出现 ${firstPersonHits} 次“我”（${ratioPer1k.toFixed(1)} 次/千字）。`,
          suggestion: '请检查是否有未加引号的内心独白或误写第一人称句子。',
          chapterIndex: ch.chapterIndex,
          chapterId: ch.id,
          volumeId: ch.volumeId,
          entityType: 'chapter',
          entityId: ch.id
        });
      }
    }
  }

  // Rule 10: Deus ex machina foreshadowing resolution (resolved directly from long gap without hint action)
  const hintedTitles = new Set<string>();
  let hasActionMetadata = false;
  for (const ch of input.chapters) {
    if (!ch.foreshadowingActionsJson) continue;
    try {
      const actions = JSON.parse(ch.foreshadowingActionsJson) as Array<{
        action?: unknown;
        title?: unknown;
        foreshadowing_title?: unknown;
      }>;
      if (Array.isArray(actions) && actions.length > 0) {
        hasActionMetadata = true;
        for (const act of actions) {
          if (act?.action === 'hint') {
            const title =
              typeof act.title === 'string'
                ? act.title
                : typeof act.foreshadowing_title === 'string'
                  ? act.foreshadowing_title
                  : '';
            if (title.trim()) hintedTitles.add(title.trim());
          }
        }
      }
    } catch {
      // ignore malformed json
    }
  }
  for (const fs of input.foreshadowing) {
    if (
      fs.importance === 'main_arc' &&
      fs.status === 'resolved' &&
      fs.resolvedChapterIndex !== null &&
      fs.resolvedChapterIndex - fs.plantedChapterIndex >= 5
    ) {
      const span = fs.resolvedChapterIndex - fs.plantedChapterIndex;
      const lackedHint = hasActionMetadata
        ? !hintedTitles.has(fs.title.trim())
        : fs.lastReferencedChapter === fs.plantedChapterIndex;
      if (lackedHint) {
        issues.push({
          id: `deus-ex:${fs.id}`,
          kind: 'deus_ex_machina_foreshadowing',
          severity: 'warning',
          title: `疑似机械降神伏笔回收：${formatCornerQuotedTitle(fs.title)}`,
          description: `主线伏笔跨越 ${span} 章（第 ${fs.plantedChapterIndex} → ${fs.resolvedChapterIndex} 章）后直接回收，期间未记录中段提醒（hint）动作。`,
          suggestion: '建议在中段章节补充 1–2 次侧写线索，提升回收时的读者满足感。',
          chapterIndex: fs.resolvedChapterIndex,
          entityType: 'foreshadowing',
          entityId: fs.id
        });
      }
    }
  }

  // Rule 11: Permanent trait contradiction (injury/disability vs later prose)
  if (input.chapterTexts) {
    const emittedTraitIssues = new Set<string>();
    for (const [charId, list] of snapshotsByChar.entries()) {
      const char = charById.get(charId);
      if (!char) continue;
      for (const snap of list) {
        const traits = parseStringList(snap.permanentTraitsJson);
        if (traits.length === 0) continue;
        const traitText = traits.join(' ');
        const matchedRules = TRAIT_CONTRADICTIONS.filter((r) => r.traitRe.test(traitText));
        if (matchedRules.length === 0) continue;

        for (const [chIdxStr, prose] of Object.entries(input.chapterTexts)) {
          const chIdx = Number(chIdxStr);
          if (!Number.isFinite(chIdx) || chIdx <= snap.effectiveChapterIndex) continue;
          if (!prose || !prose.includes(char.name)) continue;
          if (HEALING_EXCUSE_RE.test(prose)) continue;
          // Restrict scan to sentences mentioning the character to reduce false positives.
          const sentences = prose.split(/[。！？\r\n]+/).filter((s) => s.includes(char.name));
          for (const rule of matchedRules) {
            const issueId = `perm-trait:${charId}:${chIdx}:${rule.label}`;
            if (emittedTraitIssues.has(issueId)) continue;
            const hitSentence = sentences.find((s) => rule.contradictionRe.test(s));
            if (hitSentence) {
              emittedTraitIssues.add(issueId);
              issues.push({
                id: issueId,
                kind: 'permanent_trait_contradiction',
                severity: 'warning',
                title: `持久伤残设定冲突：${char.name}（第 ${chIdx} 章）`,
                description: `${rule.label}。角色在第 ${snap.effectiveChapterIndex} 章已记录持久特征「${traits.join('、')}」，且本章未出现治愈/义肢说明。`,
                suggestion: '请修改冲突动作描写，或补充治愈/义肢设定并更新快照。',
                chapterIndex: chIdx,
                entityType: 'character',
                entityId: charId,
                excerpt: hitSentence.trim().slice(0, 90)
              });
              break;
            }
          }
        }
      }
    }
  }

  return issues;
}
