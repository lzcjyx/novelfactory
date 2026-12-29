import type { GenrePresetId, PovMode } from '@shared/types/domain';
import { formatGenreLabel, formatPovLabel } from './promptFormatters';
import { renderPromptTemplate, type RenderedPromptPair } from './templateRenderer';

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
