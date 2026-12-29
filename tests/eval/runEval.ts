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
import { EVAL_BOOK_FIXTURE } from './fixture';
import {
  computeEvalSummary,
  formatEvalMarkdown,
  type EvalChapterSampleInput,
  type EvalSummaryReport
} from './metrics';

function parseArg(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function runMockMode(): Promise<EvalChapterSampleInput[]> {
  const samples: EvalChapterSampleInput[] = [];
  for (const ch of EVAL_BOOK_FIXTURE.chapters) {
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
      criticScore: ch.chapterIndex === 1 ? 86 : ch.chapterIndex === 2 ? 84 : 88,
      criticPassed: true,
      oocIssueCount: 0,
      betaReport: {
        total_score: ch.chapterIndex === 1 ? 82 : ch.chapterIndex === 2 ? 80 : 85,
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
      promptTokens: 2800,
      cachedTokens: ch.chapterIndex === 1 ? 0 : 1400,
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

async function runRealMode(): Promise<EvalChapterSampleInput[]> {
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

  for (const ch of EVAL_BOOK_FIXTURE.chapters) {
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
  const label = parseArg('label', mode === 'mock' ? 'v5p1-mock-baseline' : 'v5p1-real-run')!;
  const baselinePath = parseArg('baseline');
  const outDir = resolve(process.cwd(), 'out/eval-reports');
  mkdirSync(outDir, { recursive: true });

  const bannedPhrases = ['嘴角勾起一抹弧度', '眼神微眯', '空气仿佛凝固了'];
  const samples = mode === 'real' ? await runRealMode() : await runMockMode();
  const report = computeEvalSummary({ label, mode, bannedPhrases, samples });

  let baseline: EvalSummaryReport | null = null;
  if (baselinePath && existsSync(baselinePath)) {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as EvalSummaryReport;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonPath = resolve(outDir, `${label}-${stamp}.json`);
  const mdPath = resolve(outDir, `${label}-${stamp}.md`);
  const markdown = formatEvalMarkdown(report, baseline);
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(mdPath, markdown, 'utf8');

  console.log(markdown);
  console.log(`\nSaved JSON: ${jsonPath}\nSaved MD:   ${mdPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
