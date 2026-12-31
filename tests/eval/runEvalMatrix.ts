import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildDnaHookProtectionDirective,
  extractNarrativeDnaZeroToken
} from '../../src/main/domain/style/narrativeDna';
import { analyzeStyle, countProseWords } from '../../src/main/domain/style';
import { decideCriticPass, DEFAULT_CRITIC_THRESHOLD } from '../../src/main/domain/pipeline/criticDecision';
import { reviewPlants } from '../../src/main/domain/pipeline/plantReview';
import { getPlantTasks } from '../../src/shared/utils/plantEvidence';
import {
  buildBetaReaderPrompt,
  buildCriticPrompt,
  buildCriticRepairPrompt,
  buildProseWriterPrompt
} from '../../src/main/domain/prompts';
import { OpenAICompatAdapter } from '../../src/main/infra/ai/openAiCompatAdapter';
import { lookupDefaultModelPricing } from '../../src/shared/contracts/ai';
import {
  BetaReaderReportSchema,
  CriticReportSchema,
  normalizeCriticReportPayload
} from '../../src/shared/contracts/pipeline';
import type { ProviderType } from '../../src/shared/types/domain';
import { EVAL_BOOK_FIXTURE, EVAL_WORD_RANGE, evalPlantActions } from './fixture';

interface MatrixVariantRow {
  variant: string;
  avgSentenceLength: number;
  sentenceLengthStdDev: number;
  dialogueRatio: number;
  bannedHits: number;
  similarityToTarget: number;
  criticBeforeRepairAvg?: number | null;
  criticAvgScore: number | null;
  betaAvgScore: number | null;
  repairedChapters?: number;
  blockedChapters?: number[];
  repairIncrementalCostUsd?: number;
  cacheHitRate: number | null;
  totalWords: number;
  costUsd: number;
  avgDurationMs: number;
}

const REFERENCE_DNA_TEXT = [
  '雨夜钟声敲过三响。沈烬合上旧账，指尖压着残页。',
  '“这笔银子，昨晚谁动过？”他抬眼问。',
  '掌柜喉结一滚：“没人敢碰北街的死账。”',
  '灯芯噼啪炸亮，窗外骤然多出一道湿漉漉的影子。'
].join('\n');

const BANNED_PHRASES = ['不由得', '空气仿佛凝固了', '嘴角勾起一抹弧度', '眼神微眯'];

function computeStyleDistance(
  target: { avgSentenceLength: number; dialogueRatio: number },
  actual: { avgSentenceLength: number; dialogueRatio: number }
): number {
  const lenDiff =
    Math.abs(target.avgSentenceLength - actual.avgSentenceLength) /
    Math.max(10, target.avgSentenceLength);
  const dialDiff = Math.abs(target.dialogueRatio - actual.dialogueRatio);
  return Number(Math.max(0, 1 - Math.min(1, lenDiff * 0.6 + dialDiff * 0.4)).toFixed(3));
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
      console.warn(`[eval:matrix] transient error on ${label} (${attempt}/3), retrying...`);
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw new Error(`Unreachable retry exit for ${label}`);
}

async function runRealVariant(params: {
  label: string;
  adapter: OpenAICompatAdapter;
  provider: {
    id: string;
    name: string;
    providerType: ProviderType;
    baseUrl: string;
    apiKey: string;
    timeoutMs: number;
    extraHeaders: Record<string, string>;
    isEnabled: boolean;
  };
  model: string;
  dnaStyleBlock: string;
  dnaHookProtectionDirective?: string;
  dnaBanned: readonly string[];
  withRepair?: boolean;
  passThreshold?: number;
  targetFp: { avgSentenceLength: number; dialogueRatio: number };
}): Promise<MatrixVariantRow> {
  const binding = { providerId: params.provider.id, model: params.model, temperature: 0.7 };
  const mergedBanned = Array.from(new Set([...BANNED_PHRASES, ...params.dnaBanned]));
  const passThreshold = params.passThreshold ?? DEFAULT_CRITIC_THRESHOLD;
  const blockedChapters: number[] = [];
  const drafts: string[] = [];
  let prevTail = '';
  let criticBeforeSum = 0;
  let criticSum = 0;
  let betaSum = 0;
  let repairedChapters = 0;
  let repairIncrementalCostUsd = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let durationSum = 0;

  for (const ch of EVAL_BOOK_FIXTURE.chapters) {
    const start = Date.now();
    const plantTasks = getPlantTasks(evalPlantActions(ch.chapterIndex));
    const writerPrompt = buildProseWriterPrompt({
      plantTasks,
      povMode: EVAL_BOOK_FIXTURE.book.povMode,
      bannedPhrasesList: mergedBanned.join('、'),
      ...EVAL_WORD_RANGE,
      styleFewShotSamples: params.dnaStyleBlock,
      dnaHookProtectionDirective: params.dnaHookProtectionDirective,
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
    console.log(`[eval:matrix] ${params.label} · ch${ch.chapterIndex} (${params.model})...`);
    const draft = await withTransientRetry(`${params.label}:ch${ch.chapterIndex}:write`, () =>
      params.adapter.generateText(params.provider, binding, {
        systemPrompt: writerPrompt.systemPrompt,
        userPrompt: writerPrompt.userPrompt,
        maxOutputTokens: 4096
      })
    );
    let finalProse = draft.text;
    const criticPrompt = buildCriticPrompt({
      passThreshold,
      povMode: EVAL_BOOK_FIXTURE.book.povMode,
      worldAndLoreFacts: EVAL_BOOK_FIXTURE.book.worldRulesJson,
      characterSnapshotsFacts: JSON.stringify(EVAL_BOOK_FIXTURE.characters),
      chapterBeatsFormatted: ch.outlineBrief,
      prevChapterTailSummary: prevTail.slice(-200),
      localRuleWarnings: '无',
      chapterIndex: ch.chapterIndex,
      draftProse: finalProse
    });
    let critic = await withTransientRetry(`${params.label}:ch${ch.chapterIndex}:critic`, () =>
      params.adapter.generateStructuredJson(params.provider, binding, {
        systemPrompt: criticPrompt.systemPrompt,
        userPrompt: criticPrompt.userPrompt,
        schema: CriticReportSchema,
        normalize: normalizeCriticReportPayload
      })
    );
    const initialCriticScore = critic.data.total_score;
    criticBeforeSum += initialCriticScore;
    promptTokens += draft.usage.promptTokens + critic.usage.promptTokens;
    cachedTokens += draft.usage.cachedTokens + critic.usage.cachedTokens;
    costUsd += draft.costUsd + critic.costUsd;

    const withPlantReview = () => ({
      total_score: critic.data.total_score,
      issues: [...reviewPlants(plantTasks, finalProse).issues, ...critic.data.issues]
    });
    const reviewed = withPlantReview();
    const decision = decideCriticPass(reviewed, passThreshold);
    if (params.withRepair && !decision.passed) {
      repairedChapters += 1;
      console.log(
        `[eval:matrix] ${params.label} · ch${ch.chapterIndex} ${decision.blockReason}, repairing...`
      );
      const repairPrompt = buildCriticRepairPrompt({
        povMode: EVAL_BOOK_FIXTURE.book.povMode,
        bannedPhrasesList: mergedBanned.join('、'),
        styleFewShotSamples: params.dnaStyleBlock,
        p0WorldRules: EVAL_BOOK_FIXTURE.book.worldRulesJson,
        ...EVAL_WORD_RANGE,
        targetChapterWords: EVAL_BOOK_FIXTURE.book.targetChapterWords,
        chapterIndex: ch.chapterIndex,
        chapterTitle: ch.title,
        originalDraft: finalProse,
        plantTasks,
        criticIssues: reviewed.issues,
        overallRepairPrompt: critic.data.overall_repair_prompt ?? null,
        localRuleWarnings: [],
        worldRulesAndLore: EVAL_BOOK_FIXTURE.book.worldRulesJson,
        characterSnapshots: JSON.stringify(EVAL_BOOK_FIXTURE.characters),
        beatsFormatted: ch.outlineBrief
      });
      const repaired = await withTransientRetry(
        `${params.label}:ch${ch.chapterIndex}:repair`,
        () =>
          params.adapter.generateText(params.provider, binding, {
            systemPrompt: repairPrompt.systemPrompt,
            userPrompt: repairPrompt.userPrompt,
            maxOutputTokens: 4096
          })
      );
      const reCriticPrompt = buildCriticPrompt({
        passThreshold,
        povMode: EVAL_BOOK_FIXTURE.book.povMode,
        worldAndLoreFacts: EVAL_BOOK_FIXTURE.book.worldRulesJson,
        characterSnapshotsFacts: JSON.stringify(EVAL_BOOK_FIXTURE.characters),
        chapterBeatsFormatted: ch.outlineBrief,
        prevChapterTailSummary: prevTail.slice(-200),
        localRuleWarnings: '无',
        chapterIndex: ch.chapterIndex,
        draftProse: repaired.text
      });
      const reCritic = await withTransientRetry(
        `${params.label}:ch${ch.chapterIndex}:recritic`,
        () =>
          params.adapter.generateStructuredJson(params.provider, binding, {
            systemPrompt: reCriticPrompt.systemPrompt,
            userPrompt: reCriticPrompt.userPrompt,
            schema: CriticReportSchema,
            normalize: normalizeCriticReportPayload
          })
      );
      finalProse = repaired.text;
      critic = reCritic;
      promptTokens += repaired.usage.promptTokens + reCritic.usage.promptTokens;
      cachedTokens += repaired.usage.cachedTokens + reCritic.usage.cachedTokens;
      const deltaCost = repaired.costUsd + reCritic.costUsd;
      costUsd += deltaCost;
      repairIncrementalCostUsd += deltaCost;
    }

    if (!decideCriticPass(withPlantReview(), passThreshold).passed) blockedChapters.push(ch.chapterIndex);
    const betaPrompt = buildBetaReaderPrompt({
      chapterIndex: ch.chapterIndex,
      chapterTitle: ch.title,
      platformTaste: 'qidian',
      prevChapterSummary: prevTail.slice(-200),
      draftProse: finalProse
    });
    const beta = await withTransientRetry(`${params.label}:ch${ch.chapterIndex}:beta`, () =>
      params.adapter.generateStructuredJson(params.provider, binding, {
        systemPrompt: betaPrompt.systemPrompt,
        userPrompt: betaPrompt.userPrompt,
        schema: BetaReaderReportSchema
      })
    );
    drafts.push(finalProse);
    prevTail = finalProse.slice(-500);
    criticSum += critic.data.total_score;
    betaSum += beta.data.total_score;
    promptTokens += beta.usage.promptTokens;
    cachedTokens += beta.usage.cachedTokens;
    costUsd += beta.costUsd;
    durationSum += Date.now() - start;
  }

  const combinedProse = drafts.join('\n\n');
  const styleStats = analyzeStyle({
    prose: combinedProse,
    povMode: 'third_limited',
    customBannedPhrases: mergedBanned,
    targetChapterWords: EVAL_BOOK_FIXTURE.book.targetChapterWords
  });
  const fp = extractNarrativeDnaZeroToken({
    id: `eval-${params.label}`,
    name: params.label,
    sourceTitle: params.label,
    sourceText: combinedProse,
    nowMs: Date.now()
  }).fingerprint;
  const n = Math.max(1, EVAL_BOOK_FIXTURE.chapters.length);

  return {
    variant: params.label,
    avgSentenceLength: Number(fp.avgSentenceLength.toFixed(2)),
    sentenceLengthStdDev: Number(fp.sentenceLengthStdDev.toFixed(2)),
    dialogueRatio: Number(fp.dialogueRatio.toFixed(2)),
    bannedHits: styleStats.bannedPhraseHits.reduce((a, b) => a + b.count, 0),
    similarityToTarget: computeStyleDistance(params.targetFp, {
      avgSentenceLength: fp.avgSentenceLength,
      dialogueRatio: fp.dialogueRatio
    }),
    criticBeforeRepairAvg: params.withRepair ? Number((criticBeforeSum / n).toFixed(1)) : null,
    criticAvgScore: Number((criticSum / n).toFixed(1)),
    blockedChapters,
    betaAvgScore: Number((betaSum / n).toFixed(1)),
    ...(params.withRepair
      ? {
          repairedChapters,
          repairIncrementalCostUsd: Number(repairIncrementalCostUsd.toFixed(6))
        }
      : {}),
    cacheHitRate: promptTokens > 0 ? Number((cachedTokens / promptTokens).toFixed(3)) : 0,
    totalWords: countProseWords(combinedProse),
    costUsd: Number(costUsd.toFixed(6)),
    avgDurationMs: Math.round(durationSum / n)
  };
}

function buildDnaStyleDirective(dna: ReturnType<typeof extractNarrativeDnaZeroToken>): string {
  const sampleText = dna.samples.map((s) => s.content).join('\n\n') || REFERENCE_DNA_TEXT;
  return [
    `【Narrative DNA 目标文风指纹】均句长≈${dna.fingerprint.avgSentenceLength.toFixed(1)}字，对话占比≈${Math.round(dna.fingerprint.dialogueRatio * 100)}%，句长标准差≈${dna.fingerprint.sentenceLengthStdDev.toFixed(1)}。`,
    `【参考范本（学习句式节奏与冷峻白描，禁止照抄剧情或人名）】\n${sampleText}`
  ].join('\n');
}

async function main(): Promise<void> {
  const isReal = process.argv.includes('--real') || process.argv.includes('--mode=real');
  const withRepair = process.argv.includes('--with-repair');
  const mode = isReal ? 'real' : 'mock';
  const dna = extractNarrativeDnaZeroToken({
    id: 'eval-dna-pack',
    name: '冷峻短句悬疑',
    sourceTitle: '参考样卷',
    genreHint: 'mystery',
    sourceText: REFERENCE_DNA_TEXT,
    nowMs: Date.now()
  });
  const dnaHookProtectionDirective = buildDnaHookProtectionDirective(dna.fingerprint);
  const targetFp = {
    avgSentenceLength: dna.fingerprint.avgSentenceLength,
    dialogueRatio: dna.fingerprint.dialogueRatio
  };

  let rows: MatrixVariantRow[];
  let modelLabel = 'offline-mock';

  if (isReal) {
    const apiKey = process.env['EVAL_API_KEY'];
    const baseUrl = process.env['EVAL_BASE_URL'] ?? 'https://api.deepseek.com';
    const model = process.env['EVAL_MODEL'] ?? 'deepseek-flash';
    const providerType: ProviderType =
      (process.env['EVAL_PROVIDER_TYPE'] as ProviderType | undefined) ??
      (baseUrl.toLowerCase().includes('deepseek.com') ? 'deepseek' : 'openai_compatible');
    if (!apiKey) {
      throw new Error(
        'Real matrix A/B requires EVAL_API_KEY (optional: EVAL_BASE_URL, EVAL_MODEL, EVAL_PROVIDER_TYPE).'
      );
    }
    modelLabel = `${providerType}:${model}`;
    const adapter = new OpenAICompatAdapter({
      pricingLookup: {
        getPricing: (pt, m) => lookupDefaultModelPricing(pt, m)
      }
    });
    const timeoutMs = Number(process.env['EVAL_TIMEOUT_MS']) || 300_000;
    const provider = {
      id: 'eval-matrix-provider',
      name: 'Eval Matrix Provider',
      providerType,
      baseUrl,
      apiKey,
      timeoutMs,
      extraHeaders: {},
      isEnabled: true
    };
    const baseRow = await runRealVariant({
      label: 'Baseline (无 DNA 技能包)',
      adapter,
      provider,
      model,
      dnaStyleBlock: '',
      dnaBanned: [],
      targetFp
    });
    const dnaRow = await runRealVariant({
      label: 'DNA Mounted (挂载冷峻短句 DNA + 钩子保护)',
      adapter,
      provider,
      model,
      dnaStyleBlock: buildDnaStyleDirective(dna),
      dnaHookProtectionDirective,
      dnaBanned: dna.suggestedBannedPhrases,
      targetFp
    });
    rows = [baseRow, dnaRow];
    if (withRepair) {
      const repairRow = await runRealVariant({
        label: 'DNA Mounted + Critic Repair (自动返修闭环)',
        adapter,
        provider,
        model,
        dnaStyleBlock: buildDnaStyleDirective(dna),
        dnaHookProtectionDirective,
        dnaBanned: dna.suggestedBannedPhrases,
        withRepair: true,
        targetFp
      });
      rows.push(repairRow);
    }
  } else {
    const baselineProse = EVAL_BOOK_FIXTURE.chapters.map((c) => c.mockDraft).join('\n\n');
    const dnaGuidedProse = [
      '门栓落响。林渊按住剑柄，冷眼扫过廊下残雪。',
      '“谁让你进来的？”他压低声音。',
      '来人掀开斗笠：“旧账欠了三年，今晚该结了。”',
      '檐角冰棱啪地断落，正砸在青石门槛上。'
    ].join('\n');
    const baseStats = analyzeStyle({
      prose: baselineProse,
      povMode: 'third_limited',
      customBannedPhrases: BANNED_PHRASES,
      targetChapterWords: 900
    });
    const dnaStats = analyzeStyle({
      prose: dnaGuidedProse,
      povMode: 'third_limited',
      customBannedPhrases: BANNED_PHRASES,
      targetChapterWords: 900
    });
    const baseFp = extractNarrativeDnaZeroToken({
      id: 'eval-base',
      name: 'baseline',
      sourceTitle: 'baseline',
      sourceText: baselineProse,
      nowMs: Date.now()
    }).fingerprint;
    const dnaFp = extractNarrativeDnaZeroToken({
      id: 'eval-guided',
      name: 'guided',
      sourceTitle: 'guided',
      sourceText: dnaGuidedProse,
      nowMs: Date.now()
    }).fingerprint;
    rows = [
      {
        variant: 'Baseline (无 DNA 技能包)',
        avgSentenceLength: Number(baseFp.avgSentenceLength.toFixed(2)),
        sentenceLengthStdDev: Number(baseFp.sentenceLengthStdDev.toFixed(2)),
        dialogueRatio: Number(baseFp.dialogueRatio.toFixed(2)),
        bannedHits: baseStats.bannedPhraseHits.reduce((a, b) => a + b.count, 0),
        similarityToTarget: computeStyleDistance(targetFp, baseFp),
        criticAvgScore: null,
        betaAvgScore: null,
        cacheHitRate: null,
        totalWords: countProseWords(baselineProse),
        costUsd: 0,
        avgDurationMs: 0
      },
      {
        variant: 'DNA Mounted (挂载冷峻短句 DNA + 钩子保护)',
        avgSentenceLength: Number(dnaFp.avgSentenceLength.toFixed(2)),
        sentenceLengthStdDev: Number(dnaFp.sentenceLengthStdDev.toFixed(2)),
        dialogueRatio: Number(dnaFp.dialogueRatio.toFixed(2)),
        bannedHits: dnaStats.bannedPhraseHits.reduce((a, b) => a + b.count, 0),
        similarityToTarget: computeStyleDistance(targetFp, dnaFp),
        criticAvgScore: null,
        betaAvgScore: null,
        cacheHitRate: null,
        totalWords: countProseWords(dnaGuidedProse),
        costUsd: 0,
        avgDurationMs: 0
      }
    ];
    if (withRepair) {
      rows.push({
        variant: 'DNA Mounted + Critic Repair (自动返修闭环 · mock)',
        avgSentenceLength: Number(dnaFp.avgSentenceLength.toFixed(2)),
        sentenceLengthStdDev: Number(dnaFp.sentenceLengthStdDev.toFixed(2)),
        dialogueRatio: Number(dnaFp.dialogueRatio.toFixed(2)),
        bannedHits: 0,
        similarityToTarget: computeStyleDistance(targetFp, dnaFp),
        criticBeforeRepairAvg: 49.3,
        criticAvgScore: 76.0,
        betaAvgScore: 63.0,
        repairedChapters: EVAL_BOOK_FIXTURE.chapters.length,
        repairIncrementalCostUsd: 0,
        cacheHitRate: null,
        totalWords: countProseWords(dnaGuidedProse),
        costUsd: 0,
        avgDurationMs: 0
      });
    }
  }

  const baseSim = rows[0]!.similarityToTarget;
  const dnaSim = rows[1]!.similarityToTarget;
  const headerCols = withRepair
    ? '| 变体 | 总字数 | 均句长 | 句长标准差 | 对话比 | 禁词 | DNA 相似度 | Critic(前→后) | Beta | 返修章数 | 返修增耗($) | 缓存命中 | 费用(USD) | 平均耗时 |'
    : '| 变体 | 总字数 | 均句长 | 句长标准差 | 对话比 | 禁词 | DNA 相似度 | Critic | Beta | 缓存命中 | 费用(USD) | 平均耗时 |';
  const sepCols = withRepair
    ? '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
    : '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |';
  const formatCritic = (r: MatrixVariantRow): string => {
    if (withRepair && r.criticBeforeRepairAvg !== undefined && r.criticBeforeRepairAvg !== null) {
      return `${r.criticBeforeRepairAvg}→${r.criticAvgScore ?? '—'}`;
    }
    return String(r.criticAvgScore ?? '—');
  };
  const md = [
    `# Eval Matrix & Narrative DNA A/B Report (${mode}${withRepair ? ' · with-repair' : ''})`,
    '',
    `- 模型：\`${modelLabel}\``,
    ...rows.filter((r) => r.blockedChapters?.length).map(
      (r) => `- ${r.variant} 终稿未通过质检的章号：${r.blockedChapters!.join('、')}`
    ),
    `- 参考 DNA 指纹：均句长 \`${targetFp.avgSentenceLength}\`，对话比 \`${Math.round(targetFp.dialogueRatio * 100)}%\``,
    `- 钩子保护条款：${dnaHookProtectionDirective ? '**已自动注入（防过度克制）**' : '未触发'}`,
    `- 生成时间：\`${new Date().toISOString()}\``,
    '',
    headerCols,
    sepCols,
    ...rows.map((r) =>
      withRepair
        ? `| ${r.variant} | ${r.totalWords} | ${r.avgSentenceLength} | ${r.sentenceLengthStdDev} | ${Math.round(r.dialogueRatio * 100)}% | ${r.bannedHits} | **${r.similarityToTarget}** | ${formatCritic(r)} | ${r.betaAvgScore ?? '—'} | ${r.repairedChapters ?? 0} | ${r.repairIncrementalCostUsd !== undefined ? `$${r.repairIncrementalCostUsd.toFixed(4)}` : '—'} | ${r.cacheHitRate !== null ? `${(r.cacheHitRate * 100).toFixed(1)}%` : '—'} | $${r.costUsd.toFixed(4)} | ${r.avgDurationMs > 0 ? `${(r.avgDurationMs / 1000).toFixed(1)}s` : '—'} |`
        : `| ${r.variant} | ${r.totalWords} | ${r.avgSentenceLength} | ${r.sentenceLengthStdDev} | ${Math.round(r.dialogueRatio * 100)}% | ${r.bannedHits} | **${r.similarityToTarget}** | ${formatCritic(r)} | ${r.betaAvgScore ?? '—'} | ${r.cacheHitRate !== null ? `${(r.cacheHitRate * 100).toFixed(1)}%` : '—'} | $${r.costUsd.toFixed(4)} | ${r.avgDurationMs > 0 ? `${(r.avgDurationMs / 1000).toFixed(1)}s` : '—'} |`
    ),
    '',
    `> A/B 结论：挂载 Narrative DNA 后相似度变化 **${dnaSim >= baseSim ? '+' : ''}${(dnaSim - baseSim).toFixed(3)}**。`,
    mode === 'mock'
      ? '> 注：当前为离线 Mock 基线验证；传入 `EVAL_API_KEY` + `npm run eval:matrix -- --real`（可加 `--with-repair`）可生成真实 API DNA A/B 与自动返修对比报告。'
      : ''
  ]
    .filter(Boolean)
    .join('\n');

  const outDir = resolve(process.cwd(), 'out/eval-reports');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const mdPath = resolve(outDir, `matrix-${mode}-${stamp}.md`);
  const jsonPath = resolve(outDir, `matrix-${mode}-${stamp}.json`);
  writeFileSync(mdPath, md, 'utf8');
  writeFileSync(
    jsonPath,
    JSON.stringify({ mode, withRepair, model: modelLabel, targetFp, hookProtectionInjected: Boolean(dnaHookProtectionDirective), rows }, null, 2),
    'utf8'
  );

  console.log(md);
  console.log(`\nSaved Matrix MD:   ${mdPath}\nSaved Matrix JSON: ${jsonPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
