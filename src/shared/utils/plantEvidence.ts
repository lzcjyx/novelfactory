import type { ChapterForeshadowingAction } from '@shared/types/domain';

export interface PlantTask {
  title: string;
  note: string;
  requiredTerms: string[];
}

export interface PlantEvidence {
  title: string;
  status: 'manual' | 'matched' | 'missing';
  matchedTerms: string[];
  missingTerms: string[];
}

/** Only an explicit note opts into literal checks. A title may describe a hidden answer. */
export function getPlantTasks(actions: readonly ChapterForeshadowingAction[]): PlantTask[] {
  return actions.filter((a) => a.action === 'plant').map(({ title, note }) => {
    const required = new Set<string>();
    const instruction = (note ?? '').replace(
      /\[必现\s*[:：]([^\[\]\r\n]+)\]|【必现\s*[:：]([^【】\r\n]+)】/gu,
      (_match, square: string | undefined, wide: string | undefined) => {
        for (const token of (square ?? wide ?? '').split(/[、,，]/u)) {
          if (token.trim()) required.add(token.trim());
        }
        return ' ';
      }
    );
    return { title, note: instruction.trim(), requiredTerms: [...required] };
  });
}

export function plantBodyLines(prose: string): string[] {
  return prose.split(/\r?\n/u).map((line) => line.trim()).filter((line) =>
    line && !/^#{1,6}(?:\s|$)/u.test(line) &&
    !/^第[零〇一二三四五六七八九十百千万两\d]+章(?:[\s:：《]|$)/u.test(line)
  );
}

/** Evidence is lexical, not proof that a clue was understood, resolved or even true. */
export function checkPlantEvidence(tasks: readonly PlantTask[], prose: string): PlantEvidence[] {
  if (!tasks.length) return [];
  const body = plantBodyLines(prose).join('\n');
  return tasks.map(({ title, requiredTerms }) => {
    const matchedTerms = requiredTerms.filter((term) => body.includes(term));
    const missingTerms = requiredTerms.filter((term) => !body.includes(term));
    return {
      title, matchedTerms, missingTerms,
      status: !requiredTerms.length ? 'manual' : missingTerms.length ? 'missing' : 'matched'
    };
  });
}
