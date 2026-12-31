import type { PovMode } from '@shared/types/domain';
import type { CriticIssue } from '@shared/contracts/pipeline';
import type { PlantTask } from '@shared/utils/plantEvidence';
import { buildPlantDirective, buildPlantRetention, type PlantSegment } from './plantDirective';
import { formatPovLabel } from './promptFormatters';
import { renderPromptTemplate, type RenderedPromptPair } from './templateRenderer';

// =============================================================================
// Prompt 4: prose_scene_writer (+ Expansion, Critic Repair & Targeted Patch)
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
  dnaHookProtectionDirective?: string;
  antiMotifDirective?: string;
  antiInfoLeakDirective?: string;
  plantTasks?: readonly PlantTask[];
  plantSegment?: PlantSegment;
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

  if (vars.dnaHookProtectionDirective?.trim()) {
    userPrompt = `${vars.dnaHookProtectionDirective.trim()}\n\n${userPrompt}`;
  }

  if (vars.antiMotifDirective?.trim()) {
    userPrompt = `${vars.antiMotifDirective.trim()}\n\n${userPrompt}`;
  }

  if (vars.antiInfoLeakDirective?.trim()) {
    userPrompt = `${vars.antiInfoLeakDirective.trim()}\n\n${userPrompt}`;
  }

  const plantDirective = buildPlantDirective(vars.plantTasks, vars.plantSegment);
  if (plantDirective) userPrompt = `${plantDirective}\n\n${userPrompt}`;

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
  plantTasks?: readonly PlantTask[];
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
    buildPlantRetention(vars.plantTasks, vars.currentDraft),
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
  plantTasks?: readonly PlantTask[];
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
    buildPlantDirective(vars.plantTasks),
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
  plantTasks?: readonly PlantTask[];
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
    buildPlantRetention(vars.plantTasks, vars.targetText),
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
