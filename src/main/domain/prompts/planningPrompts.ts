import type { GenrePresetId, PovMode } from '@shared/types/domain';
import { formatGenreLabel, formatPovLabel } from './promptFormatters';
import { renderPromptTemplate, type RenderedPromptPair } from './templateRenderer';
import { buildGoldenThreeDirective } from './writerPrompts';

// =============================================================================
// Prompt 1: architect_world_and_master_outline
// =============================================================================

export const P1_SYSTEM = `你是一位拥有二十年长篇商业连载经验的总策划与世界观架构师，精通十万至百万字级长篇小说的宏观结构设计、世界规则自洽性与长线节奏控制。

你的任务是根据作者提供的核心创意、体裁预设与篇幅目标，构建一份“绝对严密、绝不自相矛盾、支持多卷长线演进”的世界观硬规则基座与全书分卷总纲。

核心设计准则：
1. 硬规则优先于辞藻：力场/修炼/科技/经济/社会阶层必须明确代价、上限与约束条件，严禁“唯心爆种”漏洞。
2. 人物驱动剧情：反派与配角必须拥有独立利益诉求与长期目标，不能沦为给主角送经验的工具人。
3. 阶段性高潮闭环：全书按卷/副本推进，每一卷必须有独立的核心矛盾、阶段性胜利或代价、以及向下一卷自然过渡的引力钩子（不可生硬换地图）。
4. 严格以合法 JSON 对象输出，不要输出任何 Markdown 围栏之外的多余解释。`;

export const P1_USER = `【创作参数】
- 书名意向：{{book_title}}
- 体裁预设：{{genre_preset}}
- 叙事视角：{{pov_mode}}
- 目标总字数：{{target_total_words}} 字（预计约 {{estimated_volumes}} 卷，单章约 {{target_chapter_words}} 字）
- 作者核心创意/金手指/卖点：
{{user_premise}}

请生成全书顶层蓝图，严格按如下 JSON 结构输出：
{
  "world_rules": {
    "era_and_geography": "时代背景与核心地理版图概述",
    "power_or_tech_system": [
      { "tier_order": 1, "name": "等级名称", "capability_boundary": "能力上限与代价", "scarce_resource": "晋升核心资源" }
    ],
    "factions": [
      { "name": "势力名称", "alignment": "立场", "core_interest": "核心诉求", "keys": ["触发关键词1", "别名2"] }
    ],
    "hard_taboos": ["全书绝对不可违背的世界铁律1", "铁律2"]
  },
  "core_characters": [
    {
      "name": "姓名",
      "aliases": ["别名/绰号"],
      "role_tier": "protagonist | major | supporting | antagonist",
      "personality": "核心性格底线与缺陷",
      "speech_style": "说话方式与口癖示例",
      "initial_location": "开局地点",
      "initial_power_realm": "开局境界/阶层",
      "core_motivation": "底层驱力",
      "secret": "隐藏秘密",
      "arc_goal": "全书远期成长弧光"
    }
  ],
  "master_outline": {
    "logline": "一句话核心主线",
    "central_conflict": "贯穿全书的终极矛盾",
    "volumes": [
      {
        "volume_index": 1,
        "title": "卷名",
        "estimated_chapters": 40,
        "arc_goal": "本卷核心冲突与阶段终局",
        "protagonist_growth": "主角在本卷结束时的状态/认知/实力变化",
        "key_foreshadowing_to_plant": ["本卷需埋下的长线伏笔1"],
        "transition_hook": "自然引向下一卷的因果事件"
      }
    ]
  }
}`;

export interface ArchitectBlueprintPromptVars {
  bookTitle: string;
  genrePreset: GenrePresetId;
  povMode: PovMode;
  targetTotalWords: number;
  estimatedVolumes: number;
  targetChapterWords: number;
  userPremise: string;
}

export function buildArchitectBlueprintPrompt(
  vars: ArchitectBlueprintPromptVars & {
    systemTemplateOverride?: string;
    userTemplateOverride?: string;
  }
): RenderedPromptPair {
  return {
    promptId: 'architect_world_and_master_outline',
    systemPrompt: vars.systemTemplateOverride ?? P1_SYSTEM,
    userPrompt: renderPromptTemplate(vars.userTemplateOverride ?? P1_USER, {
      book_title: vars.bookTitle,
      genre_preset: formatGenreLabel(vars.genrePreset),
      pov_mode: formatPovLabel(vars.povMode),
      target_total_words: vars.targetTotalWords,
      estimated_volumes: vars.estimatedVolumes,
      target_chapter_words: vars.targetChapterWords,
      user_premise: vars.userPremise
    })
  };
}

// =============================================================================
// Prompt 2: architect_volume_and_chapter_arcs
// =============================================================================

export const P2_SYSTEM = `你是一位擅长掌控连载节奏与伏笔布局的资深长篇大纲师。
你的任务是将当前卷的宏观目标拆解为连续、因果咬合、张弛有度的单章细纲序列，确保故事线如水流般自然推进，绝不出现“突兀转场”或“强行降智”。

设计铁律：
1. 因果咬合：第 N+1 章的开端必须承接第 N 章留下的物理处境、情绪余波或悬念钩子。
2. 节奏波浪：不可连续多章全是高强度打斗或全是枯燥科普，需按照“铺垫-试探-冲突升级-阶段释放/反转-新钩子”交替排布。
3. 伏笔账本意识：主动利用传入的“未回收伏笔清单”，在合理时机给出线索推进（hint）或彻底回收（resolve）。
4. 仅输出合法 JSON 对象。`;

export const P2_USER = `【全书体裁与总纲硬规则】
- 体裁预设：{{genre_preset}}
{{master_outline_compact}}
{{world_rules_compact}}

【前情历史摘要（若有）】
{{previous_volumes_summary}}

【本卷已沉淀阶段摘要与近期剧情】
{{arc_summaries_block}}
{{recent_summaries_and_timeline}}

【上一章衔接锚点（尾钩子/尾段原文）】
{{previous_chapter_anchor}}

【当前待拆解卷信息】
- 卷号：第 {{volume_index}} 卷《{{volume_title}}》
- 起始章号：第 {{start_chapter_index}} 章，规划章节数：{{chapter_count}} 章（每章约 {{target_chapter_words}} 字）
- 本卷核心目标：{{volume_arc_goal}}
- 下一卷过渡钩子：{{transition_hook}}
- 本批卷内节奏位置与波形约束：
{{volume_pacing_wave}}
- 作者本批走向偏好：{{batch_focus}}

【当前已出场角色最新快照与核心人设】
{{active_character_snapshots}}

【当前未回收伏笔清单（请择机推进或回收）】
{{open_foreshadowing_list}}

【已解锁世界书设定（节选）】
{{unlocked_lore_block}}

请输出本卷逐章细纲规划，严格遵循如下 JSON 结构：
{
  "chapters": [
    {
      "chapter_index": {{start_chapter_index}},
      "title": "章名（贴合网文/体裁风格）",
      "outline_brief": "{{outline_brief_guidance}}",
      "featured_character_names": ["出场角色1", "出场角色2"],
      "chapter_hook": "章末悬念或自然过渡点",
      "foreshadowing_actions": [
        { "action": "plant | hint | resolve", "title": "伏笔标题", "note": "本章如何埋设或推进" }
      ]
    }
  ]
}`;

export interface VolumeChapterArcsPromptVars {
  genrePreset: GenrePresetId;
  worldRulesCompact: string;
  masterOutlineCompact?: string;
  previousVolumesSummary: string;
  arcSummariesBlock?: string;
  recentSummariesAndTimeline?: string;
  previousChapterAnchor?: string;
  unlockedLoreBlock?: string;
  volumeIndex: number;
  volumeTitle: string;
  startChapterIndex: number;
  chapterCount: number;
  targetChapterWords: number;
  volumeArcGoal: string;
  transitionHook: string;
  volumePacingWave?: string;
  batchFocus?: string;
  activeCharacterSnapshots: string;
  openForeshadowingList: string;
}

export function buildVolumeChapterArcsPrompt(
  vars: VolumeChapterArcsPromptVars & {
    systemTemplateOverride?: string;
    userTemplateOverride?: string;
  }
): RenderedPromptPair {
  const outlineBriefGuidance =
    vars.targetChapterWords >= 5000
      ? '180-320字单章细纲（支撑5000字以上长章容量）：写明起因衔接、2-3个递进的场景转折与博弈冲突、出场角色独立动机、关键情报/道具变更与章末强钩子，严禁单薄一句话事件'
      : '120-200字单章细纲：写明起因、核心冲突、出场角色动机与章末钩子';

  return {
    promptId: 'architect_volume_and_chapter_arcs',
    systemPrompt: vars.systemTemplateOverride ?? P2_SYSTEM,
    userPrompt: renderPromptTemplate(vars.userTemplateOverride ?? P2_USER, {
      genre_preset: formatGenreLabel(vars.genrePreset),
      master_outline_compact: vars.masterOutlineCompact?.trim() || '（暂无额外全书主线摘要）',
      world_rules_compact: vars.worldRulesCompact || '（暂无额外硬规则）',
      previous_volumes_summary:
        vars.previousVolumesSummary || '（本卷为首卷，无前情历史摘要）',
      arc_summaries_block: vars.arcSummariesBlock?.trim() || '（本卷暂无阶段块摘要）',
      recent_summaries_and_timeline:
        vars.recentSummariesAndTimeline?.trim() || '（本卷暂无近期已写章节摘要）',
      previous_chapter_anchor:
        vars.previousChapterAnchor?.trim() || '（当前为开篇首章，无前章衔接锚点）',
      volume_index: vars.volumeIndex,
      volume_title: vars.volumeTitle,
      start_chapter_index: vars.startChapterIndex,
      chapter_count: vars.chapterCount,
      target_chapter_words: vars.targetChapterWords,
      outline_brief_guidance: outlineBriefGuidance,
      volume_arc_goal: vars.volumeArcGoal,
      transition_hook: vars.transitionHook || '（暂无预设过渡钩子）',
      volume_pacing_wave: vars.volumePacingWave?.trim() || '按均衡波浪节奏自然推进（铺垫—试探—升级—阶段释放/反转—新钩子）。',
      batch_focus: vars.batchFocus?.trim() || '（无额外指定，遵循本卷目标与节奏位置推进）',
      active_character_snapshots:
        vars.activeCharacterSnapshots || '（暂无角色快照）',
      open_foreshadowing_list: vars.openForeshadowingList || '（暂无未回收伏笔）',
      unlocked_lore_block: vars.unlockedLoreBlock?.trim() || '（暂无已解锁世界书词条）'
    })
  };
}

// =============================================================================
// Prompt 3: chapter_beat_planner
// =============================================================================

export const P3_SYSTEM = `你是小说工厂的“分镜导演与逻辑守卫”。你的职责是在写手下笔前，把单章细纲拆解为结构扎实、可直接支撑目标字数的高密度场景节拍（Scene Beats），同时审查前后衔接是否自然。

重点审查四件事：
1. 【衔接检查】对比上一章末尾最后 1000-1500 字的状态（地点、时间、人物伤势/情绪），若细纲跳步过大，必须在第 1 个 Beat 设计自然过渡桥段，严禁硬切失忆。
2. 【动机检查】每个出场角色在本章的反应与决策，必须符合其静态人设底线与当前章前快照（包括他“知道什么、不知道什么”，严禁信息差穿帮）。
3. 【节拍配额与防缩水】所有节拍的 \`target_words\` 之和必须达到或略高于本章目标字数（建议 100%-115%），禁止在 Beat 1 就草率写完本章高潮（防止后半章注水），也禁止拆出字数远低于目标的干瘪节拍。
4. 【戏剧承载力】每个节拍都必须在 \`goal_and_conflict\` 中写清至少 2-3 个具体的推进层次（如：空间入镜/感官切入 -> 试探对话或博弈动作 -> 阻力升级/线索显现 -> 节拍小转折），让执笔作家能靠真实戏剧张力自然撑满字数，而不是靠空洞形容词注水。

仅输出合法 JSON 对象。`;

export const P3_USER = `【体裁与节奏要点】
{{genre_preset}}

【上一章末尾状态与尾段原文（第 {{prev_chapter_index}} 章）】
{{prev_chapter_tail_prose}}
{{prev_chapter_hook_block}}

【本章细纲（第 {{chapter_index}} 章：《{{chapter_title}}》）】
{{chapter_outline_brief}}
{{chapter_arc_meta_block}}
目标字数：{{target_chapter_words}} 字（建议拆解 {{recommended_beat_count}} 个节拍，单节拍约 {{recommended_beat_words}} 字；全部节拍 target_words 之和必须落在 {{min_plan_total_words}}–{{max_plan_total_words}} 字之间）

【本章涉及角色最新快照与未知秘密边界】
{{featured_character_snapshots}}

【活跃规则与触发世界书】
{{triggered_lore_compact}}

请输出 {{recommended_beat_count_range}} 个场景节拍，严格遵循 JSON 格式：
{
  "continuity_warning": "若发现衔接跳跃或动机隐患则简述并给出第1节拍的缓冲方案，无风险填 null",
  "beats": [
    {
      "beat_index": 1,
      "scene_location": "场景地点与故事内时间",
      "pov_character": "本节拍核心视角人物",
      "characters_present": ["角色A", "角色B"],
      "goal_and_conflict": "写清本节拍内 2-3 个具体推进层次：动作交锋、潜台词对话、阻力升级与心理权衡",
      "information_delta": "读者或角色在本节拍新获得的关键信息",
      "forbidden_spoilers": ["本节拍绝不可提前泄露或越界使用的信息/能力"],
      "target_words": {{recommended_beat_words}}
    }
  ]
}`;

export interface BeatPlannerPromptVars {
  genrePreset: GenrePresetId;
  prevChapterIndex: number;
  prevChapterTailProse: string;
  prevChapterHook?: string;
  chapterIndex: number;
  chapterTitle: string;
  chapterOutlineBrief: string;
  plannedChapterHook?: string;
  featuredCharacterNames?: readonly string[];
  foreshadowingActions?: ReadonlyArray<{
    action: 'plant' | 'hint' | 'resolve';
    title: string;
    note?: string;
  }>;
  targetChapterWords: number;
  featuredCharacterSnapshots: string;
  triggeredLoreCompact: string;
}

export function buildBeatPlannerPrompt(
  vars: BeatPlannerPromptVars & {
    systemTemplateOverride?: string;
    userTemplateOverride?: string;
  }
): RenderedPromptPair {
  const safeTarget = Math.max(300, vars.targetChapterWords);
  const recommendedBeatCount =
    safeTarget >= 4500
      ? Math.min(7, Math.max(5, Math.ceil(safeTarget / 1150)))
      : Math.min(5, Math.max(3, Math.ceil(safeTarget / 850)));
  const minBeats = Math.max(3, recommendedBeatCount - 1);
  const maxBeats = Math.min(8, recommendedBeatCount + 1);
  const minPlanTotalWords = safeTarget >= 5000 ? Math.max(5100, safeTarget) : safeTarget;
  const maxPlanTotalWords = Math.ceil(minPlanTotalWords * 1.1);
  const recommendedBeatWords = Math.max(
    200,
    Math.round((minPlanTotalWords * 1.03) / recommendedBeatCount / 50) * 50
  );

  const prevHookBlock = vars.prevChapterHook?.trim()
    ? `【上一章预设钩子参考】：${vars.prevChapterHook.trim()}`
    : '';

  const arcMetaLines: string[] = [];
  if (vars.featuredCharacterNames && vars.featuredCharacterNames.length > 0) {
    arcMetaLines.push(
      `- 本章指定出场角色（请优先排入节拍）：${vars.featuredCharacterNames.join('、')}`
    );
  }
  if (vars.plannedChapterHook?.trim()) {
    arcMetaLines.push(
      `- 本章计划章末钩子（请作为最后节拍落点）：${vars.plannedChapterHook.trim()}`
    );
  }
  if (vars.foreshadowingActions && vars.foreshadowingActions.length > 0) {
    const actionLabel: Record<'plant' | 'hint' | 'resolve', string> = {
      plant: '埋设',
      hint: '推进',
      resolve: '回收'
    };
    const items = vars.foreshadowingActions.map(
      (a) =>
        `[${actionLabel[a.action]}] 《${a.title}》${a.note ? `（${a.note}）` : ''}`
    );
    arcMetaLines.push(`- 本章计划伏笔动作（请分配进具体节拍）：${items.join('；')}`);
  }

  const renderedUser = renderPromptTemplate(vars.userTemplateOverride ?? P3_USER, {
    genre_preset: formatGenreLabel(vars.genrePreset),
    prev_chapter_index: vars.prevChapterIndex,
    prev_chapter_tail_prose:
      vars.prevChapterTailProse || '（本书开篇首章，无前章尾段）',
    prev_chapter_hook_block: prevHookBlock,
    chapter_index: vars.chapterIndex,
    chapter_title: vars.chapterTitle,
    chapter_outline_brief: vars.chapterOutlineBrief,
    chapter_arc_meta_block: arcMetaLines.join('\n'),
    target_chapter_words: vars.targetChapterWords,
    recommended_beat_count: recommendedBeatCount,
    recommended_beat_count_range: `${minBeats}-${maxBeats}`,
    recommended_beat_words: recommendedBeatWords,
    min_plan_total_words: minPlanTotalWords,
    max_plan_total_words: maxPlanTotalWords,
    featured_character_snapshots:
      vars.featuredCharacterSnapshots || '（暂无指定出场角色快照）',
    triggered_lore_compact:
      vars.triggeredLoreCompact || '（暂无触发额外世界书）'
  });

  return {
    promptId: 'chapter_beat_planner',
    systemPrompt: vars.systemTemplateOverride ?? P3_SYSTEM,
    userPrompt:
      vars.chapterIndex <= 3
        ? `${buildGoldenThreeDirective(vars.chapterIndex)}\n\n${renderedUser}`
        : renderedUser
  };
}
