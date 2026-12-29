import type { ChapterVersionSource, PartialRewriteMode } from '@shared/types/domain';

export const REWRITE_MODE_OPTIONS: ReadonlyArray<{
  id: PartialRewriteMode;
  shortLabel: string;
  label: string;
}> = [
  { id: 'polish', shortLabel: '去 AI 味', label: '去 AI 味精修' },
  { id: 'expand', shortLabel: '扩写', label: '扩写细节' },
  { id: 'tighten', shortLabel: '压缩节奏', label: '压缩节奏' },
  { id: 'vivid', shortLabel: '画面感', label: '增强画面感' },
  { id: 'rewrite', shortLabel: '自定义', label: '自定义指令' }
];

export const SOURCE_LABELS: Record<ChapterVersionSource, string> = {
  ai_initial: 'AI 初稿',
  critic_rewrite: 'Critic 返修',
  human_edit: '人工修订',
  partial_regen: '划词重写'
};

export interface ProseSelectionState {
  start: number;
  end: number;
  text: string;
  anchor: { top: number; left: number };
}

export function measureSelectionAnchor(
  textarea: HTMLTextAreaElement,
  container: HTMLElement,
  charIndex: number
): { top: number; left: number } {
  const mirror = document.createElement('div');
  const style = window.getComputedStyle(textarea);
  const props = [
    'boxSizing',
    'width',
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft',
    'borderTopWidth',
    'borderRightWidth',
    'borderBottomWidth',
    'borderLeftWidth',
    'fontFamily',
    'fontSize',
    'fontWeight',
    'fontStyle',
    'letterSpacing',
    'lineHeight',
    'textTransform',
    'wordBreak',
    'overflowWrap'
  ] as const;
  mirror.style.position = 'fixed';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.top = '-9999px';
  mirror.style.left = '-9999px';
  for (const prop of props) {
    mirror.style[prop] = style[prop];
  }
  mirror.textContent = textarea.value.slice(0, charIndex);
  const marker = document.createElement('span');
  marker.textContent = textarea.value.slice(charIndex, charIndex + 1) || '\u200b';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);

  const markerTop = marker.offsetTop - textarea.scrollTop;
  const markerLeft = marker.offsetLeft - textarea.scrollLeft;
  document.body.removeChild(mirror);

  const taRect = textarea.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  const rawTop = taRect.top - cRect.top + markerTop;
  const rawLeft = taRect.left - cRect.left + markerLeft;
  return {
    top: Math.max(10, Math.min(cRect.height - 56, rawTop - 48)),
    left: Math.max(12, Math.min(Math.max(12, cRect.width - 470), rawLeft - 24))
  };
}

export function splitProseSentences(
  text: string
): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  const regex = /[^。！？；\n]+[。！？；]?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const offset = raw.indexOf(trimmed);
    out.push({
      text: trimmed,
      start: match.index + offset,
      end: match.index + offset + trimmed.length
    });
  }
  return out;
}
