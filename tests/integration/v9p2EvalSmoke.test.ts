import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startMockOpenAiServer } from '../e2e/helpers/workbenchHarness';
import type { EvalRecallDiagnostic } from '../eval/evalHarnessHelpers';
import { loadEvalCheckpoint } from '../eval/evalHarnessHelpers';

const execute = promisify(execFile);
const bootstrap = resolve(import.meta.dirname, '../eval/bootstrap.mjs');
let cwd: string;

beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), 'nf-eval-smoke-')); });
afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

// The adapter branch is tested only against a loopback server, never the user's provider.
async function runEval(flags: string[], loopback?: string) {
  if (loopback && new URL(loopback).hostname !== '127.0.0.1') throw new Error('Local test endpoint required');
  const { stdout } = await execute(process.execPath, [
    bootstrap, `--mode=${loopback ? 'real' : 'mock'}`, '--with-repair', '--label=local', ...flags
  ], {
    cwd, windowsHide: true, timeout: 25_000,
    env: {
      ...process.env,
      EVAL_API_KEY: 'offline-test', EVAL_PROVIDER_TYPE: 'openai_compatible',
      EVAL_BASE_URL: loopback ?? 'http://127.0.0.1:1/v1', EVAL_MODEL: 'test-model'
    }
  });
  const path = stdout.match(/^Saved JSON: (.+)$/m)?.[1];
  if (!path) throw new Error('Eval did not produce a report');
  return JSON.parse(readFileSync(path.trim(), 'utf8'));
}

describe('V9 P2 offline eval CLI', () => {
  it('stops between chapters, counts prior spend and keeps the original recall evidence on resume', async () => {
    const limited = ['--chapters=10', '--budget=0.0245']; // 0.0042 + 7 × 0.0029
    const first = await runEval([...limited, '--fresh']);
    expect(first.chapterCount).toBe(8);
    expect(first.longHorizon).toMatchObject({ budgetTrippedAtChapter: 8, recallChecks: 2 });
    const paused = await runEval([...limited, '--resume']);
    expect(paused.chapterCount).toBe(8);
    expect(paused.longHorizon.cumulativeCost).toBe(0.0245);
    const resumed = await runEval(['--chapters=10', '--budget=1', '--resume']);
    expect(resumed.chapterCount).toBe(10);
    expect(resumed.longHorizon).toMatchObject({
      resumedFromChapter: 8, recallChecks: 6, recallHits: 6, checkableRecallChecks: 6,
      plantMatches: 2, payoffMatches: 4,
      budgetTrippedAtChapter: null, cumulativeCost: 0.0303
    });
    const evidence: EvalRecallDiagnostic[] = resumed.longHorizon.recallDiagnostics;
    expect(resumed.longHorizon.plantResults).toEqual(first.longHorizon.plantResults);
    expect(resumed.longHorizon.sourceInContext).toBe(evidence.filter((d) => d.sourceInContext).length);
    expect(resumed.longHorizon.termsInContext).toBe(evidence.filter((d) => d.allRequiredInContext).length);
    expect(evidence.slice(0, 2)).toEqual(first.longHorizon.recallDiagnostics);
    for (const d of evidence) {
      expect(d.topHits.every((h) => h.chapterIndex < d.queryChapterIndex)).toBe(true);
      expect(d.plantedChapterIndex).toBe(d.seedId === 'fs-badge-half' ? 3 : 1);
    }
  }, 60_000);

  it('repairs a high-scoring leak via streaming and uses the production verdict on recheck', async () => {
    const quote = '苏砚竟然知道密信中的军需暗号。';
    const fixed = '苏砚看着封口，试探着问了半句。';
    const draft = Array.from({ length: 24 }, (_, i) => i === 9 ? quote :
      i === 1 ? '林渊掀起老铜秤，发现秤砣底下蹭着一点暗红印泥。' :
      `第${i + 1}段，林渊坐在驿站窗边，手中握着账册，听见远处的脚步声渐渐消失在雪地里。`
    ).join('\n\n');
    let reviews = 0;
    const server = await startMockOpenAiServer((prompt, stream) => {
      if (stream) return prompt.includes('局部定点修补') ? fixed : draft;
      if (prompt.includes('opening_grip')) return JSON.stringify({
        total_score: 80, reader_verdict: '通过',
        dimension_scores: { opening_grip: 20, anticipation_tension: 20, payoff_density: 20, hook_strength: 20 }
      });
      if (!prompt.includes('character_ooc_and_info_gap')) return undefined;
      reviews++;
      return JSON.stringify({
        total_score: 90, passed: reviews === 1,
        dimension_scores: { world_consistency: 28, character_ooc_and_info_gap: 22, pacing_and_transition: 22, prose_style_and_pov: 18 },
        issues: reviews === 1 ? [{ severity: 'major', category: 'info_leak', quote, explanation: '尚未拆封', fix_instruction: '改为试探' }] : []
      });
    });
    try {
      const result = await runEval(['--chapters=1', '--fresh'], server.url);
      expect(reviews).toBe(2);
      expect(result.chapters[0]).toMatchObject({ criticPassed: true, wordHit: true });
      expect(result.longHorizon.continuity).toMatchObject({
        initial: { blockingLeaks: { count: 1, chapters: [1], exactQuotes: 1 } },
        final: { blockingLeaks: { count: 0, chapters: [] }, generalOoc: { count: 0 } }
      });
      expect(result.longHorizon.repairDetails).toEqual([expect.objectContaining({
        mode: 'targeted_patch', passed: true, trigger: expect.stringContaining('major/info_leak'),
        beforeIssues: 1, afterIssues: 0, note: expect.stringContaining('局部定向修补完成')
      })]);
      expect(result.longHorizon.chapterEvidence[0].prose).toBe(draft.replace(quote, fixed));
      expect(result.longHorizon.stateExtractOkCount).toBe(1);
      const saved = loadEvalCheckpoint(result.longHorizon.checkpointPath);
      expect(saved?.memory?.chunks.some((c) => c.sourceType === 'chapter_summary')).toBe(true);
      expect(saved?.memory?.timeline).toHaveLength(1);
      expect(saved?.memory?.foreshadowing.some((f) => f.title === '青铜秤背铭文')).toBe(true);
      const previousCalls = server.receivedBodies.length;
      const replay = await runEval(['--chapters=1', '--resume'], server.url);
      expect(replay.longHorizon.repairDetails).toEqual(result.longHorizon.repairDetails);
      expect(replay.longHorizon.continuity).toEqual(result.longHorizon.continuity);
      expect(server.receivedBodies).toHaveLength(previousCalls);
    } finally {
      await server.close();
    }
  }, 35_000);
});
