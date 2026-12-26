import type { PovMode, StyleGuardReport } from '@shared/types/domain';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { mergeBannedPhrases } from './fewShotBuilder';

export interface StyleGuardInput {
  prose: string;
  povMode: PovMode;
  povCharacterName?: string;
  nonPovCharacterNames?: readonly string[];
  customBannedPhrases?: readonly string[];
  targetChapterWords?: number;
  wordToleranceRatio?: number;
  minWordCount?: number;
}

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['"', '"']
];

const OVERUSED_MODIFIER_MARKERS = [
  '仿佛',
  '宛如',
  '不禁',
  '不由得',
  '微微',
  '缓缓',
  '淡淡',
  '一丝',
  '一抹',
  '死死',
  '骤然',
  '猛地'
] as const;

const MIND_READ_VERBS =
  '(?:心想|心中暗想|心中暗道|暗自盘算|暗自思忖|暗道|暗忖|心里明白|心底冷笑|只觉得)';

export function countProseWords(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/**
 * Replaces quoted dialogue substrings with spaces of equal length so POV scanning
 * ignores dialogue ("我不会屈服") while keeping exact character offsets intact.
 */
export function stripQuotedDialogue(prose: string): string {
  if (!prose) {
    return prose;
  }

  const out: string[] = new Array<string>(prose.length);
  let activePair: readonly [string, string] | null = null;

  for (let i = 0; i < prose.length; i += 1) {
    const ch = prose[i]!;

    if (activePair !== null) {
      out[i] = ch === '\n' ? '\n' : ' ';
      if (ch === activePair[1]) {
        activePair = null;
      } else if (ch === '\n') {
        if (activePair[1] === '"') {
          activePair = null;
        } else {
          // Recover from stray unclosed quotes at line breaks unless next paragraph continues the quote
          let nextStart = i + 1;
          while (
            nextStart < prose.length &&
            (prose[nextStart] === '\r' ||
              prose[nextStart] === '\n' ||
              prose[nextStart] === ' ' ||
              prose[nextStart] === '\t')
          ) {
            nextStart += 1;
          }
          const nextLineEnd = prose.indexOf('\n', nextStart);
          const nextLine =
            nextLineEnd === -1
              ? prose.slice(nextStart)
              : prose.slice(nextStart, nextLineEnd);
          const closeIdx = nextLine.indexOf(activePair[1]);
          const reopenIdx = nextLine.indexOf(activePair[0]);
          const continuesWithoutReopen =
            closeIdx !== -1 && (reopenIdx === -1 || closeIdx < reopenIdx);
          if (!continuesWithoutReopen) {
            activePair = null;
          }
        }
      }
      continue;
    }

    const pair = QUOTE_PAIRS.find(([open]) => open === ch);
    if (pair) {
      activePair = pair;
      out[i] = ' ';
    } else {
      out[i] = ch;
    }
  }

  return out.join('');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractParagraphOpener(
  paragraph: string,
  knownNames: readonly string[]
): string | null {
  const trimmed = paragraph.trim();
  if (!trimmed) {
    return null;
  }

  // Skip dialogue-only lines
  if (/^[“「『"']/.test(trimmed)) {
    return null;
  }

  for (const name of knownNames) {
    const clean = name.trim();
    if (clean && trimmed.startsWith(clean)) {
      return clean;
    }
  }

  const lead = trimmed.match(/^([他她它我]|[\u4e00-\u9fff]{2})/);
  return lead ? lead[1]! : null;
}

function scanBannedPhrases(
  prose: string,
  bannedPhrases: readonly string[]
): StyleGuardReport['bannedPhraseHits'] {
  const hits: StyleGuardReport['bannedPhraseHits'] = [];
  const lowerProse = prose.toLowerCase();

  for (const phrase of bannedPhrases) {
    const clean = phrase.trim();
    if (!clean) {
      continue;
    }

    const needle = clean.toLowerCase();
    const positions: number[] = [];
    let startAt = 0;

    while (startAt < lowerProse.length) {
      const idx = lowerProse.indexOf(needle, startAt);
      if (idx === -1) {
        break;
      }
      positions.push(idx);
      startAt = idx + needle.length;
    }

    if (positions.length > 0) {
      hits.push({
        phrase: clean,
        count: positions.length,
        positions
      });
    }
  }

  return hits;
}

function scanPovConsistency(
  prose: string,
  narrationOnly: string,
  input: StyleGuardInput
): StyleGuardReport['povIssues'] {
  const issues: StyleGuardReport['povIssues'] = [];

  if (input.povMode === 'third_limited' || input.povMode === 'third_omniscient') {
    const firstPersonRe =
      /(?<![自忘敌无舍非你彼唯本真小大超物])(我(?:们|的|心里|心中|心头|心底|暗想|暗道|暗忖|不禁|不由|只觉|觉得|看到|听到|看|听|发现|知道|以为|明白|想|要|能|会|可|没|只|用|挥|拔|握|取|拿|起身|转身|站|走|伸|吸|皱眉|冷笑|冷冷|点头|摇头|低头|抬头|抬手|抬眼|说|道|问|叹|笑|怒|怕|竟|忽|猛|已|将|必|倒|一|愣|正|刚|才|便|就|却|也|还|把|被|从|在|向|望|盯|对))/g;

    for (const match of narrationOnly.matchAll(firstPersonRe)) {
      const token = match[1] ?? match[0];
      const pos = match.index ?? 0;
      const excerpt = prose
        .slice(Math.max(0, pos - 8), Math.min(prose.length, pos + 20))
        .replace(/\s+/g, ' ')
        .trim();
      issues.push({
        kind: 'first_person_leak',
        excerpt,
        position: pos,
        message: `第三人称叙述中疑似混入第一人称“${token}”：${excerpt}`
      });
    }

    const secondPersonRe =
      /(?<![自为你对向从给让])(你(?:们|的|心里|心中|看到|听到|看|听|知道|必须|竟然|忽然|冷笑|冷冷|觉得|不由|不禁|只觉|以为|明白|转身|低头|抬头|说|道|问|也|便|就))/g;
    for (const match of narrationOnly.matchAll(secondPersonRe)) {
      const token = match[1] ?? match[0];
      const pos = match.index ?? 0;
      const excerpt = prose
        .slice(Math.max(0, pos - 8), Math.min(prose.length, pos + 20))
        .replace(/\s+/g, ' ')
        .trim();
      issues.push({
        kind: 'second_person_leak',
        excerpt,
        position: pos,
        message: `第三人称叙述中疑似混入第二人称“${token}”：${excerpt}`
      });
    }
  }

  if (
    (input.povMode === 'third_limited' || input.povMode === 'first_person') &&
    input.nonPovCharacterNames &&
    input.nonPovCharacterNames.length > 0
  ) {
    const povName = input.povCharacterName?.trim();
    const names = input.nonPovCharacterNames
      .map((n) => n.trim())
      .filter((n) => n.length > 0 && n !== povName);

    if (names.length > 0) {
      const escapedNames = names.map(escapeRegExp).join('|');
      const mindReadRe = new RegExp(
        `(?:${escapedNames})[^。！？；\\n]{0,20}${MIND_READ_VERBS}`,
        'g'
      );
      for (const match of narrationOnly.matchAll(mindReadRe)) {
        if (povName && match[0].includes(povName)) {
          continue;
        }
        const pos = match.index ?? 0;
        const excerpt = prose
          .slice(Math.max(0, pos - 4), Math.min(prose.length, pos + match[0].length + 8))
          .replace(/\s+/g, ' ')
          .trim();
        issues.push({
          kind: 'omniscient_mind_read',
          excerpt,
          position: pos,
          message: `视角越界：在${input.povMode}视角下直接描写他人内心活动${formatCornerQuotedTitle(match[0])}`
        });
      }
    }
  }

  return issues;
}

function scanRepetitions(
  prose: string,
  knownNames: readonly string[]
): StyleGuardReport['repetitionIssues'] {
  const issues: StyleGuardReport['repetitionIssues'] = [];

  // 1. Consecutive >= 3 paragraphs starting with identical subject/opener
  const paragraphs = prose
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  let runOpener: string | null = null;
  let runCount = 0;

  const flushOpenerRun = () => {
    if (runOpener && runCount >= 3) {
      issues.push({
        kind: 'consecutive_paragraph_openers',
        token: runOpener,
        count: runCount,
        message: `连续 ${runCount} 个自然段以相同主语/开头“${runOpener}”起笔`
      });
    }
  };

  for (const para of paragraphs) {
    const opener = extractParagraphOpener(para, knownNames);
    if (opener && opener === runOpener) {
      runCount += 1;
    } else {
      flushOpenerRun();
      runOpener = opener;
      runCount = opener ? 1 : 0;
    }
  }
  flushOpenerRun();

  // 2. Repeated sentence endings (e.g. "了起来。" / "说道。" / "……了。")
  const sentences = prose
    .split(/[。！？]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4);

  if (sentences.length >= 5) {
    const endingCounts = new Map<string, number>();
    for (const sentence of sentences) {
      const cjkTail = sentence.match(/([\u4e00-\u9fff]{2,3})$/);
      if (cjkTail?.[1]) {
        const ending = cjkTail[1];
        endingCounts.set(ending, (endingCounts.get(ending) ?? 0) + 1);
      }
    }

    for (const [ending, count] of endingCounts.entries()) {
      const ratio = count / sentences.length;
      const thresholdMet =
        sentences.length >= 15
          ? count >= 6 && ratio >= 0.15
          : count >= 4 && ratio >= 0.35;
      if (thresholdMet) {
        issues.push({
          kind: 'repeated_sentence_endings',
          token: ending,
          count,
          message: `句末收尾“${ending}”高频重复出现 ${count} 次（占比 ${Math.round(ratio * 100)}%）`
        });
      }
    }
  }

  // 3. Overused AI filler modifiers
  const nonWsLen = Math.max(1, countProseWords(prose));
  for (const marker of OVERUSED_MODIFIER_MARKERS) {
    const matches = prose.match(new RegExp(escapeRegExp(marker), 'g'));
    const count = matches?.length ?? 0;
    const perThousandChars = (count / nonWsLen) * 1000;
    if (
      (count >= 5 && perThousandChars >= 2.5) ||
      (nonWsLen >= 4500 && count >= 8)
    ) {
      issues.push({
        kind: 'repeated_phrase',
        token: marker,
        count,
        message: `套话修饰词“${marker}”在本章出现 ${count} 次，建议替换削减`
      });
    }
  }

  return issues;
}

export function analyzeStyle(input: StyleGuardInput): StyleGuardReport {
  const bannedPhrases = mergeBannedPhrases(input.customBannedPhrases);
  const wordCount = countProseWords(input.prose);
  const narrationOnly = stripQuotedDialogue(input.prose);

  const bannedPhraseHits = scanBannedPhrases(input.prose, bannedPhrases);
  const povIssues = scanPovConsistency(input.prose, narrationOnly, input);

  const knownNames = [
    ...(input.povCharacterName ? [input.povCharacterName] : []),
    ...(input.nonPovCharacterNames ?? [])
  ];
  const repetitionIssues = scanRepetitions(input.prose, knownNames);

  let wordCountDeviation: StyleGuardReport['wordCountDeviation'];
  if (input.targetChapterWords !== undefined && input.targetChapterWords > 0) {
    const tolerance = input.wordToleranceRatio ?? 0.25;
    const ratioDelta =
      (wordCount - input.targetChapterWords) / input.targetChapterWords;
    const belowHardMin =
      input.minWordCount !== undefined &&
      input.minWordCount > 0 &&
      wordCount < input.minWordCount;
    wordCountDeviation = {
      targetWords: input.targetChapterWords,
      actualWords: wordCount,
      ratioDelta: Number(ratioDelta.toFixed(4)),
      withinTolerance: Math.abs(ratioDelta) <= tolerance && !belowHardMin
    };
  } else if (input.minWordCount !== undefined && input.minWordCount > 0) {
    const ratioDelta = (wordCount - input.minWordCount) / input.minWordCount;
    wordCountDeviation = {
      targetWords: input.minWordCount,
      actualWords: wordCount,
      ratioDelta: Number(ratioDelta.toFixed(4)),
      withinTolerance: wordCount >= input.minWordCount
    };
  }

  const warnings: string[] = [];
  for (const hit of bannedPhraseHits) {
    warnings.push(`命中禁词黑名单${formatCornerQuotedTitle(hit.phrase)}${hit.count} 次`);
  }
  for (const issue of povIssues) {
    warnings.push(issue.message);
  }
  for (const rep of repetitionIssues) {
    warnings.push(rep.message);
  }
  if (
    input.minWordCount !== undefined &&
    input.minWordCount > 0 &&
    wordCount < input.minWordCount
  ) {
    warnings.push(
      `字数未达硬性下限：实际 ${wordCount} 字，最低要求 ${input.minWordCount} 字（尚缺 ${input.minWordCount - wordCount} 字）`
    );
  } else if (wordCountDeviation && !wordCountDeviation.withinTolerance) {
    const pct = Math.round(wordCountDeviation.ratioDelta * 100);
    warnings.push(
      `字数偏差超限：实际 ${wordCountDeviation.actualWords} 字，目标 ${wordCountDeviation.targetWords} 字（偏差 ${pct > 0 ? `+${pct}` : pct}%）`
    );
  }

  const passed =
    bannedPhraseHits.length === 0 &&
    povIssues.length === 0 &&
    (wordCountDeviation?.withinTolerance ?? true);

  return {
    passed,
    wordCount,
    bannedPhraseHits,
    povIssues,
    repetitionIssues,
    ...(wordCountDeviation ? { wordCountDeviation } : {}),
    warnings
  };
}
