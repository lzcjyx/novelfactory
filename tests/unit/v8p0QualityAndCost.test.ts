import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDnaHookProtectionDirective,
  isRestrainedShortSentenceDna
} from '@main/domain/style/narrativeDna';
import { buildProseWriterPrompt } from '@main/domain/prompts';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import {
  BOOK_MIGRATIONS,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { RECOMMENDED_ROUTE_PRESETS } from '@shared/contracts/ai';
import { detectProxyZeroCacheWarnings } from '@shared/utils/proxyCacheHealth';
import type {
  NarrativeDnaFingerprint,
  ProviderProfileMeta,
  UsageLogRecord
} from '@shared/types/domain';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFingerprint(
  overrides: Partial<NarrativeDnaFingerprint> = {}
): NarrativeDnaFingerprint {
  return {
    chunkCount: 3,
    totalChars: 3000,
    avgSentenceLength: 14.2,
    sentenceLengthStdDev: 8.1,
    p50SentenceLength: 13,
    p90SentenceLength: 26,
    dialogueRatio: 0.35,
    avgParagraphLength: 55,
    longParagraphRatio: 0,
    exclamationRatePer1k: 2,
    questionRatePer1k: 5,
    openingHookScore: 80,
    chapterEndHookRate: 0.9,
    ...overrides
  };
}

function makeProvider(
  overrides: Partial<ProviderProfileMeta> = {}
): ProviderProfileMeta {
  return {
    id: 'prov-proxy',
    name: 'Local Proxy',
    providerType: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:8317/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-****1234',
    timeoutMs: 180_000,
    extraHeaders: {},
    isEnabled: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  };
}

function makeLog(overrides: Partial<UsageLogRecord> = {}): UsageLogRecord {
  return {
    id: `log-${Math.random().toString(36).slice(2, 8)}`,
    bookId: 'b1',
    chapterId: 'c1',
    pipelineRunId: null,
    agentRole: 'writer',
    providerId: 'prov-proxy',
    model: 'gemini-4-hydrogen-high',
    promptTokens: 2000,
    completionTokens: 800,
    reasoningTokens: 0,
    cachedTokens: 0,
    totalTokens: 2800,
    costUsd: 0.05,
    durationMs: 4000,
    success: true,
    errorCode: null,
    createdAt: 1000,
    ...overrides
  };
}

describe('V8 P0: DNA hook protection, hybrid preset, and proxy zero-cache detection', () => {
  it('injects hook-protection directive in userPrompt only for restrained short-sentence DNA without altering systemPrompt', () => {
    const shortFp = makeFingerprint({ avgSentenceLength: 14.2, p50SentenceLength: 13 });
    const longFp = makeFingerprint({
      avgSentenceLength: 31.5,
      p50SentenceLength: 29,
      avgParagraphLength: 165
    });

    expect(isRestrainedShortSentenceDna(shortFp)).toBe(true);
    expect(isRestrainedShortSentenceDna(longFp)).toBe(false);

    const directive = buildDnaHookProtectionDirective(shortFp);
    expect(directive).toContain('爽点与追读力保护条款');
    expect(directive).toContain('14.2');
    expect(buildDnaHookProtectionDirective(longFp)).toBe('');

    const baseArgs = {
      povMode: 'third_limited' as const,
      bannedPhrasesList: '不由得',
      minWords: 800,
      maxWords: 1200,
      styleFewShotSamples: '样章',
      p0WorldRules: '铁律',
      p2TriggeredLore: '',
      p1CharacterCardsAndSnapshots: '',
      p2RollingSummaries: '',
      p3RagMemories: '',
      p1OpenForeshadowing: '',
      prevChapterTailProse: '',
      chapterIndex: 4,
      chapterTitle: '试探',
      chapterBeatsFormatted: '节拍1'
    };
    const withoutDirective = buildProseWriterPrompt(baseArgs);
    const withDirective = buildProseWriterPrompt({
      ...baseArgs,
      dnaHookProtectionDirective: directive
    });

    expect(withDirective.systemPrompt).toBe(withoutDirective.systemPrompt);
    expect(withDirective.userPrompt).toContain('爽点与追读力保护条款');
    expect(withoutDirective.userPrompt).not.toContain('爽点与追读力保护条款');
  });

  it('auto-populates dna_hook_protection_directive in ContextAssembler when book mounts short-sentence DNA', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-v8p0-dna-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      repo.createBook({
        id: 'book-dna',
        title: '短句测试',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 60_000,
        targetChapterWords: 2500,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: JSON.stringify({
          bannedPhrases: ['不由得'],
          narrativeDnaFingerprint: makeFingerprint({ avgSentenceLength: 16.5 })
        })
      });
      repo.createVolume({
        id: 'vol-1',
        bookId: 'book-dna',
        volumeIndex: 1,
        title: '第一卷',
        arcGoal: '破局',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: 5
      });
      repo.createChapter({
        id: 'ch-1',
        volumeId: 'vol-1',
        chapterIndex: 1,
        title: '雨夜账簿',
        outlineBrief: '沈烬核查北街死账',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });

      const assembler = new ContextAssembler(repo);
      const res = await assembler.assemble({ bookId: 'book-dna', chapterIndex: 1 });
      expect(res.promptVariables.dna_hook_protection_directive).toContain(
        '爽点与追读力保护条款'
      );
      expect(res.promptVariables.dna_hook_protection_directive).toContain('16.5');

      repo.updateBook('book-dna', {
        styleProfileJson: JSON.stringify({
          bannedPhrases: ['不由得'],
          narrativeDnaFingerprint: makeFingerprint({
            avgSentenceLength: 32,
            p50SentenceLength: 29,
            avgParagraphLength: 140
          })
        })
      });
      const resLong = await assembler.assemble({ bookId: 'book-dna', chapterIndex: 1 });
      expect(resLong.promptVariables.dna_hook_protection_directive).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('registers quality_cost_hybrid preset with unique thinking/token signature and model hints', () => {
    const hybrid = RECOMMENDED_ROUTE_PRESETS.find((p) => p.id === 'quality_cost_hybrid');
    expect(hybrid).toBeDefined();
    expect(hybrid?.label).toBe('质量-成本双优');
    expect(hybrid?.roles.architect).toEqual({
      thinkingLevel: 'medium',
      maxOutputTokens: 16384
    });
    expect(hybrid?.roles.planner).toEqual({
      thinkingLevel: 'off',
      maxOutputTokens: 6144
    });
    expect(hybrid?.roles.writer).toEqual({
      thinkingLevel: 'medium',
      maxOutputTokens: 16384
    });
    expect(hybrid?.roles.critic).toEqual({
      thinkingLevel: 'high',
      maxOutputTokens: 16384
    });
    expect(hybrid?.roles.extractor).toEqual({
      thinkingLevel: 'off',
      maxOutputTokens: 6144
    });
    expect(hybrid?.roleModelHints?.writer).toContain('gemini-4-hydrogen-high');
    expect(hybrid?.roleModelHints?.extractor).toContain('deepseek-flash');

    const signatures = RECOMMENDED_ROUTE_PRESETS.map((p) =>
      JSON.stringify(p.roles)
    );
    expect(new Set(signatures).size).toBe(RECOMMENDED_ROUTE_PRESETS.length);
  });

  it('detects consecutive zero-cache calls on openai_compatible providers and clears when cachedTokens > 0', () => {
    const providers = [
      makeProvider({ id: 'proxy-1', name: 'EasyCLIProxy' }),
      makeProvider({
        id: 'proxy-off',
        name: 'Disabled Proxy',
        isEnabled: false
      }),
      makeProvider({
        id: 'ds-direct',
        name: 'DeepSeek Direct',
        providerType: 'deepseek'
      })
    ];

    const zeroLogs: UsageLogRecord[] = [
      makeLog({ providerId: 'proxy-1', createdAt: 100, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-1', createdAt: 200, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-1', createdAt: 300, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-1', createdAt: 350, success: false, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-off', createdAt: 300, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-off', createdAt: 200, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-off', createdAt: 100, cachedTokens: 0 }),
      makeLog({ providerId: 'ds-direct', createdAt: 300, cachedTokens: 0 }),
      makeLog({ providerId: 'ds-direct', createdAt: 200, cachedTokens: 0 }),
      makeLog({ providerId: 'ds-direct', createdAt: 100, cachedTokens: 0 })
    ];

    const warn = detectProxyZeroCacheWarnings(providers, zeroLogs);
    expect(warn).toEqual([
      {
        providerId: 'proxy-1',
        providerName: 'EasyCLIProxy',
        consecutiveZeroCacheCalls: 3,
        latestModel: 'gemini-4-hydrogen-high'
      }
    ]);

    const recoveredLogs: UsageLogRecord[] = [
      ...zeroLogs,
      makeLog({ providerId: 'proxy-1', createdAt: 400, cachedTokens: 120 })
    ];
    expect(detectProxyZeroCacheWarnings(providers, recoveredLogs)).toEqual([]);

    const twoZeroAfterHit: UsageLogRecord[] = [
      ...recoveredLogs,
      makeLog({ providerId: 'proxy-1', createdAt: 500, cachedTokens: 0 }),
      makeLog({ providerId: 'proxy-1', createdAt: 600, cachedTokens: 0 })
    ];
    expect(detectProxyZeroCacheWarnings(providers, twoZeroAfterHit)).toEqual([]);
  });
});
