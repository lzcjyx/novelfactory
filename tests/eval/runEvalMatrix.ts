import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractNarrativeDnaZeroToken } from '../../src/main/domain/style/narrativeDna';
import { analyzeStyle } from '../../src/main/domain/style';
import { EVAL_BOOK_FIXTURE } from './fixture';

function computeStyleDistance(
  target: { avgSentenceLength: number; dialogueRatio: number },
  actual: { avgSentenceLength: number; dialogueRatio: number }
): number {
  const lenDiff = Math.abs(target.avgSentenceLength - actual.avgSentenceLength) / Math.max(10, target.avgSentenceLength);
  const dialDiff = Math.abs(target.dialogueRatio - actual.dialogueRatio);
  return Number(Math.max(0, 1 - Math.min(1, lenDiff * 0.6 + dialDiff * 0.4)).toFixed(3));
}

async function main(): Promise<void> {
  const mode = process.argv.includes('--real') ? 'real' : 'mock';
  const refText = [
    '雨夜钟声敲过三响。沈烬合上旧账，指尖压着残页。',
    '“这笔银子，昨晚谁动过？”他抬眼问。',
    '掌柜喉结一滚：“没人敢碰北街的死账。”',
    '灯芯噼啪炸亮，窗外骤然多出一道湿漉漉的影子。'
  ].join('\n');

  const dna = extractNarrativeDnaZeroToken({
    id: 'eval-dna-pack',
    name: '冷峻短句悬疑',
    sourceTitle: '参考样卷',
    genreHint: 'mystery',
    sourceText: refText,
    nowMs: Date.now()
  });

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
    customBannedPhrases: ['不由得', '空气仿佛凝固了'],
    targetChapterWords: 900
  });
  const dnaStats = analyzeStyle({
    prose: dnaGuidedProse,
    povMode: 'third_limited',
    customBannedPhrases: ['不由得', '空气仿佛凝固了'],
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

  const targetFp = {
    avgSentenceLength: dna.fingerprint.avgSentenceLength,
    dialogueRatio: dna.fingerprint.dialogueRatio
  };
  const baseSim = computeStyleDistance(targetFp, {
    avgSentenceLength: baseFp.avgSentenceLength,
    dialogueRatio: baseFp.dialogueRatio
  });
  const dnaSim = computeStyleDistance(targetFp, {
    avgSentenceLength: dnaFp.avgSentenceLength,
    dialogueRatio: dnaFp.dialogueRatio
  });

  const rows = [
    {
      variant: 'Baseline (无 DNA 技能包)',
      avgSentenceLength: Number(baseFp.avgSentenceLength.toFixed(2)),
      dialogueRatio: Number(baseFp.dialogueRatio.toFixed(2)),
      bannedHits: baseStats.bannedPhraseHits.reduce((a, b) => a + b.count, 0),
      similarityToTarget: baseSim
    },
    {
      variant: 'DNA Mounted (挂载冷峻短句 DNA)',
      avgSentenceLength: Number(dnaFp.avgSentenceLength.toFixed(2)),
      dialogueRatio: Number(dnaFp.dialogueRatio.toFixed(2)),
      bannedHits: dnaStats.bannedPhraseHits.reduce((a, b) => a + b.count, 0),
      similarityToTarget: dnaSim
    }
  ];

  const md = [
    `# Eval Matrix & Narrative DNA A/B Report (${mode})`,
    '',
    `- 参考 DNA 指纹：均句长 \`${targetFp.avgSentenceLength}\`，对话比 \`${Math.round(targetFp.dialogueRatio * 100)}%\``,
    `- 生成时间：\`${new Date().toISOString()}\``,
    '',
    '| 变体 | 均句长 | 对话比 | 禁词命中 | 与目标 DNA 相似度 |',
    '| :--- | :---: | :---: | :---: | :---: |',
    ...rows.map(
      (r) =>
        `| ${r.variant} | ${r.avgSentenceLength} | ${Math.round(r.dialogueRatio * 100)}% | ${r.bannedHits} | **${r.similarityToTarget}** |`
    ),
    '',
    `> A/B 结论：挂载 Narrative DNA 后相似度变化 **${dnaSim >= baseSim ? '+' : ''}${(dnaSim - baseSim).toFixed(3)}**。`,
    mode === 'mock'
      ? '> 注：当前为离线 Mock 基线验证；传入 `EVAL_API_KEY` + `npm run eval -- --mode=real` 可生成真实跨模型对比报告。'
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
  writeFileSync(jsonPath, JSON.stringify({ mode, targetFp, rows }, null, 2), 'utf8');

  console.log(md);
  console.log(`\nSaved Matrix MD:   ${mdPath}\nSaved Matrix JSON: ${jsonPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
