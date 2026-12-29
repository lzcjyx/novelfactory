import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OpenAICompatAdapter } from '../../src/main/infra/ai/openAiCompatAdapter';
import { lookupDefaultModelPricing } from '../../src/shared/contracts/ai';
import type { ProviderType } from '../../src/shared/types/domain';
import {
  buildBetaReaderPrompt,
  buildCriticPrompt,
  buildProseWriterPrompt
} from '../../src/main/domain/prompts';
import { BetaReaderReportSchema } from '../../src/shared/contracts/pipeline';
import { CriticReportSchema, normalizeCriticReportPayload } from '../../src/shared/contracts/pipeline';
import {
  EVAL_BOOK_FIXTURE,
  EVAL_FORESHADOWING_SEEDS,
  getEvalChapters,
  type EvalFixtureChapter
} from './fixture';
import { LoreMatcher } from '../../src/main/domain/memory/loreMatcher';
import {
  BOOK_MIGRATIONS,
  openSqliteDatabase,
  runSqliteMigrations
} from '../../src/main/infra/db';
import { BookRepository } from '../../src/main/infra/db/repositories/bookRepository';
import { HybridRetriever } from '../../src/main/infra/retrieval/hybridRetriever';
import type {
  LoreActivationState,
  LoreEntryRecord
} from '../../src/shared/types/domain';
import {
  computeEvalSummary,
  formatEvalMarkdown,
  type EvalChapterSampleInput,
  type EvalSummaryReport
} from './metrics';

interface LongHorizonDiagnostics {
  chaptersRequested: number;
  ch1ClueRecallHits: number;
  ch1ClueRecallChecks: number;
  ch1ClueRecallRate: number;
  stickyLoreActivations: number;
  cooldownSkips: number;
  budgetTrippedAtChapter: number | null;
  resumeCheckpointStage: string | null;
}

const EVAL_LORE_ENTRIES: LoreEntryRecord[] = [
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

async function evaluateLongHorizonDiagnostics(
  chapters: readonly EvalFixtureChapter[],
  samples: readonly EvalChapterSampleInput[],
  budgetLimitUsd: number
): Promise<LongHorizonDiagnostics> {
  const db = openSqliteDatabase(':memory:');
  try {
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    repo.createBook({
      ...EVAL_BOOK_FIXTURE.book,
      targetChapterWords: EVAL_BOOK_FIXTURE.book.targetChapterWords
    });
    repo.createVolume({ ...EVAL_BOOK_FIXTURE.volume, budgetLimitUsd });
    const retriever = new HybridRetriever(repo);
    const matcher = new LoreMatcher();

    let stickyLoreActivations = 0;
    let cooldownSkips = 0;
    let activationMap: Record<string, LoreActivationState> = {};
    let ch1ClueRecallChecks = 0;
    let ch1ClueRecallHits = 0;
    let cumulativeCost = 0;
    let budgetTrippedAtChapter: number | null = null;
    let resumeCheckpointStage: string | null = null;

    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i]!;
      const fixtureCh = chapters[i]!;
      cumulativeCost += sample.costUsd;
      if (budgetTrippedAtChapter === null && cumulativeCost >= budgetLimitUsd) {
        budgetTrippedAtChapter = sample.chapterIndex;
        resumeCheckpointStage = 'write';
      }

      const scan = matcher.scan({
        entries: EVAL_LORE_ENTRIES,
        seedText: `${fixtureCh.title}\n${fixtureCh.outlineBrief}\n${sample.prose}`,
        currentChapterIndex: sample.chapterIndex,
        maxRecursionDepth: 1,
        activationHistory: activationMap
      });
      if (scan.dynamicEntries.some((t) => t.stickyActive)) {
        stickyLoreActivations += 1;
      }
      if (scan.suppressedByRuleIds?.includes('lore-cold-iron')) {
        cooldownSkips += 1;
      }
      if (scan.nextActivationState) {
        activationMap = scan.nextActivationState;
      }

      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: `eval-ch-${sample.chapterIndex}`,
        chapterIndex: sample.chapterIndex,
        text: sample.prose,
        extraTerms: ['老铜秤', '暗红印泥', '副牌', '寒铁关', '第七营']
      });

      if (sample.chapterIndex >= 8) {
        for (const seed of EVAL_FORESHADOWING_SEEDS) {
          ch1ClueRecallChecks += 1;
          const res = await retriever.retrieve({
            currentChapterIndex: sample.chapterIndex,
            queryText: `${seed.title} ${seed.keywords.join(' ')}`,
            entityTerms: [...seed.keywords],
            topK: 5
          });
          if (res.hits.some((h) => h.chunk.chapterIndex === 1)) {
            ch1ClueRecallHits += 1;
          }
        }
      }
    }

    return {
      chaptersRequested: chapters.length,
      ch1ClueRecallHits,
      ch1ClueRecallChecks,
      ch1ClueRecallRate:
        ch1ClueRecallChecks > 0
          ? Number((ch1ClueRecallHits / ch1ClueRecallChecks).toFixed(3))
          : 0,
      stickyLoreActivations,
      cooldownSkips,
      budgetTrippedAtChapter,
      resumeCheckpointStage
    };
  } finally {
    db.close();
  }
}

function parseArg(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function runMockMode(
  chapters: readonly EvalFixtureChapter[]
): Promise<EvalChapterSampleInput[]> {
  const samples: EvalChapterSampleInput[] = [];
  for (const ch of chapters) {
    // Verify prompt builders render cleanly across Golden Three directives + stable prefix.
    buildProseWriterPrompt({
      povMode: EVAL_BOOK_FIXTURE.book.povMode,
      bannedPhrasesList: '嘴角勾起一抹弧度、眼神微眯、空气仿佛凝固了',
      minWords: 200,
      maxWords: 1200,
      styleFewShotSamples: '',
      p0WorldRules: EVAL_BOOK_FIXTURE.book.worldRulesJson,
      p2TriggeredLore: '',
      p1CharacterCardsAndSnapshots: '林渊：冷静隐忍',
      p2RollingSummaries: '',
      p3RagMemories: '',
      p1OpenForeshadowing: '',
      prevChapterTailProse: '',
      chapterIndex: ch.chapterIndex,
      chapterTitle: ch.title,
      chapterBeatsFormatted: ch.outlineBrief
    });

    samples.push({
      chapterIndex: ch.chapterIndex,
      title: ch.title,
      targetWords: Math.max(200, ch.mockDraft.replace(/\s+/g, '').length),
      prose: ch.mockDraft,
      criticScore: 84 + (ch.chapterIndex % 5),
      criticPassed: true,
      oocIssueCount: 0,
      betaReport: {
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
      },
      promptTokens: 2800 + ch.chapterIndex * 120,
      cachedTokens: ch.chapterIndex === 1 ? 0 : 1400 + ch.chapterIndex * 60,
      costUsd: ch.chapterIndex === 1 ? 0.0042 : 0.0029,
      durationMs: 120 + ch.chapterIndex * 15
    });
  }
  return samples;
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
      console.warn(`[eval] transient error on ${label} (attempt ${attempt}/3), retrying in ${attempt * 2}s...`);
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw new Error(`Unreachable retry exit for ${label}`);
}

async function runRealMode(
  chapters: readonly EvalFixtureChapter[]
): Promise<EvalChapterSampleInput[]> {
  const apiKey = process.env['EVAL_API_KEY'];
  const baseUrl = process.env['EVAL_BASE_URL'] ?? 'https://api.deepseek.com';
  const model = process.env['EVAL_MODEL'] ?? 'deepseek-chat';
  const inferredProviderType: ProviderType =
    (process.env['EVAL_PROVIDER_TYPE'] as ProviderType | undefined) ??
    (baseUrl.toLowerCase().includes('deepseek.com') ? 'deepseek' : 'openai_compatible');
  if (!apiKey) {
    throw new Error(
      'Real eval mode requires EVAL_API_KEY (and optional EVAL_BASE_URL, EVAL_MODEL, EVAL_PROVIDER_TYPE).'
    );
  }
  const adapter = new OpenAICompatAdapter({
    pricingLookup: {
      getPricing: (providerType, modelName) => lookupDefaultModelPricing(providerType, modelName)
    }
  });
  const timeoutMs = Number(process.env['EVAL_TIMEOUT_MS']) || 300_000;
  const provider = {
    id: 'eval-provider',
    name: 'Eval Provider',
    providerType: inferredProviderType,
    baseUrl,
    apiKey,
    timeoutMs,
    extraHeaders: {},
    isEnabled: true
  };
  const binding = { providerId: provider.id, model, temperature: 0.7 };
  const samples: EvalChapterSampleInput[] = [];
  let prevTail = '';

  for (const ch of chapters) {
    const start = Date.now();
    const writerPrompt = buildProseWriterPrompt({
      povMode: EVAL_BOOK_FIXTURE.book.povMode,
      bannedPhrasesList: '嘴角勾起一抹弧度、眼神微眯、空气仿佛凝固了',
      minWords: 700,
      maxWords: 1100,
      styleFewShotSamples: '',
      p0WorldRules: EVAL_BOOK_FIXTURE.book.worldRulesJson,
      p2TriggeredLore: '',
      p1CharacterCardsAndSnapshots: JSON.stringify(EVAL_BOOK_FIXTURE.characters),
      p2RollingSummaries: '',
      p3RagMemories: '',
      p1OpenForeshadowing: '',
      prevChapterTailProse: prevTail,
      chapterIndex: ch.chapterIndex,
      chapterTitle: ch.title,
      chapterBeatsFormatted: ch.outlineBrief
    });
    console.log(`[eval] running ch${ch.chapterIndex} (${model})...`);
    const draft = await withTransientRetry(`ch${ch.chapterIndex}:write`, () =>
      adapter.generateText(provider, binding, {
        systemPrompt: writerPrompt.systemPrompt,
        userPrompt: writerPrompt.userPrompt,
        maxOutputTokens: 4096
      })
    );
    const criticPrompt = buildCriticPrompt({
      passThreshold: 75,
      povMode: EVAL_BOOK_FIXTURE.book.povMode,
      worldAndLoreFacts: EVAL_BOOK_FIXTURE.book.worldRulesJson,
      characterSnapshotsFacts: JSON.stringify(EVAL_BOOK_FIXTURE.characters),
      chapterBeatsFormatted: ch.outlineBrief,
      prevChapterTailSummary: prevTail.slice(-200),
      localRuleWarnings: '无',
      chapterIndex: ch.chapterIndex,
      draftProse: draft.text
    });
    const critic = await withTransientRetry(`ch${ch.chapterIndex}:critic`, () =>
      adapter.generateStructuredJson(provider, binding, {
        systemPrompt: criticPrompt.systemPrompt,
        userPrompt: criticPrompt.userPrompt,
        schema: CriticReportSchema,
        normalize: normalizeCriticReportPayload
      })
    );
    const betaPrompt = buildBetaReaderPrompt({
      chapterIndex: ch.chapterIndex,
      chapterTitle: ch.title,
      platformTaste: 'qidian',
      prevChapterSummary: prevTail.slice(-200),
      draftProse: draft.text
    });
    const beta = await withTransientRetry(`ch${ch.chapterIndex}:beta`, () =>
      adapter.generateStructuredJson(provider, binding, {
        systemPrompt: betaPrompt.systemPrompt,
        userPrompt: betaPrompt.userPrompt,
        schema: BetaReaderReportSchema
      })
    );
    prevTail = draft.text.slice(-500);
    samples.push({
      chapterIndex: ch.chapterIndex,
      title: ch.title,
      targetWords: EVAL_BOOK_FIXTURE.book.targetChapterWords,
      prose: draft.text,
      criticScore: critic.data.total_score,
      criticPassed: critic.data.passed,
      oocIssueCount: critic.data.issues.filter(
        (i) => i.category === 'ooc' || i.category === 'info_leak'
      ).length,
      betaReport: beta.data,
      promptTokens: draft.usage.promptTokens + critic.usage.promptTokens + beta.usage.promptTokens,
      cachedTokens: draft.usage.cachedTokens + critic.usage.cachedTokens + beta.usage.cachedTokens,
      costUsd: draft.costUsd + critic.costUsd + beta.costUsd,
      durationMs: Date.now() - start
    });
  }
  return samples;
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
  const baselinePath = parseArg('baseline');
  const outDir = resolve(process.cwd(), 'out/eval-reports');
  mkdirSync(outDir, { recursive: true });

  const bannedPhrases = ['嘴角勾起一抹弧度', '眼神微眯', '空气仿佛凝固了'];
  const samples = mode === 'real' ? await runRealMode(chapters) : await runMockMode(chapters);
  const report = computeEvalSummary({ label, mode, bannedPhrases, samples });
  const diagnostics =
    chapters.length >= 4
      ? await evaluateLongHorizonDiagnostics(chapters, samples, budgetLimitUsd)
      : null;

  let baseline: EvalSummaryReport | null = null;
  if (baselinePath && existsSync(baselinePath)) {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as EvalSummaryReport;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = resolve(outDir, `${label}-${stamp}.json`);
  const mdPath = resolve(outDir, `${label}-${stamp}.md`);
  const baseMarkdown = formatEvalMarkdown(report, baseline);
  const longHorizonSection = diagnostics
    ? [
        '',
        '## 长程连贯性与熔断诊断（V8 P1）',
        '',
        `- 章节数：\`${diagnostics.chaptersRequested}\` 章`,
        `- 第 1 章伏笔在第 8–10 章 RAG 召回：\`${diagnostics.ch1ClueRecallHits}/${diagnostics.ch1ClueRecallChecks}\`（命中率 **${(diagnostics.ch1ClueRecallRate * 100).toFixed(1)}%**）`,
        `- LoreMatcher 跨章 Sticky 续激活：\`${diagnostics.stickyLoreActivations}\` 次；Cooldown 跳过：\`${diagnostics.cooldownSkips}\` 次`,
        `- 预算熔断检查（阈值 \`$${budgetLimitUsd.toFixed(4)}\`）：${diagnostics.budgetTrippedAtChapter ? `第 **${diagnostics.budgetTrippedAtChapter}** 章触发，断点阶段 \`${diagnostics.resumeCheckpointStage}\`` : '未触发（在预算内完成）'}`,
        '',
        '| 章节 | 标题 | 字数 | Critic | OOC | 缓存命中 | 费用(USD) |',
        '| :---: | :--- | :---: | :---: | :---: | :---: | :---: |',
        ...samples.map(
          (s) =>
            `| ${s.chapterIndex} | ${s.title} | ${s.prose.replace(/\s+/g, '').length} | ${s.criticScore ?? '—'} | ${s.oocIssueCount} | ${s.promptTokens > 0 ? `${((s.cachedTokens / s.promptTokens) * 100).toFixed(1)}%` : '—'} | $${s.costUsd.toFixed(4)} |`
        )
      ].join('\n')
    : '';
  const markdown = longHorizonSection
    ? `${baseMarkdown}\n\n${longHorizonSection.trimStart()}`
    : baseMarkdown;
  writeFileSync(
    jsonPath,
    JSON.stringify({ ...report, ...(diagnostics ? { longHorizon: diagnostics } : {}) }, null, 2),
    'utf8'
  );
  writeFileSync(mdPath, markdown, 'utf8');

  console.log(markdown);
  console.log(`\nSaved JSON: ${jsonPath}\nSaved MD:   ${mdPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
