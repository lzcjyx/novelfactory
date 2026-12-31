import type { CriticIssue } from '@shared/contracts/pipeline';
import { countProseWords } from '@main/domain/style/styleGuard';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';

export interface ParagraphSpan {
  index: number;
  start: number;
  end: number;
  text: string;
  wordCount: number;
}

export interface TargetedRepairHunk {
  hunkIndex: number;
  startParaIdx: number;
  endParaIdx: number;
  start: number;
  end: number;
  targetText: string;
  targetWords: number;
  beforeContext: string;
  afterContext: string;
  issues: CriticIssue[];
}

export type TargetedRepairPlan =
  | {
      mode: 'targeted_patch';
      hunks: TargetedRepairHunk[];
      totalTargetWords: number;
      unmatchedMinorIssues: CriticIssue[];
    }
  | {
      mode: 'full_rewrite';
      reason: string;
    };

export interface TargetedPatchReplacement {
  start: number;
  end: number;
  replacement: string;
}

const CONTEXT_CODEPOINTS = 500;
const MAX_PATCH_HUNKS = 6;
const MAX_PATCH_COVERAGE_RATIO = 0.55;
const MAX_MATCHED_PARAGRAPHS_PER_ISSUE = 4;

const GLOBAL_QUOTE_START_RE = /^[（(]?\s*(全章|全文|整章|全局)/;
const GLOBAL_QUOTE_CONTENT_RE = /全章实际字数|正文字数严重不足/;
const GLOBAL_INSTRUCTION_RE =
  /正文字数严重不足|扩写至至少|重写全章|重写本章|整章重写|重构全章|重构本章|整篇重写|全篇重写|大幅删减全章|全局调整|调整全章结构|调整本章结构|【硬性篇幅要求】|全章.*(?:重写|重构)|整章.*(?:重写|重构)/;
const LENGTH_ISSUE_RE = /超字数|超出上限|篇幅过长|冗余注水|大幅删减|压缩篇幅|缩减篇幅/;
const MAX_GAP_PARAGRAPH_WORDS_TO_MERGE = 250;
const OUTER_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['"', '"'],
  ['‘', '’'],
  ["'", "'"]
];

function sliceTailCodepoints(text: string, count: number): string {
  const cp = Array.from(text);
  return cp.length > count ? cp.slice(-count).join('') : text;
}

function sliceHeadCodepoints(text: string, count: number): string {
  const cp = Array.from(text);
  return cp.length > count ? cp.slice(0, count).join('') : text;
}

function splitWithSeparatorRegex(prose: string, separatorRe: RegExp): ParagraphSpan[] {
  const spans: ParagraphSpan[] = [];
  const re = new RegExp(separatorRe.source, separatorRe.flags.includes('g') ? separatorRe.flags : `${separatorRe.flags}g`);
  let cursor = 0;

  const pushSlice = (rawStart: number, rawEnd: number): void => {
    const slice = prose.slice(rawStart, rawEnd);
    const leadingWs = slice.match(/^\s*/)?.[0].length ?? 0;
    const trailingWs = slice.match(/\s*$/)?.[0].length ?? 0;
    const start = rawStart + leadingWs;
    const end = rawEnd - trailingWs;
    if (end <= start) {
      return;
    }
    const text = prose.slice(start, end);
    spans.push({
      index: spans.length,
      start,
      end,
      text,
      wordCount: countProseWords(text)
    });
  };

  let match: RegExpExecArray | null;
  while ((match = re.exec(prose)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    pushSlice(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  pushSlice(cursor, prose.length);

  return spans;
}

/**
 * Splits prose into paragraph spans with exact UTF-16 offsets so untouched paragraphs
 * and original newline separators can be preserved byte-for-byte on splice.
 */
export function splitProseIntoParagraphSpans(prose: string): ParagraphSpan[] {
  if (!prose.trim()) {
    return [];
  }
  const blankLineSpans = splitWithSeparatorRegex(prose, /\r?\n[ \t]*\r?\n+/g);
  const singleLineSpans = splitWithSeparatorRegex(prose, /\r?\n/g);
  if (blankLineSpans.length >= 2) {
    const totalWords = blankLineSpans.reduce((acc, s) => acc + s.wordCount, 0);
    const maxSpanWords = blankLineSpans.reduce((max, s) => Math.max(max, s.wordCount), 0);
    if (
      totalWords > 0 &&
      maxSpanWords / totalWords > MAX_PATCH_COVERAGE_RATIO &&
      singleLineSpans.length >= blankLineSpans.length + 2
    ) {
      return singleLineSpans;
    }
    return blankLineSpans;
  }
  return singleLineSpans.length >= 3 ? singleLineSpans : blankLineSpans;
}

function normalizeChar(ch: string): string {
  if (ch === '“' || ch === '”' || ch === '「' || ch === '」' || ch === '『' || ch === '』') {
    return '"';
  }
  if (ch === '‘' || ch === '’') {
    return "'";
  }
  return ch;
}

function normalizeQuoteText(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      continue;
    }
    out += normalizeChar(ch);
  }
  return out;
}

interface NormalizedIndexMap {
  normalized: string;
  rawIndices: number[];
}

function buildNormalizedIndexMap(prose: string): NormalizedIndexMap {
  let normalized = '';
  const rawIndices: number[] = [];
  for (let i = 0; i < prose.length; i += 1) {
    const ch = prose[i]!;
    if (/\s/.test(ch)) {
      continue;
    }
    normalized += normalizeChar(ch);
    rawIndices.push(i);
  }
  return { normalized, rawIndices };
}

function findOverlappingParagraphIndices(
  paragraphs: readonly ParagraphSpan[],
  rawStart: number,
  rawEnd: number
): number[] {
  const hits: number[] = [];
  for (const para of paragraphs) {
    if (para.start < rawEnd && para.end > rawStart) {
      hits.push(para.index);
    }
  }
  return hits;
}

function matchEllipsisFragments(
  paragraphs: readonly ParagraphSpan[],
  rawQuote: string
): number[] {
  const parts = rawQuote
    .split(/…+|\.{3,}/)
    .map((p) => normalizeQuoteText(p))
    .filter((p) => p.length >= 3);

  if (parts.length < 2 && !(parts.length === 1 && parts[0]!.length >= 6)) {
    return [];
  }

  const containsAllInOrder = (text: string): boolean => {
    let cursor = 0;
    for (const part of parts) {
      const idx = text.indexOf(part, cursor);
      if (idx === -1) {
        return false;
      }
      cursor = idx + part.length;
    }
    return true;
  };

  const hits = new Set<number>();
  for (const para of paragraphs) {
    if (containsAllInOrder(normalizeQuoteText(para.text))) {
      hits.add(para.index);
    }
  }
  if (hits.size > 0) {
    return Array.from(hits).sort((a, b) => a - b);
  }

  // Fallback: check adjacent paragraph pairs for quotes straddling a paragraph break.
  for (let i = 0; i < paragraphs.length - 1; i += 1) {
    const pairText = normalizeQuoteText(paragraphs[i]!.text + paragraphs[i + 1]!.text);
    if (containsAllInOrder(pairText)) {
      hits.add(paragraphs[i]!.index);
      hits.add(paragraphs[i + 1]!.index);
    }
  }
  return Array.from(hits).sort((a, b) => a - b);
}

type IssueLocateResult =
  | { status: 'global' }
  | { status: 'unlocated' }
  | { status: 'ambiguous' }
  | { status: 'matched'; indices: number[] };

function unwrapSingleOuterQuotePair(text: string): string | null {
  if (text.length < 2) {
    return null;
  }
  const first = text[0]!;
  const last = text[text.length - 1]!;
  for (const [open, close] of OUTER_QUOTE_PAIRS) {
    if (first === open && last === close) {
      const inner = text.slice(1, -1).trim();
      return normalizeQuoteText(inner).length >= 6 ? inner : null;
    }
  }
  return null;
}

function addNormalizedHits(
  normMap: NormalizedIndexMap,
  paragraphs: readonly ParagraphSpan[],
  normQuote: string,
  hitSet: Set<number>
): void {
  let normFrom = 0;
  while (normFrom <= normMap.normalized.length - normQuote.length) {
    const idx = normMap.normalized.indexOf(normQuote, normFrom);
    if (idx === -1) {
      break;
    }
    const rawStart = normMap.rawIndices[idx]!;
    const rawEnd = normMap.rawIndices[idx + normQuote.length - 1]! + 1;
    for (const pIdx of findOverlappingParagraphIndices(paragraphs, rawStart, rawEnd)) {
      hitSet.add(pIdx);
    }
    normFrom = idx + normQuote.length;
  }
}

function locateIssueParagraphs(
  prose: string,
  normMap: NormalizedIndexMap,
  paragraphs: readonly ParagraphSpan[],
  issue: CriticIssue
): IssueLocateResult {
  const rawQuote = issue.quote.trim();
  if (!rawQuote) {
    return { status: 'unlocated' };
  }
  if (GLOBAL_QUOTE_START_RE.test(rawQuote) || GLOBAL_QUOTE_CONTENT_RE.test(rawQuote)) {
    return { status: 'global' };
  }

  const normQuote = normalizeQuoteText(rawQuote);
  if (normQuote.length < 2) {
    return { status: 'unlocated' };
  }

  const hitSet = new Set<number>();

  // 1. Exact substring match
  let searchFrom = 0;
  while (searchFrom <= prose.length - rawQuote.length) {
    const idx = prose.indexOf(rawQuote, searchFrom);
    if (idx === -1) {
      break;
    }
    for (const pIdx of findOverlappingParagraphIndices(
      paragraphs,
      idx,
      idx + rawQuote.length
    )) {
      hitSet.add(pIdx);
    }
    searchFrom = idx + rawQuote.length;
  }

  // 2. Whitespace- & quote-normalized match (supports cross-paragraph quotes)
  if (hitSet.size === 0) {
    addNormalizedHits(normMap, paragraphs, normQuote, hitSet);
  }

  // 2b. Unwrap a single outer quote pair added by Critic around a narration sentence
  if (hitSet.size === 0) {
    const unwrapped = unwrapSingleOuterQuotePair(rawQuote);
    if (unwrapped) {
      addNormalizedHits(normMap, paragraphs, normalizeQuoteText(unwrapped), hitSet);
    }
  }

  // 3. Ellipsis fragment match (e.g. "前半句……后半句")
  if (hitSet.size === 0 && /…+|\.{3,}/.test(rawQuote)) {
    for (const pIdx of matchEllipsisFragments(paragraphs, rawQuote)) {
      hitSet.add(pIdx);
    }
  }

  // 4. Bounded fuzzy clause fallback for slightly paraphrased/multi-clause Critic quotes
  if (hitSet.size === 0) {
    const clauses = rawQuote
      .split(/[，。！？；：、（）()\[\]【】\r\n]+/)
      .map((s) => normalizeQuoteText(s))
      .filter((s) => s.length >= 8)
      .sort((a, b) => b.length - a.length);
    for (const clause of clauses) {
      const clauseHits = new Set<number>();
      addNormalizedHits(normMap, paragraphs, clause, clauseHits);
      if (clauseHits.size >= 1 && clauseHits.size <= 2) {
        for (const pIdx of clauseHits) hitSet.add(pIdx);
        break;
      }
    }
  }

  const indices = Array.from(hitSet).sort((a, b) => a - b);
  if (indices.length === 0) {
    return { status: 'unlocated' };
  }
  if (normQuote.length < 4 && indices.length > 1) {
    return { status: 'ambiguous' };
  }
  if (indices.length > MAX_MATCHED_PARAGRAPHS_PER_ISSUE) {
    return { status: 'ambiguous' };
  }
  return { status: 'matched', indices };
}

/**
 * Decides whether critic repair can be executed as safe localized paragraph patches
 * or must fall back to a full-chapter rewrite.
 */
export function planTargetedRepair(params: {
  originalDraft: string;
  issues: readonly CriticIssue[];
  overallRepairPrompt: string | null;
  minChapterWords: number;
  maxChapterWords: number;
  softMaxChapterWords?: number;
  prevChapterTailProse?: string;
}): TargetedRepairPlan {
  const originalWords = countProseWords(params.originalDraft);
  if (originalWords < params.minChapterWords) {
    return {
      mode: 'full_rewrite',
      reason: `原稿字数（${originalWords}）低于最低要求（${params.minChapterWords}），需扩写全章`
    };
  }
  const hasLengthComplaint =
    Boolean(params.overallRepairPrompt && LENGTH_ISSUE_RE.test(params.overallRepairPrompt)) ||
    params.issues.some((i) => LENGTH_ISSUE_RE.test(`${i.explanation} ${i.fix_instruction}`));
  const effectiveMaxWords =
    !hasLengthComplaint && params.softMaxChapterWords !== undefined
      ? Math.max(params.maxChapterWords, params.softMaxChapterWords)
      : params.maxChapterWords;
  if (originalWords > effectiveMaxWords) {
    return {
      mode: 'full_rewrite',
      reason: `原稿字数（${originalWords}）超出上限（${effectiveMaxWords}），需收束全章篇幅`
    };
  }
  if (params.issues.length === 0) {
    return {
      mode: 'full_rewrite',
      reason: '无具体逐条问题可精准定位'
    };
  }
  if (params.overallRepairPrompt && GLOBAL_INSTRUCTION_RE.test(params.overallRepairPrompt)) {
    return {
      mode: 'full_rewrite',
      reason: '汇总返修要求涉及全局重写或硬性扩写'
    };
  }

  const paragraphs = splitProseIntoParagraphSpans(params.originalDraft);
  if (paragraphs.length <= 1) {
    return {
      mode: 'full_rewrite',
      reason: '原稿仅含单个段落，直接执行整章返修'
    };
  }

  const normMap = buildNormalizedIndexMap(params.originalDraft);
  const issuesByPara = new Map<number, CriticIssue[]>();
  const unmatchedMinorIssues: CriticIssue[] = [];
  let locatedIssueCount = 0;

  for (const issue of params.issues) {
    if (issue.category === 'foreshadowing' && issue.severity === 'critical' && !issue.quote.trim()) {
      return { mode: 'full_rewrite', reason: '缺少伏笔必现原词，原稿中没有唯一可定位的关联段落' };
    }
    if (
      GLOBAL_INSTRUCTION_RE.test(issue.explanation) ||
      GLOBAL_INSTRUCTION_RE.test(issue.fix_instruction)
    ) {
      return {
        mode: 'full_rewrite',
        reason: '审计意见涉及全章结构或篇幅调整'
      };
    }

    const located = locateIssueParagraphs(params.originalDraft, normMap, paragraphs, issue);
    if (located.status === 'global') {
      return {
        mode: 'full_rewrite',
        reason: '审计意见标记为全章范围问题'
      };
    }
    if (located.status === 'unlocated' || located.status === 'ambiguous') {
      if (issue.severity === 'critical' || issue.severity === 'major') {
        return {
          mode: 'full_rewrite',
          reason:
            located.status === 'ambiguous'
              ? `关键问题引文${formatCornerQuotedTitle(issue.quote.slice(0, 20))}匹配过多或有歧义，无法安全定点`
              : `关键问题引文${formatCornerQuotedTitle(issue.quote.slice(0, 20))}无法精准定位到原稿段落`
        };
      }
      unmatchedMinorIssues.push(issue);
      continue;
    }

    locatedIssueCount += 1;
    for (const paraIdx of located.indices) {
      const list = issuesByPara.get(paraIdx) ?? [];
      list.push(issue);
      issuesByPara.set(paraIdx, list);
    }
  }

  if (locatedIssueCount === 0) {
    return {
      mode: 'full_rewrite',
      reason: '所有问题均无法精准定位到原稿段落'
    };
  }

  // Merge adjacent hits, or 1-paragraph-apart hits only when the intervening paragraph is short,
  // so healthy long paragraphs are never dragged into a patch hunk unnecessarily.
  const targetIndices = Array.from(issuesByPara.keys()).sort((a, b) => a - b);
  const ranges: Array<{ startParaIdx: number; endParaIdx: number }> = [];
  for (const idx of targetIndices) {
    const last = ranges[ranges.length - 1];
    const isAdjacent = last !== undefined && idx === last.endParaIdx + 1;
    const isShortSingleGap =
      last !== undefined &&
      idx === last.endParaIdx + 2 &&
      (paragraphs[idx - 1]?.wordCount ?? Number.POSITIVE_INFINITY) <=
        MAX_GAP_PARAGRAPH_WORDS_TO_MERGE;
    if (last && (isAdjacent || isShortSingleGap)) {
      last.endParaIdx = idx;
    } else {
      ranges.push({ startParaIdx: idx, endParaIdx: idx });
    }
  }

  if (ranges.length > MAX_PATCH_HUNKS) {
    return {
      mode: 'full_rewrite',
      reason: `需修补片段达到 ${ranges.length} 处（超过 ${MAX_PATCH_HUNKS} 处上限），回退为整章返修`
    };
  }

  const hunks: TargetedRepairHunk[] = ranges.map((range, i) => {
    const startPara = paragraphs[range.startParaIdx]!;
    const endPara = paragraphs[range.endParaIdx]!;
    const targetText = params.originalDraft.slice(startPara.start, endPara.end);
    const targetWords = countProseWords(targetText);

    const uniqueIssues = new Set<CriticIssue>();
    for (let p = range.startParaIdx; p <= range.endParaIdx; p += 1) {
      for (const issue of issuesByPara.get(p) ?? []) {
        uniqueIssues.add(issue);
      }
    }

    const beforeRaw =
      range.startParaIdx > 0
        ? params.originalDraft.slice(
            paragraphs[Math.max(0, range.startParaIdx - 2)]!.start,
            paragraphs[range.startParaIdx - 1]!.end
          )
        : (params.prevChapterTailProse ?? '');
    const afterRaw =
      range.endParaIdx < paragraphs.length - 1
        ? params.originalDraft.slice(
            paragraphs[range.endParaIdx + 1]!.start,
            paragraphs[Math.min(paragraphs.length - 1, range.endParaIdx + 2)]!.end
          )
        : '';

    return {
      hunkIndex: i + 1,
      startParaIdx: range.startParaIdx,
      endParaIdx: range.endParaIdx,
      start: startPara.start,
      end: endPara.end,
      targetText,
      targetWords,
      beforeContext: beforeRaw.trim() ? sliceTailCodepoints(beforeRaw.trim(), CONTEXT_CODEPOINTS) : '',
      afterContext: afterRaw.trim() ? sliceHeadCodepoints(afterRaw.trim(), CONTEXT_CODEPOINTS) : '',
      issues: Array.from(uniqueIssues)
    };
  });

  const totalTargetWords = hunks.reduce((acc, h) => acc + h.targetWords, 0);
  if (originalWords > 0 && totalTargetWords / originalWords > MAX_PATCH_COVERAGE_RATIO) {
    const pct = Math.round((totalTargetWords / originalWords) * 100);
    return {
      mode: 'full_rewrite',
      reason: `待修补范围占全章 ${pct}%（超过 55% 阈值），回退为整章返修`
    };
  }

  return {
    mode: 'targeted_patch',
    hunks,
    totalTargetWords,
    unmatchedMinorIssues
  };
}

export function stripOuterCodeFence(text: string, referenceOriginal: string): string {
  const trimmed = text.trim();
  if (referenceOriginal.includes('```')) {
    return trimmed;
  }
  const fenceMatch = trimmed.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/);
  return fenceMatch ? fenceMatch[1]!.trim() : trimmed;
}

function normalizeForEchoCheck(text: string): string {
  return text.replace(/[\s，。！？；：、“”‘’（）()\[\]【】—…·,.!?;:'"`~]+/g, '');
}

function buildCharTrigrams(chars: readonly string[]): Set<string> {
  const grams = new Set<string>();
  for (let i = 0; i <= chars.length - 3; i += 1) {
    grams.add(chars[i]! + chars[i + 1]! + chars[i + 2]!);
  }
  return grams;
}

function computeTrigramContainment(needleChars: readonly string[], haystackChars: readonly string[]): number {
  if (needleChars.length < 3 || haystackChars.length < 3) {
    return 0;
  }
  const needle = buildCharTrigrams(needleChars);
  if (needle.size === 0) {
    return 0;
  }
  const haystack = buildCharTrigrams(haystackChars);
  let hit = 0;
  for (const gram of needle) {
    if (haystack.has(gram)) {
      hit += 1;
    }
  }
  return hit / needle.size;
}

function pickEdgeSentence(text: string, edge: 'before' | 'after'): string {
  const paras = text
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length === 0) {
    return '';
  }
  if (edge === 'before') {
    const lastPara = paras[paras.length - 1]!;
    const sentences = lastPara
      .split(/(?<=[。！？；!?;\n])/)
      .map((s) => s.trim())
      .filter(Boolean);
    const lastSent = sentences[sentences.length - 1] ?? lastPara;
    return normalizeForEchoCheck(lastSent).length >= 14 ? lastSent : lastPara;
  }
  const firstPara = paras[0]!;
  const sentences = firstPara
    .split(/(?<=[。！？；!?;\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
  const firstSent = sentences[0] ?? firstPara;
  return normalizeForEchoCheck(firstSent).length >= 14 ? firstSent : firstPara;
}

function matchesEdgeEcho(params: {
  boundaryRaw: string;
  patchedChars: readonly string[];
  targetChars: readonly string[];
  edge: 'before' | 'after';
}): boolean {
  const boundaryNorm = normalizeForEchoCheck(params.boundaryRaw);
  const boundaryChars = Array.from(boundaryNorm);
  if (boundaryChars.length < 12) {
    return false;
  }

  const windowLen = Math.min(params.patchedChars.length, boundaryChars.length + 8);
  const targetWindowLen = Math.min(params.targetChars.length, boundaryChars.length + 8);
  const patchedNorm = params.patchedChars.join('');
  const targetNorm = params.targetChars.join('');

  if (params.edge === 'before') {
    if (patchedNorm.startsWith(boundaryNorm) && !targetNorm.startsWith(boundaryNorm)) {
      return true;
    }
    if (boundaryChars.length >= 14) {
      const patchedEdge = params.patchedChars.slice(0, windowLen);
      const targetEdge = params.targetChars.slice(0, targetWindowLen);
      const patchedOverlap = computeTrigramContainment(boundaryChars, patchedEdge);
      const targetOverlap = computeTrigramContainment(boundaryChars, targetEdge);
      if (patchedOverlap >= 0.68 && targetOverlap < 0.5) {
        return true;
      }
    }
    return false;
  }

  if (patchedNorm.endsWith(boundaryNorm) && !targetNorm.endsWith(boundaryNorm)) {
    return true;
  }
  if (boundaryChars.length >= 14) {
    const patchedEdge = params.patchedChars.slice(-windowLen);
    const targetEdge = params.targetChars.slice(-targetWindowLen);
    const patchedOverlap = computeTrigramContainment(boundaryChars, patchedEdge);
    const targetOverlap = computeTrigramContainment(boundaryChars, targetEdge);
    if (patchedOverlap >= 0.68 && targetOverlap < 0.5) {
      return true;
    }
  }
  return false;
}

/**
 * Detects when the model accidentally echoed a read-only before/after context paragraph
 * or edge sentence into the replacement hunk — including punctuation-tweaked or 1-2 char
 * paraphrased echoes — preventing duplicate paragraphs on splice.
 */
export function hasEchoedBoundaryContext(params: {
  patchedText: string;
  targetText: string;
  beforeContext: string;
  afterContext: string;
}): boolean {
  const patchedChars = Array.from(normalizeForEchoCheck(params.patchedText));
  if (patchedChars.length === 0) {
    return false;
  }
  const targetChars = Array.from(normalizeForEchoCheck(params.targetText));

  if (params.beforeContext.trim()) {
    const beforeParas = params.beforeContext
      .split(/\r?\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
    const lastBeforePara = beforeParas[beforeParas.length - 1] ?? '';
    const lastBeforeSent = pickEdgeSentence(params.beforeContext, 'before');
    if (
      (lastBeforePara &&
        matchesEdgeEcho({
          boundaryRaw: lastBeforePara,
          patchedChars,
          targetChars,
          edge: 'before'
        })) ||
      (lastBeforeSent &&
        lastBeforeSent !== lastBeforePara &&
        matchesEdgeEcho({
          boundaryRaw: lastBeforeSent,
          patchedChars,
          targetChars,
          edge: 'before'
        }))
    ) {
      return true;
    }
  }

  if (params.afterContext.trim()) {
    const afterParas = params.afterContext
      .split(/\r?\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
    const firstAfterPara = afterParas[0] ?? '';
    const firstAfterSent = pickEdgeSentence(params.afterContext, 'after');
    if (
      (firstAfterPara &&
        matchesEdgeEcho({
          boundaryRaw: firstAfterPara,
          patchedChars,
          targetChars,
          edge: 'after'
        })) ||
      (firstAfterSent &&
        firstAfterSent !== firstAfterPara &&
        matchesEdgeEcho({
          boundaryRaw: firstAfterSent,
          patchedChars,
          targetChars,
          edge: 'after'
        }))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Splices replacement chunks into the original draft from highest offset to lowest
 * so every untouched paragraph and separator remains byte-for-byte identical.
 */
export function applyTargetedPatches(
  originalProse: string,
  patches: readonly TargetedPatchReplacement[]
): string {
  const sorted = [...patches].sort((a, b) => b.start - a.start);
  let result = originalProse;
  let prevStart = originalProse.length + 1;

  for (const patch of sorted) {
    if (patch.start < 0 || patch.end > originalProse.length || patch.start > patch.end) {
      throw new Error(`Invalid patch range [${patch.start}, ${patch.end}].`);
    }
    if (patch.end > prevStart) {
      throw new Error(`Overlapping patch ranges detected near offset ${patch.end}.`);
    }
    result = result.slice(0, patch.start) + patch.replacement + result.slice(patch.end);
    prevStart = patch.start;
  }
  return result;
}
