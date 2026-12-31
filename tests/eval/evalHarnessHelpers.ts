import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkPlantEvidence, type PlantEvidence } from '../../src/shared/utils/plantEvidence';
import type { CriticIssue } from '../../src/shared/contracts/pipeline';
import { continuityGrade, type ContinuitySignal } from '../../src/shared/contracts/continuity';
import type {
  BookRepositoryPort,
  LlmBaseRequest,
  LlmClientPort,
  ProviderRuntimeConfig
} from '../../src/main/domain/ports';
import type { OpenAICompatAdapter } from '../../src/main/infra/ai/openAiCompatAdapter';
import type { HybridRetriever } from '../../src/main/infra/retrieval/hybridRetriever';
import type {
  BookRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  LoreActivationState,
  LoreEntryRecord,
  MemoryChunkRecord,
  ModelBinding,
  TokenUsage,
  VolumeRecord
} from '../../src/shared/types/domain';
import {
  EVAL_BOOK_FIXTURE,
  EVAL_FORESHADOWING_SEEDS,
  evalPlantActions,
  type EvalFixtureChapter
} from './fixture';
import type { EvalChapterSampleInput } from './metrics';

export interface EvalOocIssueDetail {
  quoteInProse?: boolean;
  chapterIndex: number;
  category: string;
  severity: string;
  quote: string;
  explanation: string;
}

export function collectContinuityIssues(issues: readonly CriticIssue[], chapterIndex: number, prose: string) {
  return issues.filter((i) => continuityGrade(i) !== null).map((i) => ({
    chapterIndex, category: i.category, severity: i.severity,
    quoteInProse: Boolean(i.quote.trim()) && prose.includes(i.quote.trim()),
    quote: i.quote.slice(0, 80), explanation: i.explanation.slice(0, 140)
  }));
}

export function summarizeContinuity(issues: readonly EvalOocIssueDetail[]) {
  const count = (grade: NonNullable<ReturnType<typeof continuityGrade>>) => {
    const rows = issues.filter((i) => continuityGrade(i) === grade);
    return {
      count: rows.length, chapters: [...new Set(rows.map((r) => r.chapterIndex))],
      exactQuotes: rows.filter((r) => r.quoteInProse).length
    };
  };
  return {
    blockingLeaks: count('blocking_leak'), minorLeaks: count('minor_leak'),
    blockingOoc: count('blocking_ooc'), generalOoc: count('general_ooc')
  };
}

export function summarizeOocIssues(issues: readonly EvalOocIssueDetail[]) {
  const groups = new Map<string, { count: number; chapters: Set<number> }>();
  for (const issue of issues) {
    const key = `${issue.severity}/${issue.category}`;
    const group = groups.get(key) ?? { count: 0, chapters: new Set<number>() };
    group.count++;
    group.chapters.add(issue.chapterIndex);
    groups.set(key, group);
  }
  return Array.from(groups, ([key, { count, chapters }]) => ({ key, count, chapters: [...chapters] }));
}

export interface EvalRecallDiagnostic {
  queryChapterIndex: number;
  seedId: string;
  seedTitle: string;
  keywords: string[];
  plantedChapterIndex: number;
  plantedHitRank: number | null;
  seedTermsInCh1: string[];
  seedTermsInPlanted: string[];
  missingRequiredTerms: string[];
  checkable: boolean;
  sourceInContext: boolean;
  requiredTermsInContext: string[];
  allRequiredInContext: boolean;
  topHits: Array<{ chapterIndex: number; score: number; reasons: string[] }>;
  ch1HitRank: number | null;
  hit: boolean;
}

export interface EvalCheckpointChapterRecord {
  sample: EvalChapterSampleInput;
  summaryShort: string;
  oocIssues: EvalOocIssueDetail[];
  initialOocIssues?: EvalOocIssueDetail[];
  initialSignals?: ContinuitySignal[];
  finalSignals?: ContinuitySignal[];
  ragRetrievedChapters: number[];
  recallDiagnostics?: EvalRecallDiagnostic[];
  initialPlantEvidence?: PlantEvidence[];
  finalPlantEvidence?: PlantEvidence[];
  triggeredLoreTitles: string[];
  stickyActiveTitles: string[];
  suppressedLoreIds: string[];
  loreActivationState: Record<string, LoreActivationState>;
  charactersAfterChapter?: CharacterRecord[];
  snapshotsAfterChapter: CharacterSnapshotRecord[];
  stateExtractStatus: 'ok' | 'fallback' | 'mock';
  stateExtractError?: string;
  antiMotifInjected?: boolean;
  antiInfoLeakInjected?: boolean;
  initialCriticScore?: number;
  initialOocCount?: number;
  repairApplied?: boolean;
  repairMode?: 'targeted_patch' | 'full_rewrite';
  repairCostUsd?: number;
  repairNote?: string;
  initialBlockReason?: string | null;
  finalBlockReason?: string | null;
}

export interface EvalCheckpointPayload {
  version: 1;
  protocol?: string;
  label: string;
  mode: 'mock' | 'real';
  model: string;
  totalChapters: number;
  budgetLimitUsd: number;
  updatedAt: string;
  completedChapters: EvalCheckpointChapterRecord[];
  memory?: ReturnType<typeof captureEvalMemory>;
}

// Save the current state once per checkpoint, not a copy of every ledger per chapter.
// Re-indexing prose alone loses the extractor's summary chunks, tokenization and item history.
export function captureEvalMemory(repo: BookRepositoryPort, volumeId: string) {
  const volume = repo.getVolume(volumeId);
  if (!volume) throw new Error('Eval volume unavailable while saving checkpoint.');
  return {
    volume: { id: volume.id, outlineStatus: volume.outlineStatus, summaryText: volume.summaryText },
    foreshadowing: repo.listForeshadowing(),
    timeline: repo.listTimelineEvents(),
    items: repo.listUniqueItems?.() ?? [],
    loreCandidates: repo.listLoreCandidates(),
    arcs: repo.listAllArcChunkSummaries(),
    chunks: repo.listMemoryChunks().map(({ embeddingBlob, ...chunk }) => ({
      ...chunk,
      embeddingBase64: embeddingBlob ? Buffer.from(embeddingBlob).toString('base64') : null
    }))
  };
}

export function restoreEvalMemory(repo: BookRepositoryPort, memory: ReturnType<typeof captureEvalMemory>) {
  repo.transaction(() => {
    const { id, ...patch } = memory.volume;
    repo.updateVolume(id, patch);
    for (const seed of memory.foreshadowing) repo.upsertForeshadowing(seed);
    for (const event of memory.timeline) repo.createTimelineEvent(event);
    for (const item of memory.items) repo.upsertUniqueItem?.(item);
    for (const candidate of memory.loreCandidates) repo.upsertLoreCandidate(candidate);
    for (const arc of memory.arcs) repo.createArcChunkSummary(arc);
    for (const { embeddingBase64, ...chunk } of memory.chunks) {
      repo.upsertMemoryChunk({
        ...chunk,
        embeddingBlob: embeddingBase64 ? Buffer.from(embeddingBase64, 'base64') : null
      });
    }
  });
}

export const EVAL_LORE_ENTRIES: LoreEntryRecord[] = [
  {
    id: 'lore-cold-iron',
    title: '寒铁关军需制度',
    category: 'rule',
    keysJson: JSON.stringify(['寒铁', '军需', '老铜秤']),
    secondaryKeysJson: '[]',
    content: '寒铁关军需冬至核账，秤砣若夹铅必涉边军私运。',
    constant: false,
    selective: false,
    insertionOrder: 10,
    unlockedChapterIndex: 0,
    tokenEstimate: 30,
    enabled: true,
    v2MetaJson: JSON.stringify({
      extensions: {
        sticky: 2,
        cooldown: 1,
        probability: 100
      }
    })
  }
];

export function loadEvalCheckpoint(filePath: string): EvalCheckpointPayload | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const raw = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(raw) as EvalCheckpointPayload;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.completedChapters)) {
    throw new Error(`Invalid eval checkpoint format at "${filePath}".`);
  }
  return parsed;
}

export function saveEvalCheckpointAtomic(
  filePath: string,
  payload: EvalCheckpointPayload
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
}

export function validateCheckpointCompatibility(
  ckpt: EvalCheckpointPayload,
  expected: { mode: 'mock' | 'real'; model: string; totalChapters: number; protocol?: string }
): void {
  if (ckpt.mode !== expected.mode) {
    throw new Error(
      `Checkpoint mode mismatch: saved "${ckpt.mode}", requested "${expected.mode}". Pass --fresh to restart.`
    );
  }
  if (ckpt.model !== expected.model) {
    throw new Error(
      `Checkpoint model mismatch: saved "${ckpt.model}", requested "${expected.model}". Pass --fresh to restart.`
    );
  }
  if (ckpt.totalChapters !== expected.totalChapters) {
    throw new Error(
      `Checkpoint chapter count mismatch: saved ${ckpt.totalChapters}, requested ${expected.totalChapters}. Pass --fresh to restart.`
    );
  }
  if (expected.protocol && ckpt.protocol !== expected.protocol) {
    throw new Error('Eval protocol mismatch (fixture, gate, repair or reranker). Use a new --label to keep the old checkpoint.');
  }
}

export async function generateTextViaStream(
  adapter: OpenAICompatAdapter,
  provider: ProviderRuntimeConfig,
  binding: ModelBinding,
  request: LlmBaseRequest
): Promise<{ text: string; usage: TokenUsage; costUsd: number }> {
  let streamedText = '';
  let usage: TokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 0
  };
  let costUsd = 0;
  let doneResult: { text: string; usage: TokenUsage; costUsd: number } | null = null;

  for await (const ev of adapter.generateStream(provider, binding, request)) {
    if (ev.type === 'text') {
      streamedText += ev.delta;
    } else if (ev.type === 'usage') {
      usage = ev.usage;
      costUsd = ev.costUsd;
    } else if (ev.type === 'done') {
      doneResult = ev.result;
    }
  }

  if (doneResult) {
    return {
      text: doneResult.text || streamedText,
      usage: doneResult.usage,
      costUsd: doneResult.costUsd
    };
  }
  return { text: streamedText, usage, costUsd };
}

export function createOpenAiCompatLlmClient(
  adapter: OpenAICompatAdapter,
  provider: ProviderRuntimeConfig,
  binding: ModelBinding,
  withRetry: <T>(label: string, fn: () => Promise<T>) => Promise<T>
): LlmClientPort {
  return {
    generateTextForRole(role, request) {
      return withRetry(`${role}:text`, () =>
        adapter.generateText(provider, binding, request)
      );
    },
    generateStructuredJsonForRole(role, request) {
      return withRetry(`${role}:json`, () =>
        adapter.generateStructuredJson(provider, binding, request)
      );
    },
    generateStreamForRole(_role, request) {
      return adapter.generateStream(provider, binding, request);
    }
  };
}

export function seedEvalBookDatabase(
  repo: BookRepositoryPort,
  chapters: readonly EvalFixtureChapter[],
  budgetLimitUsd: number
): { book: BookRecord; volume: VolumeRecord } {
  const book = repo.createBook({
    ...EVAL_BOOK_FIXTURE.book,
    targetChapterWords: EVAL_BOOK_FIXTURE.book.targetChapterWords
  });
  const volume = repo.createVolume({
    ...EVAL_BOOK_FIXTURE.volume,
    budgetLimitUsd
  });

  for (const ch of chapters) {
    repo.createChapter({
      id: `eval-ch-${ch.chapterIndex}`,
      volumeId: volume.id,
      chapterIndex: ch.chapterIndex,
      title: ch.title,
      outlineBrief: ch.outlineBrief,
      foreshadowingActionsJson: JSON.stringify(evalPlantActions(ch.chapterIndex)),
      beatsJson: '[]',
      activeVersionId: null,
      status: 'planned',
      summaryShort: '',
      wordCount: 0
    });
  }

  for (const c of EVAL_BOOK_FIXTURE.characters) {
    repo.upsertCharacter({
      id: c.id,
      name: c.name,
      aliasesJson: '[]',
      roleTier: c.roleTier,
      coreCardV2Json: JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: c.name,
          description: c.description,
          personality: c.personality,
          mes_example: c.speechStyle
        }
      }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
  }

  for (const lore of EVAL_LORE_ENTRIES) {
    repo.upsertLoreEntry(lore);
  }

  return { book, volume };
}

/** Mock-only stand-in for extraction. Real runs use the actual extractor, never the plan. */
export function recordMockPlants(repo: BookRepositoryPort, chapterIndex: number, prose: string) {
  for (const seed of EVAL_FORESHADOWING_SEEDS) {
    if (seed.plantedChapterIndex !== chapterIndex) continue;
    const proof = checkPlantEvidence([seed], prose)[0]!;
    if (proof.status !== 'matched') continue;
    repo.upsertForeshadowing({
      id: seed.id,
      title: seed.title,
      description: `第${chapterIndex}章物证原词：${proof.matchedTerms.join(' / ')}`,
      importance: 'main_arc',
      plantedChapterIndex: seed.plantedChapterIndex,
      targetResolveVolume: 1,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: JSON.stringify(['char-lin']),
      lastReferencedChapter: seed.plantedChapterIndex
    });
  }
}

export async function replayCompletedChapterIntoDb(
  repo: BookRepositoryPort,
  retriever: HybridRetriever | null,
  record: EvalCheckpointChapterRecord
): Promise<void> {
  const chId = `eval-ch-${record.sample.chapterIndex}`;
  const versionId = `ver-eval-${record.sample.chapterIndex}`;
  const wordCount = record.sample.prose.replace(/\s+/g, '').length;

  repo.createChapterVersion({
    id: versionId,
    chapterId: chId,
    source: 'ai_initial',
    contentMd: record.sample.prose,
    contextManifestJson: '{}',
    criticReportJson: null,
    modelUsed: 'eval-replay',
    tokenUsageJson: '{}'
  });
  repo.setActiveChapterVersion(chId, versionId);
  repo.updateChapter(chId, {
    summaryShort: record.summaryShort,
    wordCount,
    status: record.stateExtractStatus === 'ok' ? 'finalized' : 'approved'
  });

  if (record.charactersAfterChapter) {
    for (const ch of record.charactersAfterChapter) {
      repo.upsertCharacter({
        id: ch.id,
        name: ch.name,
        aliasesJson: ch.aliasesJson,
        roleTier: ch.roleTier,
        coreCardV2Json: ch.coreCardV2Json,
        avatarPng: ch.avatarPng ?? null,
        arcPlanJson: ch.arcPlanJson,
        isActive: ch.isActive,
        ...(ch.isDraft !== undefined ? { isDraft: ch.isDraft } : {}),
        ...(ch.sourceChapterIndex !== undefined ? { sourceChapterIndex: ch.sourceChapterIndex } : {})
      });
    }
  }
  const knownCharIds = new Set(repo.listCharacters().map((c) => c.id));
  for (const snap of record.snapshotsAfterChapter) {
    if (!knownCharIds.has(snap.characterId)) {
      repo.upsertCharacter({
        id: snap.characterId,
        name: snap.characterId.slice(0, 24),
        aliasesJson: '[]',
        roleTier: 'supporting',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true,
        isDraft: true,
        sourceChapterIndex: snap.effectiveChapterIndex
      });
      knownCharIds.add(snap.characterId);
    }
    repo.upsertCharacterSnapshot(snap);
  }
  if (Object.keys(record.loreActivationState).length > 0) {
    repo.saveLoreActivationStateMap?.(record.loreActivationState);
  }

  // Only fixtures without an index snapshot need to reconstruct their prose chunks.
  if (retriever && record.stateExtractStatus === 'mock') {
    recordMockPlants(repo, record.sample.chapterIndex, record.sample.prose);
  }
  await retriever?.indexTextChunks({
    sourceType: 'chapter_prose',
    sourceId: chId,
    chapterIndex: record.sample.chapterIndex,
    text: record.sample.prose,
    extraTerms: ['老铜秤', '暗红印泥', '副牌', '寒铁关', '第七营']
  });
}

export function buildFallbackSummary(chapterTitle: string, prose: string): string {
  const compact = prose.replace(/\s+/g, ' ').trim();
  const head = compact.slice(0, 90);
  const tail = compact.length > 180 ? `…${compact.slice(-80)}` : '';
  return `《${chapterTitle}》：${head}${tail}`;
}

export function findTermsInText(text: string, terms: readonly string[]): string[] {
  return terms.filter((t) => t.trim().length > 0 && text.includes(t));
}

export async function buildRecallDiagnostics(params: {
  retriever: HybridRetriever;
  ch1Prose?: string;
  plantedProseByChapter?: ReadonlyMap<number, string>;
  contextChunks?: readonly Pick<MemoryChunkRecord, 'chapterIndex' | 'sourceType' | 'chunkText'>[];
  queryChapterIndex: number;
  seeds: typeof EVAL_FORESHADOWING_SEEDS;
}): Promise<EvalRecallDiagnostic[]> {
  const results: EvalRecallDiagnostic[] = [];
  const ch1Prose = params.plantedProseByChapter?.get(1) ?? params.ch1Prose ?? '';
  for (const seed of params.seeds) {
    const targetChapter = seed.plantedChapterIndex;
    if (params.queryChapterIndex < seed.expectedRecallMinChapter || targetChapter >= params.queryChapterIndex) {
      continue;
    }
    const plantedProse =
      params.plantedProseByChapter?.get(targetChapter) ??
      (targetChapter === 1 ? ch1Prose : '');
    const seedTermsInPlanted = findTermsInText(plantedProse, seed.keywords);
    const proof = checkPlantEvidence([seed], plantedProse)[0]!;
    const sourceChunks = (params.contextChunks ?? []).filter((chunk) =>
      chunk.sourceType !== 'lore' && chunk.chapterIndex === targetChapter);
    const contextText = sourceChunks.map((chunk) => chunk.chunkText).join('\n');
    const contextProof = checkPlantEvidence([seed], contextText)[0]!;
    const res = await params.retriever.retrieve({
      currentChapterIndex: params.queryChapterIndex,
      queryText: `${seed.title} ${seed.keywords.join(' ')}`,
      entityTerms: [...seed.keywords],
      topK: 5
    });
    const topHits = res.hits.map((h) => ({
      chapterIndex: h.chunk.chapterIndex,
      score: Number(h.score.toFixed(4)),
      reasons: h.reasons
    }));
    const rankIdx = res.hits.findIndex((h) => h.chunk.sourceType !== 'lore' && h.chunk.chapterIndex === targetChapter);
    const ch1Idx = res.hits.findIndex((h) => h.chunk.sourceType !== 'lore' && h.chunk.chapterIndex === 1);
    results.push({
      queryChapterIndex: params.queryChapterIndex,
      seedId: seed.id,
      seedTitle: seed.title,
      keywords: [...seed.keywords],
      plantedChapterIndex: targetChapter,
      plantedHitRank: rankIdx >= 0 ? rankIdx + 1 : null,
      seedTermsInCh1: findTermsInText(ch1Prose, seed.keywords),
      seedTermsInPlanted,
      missingRequiredTerms: proof.missingTerms,
      checkable: proof.status === 'matched',
      sourceInContext: sourceChunks.length > 0,
      requiredTermsInContext: contextProof.matchedTerms,
      allRequiredInContext: contextProof.status === 'matched',
      topHits,
      ch1HitRank: ch1Idx >= 0 ? ch1Idx + 1 : null,
      hit: rankIdx >= 0
    });
  }
  return results;
}
