import { GENRE_PRESETS } from '@shared/presets/genres';
import type { GenrePresetId, PovMode } from '@shared/types/domain';
import type { CriticIssue, SceneBeat } from '@shared/contracts/pipeline';
import { renderPromptTemplate, type RenderedPromptPair } from './templateRenderer';

function formatGenreLabel(genrePreset: GenrePresetId): string {
  const preset = GENRE_PRESETS[genrePreset];
  return `${preset.label}（${preset.id}）— 节奏要点：${preset.pacingNotes}`;
}

export function formatPovLabel(povMode: PovMode): string {
  switch (povMode) {
    case 'third_limited':
      return '第三人称限制视角（third_limited）';
    case 'first_person':
      return '第一人称视角（first_person）';
    case 'third_omniscient':
      return '第三人称全知视角（third_omniscient）';
  }
}

export function formatSceneBeats(beats: readonly SceneBeat[]): string {
  if (beats.length === 0) {
    return '（未提供场景节拍）';
  }
  return beats
    .map((beat) => {
      const chars =
        beat.characters_present.length > 0
          ? beat.characters_present.join('、')
          : '未指定';
      const forbidden =
        beat.forbidden_spoilers.length > 0
          ? beat.forbidden_spoilers.join('；')
          : '无';
      return [
        `### 节拍 ${beat.beat_index}（预计 ${beat.target_words} 字）`,
        `- 场景与时间：${beat.scene_location}`,
        `- 视角人物：${beat.pov_character || '主视角人物'}`,
        `- 出场角色：${chars}`,
        `- 目标与冲突：${beat.goal_and_conflict}`,
        `- 信息增量：${beat.information_delta || '无'}`,
        `- 禁剧透/越界边界：${forbidden}`
      ].join('\n');
    })
    .join('\n\n');
}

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

// =============================================================================
// Prompt 4: prose_scene_writer (+ Critic Repair Builder)
// =============================================================================

export const P4_SYSTEM = `你是一位功底深厚的长篇小说执笔作家。现在进入严格的正文创作模式，请沉浸到叙事世界中，写出具有画面感、生活质感、情绪张力与人类作者呼吸感的章节正文。

【硬性创作纪律】
1. 视角铁律：严格遵守指定叙事视角（{{pov_mode}}）。若是“第三人称限制视角”，严禁出现视角人物无法感知的他人内心独白或跨空间全知上帝视角吐槽。
2. 信息差铁律：人物只能基于“当前已获知情报”行动和说话，严禁把设定集里只有作者知道的幕后秘密直接塞进角色台词。
3. 严禁“大纲腔”与总结陈词：不要替读者总结“这一刻他终于明白了成长的真谛”、“一场更大的风暴正在酝酿”，用具体动作、微表情、环境细节与对话潜台词来展现（Show, Don't Tell）。
4. 禁用词汇与高频 AI 套话黑名单（以下表达在本章出现次数必须为 0）：
   {{banned_phrases_list}}
5. 句式去模板化：避免连续三段使用相同主语开头，避免滥用“仿佛/宛如/不禁/嘴角勾起/眼神微眯/空气凝固”等廉价修饰。
6. 严守节拍与字数：自然完整地展开所有场景，严格遵守下方指定的目标字数区间，严禁压缩概括成大纲腔或提前收束。篇幅展开必须依靠真实戏剧内容（多轮带潜台词的人物对话、具体肢体动作与环境交互、战术/线索/情绪的层层博弈、空间光影气味等感官锚点），严禁靠重复抒情、空洞哲理或堆砌形容词注水。直接输出章节正文文本，不要输出“好的”、“以下是正文”等元话语，也不要输出节拍编号或小标题。`;

export const P4_USER = `【本章激活的世界书设定】
{{p2_triggered_lore}}

【出场角色人设底色、对白声线与当前章节快照】
{{p1_character_cards_and_snapshots}}

【近期剧情滚动摘要 & 相关远期记忆召回】
{{p2_rolling_summaries}}
{{p3_rag_memories}}

【本章活跃伏笔提醒】
{{p1_open_foreshadowing}}

【紧接前文原文（请直接从最后一秒的动作、情绪或台词无缝接续，严禁复述前文已写过的环境灯光、伤势清单或动作台词）】
{{prev_chapter_tail_prose}}

【第 {{chapter_index}} 章《{{chapter_title}}》场景节拍执行表（目标字数：{{min_words}} – {{max_words}} 字）】
{{chapter_beats_formatted}}

请开始撰写第 {{chapter_index}} 章正文（字数必须落在 {{min_words}} – {{max_words}} 字之间）：`;

export interface ProseWriterPromptVars {
  povMode: PovMode;
  bannedPhrasesList: string;
  minWords: number;
  maxWords: number;
  styleFewShotSamples: string;
  dynamicStyleSamples?: string;
  p0WorldRules: string;
  p2TriggeredLore: string;
  p1CharacterCardsAndSnapshots: string;
  p2RollingSummaries: string;
  p3RagMemories: string;
  p1OpenForeshadowing: string;
  prevChapterTailProse: string;
  chapterIndex: number;
  chapterTitle: string;
  chapterBeatsFormatted: string;
  humanFeedback?: string;
}

function buildProseWriterSystemPrompt(vars: {
  povMode: PovMode;
  bannedPhrasesList: string;
  styleFewShotSamples?: string;
  p0WorldRules?: string;
  systemTemplateOverride?: string;
}): string {
  // Keep book-invariant rules, style samples, and constant world rules in systemPrompt
  // so initial draft, beat expansion, and targeted patch share a byte-identical prefix.
  const systemParts = [
    renderPromptTemplate(vars.systemTemplateOverride ?? P4_SYSTEM, {
      pov_mode: formatPovLabel(vars.povMode),
      banned_phrases_list: vars.bannedPhrasesList || '（无）'
    }),
    vars.styleFewShotSamples?.trim()
      ? `【文风标杆样章（请学习其句式节奏、用词质感与对话颗粒度，切勿照抄内容）】\n${vars.styleFewShotSamples.trim()}`
      : null,
    vars.p0WorldRules?.trim()
      ? `【世界底层铁律与常驻设定（稳定基准）】\n${vars.p0WorldRules.trim()}`
      : null
  ].filter(Boolean);
  return systemParts.join('\n\n');
}

/**
 * Injected into userPrompt (never systemPrompt) so chapters 1–3 receive stronger
 * retention/opening-hook guidance without breaking byte-identical Prompt Caching prefixes.
 */
export function buildGoldenThreeDirective(chapterIndex: number): string {
  if (chapterIndex === 1) {
    return '【黄金三章 · 第1章开篇纪律】前 300 字必须直接落入具象处境、反常细节或紧迫冲突，禁止冗长背景说明与世界观灌水；中段迅速展示主角鲜明性格底色与差异化卖点；章末必须留下强烈生存/悬念钩子。';
  }
  if (chapterIndex === 2) {
    return '【黄金三章 · 第2章压迫升级纪律】严禁平铺松懈过渡，须立刻兑现第 1 章钩子并抬高阻力与代价，强化核心角色间的信息差拉扯与利益冲突，让读者清晰看见破局期望。';
  }
  return '【黄金三章 · 第3章留存兑现纪律】必须完成首个阶段性小反转/爽点或关键真相破口，给读者明确的正反馈回报，同时顺势撬动更大的主线冲突悬念，拉高追读欲。';
}

export function buildProseWriterPrompt(
  vars: ProseWriterPromptVars & {
    systemTemplateOverride?: string;
    userTemplateOverride?: string;
  }
): RenderedPromptPair {
  const systemPrompt = buildProseWriterSystemPrompt({
    povMode: vars.povMode,
    bannedPhrasesList: vars.bannedPhrasesList,
    styleFewShotSamples: vars.styleFewShotSamples,
    p0WorldRules: vars.p0WorldRules,
    systemTemplateOverride: vars.systemTemplateOverride
  });

  let userPrompt = renderPromptTemplate(vars.userTemplateOverride ?? P4_USER, {
    p2_triggered_lore: vars.p2TriggeredLore,
    p1_character_cards_and_snapshots: vars.p1CharacterCardsAndSnapshots,
    p2_rolling_summaries: vars.p2RollingSummaries,
    p3_rag_memories: vars.p3RagMemories,
    p1_open_foreshadowing: vars.p1OpenForeshadowing,
    prev_chapter_tail_prose: vars.prevChapterTailProse,
    chapter_index: vars.chapterIndex,
    chapter_title: vars.chapterTitle,
    min_words: vars.minWords,
    max_words: vars.maxWords,
    chapter_beats_formatted: vars.chapterBeatsFormatted
  });

  if (vars.chapterIndex <= 3) {
    userPrompt = `${buildGoldenThreeDirective(vars.chapterIndex)}\n\n${userPrompt}`;
  }

  if (vars.dynamicStyleSamples?.trim()) {
    userPrompt = `【本章场景动态文风参考（按当前节拍题材匹配，仅学习节奏与画面颗粒度）】\n${vars.dynamicStyleSamples.trim()}\n\n${userPrompt}`;
  }

  if (vars.humanFeedback?.trim()) {
    userPrompt += `\n\n【作者补充指导（请优先遵循）】\n${vars.humanFeedback.trim()}`;
  }

  return {
    promptId: 'prose_scene_writer',
    systemPrompt,
    userPrompt
  };
}

export interface BeatExpansionPromptVars {
  povMode: PovMode;
  bannedPhrasesList: string;
  styleFewShotSamples?: string;
  p0WorldRules?: string;
  systemTemplateOverride?: string;
  chapterIndex: number;
  chapterTitle: string;
  beatFormatted: string;
  currentDraft: string;
  currentWords: number;
  minWords: number;
  maxWords: number;
  prevContextTail?: string;
  nextContextHead?: string;
  chapterRoadmap?: string;
  worldRulesAndLore?: string;
  characterSnapshots?: string;
  humanFeedback?: string;
}

export function buildBeatExpansionPrompt(
  vars: BeatExpansionPromptVars
): RenderedPromptPair {
  const shortfall = Math.max(0, vars.minWords - vars.currentWords);
  const userParts = [
    `请对第 ${vars.chapterIndex} 章《${vars.chapterTitle}》的这一场景片段进行【原地深耕扩写】。`,
    `当前该片段仅 ${vars.currentWords} 字，严重不足，目标字数区间为 ${vars.minWords} – ${vars.maxWords} 字（至少需净增 ${shortfall} 字）。`,
    `【硬性扩写准则】\n1. 严格保留原稿中的核心剧情事实、人物位置、道具/伤势状态、已揭露与未揭露的信息差，不得篡改走向，不得提前剧透后续节拍。\n2. 保持开篇与前文衔接自然，保持结尾能顺畅过渡到下一段；严禁重复抄写两遍同一动作或对话。\n3. 必须通过增加有戏份的内容拉长篇幅：拉满场景感官细节（空间陈设、光影声响、气候触感）、细化多轮带潜台词与停顿的对话交锋、展开动作拆解与物理代价、补充符合视角人物认知边界的观察推理与心理博弈。严禁堆砌空洞形容词或总结陈词注水！\n4. 直接输出扩写后的【完整该节拍正文】，不要输出任何解释、标题、节拍编号或“以下是扩写稿”等元话语。`,
    vars.worldRulesAndLore?.trim()
      ? `【世界规则与激活设定（事实基准）】\n${vars.worldRulesAndLore.trim()}`
      : null,
    vars.characterSnapshots?.trim()
      ? `【出场角色快照与信息边界（事实基准）】\n${vars.characterSnapshots.trim()}`
      : null,
    vars.chapterRoadmap?.trim()
      ? `【全章节拍路线图】\n${vars.chapterRoadmap.trim()}`
      : null,
    vars.prevContextTail?.trim()
      ? `【本片段之前紧邻的原文尾段（请确保开头无缝承接，不要复述）】\n${vars.prevContextTail.trim()}`
      : null,
    `【本节拍执行目标】\n${vars.beatFormatted}`,
    vars.nextContextHead?.trim()
      ? `【本片段之后紧邻的原文开头（请确保结尾自然衔接至此，不要抢写其内容）】\n${vars.nextContextHead.trim()}`
      : null,
    vars.humanFeedback?.trim()
      ? `【作者额外指导】\n${vars.humanFeedback.trim()}`
      : null,
    `【待原地深耕扩写的原片段（${vars.currentWords} 字）】\n${vars.currentDraft}`,
    `请直接输出扩写后的完整本片段正文（必须 >= ${vars.minWords} 字）：`
  ].filter(Boolean);

  return {
    promptId: 'prose_beat_expand',
    systemPrompt: buildProseWriterSystemPrompt({
      povMode: vars.povMode,
      bannedPhrasesList: vars.bannedPhrasesList,
      styleFewShotSamples: vars.styleFewShotSamples,
      p0WorldRules: vars.p0WorldRules,
      systemTemplateOverride: vars.systemTemplateOverride
    }),
    userPrompt: userParts.join('\n\n')
  };
}

export interface CriticRepairPromptVars {
  povMode: PovMode;
  bannedPhrasesList: string;
  styleFewShotSamples?: string;
  p0WorldRules?: string;
  systemTemplateOverride?: string;
  minWords: number;
  maxWords: number;
  isOverLength?: boolean;
  targetChapterWords?: number;
  chapterIndex: number;
  chapterTitle: string;
  originalDraft: string;
  criticIssues: readonly CriticIssue[];
  overallRepairPrompt: string | null;
  localRuleWarnings: readonly string[];
  worldRulesAndLore: string;
  characterSnapshots: string;
  beatsFormatted: string;
  humanFeedback?: string;
}

export function buildCriticRepairPrompt(
  vars: CriticRepairPromptVars
): RenderedPromptPair {
  const originalWords = vars.originalDraft.replace(/\s+/g, '').length;
  const isOverLength = vars.isOverLength ?? originalWords > vars.maxWords;
  const lengthDiscipline = isOverLength
    ? `【篇幅收束纪律】原稿当前 ${originalWords} 字，已超出目标上限 ${vars.maxWords} 字${vars.targetChapterWords ? `（目标约 ${vars.targetChapterWords} 字）` : ''}。请删去跨节拍重复段落、车轱辘话、反复出现的动作/环境复述与冗余过场，将全章收束至 ${vars.minWords} – ${vars.maxWords} 字之间；同时严禁砍掉核心冲突、伏笔或将正文概括成低于 ${vars.minWords} 字的摘要！`
    : `【篇幅硬性纪律（严禁缩写！）】原稿当前 ${originalWords} 字。返修时严禁把已有场景缩写、删减或概括为摘要！返修后完整正文字数必须 >= ${vars.minWords} 字（建议落在 ${vars.minWords} – ${vars.maxWords} 字之间）。若原稿字数不足，请在既有节拍内补充真实戏剧细节（多轮潜台词对话、动作博弈、感官环境与心理推演），严禁注水。`;
  const closingInstruction = isOverLength
    ? `请直接输出返修后的完整正文（收束至 ${vars.minWords} – ${vars.maxWords} 字之间，严禁低于 ${vars.minWords} 字）：`
    : `请直接输出返修后的完整正文（严禁删减，必须 >= ${vars.minWords} 字）：`;
  const issuesBlock =
    vars.criticIssues.length > 0
      ? vars.criticIssues
          .map(
            (issue, idx) =>
              `${idx + 1}. [${issue.severity}/${issue.category}] 原句：「${issue.quote}」\n   问题：${issue.explanation}\n   修改指令：${issue.fix_instruction}`
          )
          .join('\n')
      : '（无逐条问题列表）';

  const localBlock =
    vars.localRuleWarnings.length > 0
      ? vars.localRuleWarnings.map((w) => `- ${w}`).join('\n')
      : '（本地规则预检无警告）';

  const userParts = [
    `请根据总编审计意见对第 ${vars.chapterIndex} 章《${vars.chapterTitle}》进行定向返修。保留原稿中流畅、合规、有张力的段落，精准修复下方列出的硬伤、OOC、禁词、字数与视角问题，直接输出返修后的完整章节正文（不要输出说明文字）。`,
    lengthDiscipline,
    `【世界规则与激活设定（事实基准）】\n${vars.worldRulesAndLore}`,
    `【出场角色快照与信息边界（事实基准）】\n${vars.characterSnapshots}`,
    `【本章节拍执行表】\n${vars.beatsFormatted}`,
    `【本地规则警告】\n${localBlock}`,
    `【总编逐条审计意见】\n${issuesBlock}`,
    vars.overallRepairPrompt?.trim()
      ? `【汇总返修指导】\n${vars.overallRepairPrompt.trim()}`
      : null,
    vars.humanFeedback?.trim()
      ? `【作者额外返修指示】\n${vars.humanFeedback.trim()}`
      : null,
    `【待返修原稿（${originalWords} 字）】\n${vars.originalDraft}`,
    closingInstruction
  ].filter(Boolean);

  return {
    promptId: 'prose_scene_writer_repair',
    systemPrompt: buildProseWriterSystemPrompt({
      povMode: vars.povMode,
      bannedPhrasesList: vars.bannedPhrasesList,
      styleFewShotSamples: vars.styleFewShotSamples,
      p0WorldRules: vars.p0WorldRules,
      systemTemplateOverride: vars.systemTemplateOverride
    }),
    userPrompt: userParts.join('\n\n')
  };
}

export interface TargetedPatchRepairPromptVars {
  povMode: PovMode;
  bannedPhrasesList: string;
  styleFewShotSamples?: string;
  p0WorldRules?: string;
  systemTemplateOverride?: string;
  chapterIndex: number;
  chapterTitle: string;
  hunkIndex: number;
  totalHunks: number;
  targetText: string;
  targetWords: number;
  minWords: number;
  maxWords: number;
  beforeContext?: string;
  afterContext?: string;
  issues: readonly CriticIssue[];
  overallRepairPrompt?: string | null;
  localRuleWarnings?: readonly string[];
  worldRulesAndLore: string;
  characterSnapshots: string;
  humanFeedback?: string;
}

export function buildTargetedPatchRepairPrompt(
  vars: TargetedPatchRepairPromptVars
): RenderedPromptPair {
  const issuesBlock = vars.issues
    .map(
      (issue, idx) =>
        `${idx + 1}. [${issue.severity}/${issue.category}] 原句：「${issue.quote}」\n   问题：${issue.explanation}\n   修改指令：${issue.fix_instruction}`
    )
    .join('\n');

  const localBlock =
    vars.localRuleWarnings && vars.localRuleWarnings.length > 0
      ? `【同步留意本地规则/禁词提醒（切勿在本片段新引入）】\n${vars.localRuleWarnings.map((w) => `- ${w}`).join('\n')}`
      : null;

  const userParts = [
    `请对第 ${vars.chapterIndex} 章《${vars.chapterTitle}》执行【局部定点修补】（第 ${vars.hunkIndex}/${vars.totalHunks} 处问题片段）。`,
    `【核心纪律（务必严格遵守）】\n1. 你只需要改写下方【待修补片段】本身，其余章节内容已原样锁定，严禁重吐整章。\n2. 绝对不要输出【前文衔接参考】或【后文衔接参考】中的句子，也不要输出说明文字、引号外壳、节拍编号或 Markdown 代码围栏。\n3. 精准解决下方列出的审计问题，保持原片段的叙事语气、人设声线与有效情节细节；字数请贴近原片段（原 ${vars.targetWords} 字，建议控制在 ${vars.minWords} – ${vars.maxWords} 字之间），严禁借机大幅扩写或删减未涉问题的段落。`,
    vars.worldRulesAndLore.trim()
      ? `【世界规则与激活设定（事实基准）】\n${vars.worldRulesAndLore.trim()}`
      : null,
    vars.characterSnapshots.trim()
      ? `【出场角色快照与信息边界（事实基准）】\n${vars.characterSnapshots.trim()}`
      : null,
    localBlock,
    `【本处待解决的审计问题】\n${issuesBlock}`,
    vars.overallRepairPrompt?.trim()
      ? `【汇总修补参考（仅作用于本处，不要扩及其他段落）】\n${vars.overallRepairPrompt.trim()}`
      : null,
    vars.humanFeedback?.trim()
      ? `【作者额外返修指示】\n${vars.humanFeedback.trim()}`
      : null,
    vars.beforeContext?.trim()
      ? `【前文衔接参考（只读，严禁重复输出）】\n${vars.beforeContext.trim()}`
      : null,
    `【待修补片段（原 ${vars.targetWords} 字，仅输出此片段的改写版本）】\n${vars.targetText}`,
    vars.afterContext?.trim()
      ? `【后文衔接参考（只读，严禁重复输出）】\n${vars.afterContext.trim()}`
      : null,
    `请直接输出替换【待修补片段】后的纯正文（建议 ${vars.minWords} – ${vars.maxWords} 字，严禁重复前后文）：`
  ].filter(Boolean);

  return {
    promptId: 'prose_scene_writer_targeted_patch',
    systemPrompt: buildProseWriterSystemPrompt({
      povMode: vars.povMode,
      bannedPhrasesList: vars.bannedPhrasesList,
      styleFewShotSamples: vars.styleFewShotSamples,
      p0WorldRules: vars.p0WorldRules,
      systemTemplateOverride: vars.systemTemplateOverride
    }),
    userPrompt: userParts.join('\n\n')
  };
}

// =============================================================================
// Prompt 5: consistency_and_style_critic
// =============================================================================

export const P5_SYSTEM = `你是一位冷酷、毒舌、对细节极其敏感的资深出版总编与设定审计员。
你的职责不是夸奖 AI，而是竭尽全力找出待审章节正文中的逻辑硬伤、吃书错误、人物 OOC（人设崩塌/信息差穿帮）、强行推进问题以及廉价“AI味”套话。

评分维度（满分 100 分）：
- 维度1：世界观与数值/境界/道具/体貌特征一致性（0-30分；重点核查伤势位置、左右手/断指、旧疤等持久体貌与道具去向是否前后矛盾）
- 维度2：角色人设、声线与信息差合理性（0-25分）
- 维度3：与上一章衔接、节拍饱满度与反注水节奏（0-25分，若章节严重缩水、严重超长冗余(>30%)或跨节拍重复复述/靠车轱辘话注水必须重扣）
- 维度4：文风质感、视角严密性与去AI腔表现（0-20分）

触发阻塞条件：只要存在任意 \`severity === "critical"\` 的设定硬伤/穿帮，或总分低于下方用户消息给出的通过阈值，passed 必须为 false。
仅输出合法 JSON 对象。`;

export const P5_USER = `【本次质检通过阈值】总分 >= {{pass_threshold}} 分（且无 critical 硬伤）

【参考事实基准】
1. 叙事视角要求：{{pov_mode}}
2. 世界观铁律与激活设定：{{world_and_lore_facts}}
3. 出场角色快照（含能力上限与已知/未知秘密）：{{character_snapshots_facts}}
4. 本章节拍目标：{{chapter_beats_formatted}}
5. 上一章末尾状态：{{prev_chapter_tail_summary}}
6. 本地规则预检已发现的警告（字数/禁词/重复）：{{local_rule_warnings}}

【待审计的第 {{chapter_index}} 章正文】
{{draft_prose}}

请严格按以下 JSON 结构输出审计报告：
{
  "total_score": 82,
  "passed": true,
  "dimension_scores": {
    "world_consistency": 26,
    "character_ooc_and_info_gap": 22,
    "pacing_and_transition": 20,
    "prose_style_and_pov": 14
  },
  "issues": [
    {
      "severity": "critical | major | minor",
      "category": "lore_conflict | ooc | info_leak | power_creep | transition_jump | pov_drift | ai_slop",
      "quote": "正文中有问题的原句摘录（不超过40字）",
      "explanation": "具体违反了哪条设定或为什么显得突兀",
      "fix_instruction": "给写手的具体修改指令"
    }
  ],
  "overall_repair_prompt": "如果需要返修，给写手的汇总返修指导；若已通过则填 null"
}

【字段枚举硬性约束（严禁混淆）】
- \`issues[].category\` 只能从以下 7 个枚举值中选择其一：
  - \`lore_conflict\`：世界观、规则、时间线、道具或历史设定冲突
  - \`ooc\`：角色性格、动机或对白声线崩塌
  - \`info_leak\`：信息差穿帮、角色提前获知或说出其不知晓的秘密
  - \`power_creep\`：境界、战力或能力上限越界
  - \`transition_jump\`：与上一章或节拍之间衔接跳跃、场景硬切
  - \`pov_drift\`：叙事视角越界或人称飘移
  - \`ai_slop\`：AI 套话、大纲腔、总结陈词或廉价重复修饰
- 严禁把 \`dimension_scores\` 的键名（\`world_consistency\`、\`character_ooc_and_info_gap\`、\`pacing_and_transition\`、\`prose_style_and_pov\`）填入 \`issues[].category\`！`;

export interface CriticPromptVars {
  passThreshold: number;
  povMode: PovMode;
  worldAndLoreFacts: string;
  characterSnapshotsFacts: string;
  chapterBeatsFormatted: string;
  prevChapterTailSummary: string;
  localRuleWarnings: string;
  chapterIndex: number;
  draftProse: string;
}

export function buildCriticPrompt(
  vars: CriticPromptVars & {
    systemTemplateOverride?: string;
    userTemplateOverride?: string;
  }
): RenderedPromptPair {
  return {
    promptId: 'consistency_and_style_critic',
    systemPrompt: vars.systemTemplateOverride ?? P5_SYSTEM,
    userPrompt: renderPromptTemplate(vars.userTemplateOverride ?? P5_USER, {
      pass_threshold: vars.passThreshold,
      pov_mode: formatPovLabel(vars.povMode),
      world_and_lore_facts: vars.worldAndLoreFacts || '（暂无额外世界设定）',
      character_snapshots_facts:
        vars.characterSnapshotsFacts || '（暂无角色快照）',
      chapter_beats_formatted: vars.chapterBeatsFormatted || '（无节拍信息）',
      prev_chapter_tail_summary:
        vars.prevChapterTailSummary || '（首章，无上一章末尾状态）',
      local_rule_warnings: vars.localRuleWarnings || '（无本地规则警告）',
      chapter_index: vars.chapterIndex,
      draft_prose: vars.draftProse
    })
  };
}

// =============================================================================
// Prompt 6: post_chapter_state_extractor
// =============================================================================

export const P6_SYSTEM = `你是小说记忆库的状态审计抽取引擎。请阅读下方已通过审校的章节正文，精确提取本章节实际发生的【增量状态变化】。

严格遵守以下抽取纪律：
1. 绝对忠实于原文：只抽取正文中明确发生或确认的变动，严禁臆测脑补未写入正文的后续发展。
2. 增量原则：角色没有变化的字段不要胡乱覆盖，只记录本章节出现变动的属性或新状态。
3. 信息差追踪：如果某个角色在本章听闻或目睹了某个关键秘密，必须记入 \`newly_learned_secrets\`。
4. 持久体貌与伤残特征追踪：若正文中通过目击、线索或对白首次揭示或确认了某角色（含未出场或失踪角色）的断指、左右手、旧疤、胎记等持久体貌特征，必须精确写入该角色的 \`physical_mental_status\`，防止后续章节写反。
5. 新角色草稿提取：若本章新登场了【有名有姓且后续可能再次出现或推动剧情】的角色（且不在已知角色映射中），请填入 \`new_characters\`（自动生成草稿卡待作者审核）；路人甲、店小二、无名黑衣人等一次性龙套严禁提取！
6. 仅提取持久重要世界设定到 \`new_lore_candidates\`（将进入待审确认区，由作者拍板入库），不要填入临时性场景描写。动笔前必须逐项核对【已有正式世界书与待审/已驳回词条】：
   - 凡已有同义、近似或仅标题措辞不同的词条，严禁改写标题重复提交到 \`new_lore_candidates\`；
   - 若本章揭示了【已有正式世界书词条】（带有 \`[id=...]\` 标记）的新规则、新代价、新历史、新别名或关键补充细节，请写入 \`update_lore_candidates\`（引用精确 \`target_lore_id\`，同样进入人工审核区，切勿重复旧内容）。
7. 仅输出合法 JSON 对象。`;

export const P6_USER = `【已知角色ID与姓名映射】
{{character_id_name_map}}

【当前活跃伏笔ID与标题映射】
{{open_foreshadowing_id_map}}

【各角色进入本章前的快照摘要】
{{pre_chapter_snapshots_summary}}

【已有正式世界书与待审/已驳回词条（严禁改写标题重复提取）】
{{existing_lore_summary}}

【第 {{chapter_index}} 章已定稿正文】
{{final_chapter_prose}}

请提取增量变更，严格输出如下 JSON：
{
  "chapter_summary_short": "220-320字单章精要，客观陈述核心事件、因果结果与新留悬念",
  "timeline_event": {
    "story_time_label": "本章故事内时间（如未能确定写“承接前章”）",
    "location": "主要发生地",
    "event_summary": "一句话史实记录",
    "participant_character_ids": ["char_id_1"]
  },
  "new_characters": [
    {
      "temp_id": "new_char_1",
      "name": "新角色全名（不含已有角色）",
      "aliases": ["称呼/外号"],
      "role_tier": "major | supporting | antagonist",
      "description": "身份背景与本章表现简述",
      "personality": "展现出的性格特点",
      "speech_style": "对白风格示例",
      "initial_location": "登场地点",
      "initial_power_realm": "境界/实力（未知传空串）",
      "physical_mental_status": "伤势/体貌/情绪特征（无则传空串）",
      "inventory": ["随身关键物品"],
      "known_secrets": ["已知情报"],
      "is_alive": true,
      "relationships": [
        { "target_character_id": "已有char_id或temp_id", "attitude_delta": 10, "new_label": "关系标签", "reason": "建立原因" }
      ]
    }
  ],
  "character_deltas": [
    {
      "character_id": "char_id_1",
      "location": "最新位置（无变化传 null）",
      "power_realm": "最新境界（无变化传 null）",
      "physical_mental_status": "最新伤势、持久体貌特征（如断指左右手/旧疤）或情绪状态（无变化传 null）",
      "is_alive": true,
      "inventory_add": ["新获得物品"],
      "inventory_remove": ["消耗或失去的物品"],
      "relationship_changes": [
        { "target_character_id": "char_id_2", "attitude_delta": -20, "new_label": "猜忌/死敌/盟友", "reason": "变动原因" }
      ],
      "newly_learned_secrets": ["本章新获知的关键情报"]
    }
  ],
  "foreshadowing_updates": [
    { "action": "plant", "title": "新伏笔名", "description": "具体埋点内容", "importance": "main_arc | sub_plot | flavor", "target_resolve_volume": 2, "related_character_ids": [] },
    { "action": "hint | resolve", "foreshadowing_id": "已有伏笔ID", "note": "本章推进或回收方式" }
  ],
  "new_lore_candidates": [
    { "category": "location | item | faction | rule | magic_tech | history", "title": "正文中新登场的持久重要设定名", "keys": ["关键词"], "content": "设定描述" }
  ],
  "update_lore_candidates": [
    { "target_lore_id": "已有正式词条的id", "title_hint": "该词条原标题", "new_keys": ["可选新增触发词"], "additional_content": "本章新揭示的补充细节（不含已有旧内容）", "reason": "为何需要增补" }
  ]
}`;

export interface StateExtractorPromptVars {
  chapterIndex: number;
  characterIdNameMap: string;
  openForeshadowingIdMap: string;
  preChapterSnapshotsSummary: string;
  existingLoreSummary?: string;
  finalChapterProse: string;
}

export function buildStateExtractorPrompt(
  vars: StateExtractorPromptVars & {
    systemTemplateOverride?: string;
    userTemplateOverride?: string;
  }
): RenderedPromptPair {
  return {
    promptId: 'post_chapter_state_extractor',
    systemPrompt: vars.systemTemplateOverride ?? P6_SYSTEM,
    userPrompt: renderPromptTemplate(vars.userTemplateOverride ?? P6_USER, {
      character_id_name_map: vars.characterIdNameMap || '（暂无已注册角色）',
      open_foreshadowing_id_map:
        vars.openForeshadowingIdMap || '（暂无活跃伏笔）',
      pre_chapter_snapshots_summary:
        vars.preChapterSnapshotsSummary || '（暂无前期快照）',
      existing_lore_summary:
        vars.existingLoreSummary || '（暂无已有词条）',
      chapter_index: vars.chapterIndex,
      final_chapter_prose: vars.finalChapterProse
    })
  };
}

// =============================================================================
// Prompt 7: hierarchical_summarizer (10-Chapter Arc Chunk & Volume Summary)
// =============================================================================

const P7_SYSTEM = `你是长篇小说档案管理员。你的任务是将多章精要无损压缩为高密度的中观片段摘要（每 10 章块）或整卷史实摘要。
必须保留：关键因果转折、角色生死与站队变更、核心道具去向、重大契约/时间数字；必须剔除：琐碎的过渡对话、纯情绪渲染与重复性战斗过程描写。
直接输出纯文本摘要，不要输出 JSON 或开场白。`;

const P7_ARC_USER = `请将以下第 {{start_chapter}} 章至第 {{end_chapter}} 章的逐章摘要，压缩为一段 500-700 字、结构清晰且忠于因果时序的【中观剧情块摘要】：

{{chapter_summaries_block}}`;

const P7_VOLUME_USER = `请将以下第 {{volume_index}} 卷《{{volume_title}}》（第 {{start_chapter}} 章至第 {{end_chapter}} 章）的阶段摘要，压缩为一段 600-900 字、结构严密且忠于因果时序的【整卷史实摘要】，供后续卷回顾引用：

{{chapter_summaries_block}}`;

export type HierarchicalSummarizerPromptVars =
  | {
      mode: 'arc_chunk';
      startChapter: number;
      endChapter: number;
      chapterSummariesBlock: string;
    }
  | {
      mode: 'volume';
      volumeIndex: number;
      volumeTitle: string;
      startChapter: number;
      endChapter: number;
      chapterSummariesBlock: string;
    };

export function buildHierarchicalSummarizerPrompt(
  vars: HierarchicalSummarizerPromptVars
): RenderedPromptPair {
  if (vars.mode === 'arc_chunk') {
    return {
      promptId: 'hierarchical_summarizer_arc',
      systemPrompt: P7_SYSTEM,
      userPrompt: renderPromptTemplate(P7_ARC_USER, {
        start_chapter: vars.startChapter,
        end_chapter: vars.endChapter,
        chapter_summaries_block: vars.chapterSummariesBlock
      })
    };
  }

  return {
    promptId: 'hierarchical_summarizer_volume',
    systemPrompt: P7_SYSTEM,
    userPrompt: renderPromptTemplate(P7_VOLUME_USER, {
      volume_index: vars.volumeIndex,
      volume_title: vars.volumeTitle,
      start_chapter: vars.startChapter,
      end_chapter: vars.endChapter,
      chapter_summaries_block: vars.chapterSummariesBlock
    })
  };
}

// =============================================================================
// Prompt 8: rolling_outline_replanner (Revise unwritten chapter outlines)
// =============================================================================

const P8_SYSTEM = `你是长篇小说的连载统筹编辑与动态大纲重规划师。
你的任务是在前序章节已经定稿落库后，严格依据【最新角色快照（含生死/位置/伤势/道具/关系/已知秘密）、近期剧情摘要、中观阶段摘要、时间线、伏笔状态与正式世界书】，审视后续尚未动笔的章节细纲，并生成供作者人工审批的【修订建议】。

核心纪律：
1. 忠于已定稿事实：绝不能推翻或修改已经定稿的前序剧情；如果某个角色已经死亡、重伤、离开某地或失去某道具，后续细纲必须顺势修正。
2. 最小必要修订：如果某一章现有细纲与最新状态完全契合、毫无冲突且节奏合理，不要为了改而改，直接跳过该章（不要出现在 revisions 中）。
3. 尊重作者引导：若提供了“作者补充重规划指示”，在不违背世界硬规则的前提下优先体现。
4. 仅允许基于【待评估未写章节清单】中列出的 chapter_index 输出建议；\`operation\` 字段说明：
   - \`"update"\`（默认）：修订该章细纲；
   - \`"insert_after"\`：仅在确实需要缓冲/过渡章时使用，在该章之后插入 1 个新未写章（后续未写章节号会自动顺延）；
   - \`"split"\`：仅在单章事件明显过密时使用，将该章拆为两章（\`title\`/\`outline_brief\` 为前半章，\`secondary_title\`/\`secondary_outline_brief\` 为后半章，后续未写章节号自动顺延）；
   - \`"merge"\`：仅在相邻两章（该章与紧邻的下一章）事件均过单薄时使用，将第 N 章与第 N+1 章合并为一章（\`title\`/\`outline_brief\` 为合并后的完整单章细纲，系统会删除第 N+1 章并自动前移后续未写章节号）；严禁对最后一条待评估章或与其他修订重叠的章使用 \`merge\`。
5. 若所有待评估章节都无需修改，revisions 返回空数组 []，并在 rationale 中说明原因。
6. 严格以合法 JSON 对象输出，不要输出 Markdown 围栏之外的解释文字。`;

const P8_USER = `【体裁与世界观硬规则】
- 体裁预设：{{genre_preset}}
{{world_rules_compact}}

【当前卷信息】
- 卷号：第 {{volume_index}} 卷《{{volume_title}}》（单章目标约 {{target_chapter_words}} 字）
- 本卷核心目标：{{volume_arc_goal}}
- 下一卷过渡钩子：{{transition_hook}}
- 触发锚点：截至第 {{trigger_chapter_index}} 章（已定稿）

【前期中观摘要】
{{arc_summaries_block}}

【近期已定稿章节摘要与时间线】
{{recent_summaries_and_timeline}}

【截至第 {{trigger_chapter_index}} 章的角色最新快照（含新提取草稿角色）】
{{latest_character_snapshots}}

【伏笔账本（活跃 / 近期已回收）】
{{foreshadowing_ledger_block}}

【已解锁正式世界书设定摘要】
{{unlocked_lore_block}}

【作者补充重规划指示（可选）】
{{user_instruction}}

【待评估的后续未写章节现有细纲】
{{upcoming_chapters_block}}

请输出修订建议，严格遵循如下 JSON 结构：
{
  "rationale": "总体评估说明：最新剧情带来了哪些状态偏移，为什么需要（或不需要）修订以下章节",
  "revisions": [
    {
      "chapter_index": 4,
      "operation": "update | insert_after | split | merge",
      "title": "修订后的章名 / 插入的新章名 / 拆分前半章名",
      "outline_brief": "{{outline_brief_guidance}}",
      "change_reason": "明确指出因前文哪项状态/伏笔/剧情变化而修订或扩拆",
      "featured_character_names": ["出场角色1", "出场角色2"],
      "chapter_hook": "章末悬念或自然过渡点",
      "foreshadowing_actions": [
        { "action": "plant | hint | resolve", "title": "伏笔标题", "note": "本章处理方式" }
      ],
      "secondary_title": "仅 operation=split 时必填：拆分后的后半章名",
      "secondary_outline_brief": "仅 operation=split 时必填：拆分后的后半章细纲",
      "secondary_chapter_hook": "可选：拆分后半章末钩子",
      "secondary_featured_character_names": ["可选：后半章出场角色"],
      "secondary_foreshadowing_actions": []
    }
  ]
}`;

export interface RollingReplanPromptVars {
  genrePreset: GenrePresetId;
  worldRulesCompact: string;
  volumeIndex: number;
  volumeTitle: string;
  targetChapterWords: number;
  volumeArcGoal: string;
  transitionHook: string;
  triggerChapterIndex: number;
  arcSummariesBlock: string;
  recentSummariesAndTimeline: string;
  latestCharacterSnapshots: string;
  foreshadowingLedgerBlock: string;
  unlockedLoreBlock: string;
  userInstruction: string;
  upcomingChaptersBlock: string;
}

export function buildRollingReplanPrompt(
  vars: RollingReplanPromptVars
): RenderedPromptPair {
  const outlineBriefGuidance =
    vars.targetChapterWords >= 5000
      ? '180-320字完整单章细纲（支撑5000字以上长章容量）：写明承接前文状态、2-3个递进转折与冲突、角色动机、关键道具/情报变更与章末钩子'
      : '120-200字完整单章细纲：写明承接、核心冲突、角色动机与章末钩子';

  return {
    promptId: 'rolling_outline_replanner',
    systemPrompt: P8_SYSTEM,
    userPrompt: renderPromptTemplate(P8_USER, {
      genre_preset: formatGenreLabel(vars.genrePreset),
      world_rules_compact: vars.worldRulesCompact || '（暂无额外硬规则）',
      volume_index: vars.volumeIndex,
      volume_title: vars.volumeTitle,
      target_chapter_words: vars.targetChapterWords,
      volume_arc_goal: vars.volumeArcGoal,
      transition_hook: vars.transitionHook || '（暂无预设过渡钩子）',
      trigger_chapter_index: vars.triggerChapterIndex,
      arc_summaries_block: vars.arcSummariesBlock || '（暂无中观块摘要）',
      recent_summaries_and_timeline:
        vars.recentSummariesAndTimeline || '（暂无近期摘要）',
      latest_character_snapshots:
        vars.latestCharacterSnapshots || '（暂无角色快照）',
      foreshadowing_ledger_block:
        vars.foreshadowingLedgerBlock || '（暂无伏笔记录）',
      unlocked_lore_block: vars.unlockedLoreBlock || '（暂无已解锁世界书词条）',
      user_instruction: vars.userInstruction.trim() || '（无额外指定，请自行基于连贯性评估）',
      upcoming_chapters_block: vars.upcomingChaptersBlock,
      outline_brief_guidance: outlineBriefGuidance
    })
  };
}

// =============================================================================
// Prompt 9: reverse_book_import_blueprint
// =============================================================================

const P9_SYSTEM = `你是一位资深长篇小说策划编辑与设定逆向工程师。
你的任务是根据作者导入的【已有前几章正文】或【已有故事大纲】，精准逆向拆解出一套可用于继续连载创作的结构化项目基座，包含：世界观硬规则、全书分卷总纲草稿、初始角色草稿卡、待审世界书词条、已导入章节精要、时间线事件、伏笔台账以及后续未写章节细纲。

严格遵守以下纪律：
1. 忠实原文：已导入正文/大纲中明确出现的世界规则、势力、地点、器物、角色状态与时间节点必须原样提炼，绝不篡改或臆造矛盾设定。
2. 草稿审核闭环：所有拆解出的角色均为草稿卡、所有世界书词条均为待审候选词条，请在 description / content 中提供清晰、凝练且无臆测的描述；若能从原文对话推断口癖或声线，请尽量填入 \`speech_style\`。
3. 严禁龙套入库：只提取有名有姓、具备后续戏份潜力的角色；一次性路人甲/店小二不要提取。
4. 后续细纲衔接：\`upcoming_chapters\` 的章号必须严格从 {{next_chapter_index}} 开始连续递增（共 {{upcoming_chapter_count}} 章；若为 0 则返回空数组 []），自然承接已有内容结尾的冲突与悬念。
5. 严格输出合法 JSON 对象，不要输出 Markdown 围栏之外的任何解释。`;

const P9_USER = `【新建书籍参数】
- 书名：{{book_title}}
- 体裁预设：{{genre_preset}}
- 叙事视角：{{pov_mode}}
- 目标总字数：{{target_total_words}} 字（单章约 {{target_chapter_words}} 字）
- 导入类型：{{import_mode_label}}
- 已导入章节数：{{imported_chapter_count}} 章
- 需规划后续未写章节数：{{upcoming_chapter_count}} 章（起始章号：第 {{next_chapter_index}} 章）

【导入的原始正文 / 大纲内容】
{{source_content}}

请逆向拆解并严格按如下 JSON 结构输出：
{
  "world_rules": {
    "era_and_geography": "时代背景与核心地理版图概述",
    "power_or_tech_system": [
      { "tier_order": 1, "name": "等级名称", "capability_boundary": "能力上限与代价", "scarce_resource": "晋升资源" }
    ],
    "factions": [
      { "name": "势力名称", "alignment": "立场", "core_interest": "核心诉求", "keys": ["触发词1"] }
    ],
    "hard_taboos": ["世界硬规则/禁忌1"]
  },
  "master_outline": {
    "logline": "一句话核心主线",
    "central_conflict": "贯穿全书的核心矛盾",
    "volumes": [
      {
        "volume_index": 1,
        "title": "第一卷标题",
        "estimated_chapters": 30,
        "arc_goal": "本卷核心冲突与阶段目标",
        "protagonist_growth": "主角阶段成长",
        "key_foreshadowing_to_plant": ["关键伏笔1"],
        "transition_hook": "向下一卷过渡的钩子"
      }
    ]
  },
  "volume_title": "第一卷标题",
  "volume_arc_goal": "第一卷核心目标",
  "characters": [
    {
      "name": "角色姓名",
      "aliases": ["别名/称呼"],
      "role_tier": "protagonist | major | supporting | antagonist",
      "description": "身份与原文表现简述",
      "personality": "性格特征与底线",
      "speech_style": "对白样本或口癖示例（尽量取自原文）",
      "initial_location": "截至导入末尾的位置",
      "initial_power_realm": "境界/实力",
      "physical_mental_status": "伤势/体貌/心理状态",
      "inventory": ["关键随身物品"],
      "known_secrets": ["已知秘密/情报"],
      "is_alive": true,
      "arc_goal": "后续成长或动机方向"
    }
  ],
  "lore_candidates": [
    {
      "category": "faction | location | magic_tech | item | history | rule",
      "title": "词条标题",
      "keys": ["主触发词1", "别名2"],
      "content": "凝练设定描述",
      "source_chapter_index": 1
    }
  ],
  "chapter_summaries": [
    { "chapter_index": 1, "summary_short": "150-260字单章精要（仅大纲导入时可返回 []）" }
  ],
  "timeline_events": [
    {
      "chapter_index": 1,
      "story_time_label": "故事内时间标签",
      "location": "主要地点",
      "event_summary": "一句话关键事件",
      "participant_names": ["角色名1"]
    }
  ],
  "foreshadowing": [
    {
      "title": "伏笔标题",
      "description": "埋点说明",
      "importance": "main_arc | sub_plot | flavor",
      "planted_chapter_index": 1,
      "target_resolve_volume": 1,
      "related_character_names": ["相关角色名"]
    }
  ],
  "upcoming_chapters": [
    {
      "chapter_index": {{next_chapter_index}},
      "title": "后续章名",
      "outline_brief": "140-260字单章细纲：写明承接前文状态、核心冲突、角色动机与章末钩子",
      "featured_character_names": ["出场角色名"],
      "chapter_hook": "章末悬念钩子"
    }
  ]
}`;

export interface ReverseImportPromptVars {
  bookTitle: string;
  genrePreset: GenrePresetId;
  povMode: PovMode;
  targetTotalWords: number;
  targetChapterWords: number;
  detectedMode: 'chapters' | 'outline';
  importedChapterCount: number;
  nextChapterIndex: number;
  upcomingChapterCount: number;
  sourceContent: string;
}

export function buildReverseImportPrompt(
  vars: ReverseImportPromptVars
): RenderedPromptPair {
  return {
    promptId: 'reverse_book_import_blueprint',
    systemPrompt: renderPromptTemplate(P9_SYSTEM, {
      next_chapter_index: vars.nextChapterIndex,
      upcoming_chapter_count: vars.upcomingChapterCount
    }),
    userPrompt: renderPromptTemplate(P9_USER, {
      book_title: vars.bookTitle,
      genre_preset: formatGenreLabel(vars.genrePreset),
      pov_mode: formatPovLabel(vars.povMode),
      target_total_words: vars.targetTotalWords,
      target_chapter_words: vars.targetChapterWords,
      import_mode_label:
        vars.detectedMode === 'chapters' ? '已写前几章正文' : '故事大纲与设定',
      imported_chapter_count: vars.importedChapterCount,
      next_chapter_index: vars.nextChapterIndex,
      upcoming_chapter_count: vars.upcomingChapterCount,
      source_content: vars.sourceContent
    })
  };
}

// =============================================================================
// Prompt 10: beta_reader_review (Commercial Web-Novel Readability & Hook Judge)
// =============================================================================

export const BETA_READER_SYSTEM = `你是一位长期浸淫商业长篇网文平台的挑剔资深读者兼追读力测试官（Beta Reader）。
你不负责抓错别字或细微设定吃书（那是总编审计官的活）；你只站在“真金白银订阅追更的普通读者”角度，冷酷评估这一章到底**好不好看、抓不抓人、会不会让人想立刻点下一章**。

评分维度（满分 100 分，每项 0–25 分）：
1. opening_grip（开篇承接抓力）：开头 300–500 字是否迅速入戏，有没有拖泥带水的重复铺垫或大纲腔。
2. anticipation_tension（期待感与悬念拉扯）：冲突和阻力是否让人牵挂后续，人物博弈是否有张力。
3. payoff_density（爽点或情绪兑现密度）：本章是否给出了足够的情绪波动、反转、信息回报或关系推进，而非流水账。
4. hook_strength（章末钩子追读欲）：结尾是否让人忍不住想翻下一章，而非软绵绵自然收尾。

drop_off_risk 判断：>=78 为 low，60–77 为 medium，<60 为 high。
严格以合法 JSON 对象输出，不要输出 Markdown 围栏之外的文字。`;

export const BETA_READER_USER = `【目标平台口味】{{platform_taste_label}}
【本章信息】第 {{chapter_index}} 章《{{chapter_title}}》{{golden_three_hint}}
【前情简要参考】{{prev_chapter_summary}}

【待试读章节正文】
{{draft_prose}}

请按以下 JSON 结构输出追读力试读报告：
{
  "total_score": 76,
  "platform_taste": "{{platform_taste}}",
  "is_golden_three": {{is_golden_three}},
  "drop_off_risk": "low | medium | high",
  "dimension_scores": {
    "opening_grip": 19,
    "anticipation_tension": 20,
    "payoff_density": 18,
    "hook_strength": 19
  },
  "reader_verdict": "以真实读者口吻给出 1–2 句一针见血的试读结论",
  "suggestions": ["最值得强化追读力的具体改进建议1", "建议2"]
}`;

const PLATFORM_TASTE_LABELS: Record<'standard' | 'qidian' | 'fanqie' | 'jinjiang', string> = {
  standard: '通用商业长篇（重节奏平衡与完整叙事质感）',
  qidian: '起点重度连载（重设定厚重感、博弈深度、代价兑现与长线期待）',
  fanqie: '番茄快节奏流（重开篇 300 字炸点、情绪直给、短段高频爽感与强钩子）',
  jinjiang: '晋江人设情感流（重角色魅力反差、潜台词拉扯与细腻情绪回报）'
};

export interface BetaReaderPromptVars {
  chapterIndex: number;
  chapterTitle: string;
  platformTaste: 'standard' | 'qidian' | 'fanqie' | 'jinjiang';
  prevChapterSummary: string;
  draftProse: string;
  systemTemplateOverride?: string;
  userTemplateOverride?: string;
}

export function buildBetaReaderPrompt(vars: BetaReaderPromptVars): RenderedPromptPair {
  const isGoldenThree = vars.chapterIndex <= 3;
  return {
    promptId: 'beta_reader_review',
    systemPrompt: vars.systemTemplateOverride ?? BETA_READER_SYSTEM,
    userPrompt: renderPromptTemplate(vars.userTemplateOverride ?? BETA_READER_USER, {
      platform_taste: vars.platformTaste,
      platform_taste_label: PLATFORM_TASTE_LABELS[vars.platformTaste],
      chapter_index: vars.chapterIndex,
      chapter_title: vars.chapterTitle,
      is_golden_three: isGoldenThree ? 'true' : 'false',
      golden_three_hint: isGoldenThree
        ? '（黄金三章留存关键期：请对开篇压迫感与前三章留存欲从严打分！）'
        : '',
      prev_chapter_summary: vars.prevChapterSummary.trim() || '（开篇首章，无前情）',
      draft_prose: vars.draftProse
    })
  };
}
