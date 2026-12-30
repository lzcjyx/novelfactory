import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OpenAICompatAdapter } from '../../src/main/infra/ai/openAiCompatAdapter';
import { lookupDefaultModelPricing } from '../../src/shared/contracts/ai';
import type {
  BetaReaderReport,
  CharacterSnapshotRecord,
  ProviderType
} from '../../src/shared/types/domain';
import {
  buildBetaReaderPrompt,
  buildCriticPrompt,
  buildProseWriterPrompt
} from '../../src/main/domain/prompts';
import { ContextAssembler } from '../../src/main/domain/memory/contextAssembler';
import { LoreMatcher } from '../../src/main/domain/memory/loreMatcher';
import { SceneWriter } from '../../src/main/domain/pipeline/sceneWriter';
import { StateExtractor } from '../../src/main/domain/pipeline/stateExtractor';
import { buildStyleAuditV2Report } from '../../src/main/domain/style';
import {
  BetaReaderReportSchema,
  CriticReportSchema,
  normalizeCriticReportPayload
} from '../../src/shared/contracts/pipeline';
import {
  EVAL_BOOK_FIXTURE,
  EVAL_FORESHADOWING_SEEDS,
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
  createOpenAiCompatLlmClient,
  findTermsInText,
  generateTextViaStream,
  loadEvalCheckpoint,
  replayCompletedChapterIntoDb,
  saveEvalCheckpointAtomic,
  seedEvalBookDatabase,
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
  if (fresh && existsSync(checkpointPath)) {
    rmSync(checkpointPath, { force: true });
  }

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
  const existingCkpt = resume ? loadEvalCheckpoint(checkpointPath) : null;
  const completedRecords: EvalCheckpointChapterRecord[] = [];
  let resumedFromChapter = 0;

  if (existingCkpt) {
    validateCheckpointCompatibility(existingCkpt, {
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
    let rerankLabel = 'off';
    if (useRerank && mode === 'real') {
      const rerankModel = process.env['EVAL_RERANK_MODEL'];
      const rerankApiKey = process.env['EVAL_RERANK_API_KEY'] ?? process.env['EVAL_API_KEY'] ?? '';
      const rerankBaseUrl = process.env['EVAL_RERANK_BASE_URL'] ?? process.env['EVAL_BASE_URL'] ?? '';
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
        rerankLabel = rerankModel;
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

    // On both fresh and resumed runs, query only the chapters indexed before this one.
    const plantedProseByChapter = new Map<number, string>();
    const recordRecall = async (queryChapterIndex: number): Promise<void> => {
      const diagnostics = await buildRecallDiagnostics({
        retriever,
        plantedProseByChapter,
        queryChapterIndex,
        seeds: EVAL_FORESHADOWING_SEEDS
      });
      recallDiagnostics.push(...diagnostics);
    };

    // Replay already-completed chapters from checkpoint into SQLite + retriever + LoreMatcher state.
    for (const rec of completedRecords) {
      await recordRecall(rec.sample.chapterIndex);
      await replayCompletedChapterIntoDb(repo, retriever, rec);
      plantedProseByChapter.set(rec.sample.chapterIndex, rec.sample.prose);
    }

    const persistCheckpoint = (): void => {
      const payload: EvalCheckpointPayload = {
        version: 1,
        label,
        mode,
        model: modelLabel,
        totalChapters: chapters.length,
        budgetLimitUsd,
        updatedAt: new Date().toISOString(),
        completedChapters: completedRecords
      };
      saveEvalCheckpointAtomic(checkpointPath, payload);
    };

    for (let idx = completedRecords.length; idx < chapters.length; idx += 1) {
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

      await recordRecall(ch.chapterIndex);

      const softWrapUpNote = `\n\n【字数上限收束提醒】目标约 900 字（700–1100 字），进入收尾请果断落钩，避免超过 1100 字。`;
      const writerPrompt = buildProseWriterPrompt({
        povMode: book.povMode,
        bannedPhrasesList: assembled.promptVariables.banned_phrases_list,
        minWords: 700,
        maxWords: 1100,
        styleFewShotSamples: assembled.promptVariables.style_few_shot_samples,
        dnaHookProtectionDirective:
          assembled.promptVariables.dna_hook_protection_directive,
        antiMotifDirective: assembled.promptVariables.anti_motif_directive,
        antiInfoLeakDirective: assembled.promptVariables.anti_info_leak_directive,
        p0WorldRules: assembled.promptVariables.p0_world_rules,
        p2TriggeredLore: assembled.promptVariables.p2_triggered_lore,
        p1CharacterCardsAndSnapshots:
          assembled.promptVariables.p1_character_cards_and_snapshots,
        p2RollingSummaries: assembled.promptVariables.p2_rolling_summaries,
        p3RagMemories: assembled.promptVariables.p3_rag_memories,
        p1OpenForeshadowing: assembled.promptVariables.p1_open_foreshadowing,
        prevChapterTailProse: assembled.promptVariables.prev_chapter_tail_prose,
        chapterIndex: ch.chapterIndex,
        chapterTitle: ch.title,
        chapterBeatsFormatted: `${ch.outlineBrief}${softWrapUpNote}`
      });

      let prose = ch.mockDraft;
      let criticScore = 84 + (ch.chapterIndex % 5);
      let initialCriticScore = criticScore;
      let criticPassed = true;
      let oocIssues: EvalOocIssueDetail[] = [];
      let initialOocCount = 0;
      let repairApplied = false;
      let repairMode: 'targeted_patch' | 'full_rewrite' | undefined;
      let repairCostUsd = 0;
      let repairNote: string | undefined;
      let betaReport: BetaReaderReport | null = null;
      let promptTokens = 2800 + ch.chapterIndex * 120;
      let cachedTokens = ch.chapterIndex === 1 ? 0 : 1400 + ch.chapterIndex * 60;
      let costUsd = ch.chapterIndex === 1 ? 0.0042 : 0.0029;
      let summaryShort = buildFallbackSummary(ch.title, ch.mockDraft);
      let stateExtractStatus: 'ok' | 'fallback' | 'mock' = 'mock';
      let stateExtractError: string | undefined;

      if (mode === 'real' && adapter && provider) {
        console.log(`[eval] running ch${ch.chapterIndex}/${chapters.length} (${model})...`);
        const draft = await withTransientRetry(`ch${ch.chapterIndex}:write`, () =>
          generateTextViaStream(adapter!, provider!, binding, {
            systemPrompt: writerPrompt.systemPrompt,
            userPrompt: writerPrompt.userPrompt,
            maxOutputTokens: 4096
          })
        );
        prose = draft.text;

        const criticWorldFacts = [
          assembled.promptVariables.p0_world_rules,
          assembled.promptVariables.p2_triggered_lore,
          assembled.promptVariables.anti_motif_directive
        ]
          .filter(Boolean)
          .join('\n\n');
        const criticCharacterFacts = [
          assembled.promptVariables.p1_character_cards_and_snapshots,
          assembled.promptVariables.anti_info_leak_directive
        ]
          .filter(Boolean)
          .join('\n\n');
        const buildEvalCriticPrompt = (draftProse: string) =>
          buildCriticPrompt({
            passThreshold: 75,
            povMode: book.povMode,
            worldAndLoreFacts: criticWorldFacts,
            characterSnapshotsFacts: criticCharacterFacts,
            chapterBeatsFormatted: ch.outlineBrief,
            prevChapterTailSummary:
              assembled.promptVariables.p2_rolling_summaries || prevTail.slice(-200),
            localRuleWarnings: '无',
            chapterIndex: ch.chapterIndex,
            draftProse
          });
        const initialCriticPrompt = buildEvalCriticPrompt(prose);
        let critic = await withTransientRetry(`ch${ch.chapterIndex}:critic`, () =>
          adapter!.generateStructuredJson(provider!, binding, {
            systemPrompt: initialCriticPrompt.systemPrompt,
            userPrompt: initialCriticPrompt.userPrompt,
            schema: CriticReportSchema,
            normalize: normalizeCriticReportPayload
          })
        );
        initialCriticScore = critic.data.total_score;
        initialOocCount = critic.data.issues.filter(
          (i) => i.category === 'ooc' || i.category === 'info_leak'
        ).length;
        promptTokens = draft.usage.promptTokens + critic.usage.promptTokens;
        cachedTokens = draft.usage.cachedTokens + critic.usage.cachedTokens;
        costUsd = draft.costUsd + critic.costUsd;

        const hasMajorInfoLeak = critic.data.issues.some(
          (i) => i.category === 'info_leak' && (i.severity === 'major' || i.severity === 'critical')
        );
        if (withRepair && evalWriter && (critic.data.total_score < 75 || hasMajorInfoLeak)) {
          console.log(
            `[eval] ch${ch.chapterIndex} triggering 1-pass repair (critic=${critic.data.total_score}, majorInfoLeak=${hasMajorInfoLeak})...`
          );
          const repaired = await withTransientRetry(`ch${ch.chapterIndex}:repair`, () =>
            evalWriter.repairDraft({
              book,
              chapter: chapterRecord,
              promptVariables: assembled.promptVariables,
              beats: [
                {
                  beat_index: 1,
                  scene_location: '黑水驿',
                  pov_character: '林渊',
                  characters_present: ['林渊', '苏砚'],
                  goal_and_conflict: ch.outlineBrief,
                  information_delta: '按本章信息差边界推进，严禁提前泄底。',
                  forbidden_spoilers: [],
                  target_words: EVAL_BOOK_FIXTURE.book.targetChapterWords
                }
              ],
              originalDraft: prose,
              criticIssues: critic.data.issues,
              overallRepairPrompt: critic.data.overall_repair_prompt ?? null,
              localRuleWarnings: [],
              customBannedPhrases: ['嘴角勾起一抹弧度', '眼神微眯', '空气仿佛凝固了'],
              minChapterWords: 700,
              wordToleranceRatio: 0.25,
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

          const recheckPrompt = buildEvalCriticPrompt(prose);
          critic = await withTransientRetry(`ch${ch.chapterIndex}:critic-recheck`, () =>
            adapter!.generateStructuredJson(provider!, binding, {
              systemPrompt: recheckPrompt.systemPrompt,
              userPrompt: recheckPrompt.userPrompt,
              schema: CriticReportSchema,
              normalize: normalizeCriticReportPayload
            })
          );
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

        criticScore = critic.data.total_score;
        criticPassed = critic.data.passed;
        oocIssues = critic.data.issues
          .filter((i) => i.category === 'ooc' || i.category === 'info_leak')
          .map((i) => ({
            chapterIndex: ch.chapterIndex,
            category: i.category,
            severity: i.severity,
            quote: i.quote.slice(0, 80),
            explanation: i.explanation.slice(0, 140)
          }));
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
          criticReportJson: JSON.stringify(critic.data),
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

      const nextRecord: EvalCheckpointChapterRecord = {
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
        initialOocCount,
        repairApplied,
        ...(repairMode ? { repairMode } : {}),
        repairCostUsd,
        ...(repairNote ? { repairNote } : {})
      };
      completedRecords.push(nextRecord);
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
  const budgetLimitUsd = Number(parseArg('budget', mode === 'mock' ? '0.02' : '5')) || 5;
  const label = parseArg(
    'label',
    mode === 'mock'
      ? `v8p1-mock-${chapters.length}ch`
      : `v8p1-real-${chapters.length}ch`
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

  const bannedPhrases = ['嘴角勾起一抹弧度', '眼神微眯', '空气仿佛凝固了'];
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

  let cumulativeCost = 0;
  let budgetTrippedAtChapter: number | null = null;
  for (const s of samples) {
    cumulativeCost += s.costUsd;
    if (budgetTrippedAtChapter === null && cumulativeCost >= budgetLimitUsd) {
      budgetTrippedAtChapter = s.chapterIndex;
    }
  }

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
  const checkableRecall = recallDiagnostics.filter((d) => d.seedTermsInPlanted.length > 0);
  const checkableRecallHits = checkableRecall.filter((d) => d.hit).length;
  const repairDetails = records
    .filter((r) => r.repairApplied)
    .map((r) => ({
      chapterIndex: r.sample.chapterIndex,
      mode: r.repairMode ?? 'full_rewrite',
      beforeScore: r.initialCriticScore ?? r.sample.criticScore,
      afterScore: r.sample.criticScore,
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
    budgetTrippedAtChapter,
    resumeCheckpointStage: budgetTrippedAtChapter ? 'write' : null,
    recallDiagnostics,
    oocIssues: allOocIssues,
    chapterEvidence: records.map((r) => ({
      chapterIndex: r.sample.chapterIndex,
      title: r.sample.title,
      proseLength: r.sample.prose.replace(/\s+/g, '').length,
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
    `- 模型：\`${modelLabel}\` · 真实闭环记忆：**已接入 ContextAssembler + StateExtractor + HybridRetriever**`,
    `- 断点续跑：${resumedFromChapter >= chapters.length ? `已完成（${resumedFromChapter}/${chapters.length} 直接汇总）` : resumedFromChapter > 0 ? `自第 ${resumedFromChapter + 1} 章恢复` : '从第 1 章启动'}（checkpoint: \`${checkpointPath}\`）`,
    `- 状态抽取：成功 \`${stateExtractOkCount}\` / 回退 \`${stateExtractFallbackCount}\`（mock 模式跳过 LLM 抽取）`,
    `- V9 P1 约束注入：Anti-Motif \`${antiMotifCount}/${records.length}\` 章 · Anti-Info-Leak \`${antiInfoLeakCount}/${records.length}\` 章 · Reranker: \`${rerankLabel}\``,
    `- 自动返修（\`--with-repair=${withRepair}\`）：触发 \`${repairCount}\` 章 · 返修增耗 \`$${totalRepairCostUsd.toFixed(4)}\``,
    `- 非专名母题诊断（排除角色/设定词条）：\`${nonEntityMotifs.length}\` 个${nonEntityMotifs.length > 0 ? `（${nonEntityMotifs.slice(0, 12).join('、')}）` : ''}`,
    `- 伏笔 RAG 召回（按埋种章）：全部 \`${recallHits}/${recallChecks}\`（${recallChecks ? ((recallHits / recallChecks) * 100).toFixed(1) + '%' : '未到召回章'}）；仅计已落原词可检项 \`${checkableRecallHits}/${checkableRecall.length}\``,
    `- LoreMatcher 跨章 Sticky 续激活：\`${stickyLoreActivations}\` 次；Cooldown 跳过：\`${cooldownSkips}\` 次`,
    `- 预算熔断检查（阈值 \`$${budgetLimitUsd.toFixed(4)}\`）：${budgetTrippedAtChapter ? `第 **${budgetTrippedAtChapter}** 章触发，断点阶段 \`write\`` : '未触发（在预算内完成）'}`,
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
          `- **第 ${d.chapterIndex} 章** [${d.mode}] Critic \`${d.beforeScore}→${d.afterScore}\` · 增耗 \`$${d.costUsd.toFixed(4)}\`${d.note ? ` · ${d.note}` : ''}`
      )
    );
  }

  if (recallDiagnostics.length > 0) {
    lines.push(
      '',
      '### 伏笔召回证据表（按埋种章核验，区分「未写原词」vs「排序被压」）',
      '',
      '| 查询章 | 埋种章 | 伏笔 | 埋种章实际命中词 | Top-5 召回章次 | 埋种章排名 | 判定 |',
      '| :---: | :---: | :--- | :--- | :--- | :---: | :---: |',
      ...recallDiagnostics.map(
        (d) =>
          `| ${d.queryChapterIndex} | #${d.plantedChapterIndex} | ${d.seedTitle} | ${d.seedTermsInPlanted.join('、') || '（未出现原词）'} | ${d.topHits.map((h) => `#${h.chapterIndex}(${h.score})`).join(' ') || '无'} | ${d.plantedHitRank ?? '—'} | ${d.hit ? 'HIT' : 'MISS'} |`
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
