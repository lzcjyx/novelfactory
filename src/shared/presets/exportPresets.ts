import type { ExportPlatformPreset } from '../types/domain';

export interface ExportPlatformPresetDefinition {
  id: ExportPlatformPreset;
  label: string;
  description: string;
  chapterTitleTemplate: (chapterIndex: number, title: string) => string;
  defaultIndentParagraphs: boolean;
  blankLineBetweenParagraphs: boolean;
  chapterDivider: string | null;
  mobileLongParaChars?: number;
}

export const EXPORT_PLATFORM_PRESETS: Record<
  ExportPlatformPreset,
  ExportPlatformPresetDefinition
> = {
  standard: {
    id: 'standard',
    label: '通用精排',
    description: '标准章名、段首两格全角缩进、段间空一行。',
    chapterTitleTemplate: (idx, title) => `第${idx}章 ${title}`,
    defaultIndentParagraphs: true,
    blankLineBetweenParagraphs: true,
    chapterDivider: null
  },
  qidian: {
    id: 'qidian',
    label: '起点风格',
    description: '紧凑章名、段首两格全角缩进、段间空一行，适合 PC/App 双端。',
    chapterTitleTemplate: (idx, title) => `第${idx}章 ${title}`,
    defaultIndentParagraphs: true,
    blankLineBetweenParagraphs: true,
    chapterDivider: null
  },
  fanqie: {
    id: 'fanqie',
    label: '番茄风格',
    description: '无段首缩进、段间空一行，契合手机端快节奏滑屏阅读。',
    chapterTitleTemplate: (idx, title) => `第${idx}章 ${title}`,
    defaultIndentParagraphs: false,
    blankLineBetweenParagraphs: true,
    chapterDivider: null,
    mobileLongParaChars: 350
  },
  jinjiang: {
    id: 'jinjiang',
    label: '晋江风格',
    description: '章号留白、段首两格全角缩进、紧凑换行与细分隔线。',
    chapterTitleTemplate: (idx, title) => `第 ${idx} 章 ${title}`,
    defaultIndentParagraphs: true,
    blankLineBetweenParagraphs: false,
    chapterDivider: '————————————'
  }
};

export const EXPORT_PLATFORM_PRESET_LIST: readonly ExportPlatformPresetDefinition[] = [
  EXPORT_PLATFORM_PRESETS.standard,
  EXPORT_PLATFORM_PRESETS.qidian,
  EXPORT_PLATFORM_PRESETS.fanqie,
  EXPORT_PLATFORM_PRESETS.jinjiang
];
