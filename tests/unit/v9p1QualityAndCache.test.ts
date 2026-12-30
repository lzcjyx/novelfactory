import { describe, expect, it, vi } from 'vitest';
import {
  buildAntiInfoLeakDirective,
  buildAntiMotifDirective,
  extractForeshadowingKeywords,
  formatCharacterBlock
} from '@main/domain/memory/contextFormatters';
import { computeForeshadowingAffinity } from '@main/infra/retrieval/hybridScorer';
import {
  prepareBatchExplicitGeminiCache,
  startExplicitGeminiCacheSession
} from '@main/app/explicitGeminiCacheSession';
import { BOOK_MIGRATIONS, openSqliteDatabase, runSqliteMigrations } from '@main/infra/db';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { GeminiAdapter } from '@main/infra/ai/geminiAdapter';
import type { GlobalRepositoryPort, ProviderRuntimeConfig } from '@main/domain/ports';
import type { CharacterDynamicState, CharacterRecord, UniqueItemRecord } from '@shared/types/domain';

describe('V9 P1 quality loops and explicit Gemini cache session', () => {
  it('renders permanent traits, asymmetric beliefs, and unique item guards into Anti-Info-Leak directive', () => {
    const lin: CharacterRecord = {
      id: 'char-lin',
      name: '林渊',
      aliasesJson: '["小林"]',
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({ data: { description: '沉稳', personality: '多疑', mes_example: '' } }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      createdAt: 0,
      updatedAt: 0
    };
    const linSnap: CharacterDynamicState = {
      id: 's1',
      characterId: lin.id,
      effectiveChapterIndex: 2,
      location: '黑水驿',
      powerRealm: '凡骨境',
      physicalMentalStatus: '正常',
      inventory: ['旧刀'],
      relationships: [],
      knownSecrets: [],
      permanentTraits: ['左手食指缺半截'],
      asymmetricBeliefs: [
        { topic: '账本在苏砚油布包里', beliefState: 'unaware', note: '尚未拆封查验' },
        { topic: '主将清白', beliefState: 'false_belief', note: '误信边军主将无辜' }
      ],
      isAlive: true,
      sourceChapterId: null,
      createdAt: 0
    };
    const item: UniqueItemRecord = {
      id: 'item-1',
      name: '紫檀印匣',
      description: '暗扣封漆未动',
      isUnique: true,
      currentHolderId: 'char-su',
      holderHistoryJson: '[]',
      location: '黑水驿地窖',
      lastChapterIndex: 1,
      updatedAt: 0
    };
    const nameById = new Map([
      ['char-lin', '林渊'],
      ['char-su', '苏砚']
    ]);

    const block = formatCharacterBlock(lin, linSnap, nameById);
    expect(block).toContain('左手食指缺半截');
    expect(block).toContain('不知情「账本在苏砚油布包里」');
    expect(block).toContain('误信「主将清白」');

    const guard = buildAntiInfoLeakDirective({
      featuredCharacters: [lin],
      snapshotsByCharId: new Map([[lin.id, linSnap]]),
      uniqueItems: [item],
      nameById
    });
    expect(guard).toContain('信息差禁令');
    expect(guard).toContain('误信约束');
    expect(guard).toContain('左手食指缺半截');
    expect(guard).toContain('唯一道具归属：「紫檀印匣」当前仅由【苏砚】持有');
  });

  it('builds temporary Anti-Motif directive from cross-chapter repeated phrases excluding names & banned list', () => {
    const lin: CharacterRecord = {
      id: 'c1',
      name: '林渊',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      createdAt: 0,
      updatedAt: 0
    };
    const directive = buildAntiMotifDirective({
      recentChapters: [
        { chapterIndex: 1, contentMd: '林渊指节泛白，慢慢松开刀柄。空气仿佛凝固了。' },
        { chapterIndex: 2, contentMd: '林渊指节泛白，盯着窗外雪影。空气仿佛凝固了。' },
        { chapterIndex: 3, contentMd: '他指节泛白，再没有多说一句。空气仿佛凝固了。' }
      ],
      characters: [lin],
      loreEntries: [],
      bannedPhrases: ['空气仿佛凝固了']
    });
    expect(directive).toContain('指节泛白');
    expect(directive).not.toContain('空气仿佛凝固了');
    expect(directive).not.toContain('「林渊」');
  });

  it('matches partial foreshadowing keywords for implicit recall', () => {
    const keywords = extractForeshadowingKeywords('缺角副牌', '边军督造副牌遗落灰炉中，暗藏北口印痕。');
    expect(keywords).toContain('缺角');
    expect(keywords).toContain('副牌');

    const affinity = computeForeshadowingAffinity(
      {
        id: 'mk1',
        sourceType: 'chapter_prose',
        sourceId: 'c1',
        chapterIndex: 1,
        chunkText: '灰炉残灰里露出一角带着缺口的督造木牌印痕。',
        segmentedTokens: '灰炉 缺口 督造 印痕',
        embeddingModel: null,
        embeddingDim: null,
        embeddingBlob: null
      },
      [
        {
          id: 'fs-1',
          title: '缺角副牌',
          plantedChapterIndex: 3,
          lastReferencedChapter: 3,
          keywords
        }
      ]
    );
    expect(affinity.hasContentMatch).toBe(true);
    expect(affinity.score).toBeGreaterThanOrEqual(0.55);
  });

  it('creates and cleans up Gemini explicit cachedContents only when opted-in on direct Gemini with large prefix', async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          name: 'cachedContents/abc123',
          expireTime: new Date(Date.now() + 3600_000).toISOString(),
          usageMetadata: { totalTokenCount: 5200 }
        })
      })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const fakeGlobal = {
      upsertGeminiCache: vi.fn((r) => ({ ...r, createdAt: Date.now() })),
      deleteGeminiCacheByName: vi.fn()
    } as unknown as GlobalRepositoryPort;

    const geminiProvider: ProviderRuntimeConfig = {
      id: 'p-gem',
      name: 'Gemini Direct',
      providerType: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'dummy-key',
      timeoutMs: 30_000,
      extraHeaders: {},
      isEnabled: true
    };
    const longPrefix = '设定铁律。'.repeat(1800);

    const skippedDisabled = await startExplicitGeminiCacheSession({
      enabled: false,
      globalRepo: fakeGlobal,
      provider: geminiProvider,
      model: 'gemini-2.5-flash',
      bookId: 'b1',
      bookTitle: '测试书',
      plannedChapterCount: 10,
      systemInstruction: longPrefix,
      fetchImpl: mockFetch as unknown as typeof fetch
    });
    expect(skippedDisabled.cacheName).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();

    const skippedProxy = await startExplicitGeminiCacheSession({
      enabled: true,
      globalRepo: fakeGlobal,
      provider: { ...geminiProvider, providerType: 'openai_compatible' },
      model: 'gemini-4-hydrogen-high',
      bookId: 'b1',
      bookTitle: '测试书',
      plannedChapterCount: 10,
      systemInstruction: longPrefix,
      fetchImpl: mockFetch as unknown as typeof fetch
    });
    expect(skippedProxy.cacheName).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();

    const active = await startExplicitGeminiCacheSession({
      enabled: true,
      globalRepo: fakeGlobal,
      provider: geminiProvider,
      model: 'gemini-2.5-flash',
      bookId: 'b1',
      bookTitle: '测试书',
      plannedChapterCount: 10,
      systemInstruction: longPrefix,
      fetchImpl: mockFetch as unknown as typeof fetch
    });
    expect(active.cacheName).toBe('cachedContents/abc123');
    await active.cleanup();
    await active.cleanup(); // idempotent
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(fakeGlobal.deleteGeminiCacheByName).toHaveBeenCalledWith('cachedContents/abc123');
  });

  it('passes cachedContent and omits systemInstruction in GeminiAdapter when cachedContentName is set', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: '正文内容',
      candidates: [{ content: { parts: [{ text: '正文内容' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }
    });
    const adapter = new GeminiAdapter({
      clientFactory: () => ({
        models: {
          generateContent,
          generateContentStream: vi.fn(),
          embedContent: vi.fn()
        }
      })
    });
    await adapter.generateText(
      {
        id: 'g1',
        name: 'Gemini',
        providerType: 'gemini',
        baseUrl: null,
        apiKey: 'dummy',
        timeoutMs: 10000,
        extraHeaders: {},
        isEnabled: true
      },
      { providerId: 'g1', model: 'gemini-2.5-flash' },
      {
        systemPrompt: 'should be omitted',
        userPrompt: '写第1章',
        cachedContentName: 'cachedContents/abc123'
      }
    );
    const callArg = generateContent.mock.calls[0]![0] as { config: Record<string, unknown> };
    expect(callArg.config.cachedContent).toBe('cachedContents/abc123');
    expect(callArg.config.systemInstruction).toBeUndefined();
  });

  it('builds invariant systemPrompt in prepareBatchExplicitGeminiCache and skips short runs', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'book-cache-test',
        title: '显式缓存测试书',
        genrePreset: 'mystery',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 2000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      repo.upsertLoreEntry({
        id: 'lore-const',
        title: '宗门铁律',
        category: 'rule',
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: '天机不可泄露。'.repeat(1400),
        constant: true,
        selective: false,
        insertionOrder: 1,
        unlockedChapterIndex: 0,
        tokenEstimate: 5000,
        enabled: true
      });
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            name: 'cachedContents/batch999',
            expireTime: new Date(Date.now() + 3600_000).toISOString(),
            usageMetadata: { totalTokenCount: 6000 }
          })
        })
        .mockResolvedValueOnce({ ok: true, status: 200 });
      const fakeGlobal = {
        upsertGeminiCache: vi.fn((r) => ({ ...r, createdAt: Date.now() })),
        deleteGeminiCacheByName: vi.fn()
      } as unknown as GlobalRepositoryPort;
      const geminiProvider: ProviderRuntimeConfig = {
        id: 'p-gem',
        name: 'Gemini Direct',
        providerType: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        apiKey: 'dummy-key',
        timeoutMs: 30_000,
        extraHeaders: {},
        isEnabled: true
      };

      const shortRun = await prepareBatchExplicitGeminiCache({
        config: { enabled: true, provider: geminiProvider, model: 'gemini-2.5-flash' },
        globalRepo: fakeGlobal,
        repo,
        bookId: book.id,
        firstChapterIndex: 1,
        plannedChapterCount: 3,
        fetchImpl: mockFetch as unknown as typeof fetch
      });
      expect(shortRun.cacheName).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();

      const batchSession = await prepareBatchExplicitGeminiCache({
        config: { enabled: true, provider: geminiProvider, model: 'gemini-2.5-flash' },
        globalRepo: fakeGlobal,
        repo,
        bookId: book.id,
        firstChapterIndex: 1,
        plannedChapterCount: 5,
        fetchImpl: mockFetch as unknown as typeof fetch
      });
      expect(batchSession.cacheName).toBe('cachedContents/batch999');
      const sentBody = JSON.parse(String(mockFetch.mock.calls[0]![1]?.body)) as {
        systemInstruction: { parts: Array<{ text: string }> };
      };
      expect(sentBody.systemInstruction.parts[0]!.text).toContain('天机不可泄露。');
      await batchSession.cleanup();
      expect(fakeGlobal.deleteGeminiCacheByName).toHaveBeenCalledWith('cachedContents/batch999');
    } finally {
      db.close();
    }
  });
});
