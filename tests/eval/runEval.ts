import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OpenAICompatAdapter } from '../../src/main/infra/ai/openAiCompatAdapter';
import { lookupDefaultModelPricing } from '../../src/shared/contracts/ai';
import type {
  BetaReaderReport,
  CharacterSnapshotRecord,
  ProviderType
} from '../../src/shared/types/domain';
import { buildBetaReaderPrompt } from '../../src/main/domain/prompts';
import { checkPlantEvidence, type PlantEvidence } from '../../src/shared/utils/plantEvidence';
import { ContextAssembler } from '../../src/main/domain/memory/contextAssembler';
import { reviewContinuity } from '../../src/main/domain/memory/continuity';
import { buildReviewFacts, criticPreviousContext } from '../../src/main/domain/memory/contextFormatters';
import { CriticGate } from '../../src/main/domain/pipeline/criticGate';
import { LoreMatcher } from '../../src/main/domain/memory/loreMatcher';
import { buildSinglePassWriterPrompt, SceneWriter } from '../../src/main/domain/pipeline/sceneWriter';
import { StateExtractor } from '../../src/main/domain/pipeline/stateExtractor';
import { buildStyleAuditV2Report } from '../../src/main/domain/style';
import {
  BetaReaderReportSchema,
  type SceneBeat
} from '../../src/shared/contracts/pipeline';
import {
  EVAL_BOOK_FIXTURE,
  EVAL_FORESHADOWING_SEEDS,
  EVAL_WORD_RANGE,
  getEvalChapters,
  type EvalFixtureChapter
} from './fixture';
import {
  BOOK_MIGRATIONS,
  openSqliteDatabase,
  runSqliteMigrations
} from '../../src/main/infra/db';
import { BookRepository } from '../../src/main/infra/db/repositories/bookRepository';
import { HybridRetriever } from '../../src/main/infra/retrieval/hybridRetriever';
import { OpenAICompatRerankerClient } from '../../src/main/infra/retrieval/rerankerClient';
import {
  EVAL_LORE_ENTRIES,
  buildFallbackSummary,
  buildRecallDiagnostics,
  captureEvalMemory,
  collectContinuityIssues,
  createOpenAiCompatLlmClient,
  findTermsInText,
  generateTextViaStream,
  loadEvalCheckpoint,
  recordMockPlants,
  replayCompletedChapterIntoDb,
  restoreEvalMemory,
  saveEvalCheckpointAtomic,
  seedEvalBookDatabase,
  summarizeOocIssues,
  summarizeContinuity,
  validateCheckpointCompatibility,
  type EvalCheckpointChapterRecord,
  type EvalCheckpointPayload,
  type EvalOocIssueDetail,
  type EvalRecallDiagnostic
} from './evalHarnessHelpers';
import {
  computeEvalSummary,
  formatEvalMarkdown,
  type EvalSummaryReport
} from './metrics';

const EVAL_BANNED_PHRASES = ['嘴角勾起一抹弧度', '眼神微眯', '空气仿佛凝固了'];

function parseArg(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1]!.startsWith('--')) {
    return process.argv[idx + 1];
  }
  return fallback;
}

async function withTransientRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const retryable = Boolean(
        err && typeof err === 'object' && 'retryable' in err && (err as { retryable?: unknown }).retryable
      );
      if (!retryable || attempt === 3) {
        throw err;
      }
      console.warn(
        `[eval] transient error on ${label} (attempt ${attempt}/3), retrying in ${attempt * 2}s...`
      );
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw new Error(`Unreachable retry exit for ${label}`);
}

function collectCurrentSnapshots(
  repo: BookRepository,
  chapterIndex: number
): CharacterSnapshotRecord[] {
  const out: CharacterSnapshotRecord[] = [];
  for (const c of repo.listCharacters()) {
    const snaps = repo.listCharacterSnapshots(c.id);
    const exact = snaps.find((s) => s.effectiveChapterIndex === chapterIndex);
    if (exact) out.push(exact);
  }
  return out;
}

async function runClosedLoopEval(params: {
  mode: 'mock' | 'real';
  label: string;
  chapters: readonly EvalFixtureChapter[];
  budgetLimitUsd: number;
  checkpointPath: string;
  resume: boolean;
  fresh: boolean;
  withRepair: boolean;
  useRerank: boolean;
}): Promise<{
  modelLabel: string;
  rerankLabel: string;
  records: EvalCheckpointChapterRecord[];
  recallDiagnostics: EvalRecallDiagnostic[];
  resumedFromChapter: number;
}> {
  const { mode, label, chapters, budgetLimitUsd, checkpointPath, resume, fresh, withRepair, useRerank } = params;
  if (resume && fresh) throw new Error('Choose either --resume or --fresh, not both.');

  let adapter: OpenAICompatAdapter | null = null;
  let provider: {
    id: string;
    name: string;
    providerType: ProviderType;
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
    extraHeaders: Record<string, string>;
    isEnabled: boolean;
  } | null = null;
  let model = 'offline-mock';
  let modelLabel = 'offline-mock';

  if (mode === 'real') {
    const apiKey = process.env['EVAL_API_KEY'];
    const baseUrl = process.env['EVAL_BASE_URL'] ?? 'https://api.deepseek.com';
    model = process.env['EVAL_MODEL'] ?? 'deepseek-chat';
    const providerType: ProviderType =
      (process.env['EVAL_PROVIDER_TYPE'] as ProviderType | undefined) ??
      (baseUrl.toLowerCase().includes('deepseek.com') ? 'deepseek' : 'openai_compatible');
    if (!apiKey) {
      throw new Error(
        'Real eval mode requires EVAL_API_KEY (and optional EVAL_BASE_URL, EVAL_MODEL, EVAL_PROVIDER_TYPE).'
      );
    }
    modelLabel = `${providerType}:${model}`;
    adapter = new OpenAICompatAdapter({
      pricingLookup: {
        getPricing: (pt, m) => lookupDefaultModelPricing(pt, m)
      }
    });
    provider = {
      id: 'eval-provider',
      name: 'Eval Provider',
      providerType,
      baseUrl,
      apiKey,
      timeoutMs: Number(process.env['EVAL_TIMEOUT_MS']) || 300_000,
      extraHeaders: {},
      isEnabled: true
    };
  }

  const binding = { providerId: 'eval-provider', model, temperature: 0.7 };
  const rerankModel = process.env['EVAL_RERANK_MODEL'];
  const rerankBaseUrl = process.env['EVAL_RERANK_BASE_URL'] ?? process.env['EVAL_BASE_URL'] ?? '';
  const rerankLabel = mode === 'real' && useRerank && rerankModel && rerankBaseUrl ? rerankModel : 'off';
  const protocol = `v9p25-continuity:repair=${withRepair}:rerank=${rerankLabel}`;
  const existingCkpt = resume ? loadEvalCheckpoint(checkpointPath) : null;
  if (resume && !existingCkpt) throw new Error('No checkpoint to resume. Use --fresh to start a new run.');
  const completedRecords: EvalCheckpointChapterRecord[] = [];
  let resumedFromChapter = 0;

  if (existingCkpt) {
    validateCheckpointCompatibility(existingCkpt, {
      protocol,
      mode,
      model: modelLabel,
      totalChapters: chapters.length
    });
    completedRecords.push(...existingCkpt.completedChapters);
    resumedFromChapter = completedRecords.length;
    console.log(
      `[eval] resumed from checkpoint "${checkpointPath}" (${resumedFromChapter}/${chapters.length} chapters already complete)`
    );
  }

  const db = openSqliteDatabase(':memory:');
  const recallDiagnostics: EvalRecallDiagnostic[] = [];

  try {
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const { book, volume } = seedEvalBookDatabase(repo, chapters, budgetLimitUsd);
    const retriever = new HybridRetriever(repo);
    if (useRerank && mode === 'real') {
      const rerankApiKey = process.env['EVAL_RERANK_API_KEY'] ?? process.env['EVAL_API_KEY'] ?? '';
      if (rerankModel && rerankBaseUrl) {
        retriever.setRerankerClient(
          new OpenAICompatRerankerClient(
            {
              id: 'eval-reranker',
              name: 'Eval Reranker',
              providerType: 'openai_compatible',
              baseUrl: rerankBaseUrl,
              apiKey: rerankApiKey,
              timeoutMs: 30_000,
              extraHeaders: {},
              isEnabled: true
            },
            { providerId: 'eval-reranker', model: rerankModel }
          )
        );
      } else {
        console.warn('[eval] --rerank specified without EVAL_RERANK_MODEL / EVAL_RERANK_BASE_URL; continuing without reranker.');
      }
    }
    const assembler = new ContextAssembler(repo, { retriever });
    const matcher = new LoreMatcher();
    const evalLlmClient =
      mode === 'real' && adapter && provider
        ? createOpenAiCompatLlmClient(adapter, provider, binding, withTransientRetry)
        : null;
    const stateExtractor = evalLlmClient
      ? new StateExtractor(evalLlmClient, { chunkBuilder: retriever })
      : null;
    const evalWriter = evalLlmClient ? new SceneWriter(evalLlmClient) : null;
    const criticGate = evalLlmClient ? new CriticGate(evalLlmClient) : null;
    const { minWords, maxWords } = EVAL_WORD_RANGE;
    const wordToleranceRatio = (maxWords - book.targetChapterWords) / book.targetChapterWords;

    // Replay the original evidence, not another (potentially billed) reranker request.
    const plantedProseByChapter = new Map<number, string>();
    let spentUsd = 0;
    for (const rec of completedRecords) {
      spentUsd += rec.sample.costUsd;
      recallDiagnostics.push(...(rec.recallDiagnostics ?? []));
      await replayCompletedChapterIntoDb(repo, existingCkpt?.memory ? null : retriever, rec);
      plantedProseByChapter.set(rec.sample.chapterIndex, rec.sample.prose);
    }
    if (existingCkpt?.memory) restoreEvalMemory(repo, existingCkpt.memory);

    const persistCheckpoint = (): void => {
      const payload: EvalCheckpointPayload = {
        version: 1,
        protocol,
        label,
        mode,
        model: modelLabel,
        totalChapters: chapters.length,
        budgetLimitUsd,
        updatedAt: new Date().toISOString(),
        memory: captureEvalMemory(repo, volume.id),
        completedChapters: completedRecords
      };
      saveEvalCheckpointAtomic(checkpointPath, payload);
    };

    for (let idx = completedRecords.length; idx < chapters.length; idx += 1) {
      // Soft, chapter-level budget: never start a new chapter after reaching the limit.
      if (Number(spentUsd.toFixed(8)) >= budgetLimitUsd) {
        console.warn(`[eval] budget reached after ${idx} chapters; raise --budget and --resume to continue.`);
        break;
      }
      const ch = chapters[idx]!;
      const chapterRecord = repo.getChapterByIndex(ch.chapterIndex)!;
      const start = Date.now();
      const prevTail =
        idx > 0 ? completedRecords[idx - 1]!.sample.prose.slice(-500) : '';

      const loreHistoryBefore = repo.getLoreActivationStateMap?.() ?? {};
      const loreScan = matcher.scan({
        entries: EVAL_LORE_ENTRIES,
        seedText: `${ch.title}\n${ch.outlineBrief}\n${prevTail}`,
        currentChapterIndex: ch.chapterIndex,
        maxRecursionDepth: 1,
        activationHistory: loreHistoryBefore
      });
      const stickyActiveTitles = loreScan.dynamicEntries
        .filter((d) => d.stickyActive)
        .map((d) => d.entry.title);
      const suppressedLoreIds = loreScan.suppressedByRuleIds ?? [];

      // Real ContextAssembler wires P0 rules, P1 dynamic character snapshots + open foreshadowing,
      // P2 triggered lore + rolling summaries, and P3 anti-spoiler RAG memories!
      const assembled = await assembler.assemble({
        bookId: book.id,
        chapterIndex: ch.chapterIndex,
        chapterTitle: ch.title,
        chapterOutlineBrief: ch.outlineBrief,
        prevChapterTailProse: prevTail,
        persistLoreActivationState: true,
        featuredCharacterIds: ['char-lin', 'char-su'],
        ...(mode === 'real' ? { tokenModelId: model } : {})
      });
      const antiMotifInjected = Boolean(assembled.promptVariables.anti_motif_directive?.trim());
      const antiInfoLeakInjected = Boolean(assembled.promptVariables.anti_info_leak_directive?.trim());
      const ragRetrievedChapters = Array.from(
        new Set(assembled.manifest.ragChunks.map((c) => c.chapterIndex))
      ).sort((a, b) => a - b);
      const triggeredLoreTitles = assembled.manifest.triggeredLoreEntries.map(
        (l) => l.title
      );

      const chapterRecall = await buildRecallDiagnostics({
        retriever,
        plantedProseByChapter,
        contextChunks: repo.getMemoryChunksByIds(assembled.manifest.ragChunks.map((c) => c.chunkId)),
        queryChapterIndex: ch.chapterIndex,
        seeds: EVAL_FORESHADOWING_SEEDS
      });
      recallDiagnostics.push(...chapterRecall);

      const { prompt: writerPrompt } = buildSinglePassWriterPrompt({
        book, chapter: chapterRecord, beats: [], promptVariables: assembled.promptVariables,
        minChapterWords: minWords, wordToleranceRatio
      }, undefined, ch.outlineBrief);
      let initialPlantEvidence: PlantEvidence[] | undefined;

      let prose = ch.mockDraft;
      let criticScore = 84 + (ch.chapterIndex % 5);
      let initialCriticScore = criticScore;
      let criticPassed = true;
      let oocIssues: EvalOocIssueDetail[] = [];
      let initialOocIssues: EvalOocIssueDetail[] = [];
      let initialSignals: EvalCheckpointChapterRecord['initialSignals'];
      let repairApplied = false;
      let repairMode: 'targeted_patch' | 'full_rewrite' | undefined;
      let repairCostUsd = 0;
      let repairNote: string | undefined;
      let initialBlockReason: string | null = null;
      let finalBlockReason: string | null = null;
      let betaReport: BetaReaderReport | null = null;
      let promptTokens = 2800 + ch.chapterIndex * 120;
      let cachedTokens = ch.chapterIndex === 1 ? 0 : 1400 + ch.chapterIndex * 60;
      let costUsd = ch.chapterIndex === 1 ? 0.0042 : 0.0029;
      let summaryShort = buildFallbackSummary(ch.title, ch.mockDraft);
      let stateExtractStatus: 'ok' | 'fallback' | 'mock' = 'mock';
      let stateExtractError: string | undefined;

      if (mode === 'real' && adapter && provider && criticGate) {
        console.log(`[eval] running ch${ch.chapterIndex}/${chapters.length} (${model})...`);
        const draft = await withTransientRetry(`ch${ch.chapterIndex}:write`, () =>
          generateTextViaStream(adapter!, provider!, binding, {
            systemPrompt: writerPrompt.systemPrompt,
            userPrompt: writerPrompt.userPrompt,
            maxOutputTokens: 4096
          })
        );
        prose = draft.text;

        const beats: SceneBeat[] = [{
          beat_index: 1,
          scene_location: '以本章细纲为准',
          pov_character: '林渊',
          characters_present: ['林渊', '苏砚'],
          goal_and_conflict: ch.outlineBrief,
          information_delta: '按本章信息差边界推进，严禁提前泄底。',
          forbidden_spoilers: [],
          target_words: book.targetChapterWords
        }];
        const facts = buildReviewFacts(assembled.promptVariables);
        // The eval client already retries transient JSON failures. Use the production
        // pre-check and gate for both passes, including hard minimum length violations.
        const review = (draftProse: string) => criticGate.evaluate({
          book,
          chapter: chapterRecord,
          draftProse,
          beats,
          worldAndLoreFacts: facts.worldRulesAndLore,
          plantTasks: facts.plantTasks,
          continuity: assembled.promptVariables.continuity_frame,
          characterSnapshotsFacts: facts.characterSnapshots,
          prevChapterTailSummary: criticPreviousContext(assembled, completedRecords[idx - 1]?.summaryShort ?? ''),
          customBannedPhrases: EVAL_BANNED_PHRASES,
          minWordCount: minWords,
          wordToleranceRatio
        });
        let critic = await review(prose);
        initialPlantEvidence = critic.report.plantEvidence;
        initialCriticScore = critic.report.total_score;
        initialBlockReason = critic.report.blockReason;
        initialOocIssues = collectContinuityIssues(critic.report.issues, ch.chapterIndex, prose);
        initialSignals = critic.report.continuitySignals ?? [];
        promptTokens = draft.usage.promptTokens + critic.usage.promptTokens;
        cachedTokens = draft.usage.cachedTokens + critic.usage.cachedTokens;
        costUsd = draft.costUsd + critic.costUsd;

        if (withRepair && evalWriter && !critic.report.passed) {
          console.log(`[eval] ch${ch.chapterIndex} triggering 1-pass repair: ${critic.report.blockReason}`);
          const repaired = await withTransientRetry(`ch${ch.chapterIndex}:repair`, () =>
            evalWriter.repairDraft({
              book,
              chapter: chapterRecord,
              promptVariables: assembled.promptVariables,
              beats,
              originalDraft: prose,
              criticIssues: critic.report.issues,
              overallRepairPrompt: critic.report.overall_repair_prompt ?? null,
              localRuleWarnings: critic.report.localRuleReport.warnings,
              customBannedPhrases: EVAL_BANNED_PHRASES,
              minChapterWords: minWords,
              wordToleranceRatio,
              autoExpandUnderLength: false
            })
          );
          prose = repaired.contentMd;
          repairApplied = true;
          repairMode = repaired.repairMode;
          repairCostUsd = repaired.costUsd;
          repairNote = repaired.styleWarnings
            .find((w) => w.includes('已安全回退为整章返修') || w.includes('局部定向修补完成'));
          if (repairNote) {
            console.log(`[eval] ch${ch.chapterIndex} repair -> ${repaired.repairMode}: ${repairNote}`);
          }
          promptTokens += repaired.usage.promptTokens;
          cachedTokens += repaired.usage.cachedTokens;
          costUsd += repaired.costUsd;

          critic = await review(prose);
          promptTokens += critic.usage.promptTokens;
          cachedTokens += critic.usage.cachedTokens;
          costUsd += critic.costUsd;
          repairCostUsd += critic.costUsd;
        }

        const betaPrompt = buildBetaReaderPrompt({
          chapterIndex: ch.chapterIndex,
          chapterTitle: ch.title,
          platformTaste: 'qidian',
          prevChapterSummary:
            assembled.promptVariables.p2_rolling_summaries.slice(-300) ||
            prevTail.slice(-200),
          draftProse: prose
        });
        const beta = await withTransientRetry(`ch${ch.chapterIndex}:beta`, () =>
          adapter!.generateStructuredJson(provider!, binding, {
            systemPrompt: betaPrompt.systemPrompt,
            userPrompt: betaPrompt.userPrompt,
            schema: BetaReaderReportSchema
          })
        );

        criticScore = critic.report.total_score;
        criticPassed = critic.report.passed;
        finalBlockReason = critic.report.blockReason;
        oocIssues = collectContinuityIssues(critic.report.issues, ch.chapterIndex, prose);
        betaReport = beta.data;
        promptTokens += beta.usage.promptTokens;
        cachedTokens += beta.usage.cachedTokens;
        costUsd += beta.costUsd;

        const versionId = `ver-eval-${ch.chapterIndex}`;
        repo.createChapterVersion({
          id: versionId,
          chapterId: chapterRecord.id,
          source: 'ai_initial',
          contentMd: prose,
          contextManifestJson: JSON.stringify(assembled.manifest),
          criticReportJson: JSON.stringify(critic.report),
          modelUsed: model,
          tokenUsageJson: JSON.stringify(draft.usage)
        });
        repo.setActiveChapterVersion(chapterRecord.id, versionId);

        if (stateExtractor) {
          try {
            const extracted = await stateExtractor.extractAndCommit({
              repo,
              book,
              volume,
              chapter: chapterRecord,
              versionId,
              finalProse: prose
            });
            summaryShort =
              extracted.chapter.summaryShort || buildFallbackSummary(ch.title, prose);
            promptTokens += extracted.usage.promptTokens;
            cachedTokens += extracted.usage.cachedTokens;
            costUsd += extracted.costUsd;
            stateExtractStatus = 'ok';
          } catch (err) {
            stateExtractStatus = 'fallback';
            stateExtractError = err instanceof Error ? err.message : String(err);
            summaryShort = buildFallbackSummary(ch.title, prose);
            repo.updateChapter(chapterRecord.id, {
              summaryShort,
              wordCount: prose.replace(/\s+/g, '').length,
              status: 'approved'
            });
            await retriever.indexTextChunks({
              sourceType: 'chapter_prose',
              sourceId: chapterRecord.id,
              chapterIndex: ch.chapterIndex,
              text: prose,
              extraTerms: ['老铜秤', '暗红印泥', '副牌', '寒铁关', '第七营']
            });
          }
        }
      } else {
        recordMockPlants(repo, ch.chapterIndex, prose);
        betaReport = {
          total_score: 80 + (ch.chapterIndex % 6),
          platform_taste: 'qidian',
          is_golden_three: ch.chapterIndex <= 3,
          drop_off_risk: 'low',
          dimension_scores: {
            opening_grip: 21,
            anticipation_tension: 20,
            payoff_density: 19,
            hook_strength: 22
          },
          reader_verdict: '开篇切入迅速，人物试探与悬念钩子紧凑。',
          suggestions: []
        };
        const versionId = `ver-eval-${ch.chapterIndex}`;
        repo.createChapterVersion({
          id: versionId,
          chapterId: chapterRecord.id,
          source: 'ai_initial',
          contentMd: prose,
          contextManifestJson: JSON.stringify(assembled.manifest),
          criticReportJson: null,
          modelUsed: 'offline-mock',
          tokenUsageJson: '{}'
        });
        repo.setActiveChapterVersion(chapterRecord.id, versionId);
        repo.updateChapter(chapterRecord.id, {
          summaryShort,
          wordCount: prose.replace(/\s+/g, '').length,
          status: 'approved'
        });
        await retriever.indexTextChunks({
          sourceType: 'chapter_prose',
          sourceId: chapterRecord.id,
          chapterIndex: ch.chapterIndex,
          text: prose,
          extraTerms: ['老铜秤', '暗红印泥', '副牌', '寒铁关', '第七营']
        });
      }

      const finalPlantEvidence = checkPlantEvidence(assembled.promptVariables.plant_tasks ?? [], prose);
      const finalSignals = reviewContinuity(assembled.promptVariables.continuity_frame, prose);
      if (mode === 'mock' && finalPlantEvidence.some((entry) => entry.status === 'missing')) {
        criticPassed = false;
        finalBlockReason = '伏笔埋设未通过';
      }
      const nextRecord: EvalCheckpointChapterRecord = {
        initialPlantEvidence: initialPlantEvidence ?? finalPlantEvidence,
        finalPlantEvidence,
        sample: {
          chapterIndex: ch.chapterIndex,
          title: ch.title,
          targetWords:
            mode === 'mock'
              ? Math.max(200, ch.mockDraft.replace(/\s+/g, '').length)
              : EVAL_BOOK_FIXTURE.book.targetChapterWords,
          prose,
          criticScore,
          criticPassed,
          oocIssueCount: oocIssues.length,
          betaReport,
          promptTokens,
          cachedTokens,
          costUsd,
          durationMs: Math.max(1, Date.now() - start)
        },
        summaryShort,
        oocIssues,
        ragRetrievedChapters,
        recallDiagnostics: chapterRecall,
        triggeredLoreTitles,
        stickyActiveTitles,
        suppressedLoreIds,
        loreActivationState: repo.getLoreActivationStateMap?.() ?? {},
        charactersAfterChapter: repo.listCharacters(),
        snapshotsAfterChapter: collectCurrentSnapshots(repo, ch.chapterIndex),
        stateExtractStatus,
        ...(stateExtractError ? { stateExtractError } : {}),
        antiMotifInjected,
        antiInfoLeakInjected,
        initialCriticScore,
        initialOocCount: initialOocIssues.length,
        initialOocIssues, initialSignals: initialSignals ?? finalSignals, finalSignals,
        initialBlockReason,
        finalBlockReason,
        repairApplied,
        ...(repairMode ? { repairMode } : {}),
        repairCostUsd,
        ...(repairNote ? { repairNote } : {})
      };
      completedRecords.push(nextRecord);
      spentUsd += costUsd;
      plantedProseByChapter.set(ch.chapterIndex, prose);
      persistCheckpoint();

      if (mode === 'real') {
        console.log(
          `[eval] ch${ch.chapterIndex}/${chapters.length} done · critic=${criticScore} · ooc=${oocIssues.length} · rag=[${ragRetrievedChapters.join(',')}] · state=${stateExtractStatus} · $${costUsd.toFixed(4)} · checkpoint saved`
        );
      }
    }

    return {
      modelLabel,
      rerankLabel,
      records: completedRecords,
      recallDiagnostics,
      resumedFromChapter
    };
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const mode = (parseArg('mode', 'mock') === 'real' ? 'real' : 'mock') as 'mock' | 'real';
  const requestedChapters = Math.max(1, Math.min(10, Number(parseArg('chapters', '3')) || 3));
  const chapters = getEvalChapters(requestedChapters);
  const budgetLimitUsd = Number(parseArg('budget', mode === 'mock' ? '0.05' : '5'));
  if (!Number.isFinite(budgetLimitUsd) || budgetLimitUsd <= 0) {
    throw new Error('--budget must be a positive, finite USD amount.');
  }
  const label = parseArg(
    'label',
    `v9p2-${mode}-${chapters.length}ch`
  )!;
  const outDir = resolve(process.cwd(), 'out/eval-reports');
  mkdirSync(outDir, { recursive: true });
  const checkpointPath = resolve(
    parseArg('checkpoint', resolve(outDir, `.checkpoint-${label}.json`))!
  );
  const resume = process.argv.includes('--resume');
  const fresh = process.argv.includes('--fresh');
  const withRepair = process.argv.includes('--with-repair');
  const useRerank = process.argv.includes('--rerank');
  const saveProse = !process.argv.includes('--no-save-prose');
  const baselinePath = parseArg('baseline');

  const bannedPhrases = EVAL_BANNED_PHRASES;
  const { modelLabel, rerankLabel, records, recallDiagnostics, resumedFromChapter } =
    await runClosedLoopEval({
      mode,
      label,
      chapters,
      budgetLimitUsd,
      checkpointPath,
      resume,
      fresh,
      withRepair,
      useRerank
    });

  const samples = records.map((r) => r.sample);
  const report = computeEvalSummary({ label, mode, bannedPhrases, samples });

  let baseline: EvalSummaryReport | null = null;
  if (baselinePath && existsSync(baselinePath)) {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as EvalSummaryReport;
  }

  const cumulativeCost = Number(samples.reduce((sum, s) => sum + s.costUsd, 0).toFixed(8));
  const budgetTrippedAtChapter = records.length < chapters.length ? records.length : null;

  const stickyLoreActivations = records.filter((r) => r.stickyActiveTitles.length > 0).length;
  const cooldownSkips = records.filter((r) => r.suppressedLoreIds.length > 0).length;
  const stateExtractOkCount = records.filter((r) => r.stateExtractStatus === 'ok').length;
  const stateExtractFallbackCount = records.filter((r) => r.stateExtractStatus === 'fallback').length;
  const antiMotifCount = records.filter((r) => r.antiMotifInjected).length;
  const antiInfoLeakCount = records.filter((r) => r.antiInfoLeakInjected).length;
  const repairCount = records.filter((r) => r.repairApplied).length;
  const totalRepairCostUsd = records.reduce((acc, r) => acc + (r.repairCostUsd ?? 0), 0);
  const recallHits = recallDiagnostics.filter((d) => d.hit).length;
  const recallChecks = recallDiagnostics.length;
  const ch1Diagnostics = recallDiagnostics.filter((d) => d.plantedChapterIndex === 1);
  const ch1RecallHits = ch1Diagnostics.filter((d) => d.hit).length;
  const ch1RecallChecks = ch1Diagnostics.length;
  const checkableRecall = recallDiagnostics.filter((d) => d.checkable);
  const checkableRecallHits = checkableRecall.filter((d) => d.hit).length;
  const sourceInContext = recallDiagnostics.filter((d) => d.sourceInContext).length;
  const termsInContext = recallDiagnostics.filter((d) => d.allRequiredInContext).length;
  const plantResults = records.flatMap((r) => (r.finalPlantEvidence ?? []).map((row, i) => ({
    chapterIndex: r.sample.chapterIndex, initial: r.initialPlantEvidence?.[i], final: row
  })));
  const payoffResults = records.flatMap(({ sample }) => checkPlantEvidence(
    EVAL_FORESHADOWING_SEEDS.filter((seed) => seed.payoffChapters.includes(sample.chapterIndex)), sample.prose
  ).map((row) => ({ chapterIndex: sample.chapterIndex, ...row })));
  const plantMatches = plantResults.filter((row) => row.final.status === 'matched').length;
  const payoffMatches = payoffResults.filter((row) => row.status === 'matched').length;
  const repairDetails = records
    .filter((r) => r.repairApplied)
    .map((r) => ({
      chapterIndex: r.sample.chapterIndex,
      mode: r.repairMode ?? 'full_rewrite',
      beforeScore: r.initialCriticScore ?? r.sample.criticScore,
      afterScore: r.sample.criticScore,
      beforeIssues: r.initialOocCount,
      afterIssues: r.sample.oocIssueCount,
      trigger: r.initialBlockReason,
      passed: r.sample.criticPassed,
      costUsd: Number((r.repairCostUsd ?? 0).toFixed(4)),
      note: r.repairNote ?? ''
    }));
  const evalCharsAsRecords = EVAL_BOOK_FIXTURE.characters.map((c) => ({
    id: c.id,
    name: c.name,
    aliasesJson: '[]',
    roleTier: c.roleTier,
    coreCardV2Json: '{}',
    avatarPng: null,
    arcPlanJson: '{}',
    isActive: true,
    createdAt: 0,
    updatedAt: 0
  }));
  const motifAudit = buildStyleAuditV2Report({
    bookId: 'eval-diag',
    chapters: samples.map((s) => ({
      chapterIndex: s.chapterIndex,
      title: s.title,
      contentMd: s.prose
    })),
    characters: evalCharsAsRecords,
    loreEntries: EVAL_LORE_ENTRIES,
    bannedPhrases,
    platformPreset: 'standard'
  });
  const nonEntityMotifs = motifAudit.motifs
    .filter((m) => m.suggestedBan)
    .map((m) => `${m.phrase}(${m.chapterCount}ch/${m.totalCount}x)`);
  const allOocIssues = records.flatMap((r) => r.oocIssues);
  const continuity = {
    initial: summarizeContinuity(records.flatMap((r) => r.initialOocIssues ?? [])),
    final: summarizeContinuity(allOocIssues),
    initialSignals: records.reduce((sum, r) => sum + (r.initialSignals?.length ?? 0), 0),
    finalSignals: records.reduce((sum, r) => sum + (r.finalSignals?.length ?? 0), 0)
  };
  const issueBreakdown = summarizeOocIssues(allOocIssues);
  const blockedChapters = records.filter((r) => !r.sample.criticPassed).map((r) => ({
    chapterIndex: r.sample.chapterIndex,
    reason: r.finalBlockReason
  }));

  const longHorizon = {
    model: modelLabel,
    closedLoopMemory: true,
    chaptersRequested: chapters.length,
    resumedFromChapter,
    checkpointPath,
    recallHits,
    recallChecks,
    recallRate: recallChecks > 0 ? Number((recallHits / recallChecks).toFixed(3)) : null,
    ch1ClueRecallHits: ch1RecallHits,
    ch1ClueRecallChecks: ch1RecallChecks,
    ch1ClueRecallRate:
      ch1RecallChecks > 0 ? Number((ch1RecallHits / ch1RecallChecks).toFixed(3)) : 0,
    checkableRecallHits,
    checkableRecallChecks: checkableRecall.length,
    plantResults, plantMatches, payoffResults, payoffMatches, sourceInContext, termsInContext,
    nonEntityMotifCount: nonEntityMotifs.length,
    nonEntityMotifs,
    stickyLoreActivations,
    cooldownSkips,
    stateExtractOkCount,
    stateExtractFallbackCount,
    antiMotifCount,
    antiInfoLeakCount,
    withRepair,
    repairCount,
    repairDetails,
    totalRepairCostUsd: Number(totalRepairCostUsd.toFixed(6)),
    rerankLabel,
    budgetLimitUsd,
    cumulativeCost,
    budgetTrippedAtChapter,
    resumeCheckpointStage: budgetTrippedAtChapter ? 'write' : null,
    recallDiagnostics,
    issueBreakdown,
    continuity,
    blockedChapters,
    oocIssues: allOocIssues,
    chapterEvidence: records.map((r) => ({
      chapterIndex: r.sample.chapterIndex,
      title: r.sample.title,
      proseLength: r.sample.prose.replace(/\s+/g, '').length,
      initialOocIssues: r.initialOocIssues,
      initialSignals: r.initialSignals, finalSignals: r.finalSignals,
      seedKeywordMatches: findTermsInText(
        r.sample.prose,
        EVAL_FORESHADOWING_SEEDS.flatMap((s) => s.keywords)
      ),
      ragRetrievedChapters: r.ragRetrievedChapters,
      triggeredLoreTitles: r.triggeredLoreTitles,
      stickyActiveTitles: r.stickyActiveTitles,
      suppressedLoreIds: r.suppressedLoreIds,
      stateExtractStatus: r.stateExtractStatus,
      ...(r.stateExtractError ? { stateExtractError: r.stateExtractError } : {}),
      summaryShort: r.summaryShort,
      ...(saveProse ? { prose: r.sample.prose } : {})
    }))
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = resolve(outDir, `${label}-${stamp}.json`);
  const mdPath = resolve(outDir, `${label}-${stamp}.md`);
  const baseMarkdown = formatEvalMarkdown(report, baseline);
  const lines = [
    baseMarkdown,
    '',
    '## 长程闭环诊断与证据留存（V8 P1+）',
    '',
    `- 模型：\`${modelLabel}\` · ${mode === 'mock' ? '离线短样本，仅验证链路；字数、评分与费用不代表生成质量。' : '生产 CriticGate 初审与复审；评测保留未通过的终稿继续统计，不等于生产放行。'}`,
    `- 终稿未通过质检：${blockedChapters.map((c) => `第 ${c.chapterIndex} 章：${c.reason}`).join('；') || '无'}`,
    `- OOC / 信息差分项：${issueBreakdown.map((g) => `${g.key} ${g.count} 条（${g.chapters.length} 章）`).join('；') || '无'}`,
    `- 严重泄密（major/critical）：初稿 ${continuity.initial.blockingLeaks.count} → 终稿 ${continuity.final.blockingLeaks.count} 条，涉及 ${continuity.final.blockingLeaks.chapters.length} 章，其中 ${continuity.final.blockingLeaks.exactQuotes} 条引文可逐字定位。`,
    `- 终稿轻微信息差 ${continuity.final.minorLeaks.count} 条；人设硬伤 ${continuity.final.blockingOoc.count} 条，一般 OOC ${continuity.final.generalOoc.count} 条。`,
    `- 本地连贯性疑点：初稿 ${continuity.initialSignals} → 终稿 ${continuity.finalSignals} 条（不计入模型问题率，不单独触发返修）。`,
    `- 断点续跑：${resumedFromChapter >= chapters.length ? `已完成（${resumedFromChapter}/${chapters.length} 直接汇总）` : resumedFromChapter > 0 ? `自第 ${resumedFromChapter + 1} 章恢复` : '从第 1 章启动'}（checkpoint: \`${checkpointPath}\`）`,
    `- 状态抽取：成功 \`${stateExtractOkCount}\` / 回退 \`${stateExtractFallbackCount}\`（mock 模式跳过 LLM 抽取）`,
    `- V9 P1 约束注入：Anti-Motif \`${antiMotifCount}/${records.length}\` 章 · Anti-Info-Leak \`${antiInfoLeakCount}/${records.length}\` 章 · Reranker: \`${rerankLabel}\``,
    `- 自动返修（\`--with-repair=${withRepair}\`）：触发 \`${repairCount}\` 章 · 返修增耗 \`$${totalRepairCostUsd.toFixed(4)}\``,
    `- 非专名母题诊断（排除角色/设定词条）：\`${nonEntityMotifs.length}\` 个${nonEntityMotifs.length > 0 ? `（${nonEntityMotifs.slice(0, 12).join('、')}）` : ''}`,
    `- 伏笔原词核验：埋种章 \`${plantMatches}/${plantResults.length}\`，计划回收章 \`${payoffMatches}/${payoffResults.length}\`。只核验指定原词，不代表剧情已回收。`,
    `- 独立 Top-5 查询命中来源章：全部 \`${recallHits}/${recallChecks}\`；仅计必现词齐全的可检项 \`${checkableRecallHits}/${checkableRecall.length}\`。`,
    `- 实际写手 P3：包含来源章切片 \`${sourceInContext}/${recallChecks}\`，其中原词齐全 \`${termsInContext}/${recallChecks}\`（不含 P1 账本及 P2 滚动摘要）。`,
    `- LoreMatcher 跨章 Sticky 续激活：\`${stickyLoreActivations}\` 次；Cooldown 跳过：\`${cooldownSkips}\` 次`,
    `- 章间软预算：已记录 $${cumulativeCost.toFixed(4)} / $${budgetLimitUsd.toFixed(4)}。${budgetTrippedAtChapter ? `第 ${budgetTrippedAtChapter} 章后已暂停；调高 --budget 并用 --resume 继续。` : '已完成。'}单章可超额，未计价请求不在内。`,
    '',
    '| 章节 | 标题 | 字数 | Critic | OOC | RAG召回章 | Sticky/触发词条 | 状态抽取 | 缓存命中 | 费用(USD) |',
    '| :---: | :--- | :---: | :---: | :---: | :---: | :--- | :---: | :---: | :---: |',
    ...records.map((r) => {
      const s = r.sample;
      const cacheStr =
        s.promptTokens > 0 ? `${((s.cachedTokens / s.promptTokens) * 100).toFixed(1)}%` : '—';
      const loreStr =
        r.stickyActiveTitles.length > 0
          ? `sticky:${r.stickyActiveTitles.join('/')}`
          : r.triggeredLoreTitles.join('/') || '—';
      const criticCell = r.repairApplied
        ? `${r.initialCriticScore ?? s.criticScore}→${s.criticScore}(${r.repairMode === 'targeted_patch' ? 'patch' : 'full'})`
        : `${s.criticScore}`;
      return `| ${s.chapterIndex} | ${s.title} | ${s.prose.replace(/\s+/g, '').length} | ${criticCell} | ${s.oocIssueCount} | [${r.ragRetrievedChapters.join(',') || '—'}] | ${loreStr} | ${r.stateExtractStatus} | ${cacheStr} | $${s.costUsd.toFixed(4)} |`;
    })
  ];

  if (repairDetails.length > 0) {
    lines.push(
      '',
      '### 返修决策明细（targeted_patch vs full_rewrite 归因）',
      '',
      ...repairDetails.map(
        (d) =>
          `- **第 ${d.chapterIndex} 章** [${d.mode}] ${d.trigger} · Critic \`${d.beforeScore}→${d.afterScore}\` · OOC/信息差 ${d.beforeIssues}→${d.afterIssues} · 复审${d.passed ? '通过' : '未通过'} · 增耗 \`$${d.costUsd.toFixed(4)}\`${d.note ? ` · ${d.note}` : ''}`
      )
    );
  }

  if (plantResults.length) {
    const describe = (row?: PlantEvidence) => !row ? '—' : row.status === 'missing'
      ? `缺 ${row.missingTerms.join('、')}` : row.matchedTerms.join('、') || '人工核对';
    lines.push('', '### 伏笔埋设与回收章原词证据', '',
      ...plantResults.map((r) => `- 第 ${r.chapterIndex} 章《${r.final.title}》：初稿 ${describe(r.initial)} → 终稿 ${describe(r.final)}`),
      ...payoffResults.map((r) => `- 第 ${r.chapterIndex} 章《${r.title}》回收章：${describe(r)}`));
  }

  if (recallDiagnostics.length > 0) {
    lines.push(
      '',
      '### 伏笔召回证据表（按埋种章核验，区分「未写原词」vs「排序被压」）',
      '',
      '| 查询章 | 埋种章 | 伏笔 | 检索词命中 | 必现词 | Top-5 召回章次 | 来源章排名 | P3 来源章原词 |',
      '| :---: | :---: | :--- | :--- | :--- | :--- | :---: | :--- |',
      ...recallDiagnostics.map(
        (d) =>
          `| ${d.queryChapterIndex} | #${d.plantedChapterIndex} | ${d.seedTitle} | ${d.seedTermsInPlanted.join('、') || '无'} | ${d.checkable ? '齐全' : `缺 ${d.missingRequiredTerms.join('、')}`} | ${d.topHits.map((h) => `#${h.chapterIndex}(${h.score})`).join(' ') || '无'} | ${d.plantedHitRank ?? 'MISS'} | ${d.sourceInContext ? d.requiredTermsInContext.join('、') || '未含原词' : '未送入'} |`
      )
    );
  }

  if (allOocIssues.length > 0) {
    lines.push(
      '',
      '### OOC / 信息泄露明细',
      '',
      ...allOocIssues.map(
        (o) =>
          `- **第 ${o.chapterIndex} 章** [${o.severity}/${o.category}]「${o.quote}」：${o.explanation}`
      )
    );
  }

  const markdown = lines.join('\n');
  writeFileSync(jsonPath, JSON.stringify({ ...report, longHorizon }, null, 2), 'utf8');
  writeFileSync(mdPath, markdown, 'utf8');

  console.log(markdown);
  console.log(`\nSaved JSON: ${jsonPath}\nSaved MD:   ${mdPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
