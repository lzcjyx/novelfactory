import type { GenrePresetId, PovMode } from '../types/domain';

export interface GenrePreset {
  id: GenrePresetId;
  label: string;
  defaultPov: PovMode;
  defaultChapterWords: number;
  pacingNotes: string;
}

export const DEFAULT_TARGET_CHAPTER_WORDS = 5500;
export const LONG_CHAPTER_WORD_THRESHOLD = 5000;

export const GENRE_PRESETS: Record<GenrePresetId, GenrePreset> = {
  cn_xuanhuan: {
    id: 'cn_xuanhuan',
    label: '东方玄幻 / 仙侠升级',
    defaultPov: 'third_limited',
    defaultChapterWords: 5500,
    pacingNotes: '强调境界阶梯、宗门/势力利益博弈、资源代价与章末钩子。'
  },
  cn_urban: {
    id: 'cn_urban',
    label: '都市异能 / 职场商战',
    defaultPov: 'third_limited',
    defaultChapterWords: 5200,
    pacingNotes: '注重生活质感、社会规则约束、信息差反转与快节奏冲突。'
  },
  scifi: {
    id: 'scifi',
    label: '硬核科幻 / 星际史诗',
    defaultPov: 'third_limited',
    defaultChapterWords: 6000,
    pacingNotes: '严格遵循物理与科技树代价边界，保持宏大世界尺度与推演感。'
  },
  mystery: {
    id: 'mystery',
    label: '悬疑推理 / 刑侦诡秘',
    defaultPov: 'third_limited',
    defaultChapterWords: 5200,
    pacingNotes: '严格管控视角信息差、伏笔时间线锚点与物理线索闭环。'
  },
  cn_romance: {
    id: 'cn_romance',
    label: '言情群像 / 世情长卷',
    defaultPov: 'third_limited',
    defaultChapterWords: 5200,
    pacingNotes: '侧重人物微表情、潜台词拉扯、情感好感度渐进演化。'
  }
};

export const DEFAULT_BANNED_AI_PHRASES: readonly string[] = [
  '嘴角勾起一抹弧度',
  '眼神微眯',
  '空气仿佛凝固了',
  '深吸了一口气',
  '眼中闪过一丝不易察觉的',
  '嘴角微微上扬',
  '心中暗自盘算',
  '一场更大的风暴正在酝酿',
  '他终于明白了',
  '宛如一头蓄势待发的猎豹'
];
