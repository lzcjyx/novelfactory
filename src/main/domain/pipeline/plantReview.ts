import type { CriticIssue } from '@shared/contracts/pipeline';
import {
  checkPlantEvidence, plantBodyLines, type PlantEvidence, type PlantTask
} from '@shared/utils/plantEvidence';

// Descriptive fragments may locate a patch, but never count as proof of identity.
function findInsertionQuote(prose: string, task: PlantTask, evidence: PlantEvidence): string {
  let remainder = task.title;
  for (const term of task.requiredTerms) remainder = remainder.replaceAll(term, ' ');
  const hints = remainder.split(/[\s的与和、，]+/u).filter((part) => part.length >= 2);
  const lines = plantBodyLines(prose);
  for (const terms of [evidence.matchedTerms, hints]) {
    const matches = lines.filter((line) => terms.some((term) => line.includes(term)));
    if (matches.length) return matches.length === 1 ? matches[0]! : '';
  }
  return '';
}

export function reviewPlants(tasks: readonly PlantTask[], prose: string) {
  const evidence = checkPlantEvidence(tasks, prose);
  const issues: CriticIssue[] = [];
  for (const [index, row] of evidence.entries()) {
    if (row.status !== 'missing') continue;
    const task = tasks[index]!;
    const missing = row.missingTerms.join('、');
    issues.push({
      severity: 'critical', category: 'foreshadowing',
      quote: findInsertionQuote(prose, task, row),
      explanation: `本章伏笔《${task.title}》缺少指定原词：${missing}。`,
      fix_instruction: `在合适的动作或观察中自然补入原词「${missing}」，保留已写线索，不要提前揭底。${task.note}`
    });
  }
  return { evidence, issues };
}
