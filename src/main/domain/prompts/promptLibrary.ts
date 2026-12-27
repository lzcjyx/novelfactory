import type {
  AgentRole,
  PromptLibraryEntryView,
  PromptPresetId,
  PromptTemplateKey,
  PromptTemplateRecord
} from '@shared/types/domain';
import {
  BETA_READER_SYSTEM,
  BETA_READER_USER,
  P1_SYSTEM,
  P1_USER,
  P2_SYSTEM,
  P2_USER,
  P3_SYSTEM,
  P3_USER,
  P4_SYSTEM,
  P4_USER,
  P5_SYSTEM,
  P5_USER,
  P6_SYSTEM,
  P6_USER
} from './novelPrompts';

export interface BuiltinPromptDefinition {
  promptKey: PromptTemplateKey;
  title: string;
  role: AgentRole | 'beta_reader';
  description: string;
  systemTemplate: string;
  userTemplate: string;
  variables: string[];
  stableSystemVariables: string[];
}

export function extractTemplateVariables(template: string): string[] {
  const vars = new Set<string>();
  const re = /\{\{([a-zA-Z0-9_]+)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(template)) !== null) {
    if (match[1]) {
      vars.add(match[1]);
    }
  }
  return [...vars];
}

export const BUILTIN_PROMPT_DEFINITIONS: Record<
  PromptTemplateKey,
  BuiltinPromptDefinition
> = {
  architect_world_and_master_outline: {
    promptKey: 'architect_world_and_master_outline',
    title: '世界观与全书总纲策划',
    role: 'architect',
    description: '生成世界底层硬规则、核心角色与多卷总纲蓝图。',
    systemTemplate: P1_SYSTEM,
    userTemplate: P1_USER,
    variables: extractTemplateVariables(P1_USER),
    stableSystemVariables: extractTemplateVariables(P1_SYSTEM)
  },
  architect_volume_and_chapter_arcs: {
    promptKey: 'architect_volume_and_chapter_arcs',
    title: '卷纲拆解与批章细纲',
    role: 'architect',
    description: '结合前情摘要、角色动机与波浪节奏拆解单章细纲。',
    systemTemplate: P2_SYSTEM,
    userTemplate: P2_USER,
    variables: extractTemplateVariables(P2_USER),
    stableSystemVariables: extractTemplateVariables(P2_SYSTEM)
  },
  chapter_beat_planner: {
    promptKey: 'chapter_beat_planner',
    title: '章节节拍编排器',
    role: 'planner',
    description: '将单章细纲拆分为 3–7 个高戏剧承载力场景节拍。',
    systemTemplate: P3_SYSTEM,
    userTemplate: P3_USER,
    variables: extractTemplateVariables(P3_USER),
    stableSystemVariables: extractTemplateVariables(P3_SYSTEM)
  },
  prose_scene_writer: {
    promptKey: 'prose_scene_writer',
    title: '正文执笔作家',
    role: 'writer',
    description: '稳定前缀（System）跨节拍/扩写/局部修补复用以命中 Prompt Cache。',
    systemTemplate: P4_SYSTEM,
    userTemplate: P4_USER,
    variables: extractTemplateVariables(P4_USER),
    stableSystemVariables: extractTemplateVariables(P4_SYSTEM)
  },
  consistency_and_style_critic: {
    promptKey: 'consistency_and_style_critic',
    title: '总编质检审计官',
    role: 'critic',
    description: '硬核审计世界观吃书、OOC、信息差穿帮与 AI 套话。',
    systemTemplate: P5_SYSTEM,
    userTemplate: P5_USER,
    variables: extractTemplateVariables(P5_USER),
    stableSystemVariables: extractTemplateVariables(P5_SYSTEM)
  },
  post_chapter_state_extractor: {
    promptKey: 'post_chapter_state_extractor',
    title: '章后状态增量抽取器',
    role: 'extractor',
    description: '提取角色快照变化、时间线、伏笔进度、新角色草稿与待审词条。',
    systemTemplate: P6_SYSTEM,
    userTemplate: P6_USER,
    variables: extractTemplateVariables(P6_USER),
    stableSystemVariables: extractTemplateVariables(P6_SYSTEM)
  },
  beta_reader_review: {
    promptKey: 'beta_reader_review',
    title: '商业追读力试读官',
    role: 'beta_reader',
    description: '从真实网文读者视角评估抓力、期待感、爽点密度与章末钩子。',
    systemTemplate: BETA_READER_SYSTEM,
    userTemplate: BETA_READER_USER,
    variables: extractTemplateVariables(BETA_READER_USER),
    stableSystemVariables: extractTemplateVariables(BETA_READER_SYSTEM)
  }
};

export const PROMPT_KEY_ORDER: readonly PromptTemplateKey[] = [
  'prose_scene_writer',
  'chapter_beat_planner',
  'consistency_and_style_critic',
  'beta_reader_review',
  'post_chapter_state_extractor',
  'architect_volume_and_chapter_arcs',
  'architect_world_and_master_outline'
];

export interface PromptPresetDefinition {
  id: PromptPresetId;
  label: string;
  description: string;
  systemAddenda: Partial<Record<PromptTemplateKey, string>>;
}

export const PROMPT_PRESETS: Record<PromptPresetId, PromptPresetDefinition> = {
  baseline: {
    id: 'baseline',
    label: '通用均衡（内置）',
    description: '平衡叙事质感、人物逻辑与商业节奏，适合多数题材。',
    systemAddenda: {}
  },
  qidian_heavy: {
    id: 'qidian_heavy',
    label: '起点厚重 / 硬核慢热',
    description: '强调势力利益博弈、修炼/规则代价、克制文风与长线草蛇灰线。',
    systemAddenda: {
      prose_scene_writer:
        '【起点厚重预设加成】叙述克制沉稳、注重器物/制度/地理质感；博弈交锋讲究筹码与代价，绝不强行降智打脸；长短句错落，营造厚实的世界真实感。',
      chapter_beat_planner:
        '【起点厚重预设加成】每个节拍优先建立利益逻辑、信息差与制度阻力，允许适当蓄力铺垫，但每节拍结尾必须形成局部状态变化或新悬念。',
      beta_reader_review:
        '【平台口味标尺：起点】高权重看重设定自洽、智商在线的博弈感、长线期待与代价兑现。'
    }
  },
  fanqie_fast: {
    id: 'fanqie_fast',
    label: '番茄爽文 / 强冲突快节奏',
    description: '前 300 字直接进冲突，短段快切适配手机端，高频情绪与悬念回报。',
    systemAddenda: {
      prose_scene_writer:
        '【番茄快节奏预设加成】多用短句与 1–3 句短自然段（适配手机滑屏）；开篇直切冲突动作或反差台词；情绪与打脸反馈直接利落，减少慢热环境铺陈与冗长心理独白。',
      chapter_beat_planner:
        '【番茄快节奏预设加成】提高节奏密度，避免连续超过 1 个低冲突过渡节拍；确保本章至少包含 1 次明确的小反转/爽点兑现与强悬念章末钩子。',
      beta_reader_review:
        '【平台口味标尺：番茄】严苛惩罚慢热说明文、大段景物铺陈与弱钩子，高权重看重前 300 字抓力、情绪爽感与滑屏顺畅度。'
    }
  },
  jinjiang_emotion: {
    id: 'jinjiang_emotion',
    label: '晋江群像 / 细腻情感拉扯',
    description: '聚焦微表情、潜台词推拉、角色反差萌与高情绪颗粒度互动。',
    systemAddenda: {
      prose_scene_writer:
        '【晋江情感预设加成】极致刻画眼神、停顿、肢体距离与言不由衷的潜台词；让情感升温或裂痕从具体小动作中自然渗出，严禁直白总结“她爱上了他”或套话煽情。',
      chapter_beat_planner:
        '【晋江情感预设加成】在外部事件推进的同时明确“情绪暗流曲线”与关系试探点，确保核心对手戏拥有足够对白回合与呼吸感。',
      beta_reader_review:
        '【平台口味标尺：晋江】高权重看重人物魅力辨识度、对手戏张力、潜台词拉扯与情绪兑现，轻度容忍慢节奏日常。'
    }
  }
};

export const PROMPT_PRESET_LIST: readonly PromptPresetDefinition[] = [
  PROMPT_PRESETS.baseline,
  PROMPT_PRESETS.qidian_heavy,
  PROMPT_PRESETS.fanqie_fast,
  PROMPT_PRESETS.jinjiang_emotion
];

export function buildPresetTemplate(
  promptKey: PromptTemplateKey,
  presetId: PromptPresetId
): { systemTemplate: string; userTemplate: string } {
  const def = BUILTIN_PROMPT_DEFINITIONS[promptKey];
  const addendum = PROMPT_PRESETS[presetId].systemAddenda[promptKey];
  return {
    systemTemplate: addendum ? `${def.systemTemplate}\n\n${addendum}` : def.systemTemplate,
    userTemplate: def.userTemplate
  };
}

export function validatePromptTemplate(
  promptKey: PromptTemplateKey,
  systemTemplate: string,
  userTemplate: string
): {
  valid: boolean;
  unknownSystemVars: string[];
  unknownUserVars: string[];
  missingUserVars: string[];
} {
  const def = BUILTIN_PROMPT_DEFINITIONS[promptKey];
  const allowedSys = new Set(def.stableSystemVariables);
  const allowedUser = new Set(def.variables);

  const usedSys = extractTemplateVariables(systemTemplate);
  const usedUser = extractTemplateVariables(userTemplate);

  const unknownSystemVars = usedSys.filter((v) => !allowedSys.has(v));
  const unknownUserVars = usedUser.filter((v) => !allowedUser.has(v));
  const missingUserVars = def.variables.filter((v) => !usedUser.includes(v));

  return {
    valid: unknownSystemVars.length === 0 && unknownUserVars.length === 0,
    unknownSystemVars,
    unknownUserVars,
    missingUserVars
  };
}

export function buildBuiltinRecord(
  promptKey: PromptTemplateKey
): PromptTemplateRecord {
  const def = BUILTIN_PROMPT_DEFINITIONS[promptKey];
  return {
    promptKey,
    scope: 'builtin',
    presetId: 'baseline',
    systemTemplate: def.systemTemplate,
    userTemplate: def.userTemplate,
    versionNo: 0,
    note: '内置默认基线（只读）',
    updatedAt: 0
  };
}

export function buildPromptLibraryViews(params: {
  globalOverrides: ReadonlyMap<PromptTemplateKey, PromptTemplateRecord>;
  bookOverrides?: ReadonlyMap<PromptTemplateKey, PromptTemplateRecord>;
}): PromptLibraryEntryView[] {
  return PROMPT_KEY_ORDER.map((promptKey) => {
    const def = BUILTIN_PROMPT_DEFINITIONS[promptKey];
    const builtin = buildBuiltinRecord(promptKey);
    const globalRec = params.globalOverrides.get(promptKey) ?? null;
    const bookRec = params.bookOverrides?.get(promptKey) ?? null;
    const active = bookRec ?? globalRec ?? builtin;
    return {
      promptKey,
      title: def.title,
      role: def.role,
      description: def.description,
      variables: def.variables,
      stableSystemVariables: def.stableSystemVariables,
      active,
      builtin,
      hasGlobalOverride: Boolean(globalRec),
      hasBookOverride: Boolean(bookRec)
    };
  });
}
