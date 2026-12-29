import { z } from 'zod';
import type {
  NarrativeDnaFingerprint,
  NarrativeDnaSkillPack,
  StyleSampleTag
} from '@shared/types/domain';
import { DEFAULT_BANNED_AI_PHRASES } from '@shared/presets/genres';

const CHAPTER_SPLIT_RE =
  /^(?:#{1,4}\s*)?(?:第\s*[0-9零〇一二两三四五六七八九十百千]+\s*卷[\s,，:：\-—·]+)?(?:(?:序章|楔子|引子|尾声|番外)|第\s*[0-9零〇一二两三四五六七八九十百千]+\s*[章回节]|chapter\s*[0-9]+).*$/gim;

const DIALOGUE_RE = /[“「『]([^”」』]+)[”」』]/g;
const SENTENCE_SPLIT_RE = /[。！？!?…]+/;
const HOOK_END_RE = /[？！?!…]|到底|竟然|究竟|不对|糟糕|来了|转身|敲门|黑影|血|死|秘密|真相|下一秒/;
const OPENING_CONFLICT_RE = /血|刀|剑|杀|死|债|逼|跪|冷笑|轰|炸|警告|倒计时|骤然|突然|不对劲|命令/;

const ACTION_TAG_RE = /刀|剑|拳|掌|血|杀|冲|躲|闪|轰|撞|搏|刺|劈|斩|逃|追/;
const DIALOGUE_TAG_RE = /道[：:]|说[：:]|问[：:]|喝道|冷笑|低声|开口/;
const INTRIGUE_TAG_RE = /黑影|密室|线索|诡异|不对劲|秘密|真相|尸|失踪|潜入|偷听|算计|布局|契约|交易|情报/;
const PSYCHOLOGY_TAG_RE = /眼眶|心口|沉默|鼻酸|哽咽|呼吸|指尖|温度|目光|低头|叹气|权衡|犹豫|回忆/;
const ENVIRONMENT_TAG_RE = /雨|雾|夜|风|灯|雪|暮色|长街|庭院|钟声|青苔|月色/;

export const NarrativeDnaSkillPackSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  name: z.string().min(1),
  sourceTitle: z.string(),
  genreHint: z.string(),
  createdAt: z.number().int().nonnegative(),
  fingerprint: z.object({
    chunkCount: z.number().int().nonnegative(),
    totalChars: z.number().int().nonnegative(),
    avgSentenceLength: z.number().nonnegative(),
    sentenceLengthStdDev: z.number().nonnegative(),
    p50SentenceLength: z.number().nonnegative(),
    p90SentenceLength: z.number().nonnegative(),
    dialogueRatio: z.number().min(0).max(1),
    avgParagraphLength: z.number().nonnegative(),
    longParagraphRatio: z.number().min(0).max(1),
    exclamationRatePer1k: z.number().nonnegative(),
    questionRatePer1k: z.number().nonnegative(),
    openingHookScore: z.number().min(0).max(100),
    chapterEndHookRate: z.number().min(0).max(1)
  }),
  conflictSkeleton: z.array(z.string()),
  hookPatterns: z.array(z.string()),
  suggestedBannedPhrases: z.array(z.string()),
  topMotifs: z.array(
    z.object({
      phrase: z.string(),
      count: z.number().int().nonnegative(),
      chunkCoverage: z.number().min(0).max(1)
    })
  ),
  samples: z.array(
    z.object({
      title: z.string().min(1),
      sceneTag: z.enum([
        'general',
        'dialogue',
        'action',
        'psychology',
        'environment',
        'intrigue'
      ]),
      content: z.string().min(20)
    })
  )
});

export interface DeconstructChunk {
  index: number;
  title: string;
  text: string;
}

/**
 * Splits arbitrarily long source text (100k–2M+ chars, well beyond the 48k import preview cap)
 * into chapter-aligned chunks or balanced sliding chunks without truncation.
 */
export function chunkSourceForDeconstruction(
  sourceText: string,
  options: { targetChunkChars?: number; maxChunks?: number } = {}
): DeconstructChunk[] {
  const normalized = sourceText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const targetChunkChars = Math.max(800, options.targetChunkChars ?? 4_000);
  const maxChunks = Math.max(1, options.maxChunks ?? 400);

  const headings: Array<{ start: number; title: string }> = [];
  CHAPTER_SPLIT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHAPTER_SPLIT_RE.exec(normalized)) !== null) {
    const line = m[0].trim();
    if (line.length <= 80) {
      headings.push({ start: m.index, title: line.replace(/^#{1,4}\s*/, '').trim() });
    }
  }

  const rawChunks: DeconstructChunk[] = [];
  if (headings.length >= 2) {
    for (let i = 0; i < headings.length && rawChunks.length < maxChunks; i += 1) {
      const start = headings[i]!.start;
      const end = i + 1 < headings.length ? headings[i + 1]!.start : normalized.length;
      const body = normalized.slice(start, end).trim();
      if (body.length < 60) continue;
      rawChunks.push({
        index: rawChunks.length + 1,
        title: headings[i]!.title,
        text: body
      });
    }
  }

  if (rawChunks.length === 0) {
    let offset = 0;
    while (offset < normalized.length && rawChunks.length < maxChunks) {
      let end = Math.min(normalized.length, offset + targetChunkChars);
      if (end < normalized.length) {
        const nl = normalized.lastIndexOf('\n', end);
        if (nl > offset + Math.floor(targetChunkChars * 0.5)) {
          end = nl;
        }
      }
      const slice = normalized.slice(offset, end).trim();
      if (slice.length >= 40) {
        rawChunks.push({
          index: rawChunks.length + 1,
          title: `片段 ${rawChunks.length + 1}`,
          text: slice
        });
      }
      offset = end;
      while (offset < normalized.length && /\s/.test(normalized[offset]!)) {
        offset += 1;
      }
    }
  }

  return rawChunks;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

function classifySceneTag(paragraph: string): StyleSampleTag {
  const quoteMatches = paragraph.match(DIALOGUE_RE) ?? [];
  const quoteLen = quoteMatches.reduce((sum, s) => sum + s.length, 0);
  if (paragraph.length > 0 && quoteLen / paragraph.length >= 0.35) {
    return 'dialogue';
  }
  const scores: Array<[StyleSampleTag, number]> = [
    ['action', (paragraph.match(new RegExp(ACTION_TAG_RE, 'g')) ?? []).length],
    ['dialogue', (paragraph.match(new RegExp(DIALOGUE_TAG_RE, 'g')) ?? []).length],
    ['intrigue', (paragraph.match(new RegExp(INTRIGUE_TAG_RE, 'g')) ?? []).length],
    ['psychology', (paragraph.match(new RegExp(PSYCHOLOGY_TAG_RE, 'g')) ?? []).length],
    ['environment', (paragraph.match(new RegExp(ENVIRONMENT_TAG_RE, 'g')) ?? []).length]
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0]![1] > 0 ? scores[0]![0] : 'general';
}

function scanChunkMotifs(
  chunks: readonly DeconstructChunk[],
  limit = 12
): Array<{ phrase: string; count: number; chunkCoverage: number }> {
  const chunkCount = chunks.length;
  if (chunkCount < 2) return [];

  const totalCounts = new Map<string, number>();
  const chunkSets = new Map<string, Set<number>>();
  const CJK_RUN_RE = /[\u4e00-\u9fff]{4,}/g;
  const STOP_PHRASES = new Set([
    '没有什么',
    '不知为何',
    '似乎有些',
    '这个时候',
    '就在这时',
    '点了点头',
    '摇了摇头',
    '看了一眼',
    '深吸一口气'
  ]);

  for (const chunk of chunks) {
    // Cap per-chunk scan window lightly for huge multi-million-char texts while staying representative.
    const sample = chunk.text.length > 6000 ? chunk.text.slice(0, 6000) : chunk.text;
    const runs = sample.match(CJK_RUN_RE) ?? [];
    for (const run of runs) {
      for (const n of [4, 5]) {
        if (run.length < n) continue;
        for (let i = 0; i <= run.length - n; i += 1) {
          const gram = run.slice(i, i + n);
          if (STOP_PHRASES.has(gram)) continue;
          totalCounts.set(gram, (totalCounts.get(gram) ?? 0) + 1);
          const seen = chunkSets.get(gram) ?? new Set<number>();
          seen.add(chunk.index);
          chunkSets.set(gram, seen);
        }
      }
    }
  }

  const out: Array<{ phrase: string; count: number; chunkCoverage: number }> = [];
  for (const [phrase, count] of totalCounts.entries()) {
    const coverage = (chunkSets.get(phrase)?.size ?? 0) / chunkCount;
    if (count >= 3 && (chunkSets.get(phrase)?.size ?? 0) >= 2) {
      out.push({ phrase, count, chunkCoverage: Number(coverage.toFixed(3)) });
    }
  }
  out.sort((a, b) => b.count * b.chunkCoverage - a.count * a.chunkCoverage);
  // Deduplicate overlapping substrings keeping highest scoring gram
  const deduped: typeof out = [];
  for (const cand of out) {
    if (deduped.some((kept) => kept.phrase.includes(cand.phrase) || cand.phrase.includes(kept.phrase))) {
      continue;
    }
    deduped.push(cand);
    if (deduped.length >= limit) break;
  }
  return deduped;
}

function selectRepresentativeSamples(
  chunks: readonly DeconstructChunk[],
  maxSamples = 6
): Array<{ title: string; sceneTag: StyleSampleTag; content: string }> {
  const byTag = new Map<StyleSampleTag, { title: string; content: string; score: number }>();

  for (const chunk of chunks) {
    const paras = chunk.text
      .split(/\n+/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 50 && p.length <= 420);

    for (const para of paras) {
      const tag = classifySceneTag(para);
      const sentences = para.split(SENTENCE_SPLIT_RE).filter((s) => s.trim().length > 0);
      const lengthScore = 1 - Math.abs(para.length - 210) / 260;
      const score = lengthScore + Math.min(0.6, sentences.length * 0.08);
      const prev = byTag.get(tag);
      if (!prev || score > prev.score) {
        byTag.set(tag, {
          title: `${chunk.title}（${tag}）`,
          content: para,
          score
        });
      }
    }
  }

  const results: Array<{ title: string; sceneTag: StyleSampleTag; content: string }> = [];
  const preferredOrder: StyleSampleTag[] = [
    'action',
    'dialogue',
    'intrigue',
    'psychology',
    'environment',
    'general'
  ];
  for (const tag of preferredOrder) {
    const hit = byTag.get(tag);
    if (hit) {
      results.push({ title: hit.title, sceneTag: tag, content: hit.content });
    }
    if (results.length >= maxSamples) break;
  }
  return results;
}

export function extractNarrativeDnaZeroToken(params: {
  id: string;
  name: string;
  sourceTitle: string;
  genreHint?: string;
  sourceText: string;
  nowMs?: number;
}): NarrativeDnaSkillPack {
  const chunks = chunkSourceForDeconstruction(params.sourceText);
  if (chunks.length === 0) {
    throw new Error('拆书源文本为空，请至少提供一段可读正文。');
  }

  const allText = chunks.map((c) => c.text).join('\n\n');
  const totalChars = allText.replace(/\s+/g, '').length;

  const sentenceLengths: number[] = [];
  const paragraphLengths: number[] = [];
  let dialogueChars = 0;
  let openingConflictHits = 0;
  let endHookHits = 0;

  for (const chunk of chunks) {
    const opening = chunk.text.slice(0, 260);
    if (OPENING_CONFLICT_RE.test(opening)) openingConflictHits += 1;
    const ending = chunk.text.slice(-220);
    if (HOOK_END_RE.test(ending)) endHookHits += 1;

    const paras = chunk.text
      .split(/\n+/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    for (const para of paras) {
      paragraphLengths.push(para.length);
      const qMatches = para.match(DIALOGUE_RE) ?? [];
      dialogueChars += qMatches.reduce((sum, s) => sum + s.length, 0);
    }

    const sentences = chunk.text
      .split(SENTENCE_SPLIT_RE)
      .map((s) => s.replace(/\s+/g, '').trim())
      .filter((s) => s.length >= 2);
    for (const s of sentences) {
      sentenceLengths.push(s.length);
    }
  }

  const meanSentence =
    sentenceLengths.length > 0
      ? sentenceLengths.reduce((sum, v) => sum + v, 0) / sentenceLengths.length
      : 0;
  const variance =
    sentenceLengths.length > 0
      ? sentenceLengths.reduce((sum, v) => sum + (v - meanSentence) ** 2, 0) /
        sentenceLengths.length
      : 0;
  const sortedSentences = [...sentenceLengths].sort((a, b) => a - b);

  const avgParagraphLength =
    paragraphLengths.length > 0
      ? paragraphLengths.reduce((sum, v) => sum + v, 0) / paragraphLengths.length
      : 0;
  const longParaCount = paragraphLengths.filter((l) => l >= 180).length;

  const exclCount = (allText.match(/[！!]/g) ?? []).length;
  const quesCount = (allText.match(/[？?]/g) ?? []).length;
  const denomK = Math.max(0.1, totalChars / 1000);

  const fingerprint: NarrativeDnaFingerprint = {
    chunkCount: chunks.length,
    totalChars,
    avgSentenceLength: Number(meanSentence.toFixed(1)),
    sentenceLengthStdDev: Number(Math.sqrt(variance).toFixed(2)),
    p50SentenceLength: percentile(sortedSentences, 0.5),
    p90SentenceLength: percentile(sortedSentences, 0.9),
    dialogueRatio: Number(Math.min(1, dialogueChars / Math.max(1, totalChars)).toFixed(3)),
    avgParagraphLength: Number(avgParagraphLength.toFixed(1)),
    longParagraphRatio: Number(
      (longParaCount / Math.max(1, paragraphLengths.length)).toFixed(3)
    ),
    exclamationRatePer1k: Number((exclCount / denomK).toFixed(2)),
    questionRatePer1k: Number((quesCount / denomK).toFixed(2)),
    openingHookScore: Math.round((openingConflictHits / chunks.length) * 100),
    chapterEndHookRate: Number((endHookHits / chunks.length).toFixed(3))
  };

  const topMotifs = scanChunkMotifs(chunks, 12);
  const samples = selectRepresentativeSamples(chunks, 6);

  const suggestedBannedPhrases = Array.from(
    new Set([
      ...DEFAULT_BANNED_AI_PHRASES.filter((p) => allText.includes(p)),
      ...topMotifs
        .filter((m) => m.chunkCoverage >= 0.6 && m.count >= 5)
        .slice(0, 4)
        .map((m) => m.phrase)
    ])
  );

  const conflictSkeleton = [
    `节奏基准：平均句长 ${fingerprint.avgSentenceLength} 字（σ=${fingerprint.sentenceLengthStdDev}），对话占比 ${(fingerprint.dialogueRatio * 100).toFixed(1)}%`,
    fingerprint.openingHookScore >= 60
      ? '开篇策略：高占比冲突直入（前三句抛出现场危机/反差）'
      : '开篇策略：氛围铺垫切入后再引爆核心矛盾',
    fingerprint.chapterEndHookRate >= 0.6
      ? '收束策略：高频章末悬念/反问钩子拉动追读'
      : '收束策略：阶段性小闭环配合伏笔暗线过渡'
  ];

  const hookPatterns = chunks
    .slice(0, 5)
    .map((c) => c.text.slice(-90).replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 10);

  return {
    schemaVersion: 1,
    id: params.id,
    name: params.name.trim(),
    sourceTitle: params.sourceTitle.trim(),
    genreHint: (params.genreHint ?? '').trim(),
    createdAt: params.nowMs ?? Date.now(),
    fingerprint,
    conflictSkeleton,
    hookPatterns,
    suggestedBannedPhrases,
    topMotifs,
    samples
  };
}

export function validateNarrativeDnaPackJson(rawJson: string): NarrativeDnaSkillPack {
  const parsed = JSON.parse(rawJson) as unknown;
  return NarrativeDnaSkillPackSchema.parse(parsed);
}

/**
 * Identifies terse / restrained short-sentence DNA packs where direct style
 * imitation risks flattening dramatic conflict and Beta Reader pull-through.
 */
export function isRestrainedShortSentenceDna(
  fingerprint: NarrativeDnaFingerprint
): boolean {
  if (!Number.isFinite(fingerprint.avgSentenceLength) || fingerprint.avgSentenceLength <= 0) {
    return false;
  }
  return (
    fingerprint.avgSentenceLength <= 22 ||
    (fingerprint.p50SentenceLength > 0 &&
      fingerprint.p50SentenceLength <= 18 &&
      fingerprint.avgParagraphLength > 0 &&
      fingerprint.avgParagraphLength <= 80)
  );
}

/**
 * Auto-injected protection clause when mounting terse/short-sentence DNA packs
 * so short phrasing sharpens tension instead of dampening hooks and emotional weight.
 */
export function buildDnaHookProtectionDirective(
  fingerprint: NarrativeDnaFingerprint
): string {
  if (!isRestrainedShortSentenceDna(fingerprint)) {
    return '';
  }
  return [
    `【爽点与追读力保护条款（防过度克制 · 均句长 ${fingerprint.avgSentenceLength.toFixed(1)} 字）】`,
    '当前挂载了冷峻/短句类文风指纹。短句只用于加快切镜与制造压迫感，严禁过度克制导致剧情平淡或丢掉商业追读力：',
    '1. 冲突与反转保真：严禁把正面交锋、反差揭露与爽点兑现压平为冷冰冰的流水账。',
    '2. 推进密度：每 2–3 个自然段必须产生明确的信息推进、利益碰撞或处境变化。',
    '3. 情绪与生理锚点：保留视角人物当下的痛感、惊惧、权衡与执念，用克制但具象的肢体反应传达情绪重量，不要删光温度。',
    '4. 对白拉扯：关键对话保留潜台词博弈、反问压迫与当场立威/试探，避免干瘪问答。',
    '5. 段末/章末强钩子：关键转折与章末必须落在悬念、新危机、反常细节或未说完的致命线索上，确保读者迫不及待翻页。'
  ].join('\n');
}
