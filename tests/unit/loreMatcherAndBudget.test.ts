import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryRetrieverPort } from '@main/domain/ports';
import {
  ContextAssembler,
  LoreMatcher,
  estimateTokenCount
} from '@main/domain/memory';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { HybridRetriever } from '@main/infra/retrieval';
import type { CharacterRecord, LoreEntryRecord } from '@shared/types/domain';

describe('LoreMatcher & ContextAssembler Token Budget Packer', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createRepo(): BookRepository {
    const dir = mkdtempSync(join(tmpdir(), 'nf-memory-unit-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    return new BookRepository(db);
  }

  it('performs 2-layer recursive Lorebook scanning while respecting unlockedChapterIndex, selective secondaryKeys, and character aliases', () => {
    const matcher = new LoreMatcher();

    const entries: LoreEntryRecord[] = [
      {
        id: 'lore-const',
        category: 'rule',
        title: '灵气守恒铁律',
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: '天地灵气不可无中生有，高阶法术必消耗灵石或寿元。',
        constant: true,
        selective: false,
        insertionOrder: 1,
        tokenEstimate: 0,
        unlockedChapterIndex: 0,
        enabled: true
      },
      {
        id: 'lore-depth1',
        category: 'item',
        title: '黑铁残剑',
        keysJson: '["黑铁残剑","残剑"]',
        secondaryKeysJson: '[]', // empty secondaryKeys with selective=true must match on primary key alone
        content: '剑脊铭刻着太虚禁地的上古篆文，与南荒血脉共鸣。',
        constant: false,
        selective: true,
        insertionOrder: 20,
        tokenEstimate: 0,
        unlockedChapterIndex: 1,
        enabled: true
      },
      {
        id: 'lore-depth2',
        category: 'location',
        title: '太虚禁地',
        keysJson: '["太虚禁地"]',
        secondaryKeysJson: '["上古篆文"]',
        content: '传闻太虚禁地深处封存着初代祖师的陨星祭坛。',
        constant: false,
        selective: true,
        insertionOrder: 10,
        tokenEstimate: 0,
        unlockedChapterIndex: 5,
        enabled: true
      },
      {
        id: 'lore-depth3-should-not-fire',
        category: 'history',
        title: '陨星祭坛',
        keysJson: '["陨星祭坛"]',
        secondaryKeysJson: '[]',
        content: '第三层才出现的设定，默认2层递归不应触发。',
        constant: false,
        selective: false,
        insertionOrder: 30,
        tokenEstimate: 0,
        unlockedChapterIndex: 5,
        enabled: true
      },
      {
        id: 'lore-spoiler-locked',
        category: 'faction',
        title: '终极幕后天宫',
        keysJson: '["天宫"]',
        secondaryKeysJson: '[]',
        content: '第100章才解锁的设定，在第10章绝不可剧透。',
        constant: false,
        selective: false,
        insertionOrder: 5,
        tokenEstimate: 0,
        unlockedChapterIndex: 100,
        enabled: true
      },
      {
        id: 'lore-selective-unmet',
        category: 'magic_tech',
        title: '血煞大阵',
        keysJson: '["血脉"]',
        secondaryKeysJson: '["血祭","十万生魂"]',
        content: '需同时命中主关键词与辅助词才触发。',
        constant: false,
        selective: true,
        insertionOrder: 15,
        tokenEstimate: 0,
        unlockedChapterIndex: 1,
        enabled: true
      }
    ];

    const characters: CharacterRecord[] = [
      {
        id: 'char-lin',
        name: '林渊',
        aliasesJson: '["青石矿奴","林师弟"]',
        roleTier: 'protagonist',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true,
        createdAt: 0,
        updatedAt: 0
      },
      {
        id: 'char-inactive',
        name: '已归隐长老',
        aliasesJson: '["玄机子"]',
        roleTier: 'supporting',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: false,
        createdAt: 0,
        updatedAt: 0
      }
    ];

    const result = matcher.scan({
      entries,
      seedText: '林师弟在坊市暗巷拔出黑铁残剑，天宫使者远远窥视。玄机子早已隐世。',
      currentChapterIndex: 10,
      characters,
      maxRecursionDepth: 2
    });

    expect(result.constantEntries.map((e) => e.entry.id)).toEqual(['lore-const']);
    expect(result.constantEntries[0]?.tokenCount).toBeGreaterThan(0);

    // Depth 2 entry (insertionOrder 10) sorted before Depth 1 entry (insertionOrder 20)
    expect(result.dynamicEntries.map((e) => e.entry.id)).toEqual([
      'lore-depth2',
      'lore-depth1'
    ]);
    expect(result.dynamicEntries.find((e) => e.entry.id === 'lore-depth1')?.depth).toBe(1);
    expect(result.dynamicEntries.find((e) => e.entry.id === 'lore-depth2')?.depth).toBe(2);

    // Depth 3 & selective unmet & spoiler locked must not trigger
    expect(result.spoilerLockedIds).toEqual(['lore-spoiler-locked']);

    // Character alias hit detects active character by alias, skips inactive character
    expect(result.matchedCharacters.map((m) => m.character.id)).toEqual(['char-lin']);
    expect(result.matchedCharacters[0]?.matchedTerms).toEqual(['林师弟']);
  });

  it('packs P0 -> P1 -> P2 -> P3 strictly by priority, deduplicates P3 recent chapters, and records manifest', async () => {
    const repo = createRepo();

    repo.createBook({
      id: 'book-1',
      title: '测试长篇',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_000_000,
      targetChapterWords: 3000,
      worldRulesJson: JSON.stringify({
        era_and_geography: '东荒九域',
        hard_taboos: ['禁用法则不可越阶无代价施展']
      }),
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: JSON.stringify({
        toneDescription: '冷峻',
        fewShotSamples: ['样章短句，雨落石阶。'],
        bannedPhrases: ['神秘一笑']
      })
    });

    repo.createVolume({
      id: 'vol-1',
      bookId: 'book-1',
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '查明矿难真相',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    for (let ch = 1; ch <= 6; ch += 1) {
      repo.createChapter({
        id: `ch-${ch}`,
        volumeId: 'vol-1',
        chapterIndex: ch,
        title: `第${ch}章`,
        outlineBrief: ch === 6 ? '林渊与苏晚晴夜探藏经阁' : `第${ch}章细纲`,
        beatsJson: '[]',
        activeVersionId: null,
        status: ch < 6 ? 'finalized' : 'planned',
        summaryShort: ch < 6 ? `第${ch}章摘要：发生了重要的推进事件。`.repeat(8) : '',
        wordCount: 0
      });
    }

    const v5 = repo.createChapterVersion({
      id: 'v-5',
      chapterId: 'ch-5',
      source: 'ai_initial',
      contentMd: '第5章结尾正文：林渊推开藏经阁的木门。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion('ch-5', v5.id);

    repo.upsertCharacter({
      id: 'char-lin',
      name: '林渊',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({
        data: { description: '外门弟子', personality: '冷静', mes_example: '少废话。' }
      }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-lin-4',
      characterId: 'char-lin',
      effectiveChapterIndex: 4,
      location: '外门偏院',
      powerRealm: '炼气四层',
      physicalMentalStatus: '完好',
      inventoryJson: '["黑铁残剑"]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: 'ch-4'
    });

    // Add multiple large lore entries to exceed tight budget
    for (let i = 1; i <= 5; i += 1) {
      const content = `藏经阁典籍密录第${i}卷：` + '古老秘法传承记载。'.repeat(40);
      repo.upsertLoreEntry({
        id: `lore-large-${i}`,
        category: 'history',
        title: `秘录${i}`,
        keysJson: '["藏经阁"]',
        secondaryKeysJson: '[]',
        content,
        constant: false,
        selective: false,
        insertionOrder: i * 10,
        tokenEstimate: estimateTokenCount(content),
        unlockedChapterIndex: 1,
        enabled: true
      });
    }

    const mockRetriever: MemoryRetrieverPort = {
      async retrieve() {
        return {
          mode: 'fts_fallback',
          notice: '当前启用本地语义增强检索（FTS5 + 实体别名共振）',
          hits: [
            // Chapter 4 is in recent window -> MUST be deduplicated
            {
              chunk: {
                id: 'chunk-dup-ch4',
                sourceType: 'chapter_prose',
                sourceId: 'ch-4',
                chapterIndex: 4,
                chunkText: '第4章已经被摘要覆盖的内容',
                segmentedTokens: '4',
                embeddingModel: null,
                embeddingDim: null,
                embeddingBlob: null
              },
              score: 0.99,
              reasons: ['fts']
            },
            // Chapter 1 distant chunk -> eligible P3, should be dropped first under tight budget
            {
              chunk: {
                id: 'chunk-dist-ch1',
                sourceType: 'chapter_prose',
                sourceId: 'ch-1',
                chapterIndex: 1,
                chunkText: '第1章矿底黑铁残剑初次共鸣的远期线索。'.repeat(25),
                segmentedTokens: '1',
                embeddingModel: null,
                embeddingDim: null,
                embeddingBlob: null
              },
              score: 0.85,
              reasons: ['fts']
            }
          ]
        };
      }
    };

    const assembler = new ContextAssembler(repo, { retriever: mockRetriever });

    // Tight budget (1500 tokens): P0 + P1 survive, P2 partially kept, P3 dropped due to budget_exceeded
    const tightResult = await assembler.assemble({
      bookId: 'book-1',
      chapterIndex: 6,
      featuredCharacterIds: ['char-lin'],
      totalInputBudgetTokens: 1500,
      recentChapterWindowSize: 3
    });

    expect(tightResult.manifest.totalUsedTokens).toBeLessThanOrEqual(1500);
    expect(tightResult.manifest.tierUsage.p0).toBeGreaterThan(0);
    expect(tightResult.manifest.tierUsage.p1).toBeGreaterThan(0);
    expect(tightResult.manifest.includedCharacterSnapshots).toHaveLength(1);
    expect(tightResult.manifest.includedCharacterSnapshots[0]?.effectiveChapterIndex).toBe(4);
    expect(
      tightResult.manifest.droppedItems.some(
        (d) => d.id === 'rag:chunk-dup-ch4' && d.dropReason === 'deduplicated'
      )
    ).toBe(true);
    expect(
      tightResult.manifest.droppedItems.some(
        (d) => d.id === 'rag:chunk-dist-ch1' && d.dropReason === 'budget_exceeded'
      )
    ).toBe(true);

    // Sum of included item tokens equals manifest totalUsedTokens
    const summedItems = tightResult.manifest.items.reduce(
      (acc, item) => acc + item.tokenCount,
      0
    );
    expect(summedItems).toBe(tightResult.manifest.totalUsedTokens);

    // Generous budget (16000 tokens): P3 distant chunk is included while recent ch4 remains deduplicated
    const fullResult = await assembler.assemble({
      bookId: 'book-1',
      chapterIndex: 6,
      featuredCharacterIds: ['char-lin'],
      totalInputBudgetTokens: 16_000,
      recentChapterWindowSize: 3
    });

    expect(fullResult.manifest.ragChunks.map((c) => c.chunkId)).toEqual([
      'chunk-dist-ch1'
    ]);
    expect(fullResult.manifest.retrievalMode).toBe('fts_fallback');
    expect(fullResult.promptVariables.p3_rag_memories).toContain('第1章矿底黑铁残剑');
  });

  it('triggers split selective lore across depth 2, blocks spoiler-locked lore from P3 RAG, and enforces stale-estimate/few-shot budgets', async () => {
    const matcher = new LoreMatcher();
    const splitResult = matcher.scan({
      currentChapterIndex: 10,
      seedText: '林渊激活黑铁残剑，走近太虚禁地。',
      entries: [
        {
          id: 'split-a',
          category: 'item',
          title: '黑铁残剑',
          keysJson: '["黑铁残剑"]',
          secondaryKeysJson: '[]',
          content: '剑身上浮现上古篆文。',
          constant: false,
          selective: false,
          insertionOrder: 10,
          tokenEstimate: 10,
          unlockedChapterIndex: 0,
          enabled: true
        },
        {
          id: 'split-b',
          category: 'location',
          title: '太虚禁地',
          keysJson: '["太虚禁地"]',
          secondaryKeysJson: '["上古篆文"]',
          content: '禁地大门因此开启。',
          constant: false,
          selective: true,
          insertionOrder: 20,
          tokenEstimate: 10,
          unlockedChapterIndex: 0,
          enabled: true
        }
      ]
    });
    expect(splitResult.dynamicEntries.map((e) => e.entry.id)).toContain('split-b');

    const repo = createRepo();
    repo.createBook({
      id: 'b-guard',
      title: '预算与防剧透',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100_000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: JSON.stringify({
        fewShotSamples: ['超长样章段落。'.repeat(600)]
      })
    });
    repo.createVolume({
      id: 'v1',
      bookId: 'b-guard',
      volumeIndex: 1,
      title: '卷1',
      arcGoal: '目标',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    repo.createChapter({
      id: 'ch1',
      volumeId: 'v1',
      chapterIndex: 1,
      title: '第1章',
      outlineBrief: '起步',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '摘要',
      wordCount: 10
    });
    repo.upsertLoreEntry({
      id: 'lore-spoiler-50',
      category: 'rule',
      title: '天道真相',
      keysJson: '["天道真相"]',
      secondaryKeysJson: '[]',
      content: '第50章才能知道的天道幕后黑手。',
      constant: false,
      selective: false,
      insertionOrder: 10,
      tokenEstimate: 20,
      unlockedChapterIndex: 50,
      enabled: true
    });
    repo.upsertLoreEntry({
      id: 'lore-stale-est',
      category: 'history',
      title: '巨型词条',
      keysJson: '["机关"]',
      secondaryKeysJson: '[]',
      content: '复杂古代机关构造秘籍。'.repeat(200),
      constant: false,
      selective: false,
      insertionOrder: 10,
      tokenEstimate: 5, // Deliberately wrong small estimate
      unlockedChapterIndex: 0,
      enabled: true
    });

    const retriever = new HybridRetriever(repo);
    await retriever.indexTextChunks({
      sourceType: 'lore',
      sourceId: 'lore-spoiler-50',
      chapterIndex: 0,
      text: '第50章才能知道的天道幕后黑手。'
    });

    const assembler = new ContextAssembler(repo, { retriever });
    const assembled = await assembler.assemble({
      bookId: 'b-guard',
      chapterIndex: 2,
      chapterOutlineBrief: '探寻天道真相与古代机关',
      totalInputBudgetTokens: 1200
    });

    // Spoiler-locked lore MUST NOT leak into P3 RAG
    expect(assembled.promptVariables.p3_rag_memories).not.toContain('天道幕后黑手');
    // Stale tokenEstimate on huge lore entry MUST NOT bypass budget
    expect(estimateTokenCount(assembled.promptVariables.p2_triggered_lore)).toBeLessThanOrEqual(
      1200
    );
    // Huge few-shot sample MUST be truncated within P0 sample budget
    expect(estimateTokenCount(assembled.promptVariables.style_few_shot_samples)).toBeLessThanOrEqual(
      300
    );
    expect(assembled.manifest.totalUsedTokens).toBeLessThanOrEqual(1200);
  });
});
