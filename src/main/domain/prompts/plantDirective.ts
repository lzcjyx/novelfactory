import { checkPlantEvidence, type PlantTask } from '@shared/utils/plantEvidence';

export interface PlantSegment {
  priorProse: string;
  last: boolean;
}

export function buildPlantDirective(tasks: readonly PlantTask[] = [], segment?: PlantSegment): string {
  const evidence = checkPlantEvidence(tasks, segment?.priorProse ?? '');
  const lines: string[] = [];
  for (const [i, task] of tasks.entries()) {
    const { status, missingTerms } = evidence[i]!;
    if (status === 'matched') continue;
    // Without literal anchors there is no reliable way to detect a paraphrased clue.
    if (status === 'manual' && segment?.priorProse) continue;
    const terms = missingTerms.length ? `；正文须逐一写出原词：${missingTerms.join('、')}` : '';
    lines.push(`- 《${task.title}》${task.note ? `：${task.note}` : ''}${terms}`);
  }
  if (!lines.length) return '';
  return [
    '【本章埋设任务（计划，并非已发生的事实）】',
    '通过视角人物可感知的细节自然埋下线索；标题仅供辨认，不要照抄、重复埋设或提前揭晓谜底。',
    segment && (segment.last ? '本章最后一拍，须补齐尚缺的原词。' : '按节拍安排落笔，不要抢写后续场景。'),
    ...lines
  ].filter(Boolean).join('\n');
}

/** A patch/expansion must not import obligations that belong to a different passage. */
export function buildPlantRetention(tasks: readonly PlantTask[] = [], passage: string): string {
  const terms = new Set(checkPlantEvidence(tasks, passage).flatMap((e) => e.matchedTerms));
  return terms.size ? `【保留本段已有伏笔原词】${[...terms].join('、')}` : '';
}
