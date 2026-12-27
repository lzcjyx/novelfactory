import { EXPORT_PLATFORM_PRESETS } from '@shared/presets/exportPresets';
import type {
  CharacterRecord,
  CharacterVoiceMetric,
  CrossChapterMotifHit,
  ExportPlatformPreset,
  LoreEntryRecord,
  StyleAuditV2Report,
  StyleFingerprintReport
} from '@shared/types/domain';
import { countProseWords, stripQuotedDialogue } from './styleGuard';

export interface StyleAuditChapterInput {
  chapterIndex: number;
  title?: string;
  contentMd: string;
}

const CJK_RUN_RE = /[\u4e00-\u9fff]{4,}/g;
const QUOTE_CONTENT_RE = /[“「『"]([^”」』"\r\n]{2,400})[”」』"]/g;

// High-frequency Chinese functional glue characters that should not anchor motif edges.
const EDGE_STOP_CHARS = new Set([
  '的',
  '了',
  '着',
  '过',
  '在',
  '是',
  '有',
  '和',
  '与',
  '或',
  '也',
  '就',
  '都',
  '而',
  '及',
  '被',
  '把',
  '让',
  '给',
  '向',
  '从',
  '对',
  '为',
  '之',
  '吗',
  '呢',
  '吧',
  '啊',
  '呀',
  '这',
  '那',
  '哪',
  '个',
  '位',
  '些',
  '他',
  '她',
  '它',
  '我',
  '你'
]);

const GENERIC_GRAMMAR_PHRASES = new Set([
  '没有任何',
  '不知道为',
  '也不知道',
  '似乎没有',
  '并没有说',
  '并不是因',
  '什么都没',
  '怎么可能',
  '还是决定',
  '终于明白',
  '就在这时',
  '下一瞬间',
  '没有说话',
  '没有开口',
  '没有回答'
]);

const TRACKED_PARTICLES = ['呢', '吧', '啊', '呀', '嘛', '哼', '哟', '哈', '呗', '咧', '罢了'] as const;

function parseStringArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function buildExcludedEntityTerms(
  characters: readonly CharacterRecord[] = [],
  loreEntries: readonly LoreEntryRecord[] = []
): string[] {
  const terms = new Set<string>();
  for (const ch of characters) {
    if (ch.name.trim().length >= 2) terms.add(ch.name.trim());
    for (const alias of parseStringArraySafe(ch.aliasesJson)) {
      if (alias.trim().length >= 2) terms.add(alias.trim());
    }
  }
  for (const entry of loreEntries) {
    if (entry.title.trim().length >= 2) terms.add(entry.title.trim());
    for (const key of parseStringArraySafe(entry.keysJson)) {
      const clean = key.trim();
      if (clean.length >= 2 && !clean.startsWith('/')) {
        terms.add(clean);
      }
    }
  }
  return [...terms];
}

function overlapsExcludedEntity(phrase: string, excludedTerms: readonly string[]): boolean {
  for (const term of excludedTerms) {
    if (phrase.includes(term) || (phrase.length <= term.length && term.includes(phrase))) {
      return true;
    }
  }
  return false;
}

function hasDegenerateRepetition(phrase: string): boolean {
  return /^(.)\1+$/.test(phrase);
}

/**
 * Zero-token cross-chapter n-gram motif detector.
 * Flags 4–8 char Chinese phrases repeating across multiple chapters (excluding character
 * names/aliases and lore titles/keys) so implicit AI tics can be promoted to bannedPhrases.
 */
export function scanCrossChapterMotifs(
  chapters: readonly StyleAuditChapterInput[],
  options: {
    characters?: readonly CharacterRecord[];
    loreEntries?: readonly LoreEntryRecord[];
    bannedPhrases?: readonly string[];
    minLen?: number;
    maxLen?: number;
    minChapterCount?: number;
    maxResults?: number;
  } = {}
): CrossChapterMotifHit[] {
  const validChapters = chapters.filter((ch) => ch.contentMd.trim().length > 0);
  if (validChapters.length < 2) {
    return [];
  }

  const minLen = Math.max(4, options.minLen ?? 4);
  const maxLen = Math.min(8, Math.max(minLen, options.maxLen ?? 7));
  const minChapterCount =
    options.minChapterCount ?? (validChapters.length >= 4 ? 3 : 2);
  const maxResults = Math.max(1, options.maxResults ?? 20);
  const bannedSet = new Set(
    (options.bannedPhrases ?? []).map((p) => p.trim()).filter(Boolean)
  );
  const excludedTerms = buildExcludedEntityTerms(
    options.characters,
    options.loreEntries
  );

  const stats = new Map<
    string,
    { totalCount: number; chapterSet: Set<number> }
  >();

  for (const ch of validChapters) {
    const narration = stripQuotedDialogue(ch.contentMd);
    const seenInChapterRuns = narration.match(CJK_RUN_RE) ?? [];
    for (const run of seenInChapterRuns) {
      for (let len = minLen; len <= maxLen; len += 1) {
        if (run.length < len) break;
        for (let i = 0; i <= run.length - len; i += 1) {
          const phrase = run.slice(i, i + len);
          if (
            EDGE_STOP_CHARS.has(phrase[0]!) ||
            EDGE_STOP_CHARS.has(phrase[phrase.length - 1]!)
          ) {
            continue;
          }
          if (hasDegenerateRepetition(phrase)) {
            continue;
          }
          if (GENERIC_GRAMMAR_PHRASES.has(phrase)) {
            continue;
          }
          const existing = stats.get(phrase);
          if (existing) {
            existing.totalCount += 1;
            existing.chapterSet.add(ch.chapterIndex);
          } else {
            stats.set(phrase, {
              totalCount: 1,
              chapterSet: new Set([ch.chapterIndex])
            });
          }
        }
      }
    }
  }

  const candidates: CrossChapterMotifHit[] = [];
  for (const [phrase, entry] of stats.entries()) {
    const chapterCount = entry.chapterSet.size;
    if (chapterCount < minChapterCount) {
      continue;
    }
    if (entry.totalCount < chapterCount + 1 && chapterCount < 3) {
      continue;
    }
    if (overlapsExcludedEntity(phrase, excludedTerms)) {
      continue;
    }
    const alreadyBanned = bannedSet.has(phrase);
    candidates.push({
      phrase,
      chapterCount,
      totalCount: entry.totalCount,
      sampleChapterIndices: [...entry.chapterSet].sort((a, b) => a - b).slice(0, 6),
      alreadyBanned,
      suggestedBan: !alreadyBanned && (chapterCount >= 3 || entry.totalCount >= 4)
    });
  }

  // Sort by specificity & spread: prefer higher chapter count, then longer phrase, then total count.
  candidates.sort((a, b) => {
    if (b.chapterCount !== a.chapterCount) return b.chapterCount - a.chapterCount;
    const scoreA = a.totalCount * (1 + (a.phrase.length - minLen) * 0.25);
    const scoreB = b.totalCount * (1 + (b.phrase.length - minLen) * 0.25);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.phrase.length - a.phrase.length;
  });

  // Suppress shorter substrings that are completely subsumed by an equally frequent kept superstring.
  const kept: CrossChapterMotifHit[] = [];
  for (const cand of candidates) {
    const shadowed = kept.some(
      (bigger) =>
        bigger.phrase.length > cand.phrase.length &&
        bigger.phrase.includes(cand.phrase) &&
        bigger.chapterCount >= cand.chapterCount
    );
    if (!shadowed) {
      kept.push(cand);
    }
    if (kept.length >= maxResults) {
      break;
    }
  }

  return kept;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function analyzeCharacterVoiceDistinctiveness(
  chapters: readonly StyleAuditChapterInput[],
  characters: readonly CharacterRecord[]
): {
  metrics: CharacterVoiceMetric[];
  uniformityWarning: string | null;
} {
  const coreChars = characters.filter(
    (c) =>
      c.isActive &&
      (c.roleTier === 'protagonist' ||
        c.roleTier === 'major' ||
        c.roleTier === 'antagonist')
  );
  if (coreChars.length === 0) {
    return { metrics: [], uniformityWarning: null };
  }

  const linesByChar = new Map<string, string[]>();
  for (const ch of coreChars) {
    linesByChar.set(ch.id, []);
  }

  for (const chapter of chapters) {
    const prose = chapter.contentMd;
    const re = new RegExp(QUOTE_CONTENT_RE.source, 'g');
    let match: RegExpExecArray | null;
    while ((match = re.exec(prose)) !== null) {
      const line = match[1]?.trim() ?? '';
      if (line.length < 3) continue;
      const before = prose.slice(Math.max(0, match.index - 22), match.index);
      const after = prose.slice(
        match.index + match[0].length,
        Math.min(prose.length, match.index + match[0].length + 22)
      );
      const context = `${before} ${after}`;

      let matchedCharId: string | null = null;
      let matchCount = 0;
      for (const ch of coreChars) {
        const terms = [ch.name, ...parseStringArraySafe(ch.aliasesJson)]
          .map((t) => t.trim())
          .filter((t) => t.length >= 2);
        if (terms.some((t) => new RegExp(escapeRegExp(t)).test(context))) {
          matchedCharId = ch.id;
          matchCount += 1;
        }
      }
      // Only attribute when speaker attribution around the quote is unambiguous.
      if (matchCount === 1 && matchedCharId) {
        linesByChar.get(matchedCharId)!.push(line);
      }
    }
  }

  const metrics: CharacterVoiceMetric[] = [];
  for (const ch of coreChars) {
    const lines = linesByChar.get(ch.id) ?? [];
    if (lines.length < 3) {
      continue;
    }
    const totalChars = lines.reduce((sum, l) => sum + countProseWords(l), 0);
    const exclCount = lines.filter((l) => /[！!]/.test(l)).length;
    const qCount = lines.filter((l) => /[？?]/.test(l)).length;
    const particleCounts = new Map<string, number>();
    for (const l of lines) {
      for (const p of TRACKED_PARTICLES) {
        if (l.includes(p)) {
          particleCounts.set(p, (particleCounts.get(p) ?? 0) + 1);
        }
      }
    }
    const topParticles = [...particleCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([p]) => p);

    metrics.push({
      characterId: ch.id,
      name: ch.name,
      dialogueLineCount: lines.length,
      avgSentenceChars: Number((totalChars / lines.length).toFixed(1)),
      exclamationRate: Number((exclCount / lines.length).toFixed(3)),
      questionRate: Number((qCount / lines.length).toFixed(3)),
      topParticles
    });
  }

  let uniformityWarning: string | null = null;
  if (metrics.length >= 2) {
    const lengths = metrics.map((m) => m.avgSentenceChars);
    const exclRates = metrics.map((m) => m.exclamationRate);
    const lenSpread = Math.max(...lengths) - Math.min(...lengths);
    const exclSpread = Math.max(...exclRates) - Math.min(...exclRates);
    const allZeroParticles = metrics.every((m) => m.topParticles.length === 0);
    if (
      metrics.every((m) => m.dialogueLineCount >= 5) &&
      lenSpread < 3.5 &&
      exclSpread < 0.08 &&
      allZeroParticles
    ) {
      uniformityWarning = `主要角色对白均值句长极差仅 ${lenSpread.toFixed(1)} 字且语气助词趋同，建议强化各角色口癖与句式分化。`;
    }
  }

  return { metrics, uniformityWarning };
}

/**
 * Computes deterministic rhythm, readability, and voice fingerprint statistics across
 * one or more chapters.
 */
export function computeStyleFingerprint(
  chapters: readonly StyleAuditChapterInput[],
  options: {
    platformPreset?: ExportPlatformPreset;
    characters?: readonly CharacterRecord[];
  } = {}
): StyleFingerprintReport {
  const platformPreset = options.platformPreset ?? 'standard';
  const presetDef = EXPORT_PLATFORM_PRESETS[platformPreset];
  const longParagraphThresholdChars =
    presetDef.mobileLongParaChars ?? (platformPreset === 'fanqie' ? 160 : 280);

  const validChapters = chapters.filter((ch) => ch.contentMd.trim().length > 0);
  const fullProse = validChapters.map((ch) => ch.contentMd.trim()).join('\n\n');
  const totalProseChars = countProseWords(fullProse);

  const sentences = fullProse
    .split(/[。！？；!?\n]+/)
    .map((s) => countProseWords(s))
    .filter((len) => len >= 2);

  const sentenceCount = sentences.length;
  const avgSentenceLength =
    sentenceCount > 0
      ? Number(
          (sentences.reduce((acc, n) => acc + n, 0) / sentenceCount).toFixed(2)
        )
      : 0;
  const variance =
    sentenceCount > 0
      ? sentences.reduce((acc, n) => acc + (n - avgSentenceLength) ** 2, 0) /
        sentenceCount
      : 0;
  const sentenceLengthStdDev = Number(Math.sqrt(variance).toFixed(2));
  const shortSentenceRatio =
    sentenceCount > 0
      ? Number(
          (sentences.filter((n) => n <= 12).length / sentenceCount).toFixed(3)
        )
      : 0;
  const longSentenceRatio =
    sentenceCount > 0
      ? Number(
          (sentences.filter((n) => n >= 45).length / sentenceCount).toFixed(3)
        )
      : 0;

  let dialogueChars = 0;
  const quoteRe = new RegExp(QUOTE_CONTENT_RE.source, 'g');
  let qm: RegExpExecArray | null;
  while ((qm = quoteRe.exec(fullProse)) !== null) {
    dialogueChars += countProseWords(qm[1] ?? '');
  }
  const dialogueRatio =
    totalProseChars > 0
      ? Number(Math.min(1, dialogueChars / totalProseChars).toFixed(3))
      : 0;

  const paragraphs = fullProse
    .split(/\r?\n+/)
    .map((p) => countProseWords(p))
    .filter((n) => n > 0);
  const longParagraphCount = paragraphs.filter(
    (len) => len > longParagraphThresholdChars
  ).length;
  const longParagraphRatio =
    paragraphs.length > 0
      ? Number((longParagraphCount / paragraphs.length).toFixed(3))
      : 0;

  const { metrics: voiceMetrics, uniformityWarning: voiceUniformityWarning } =
    analyzeCharacterVoiceDistinctiveness(validChapters, options.characters ?? []);

  return {
    analyzedChapterCount: validChapters.length,
    totalProseChars,
    sentenceCount,
    avgSentenceLength,
    sentenceLengthStdDev,
    shortSentenceRatio,
    longSentenceRatio,
    dialogueRatio,
    longParagraphCount,
    longParagraphRatio,
    longParagraphThresholdChars,
    platformPreset,
    voiceMetrics,
    voiceUniformityWarning
  };
}

export function buildStyleAuditV2Report(input: {
  bookId: string;
  chapters: readonly StyleAuditChapterInput[];
  characters?: readonly CharacterRecord[];
  loreEntries?: readonly LoreEntryRecord[];
  bannedPhrases?: readonly string[];
  platformPreset?: ExportPlatformPreset;
  styleDriftSimilarity?: number | null;
  nowMs?: number;
}): StyleAuditV2Report {
  const platformPreset = input.platformPreset ?? 'standard';
  const motifs = scanCrossChapterMotifs(input.chapters, {
    characters: input.characters,
    loreEntries: input.loreEntries,
    bannedPhrases: input.bannedPhrases
  });
  const fingerprint = computeStyleFingerprint(input.chapters, {
    platformPreset,
    characters: input.characters
  });
  const warnings: string[] = [];

  const unbannedSuggestions = motifs.filter((m) => m.suggestedBan);
  if (unbannedSuggestions.length > 0) {
    warnings.push(
      `发现 ${unbannedSuggestions.length} 个跨章高频复读短语（如“${unbannedSuggestions
        .slice(0, 3)
        .map((m) => m.phrase)
        .join('”“')}”），建议加入本书禁词黑名单。`
    );
  }
  if (fingerprint.sentenceCount >= 20 && fingerprint.sentenceLengthStdDev < 7.5) {
    warnings.push(
      `句长标准差偏低（${fingerprint.sentenceLengthStdDev}），行文节奏趋于均质化，建议交替使用短句推进与长句铺陈。`
    );
  }
  if (fingerprint.longParagraphRatio > 0.15 && fingerprint.longParagraphCount >= 3) {
    warnings.push(
      `存在 ${fingerprint.longParagraphCount} 个超过 ${fingerprint.longParagraphThresholdChars} 字的长段（占比 ${Math.round(
        fingerprint.longParagraphRatio * 100
      )}%），移动端阅读压迫感较强。`
    );
  }
  if (fingerprint.dialogueRatio < 0.12 && fingerprint.totalProseChars >= 3000) {
    warnings.push(
      `对话占比偏低（${Math.round(fingerprint.dialogueRatio * 100)}%），易显得叙述发闷，可适当增加带潜台词的人物交锋。`
    );
  }
  if (fingerprint.voiceUniformityWarning) {
    warnings.push(fingerprint.voiceUniformityWarning);
  }
  if (
    input.styleDriftSimilarity !== null &&
    input.styleDriftSimilarity !== undefined &&
    input.styleDriftSimilarity < 0.55
  ) {
    warnings.push(
      `近期正文与置顶样章的向量文风相似度偏低（${input.styleDriftSimilarity.toFixed(
        3
      )}），存在文风漂移风险。`
    );
  }

  return {
    checkedAt: input.nowMs ?? Date.now(),
    bookId: input.bookId,
    platformPreset,
    scannedChapters: input.chapters.map((c) => c.chapterIndex).sort((a, b) => a - b),
    motifs,
    fingerprint,
    styleDriftSimilarity: input.styleDriftSimilarity ?? null,
    warnings
  };
}
