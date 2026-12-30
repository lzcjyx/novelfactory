import type {
  ArcChunkSummaryRecord,
  ChapterRecord,
  ContextManifest,
  ContextManifestDroppedItem,
  ContextManifestItem,
  VolumeRecord
} from '@shared/types/domain';
import type { TriggeredLoreItem } from './loreMatcher';
import { estimateTokenCount, type EstimateTokenOptions } from './tokenCounter';

type SummaryCandidate =
  | {
      kind: 'recent_chapter';
      id: string;
      label: string;
      chapterIndex: number;
      text: string;
      tokens: number;
    }
  | {
      kind: 'arc_chunk';
      id: string;
      label: string;
      startChapter: number;
      endChapter: number;
      text: string;
      tokens: number;
    }
  | {
      kind: 'volume';
      id: string;
      label: string;
      volumeIndex: number;
      text: string;
      tokens: number;
    };

export function packP2LoreAndSummaries(params: {
  p2RemainingBudget: number;
  dynamicEntries: readonly TriggeredLoreItem[];
  includedLoreConstant: ReadonlyArray<{ item: TriggeredLoreItem; tokens: number; text: string }>;
  recentChaptersRaw: readonly ChapterRecord[];
  arcChunks: readonly ArcChunkSummaryRecord[];
  pastVolumes: readonly VolumeRecord[];
  items: ContextManifestItem[];
  droppedItems: ContextManifestDroppedItem[];
  tokenEstimateOptions?: EstimateTokenOptions;
}): {
  p2TokensUsed: number;
  p2BaselineTokensUsed: number;
  includedLoreTexts: string[];
  triggeredLoreManifest: ContextManifest['triggeredLoreEntries'];
  summaryTextParts: string[];
  includedRecentChapters: number[];
  includedArcChunks: Array<{ startChapter: number; endChapter: number }>;
  includedVolumeSummaries: number[];
} {
  const { p2RemainingBudget, items, droppedItems, tokenEstimateOptions } = params;
  const countTokens = (text: string): number => estimateTokenCount(text, tokenEstimateOptions);

  const loreCandidates = params.dynamicEntries.map((item) => {
    const text = `【${item.entry.title}】(${item.entry.category})\n${item.entry.content}`;
    return { item, text, tokens: countTokens(text) };
  });

  const recentChaptersByRecency = [...params.recentChaptersRaw].reverse();
  const arcChunksByRecency = [...params.arcChunks].reverse();
  const pastVolumesByRecency = [...params.pastVolumes].reverse();

  const summaryCandidates: SummaryCandidate[] = [
    ...recentChaptersByRecency.map((ch) => {
      const text = `第${ch.chapterIndex}章《${ch.title}》摘要：${ch.summaryShort.trim()}`;
      return {
        kind: 'recent_chapter' as const,
        id: `summary:ch:${ch.chapterIndex}`,
        label: `第${ch.chapterIndex}章摘要`,
        chapterIndex: ch.chapterIndex,
        text,
        tokens: countTokens(text)
      };
    }),
    ...arcChunksByRecency.map((arc) => {
      const text = `第${arc.startChapter}-${arc.endChapter}章中观阶段摘要：${arc.summaryText.trim()}`;
      return {
        kind: 'arc_chunk' as const,
        id: `summary:arc:${arc.startChapter}-${arc.endChapter}`,
        label: `第${arc.startChapter}-${arc.endChapter}章块摘要`,
        startChapter: arc.startChapter,
        endChapter: arc.endChapter,
        text,
        tokens: countTokens(text)
      };
    }),
    ...pastVolumesByRecency.map((vol) => {
      const text = `第${vol.volumeIndex}卷《${vol.title}》史实摘要：${vol.summaryText.trim()}`;
      return {
        kind: 'volume' as const,
        id: `summary:vol:${vol.volumeIndex}`,
        label: `第${vol.volumeIndex}卷摘要`,
        volumeIndex: vol.volumeIndex,
        text,
        tokens: countTokens(text)
      };
    })
  ];

  const selectedLoreSet = new Set<string>();
  const selectedSummarySet = new Set<string>();

  const loreInitialCap = Math.floor(p2RemainingBudget * 0.56);
  const summaryInitialCap = Math.floor(p2RemainingBudget * 0.44);

  let loreUsed = 0;
  for (const candidate of loreCandidates) {
    if (loreUsed + candidate.tokens <= loreInitialCap) {
      selectedLoreSet.add(candidate.item.entry.id);
      loreUsed += candidate.tokens;
    }
  }

  let summaryUsed = 0;
  for (const candidate of summaryCandidates) {
    if (summaryUsed + candidate.tokens <= summaryInitialCap) {
      selectedSummarySet.add(candidate.id);
      summaryUsed += candidate.tokens;
    }
  }

  let p2CurrentUsed = loreUsed + summaryUsed;
  for (const candidate of loreCandidates) {
    if (selectedLoreSet.has(candidate.item.entry.id)) continue;
    if (p2CurrentUsed + candidate.tokens <= p2RemainingBudget) {
      selectedLoreSet.add(candidate.item.entry.id);
      p2CurrentUsed += candidate.tokens;
    }
  }
  for (const candidate of summaryCandidates) {
    if (selectedSummarySet.has(candidate.id)) continue;
    if (p2CurrentUsed + candidate.tokens <= p2RemainingBudget) {
      selectedSummarySet.add(candidate.id);
      p2CurrentUsed += candidate.tokens;
    }
  }

  let p2TokensUsed = 0;
  let p2BaselineTokensUsed = 0;
  const includedLoreTexts: string[] = [];
  const triggeredLoreManifest: ContextManifest['triggeredLoreEntries'] = [];
  for (const { item, tokens } of params.includedLoreConstant) {
    triggeredLoreManifest.push({
      loreId: item.entry.id,
      title: item.entry.title,
      depth: 0,
      matchedKeys: item.matchedKeys,
      constant: true,
      tokenCount: tokens
    });
  }

  for (const candidate of loreCandidates) {
    if (selectedLoreSet.has(candidate.item.entry.id)) {
      p2TokensUsed += candidate.tokens;
      p2BaselineTokensUsed += estimateTokenCount(candidate.text);
      includedLoreTexts.push(candidate.text);
      triggeredLoreManifest.push({
        loreId: candidate.item.entry.id,
        title: candidate.item.entry.title,
        depth: candidate.item.depth,
        matchedKeys: candidate.item.matchedKeys,
        constant: false,
        tokenCount: candidate.tokens
      });
      items.push({
        id: `lore:${candidate.item.entry.id}`,
        tier: 'P2',
        sourceType: 'lore_triggered',
        label: candidate.item.entry.title,
        tokenCount: candidate.tokens,
        reason: `P2第${candidate.item.depth}层递归触发（关键词：${candidate.item.matchedKeys.join(',')}）`
      });
    } else {
      droppedItems.push({
        id: `lore:${candidate.item.entry.id}`,
        tier: 'P2',
        sourceType: 'lore_triggered',
        label: candidate.item.entry.title,
        tokenCount: candidate.tokens,
        dropReason: 'budget_exceeded'
      });
    }
  }

  const includedRecentChapters: number[] = [];
  const includedArcChunks: Array<{ startChapter: number; endChapter: number }> = [];
  const includedVolumeSummaries: number[] = [];
  const selectedSummaryCandidates: SummaryCandidate[] = [];

  for (const candidate of summaryCandidates) {
    const sourceType =
      candidate.kind === 'recent_chapter'
        ? 'summary_recent_chapter'
        : candidate.kind === 'arc_chunk'
          ? 'summary_arc_chunk'
          : 'summary_volume';
    if (selectedSummarySet.has(candidate.id)) {
      p2TokensUsed += candidate.tokens;
      p2BaselineTokensUsed += estimateTokenCount(candidate.text);
      selectedSummaryCandidates.push(candidate);
      items.push({
        id: candidate.id,
        tier: 'P2',
        sourceType,
        label: candidate.label,
        tokenCount: candidate.tokens,
        reason: 'P2三级滚动摘要'
      });
      if (candidate.kind === 'recent_chapter') {
        includedRecentChapters.push(candidate.chapterIndex);
      } else if (candidate.kind === 'arc_chunk') {
        includedArcChunks.push({
          startChapter: candidate.startChapter,
          endChapter: candidate.endChapter
        });
      } else {
        includedVolumeSummaries.push(candidate.volumeIndex);
      }
    } else {
      droppedItems.push({
        id: candidate.id,
        tier: 'P2',
        sourceType,
        label: candidate.label,
        tokenCount: candidate.tokens,
        dropReason: 'budget_exceeded'
      });
    }
  }

  includedRecentChapters.sort((a, b) => a - b);
  includedArcChunks.sort((a, b) => a.startChapter - b.startChapter);
  includedVolumeSummaries.sort((a, b) => a - b);

  const volSummaries = selectedSummaryCandidates
    .filter((s) => s.kind === 'volume')
    .sort((a, b) => a.volumeIndex - b.volumeIndex);
  const arcSummaries = selectedSummaryCandidates
    .filter((s) => s.kind === 'arc_chunk')
    .sort((a, b) => a.startChapter - b.startChapter);
  const chSummaries = selectedSummaryCandidates
    .filter((s) => s.kind === 'recent_chapter')
    .sort((a, b) => a.chapterIndex - b.chapterIndex);

  return {
    p2TokensUsed,
    p2BaselineTokensUsed,
    includedLoreTexts,
    triggeredLoreManifest,
    summaryTextParts: [...volSummaries, ...arcSummaries, ...chSummaries].map((s) => s.text),
    includedRecentChapters,
    includedArcChunks,
    includedVolumeSummaries
  };
}
