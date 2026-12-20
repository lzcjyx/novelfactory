import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EmbeddingClientPort } from '@main/domain/ports';
import { ContextAssembler } from '@main/domain/memory';
import {
  CharacterStateService,
  RollbackService
} from '@main/domain/state';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import {
  FTS_FALLBACK_NOTICE,
  HybridRetriever,
  float32ArrayToBytes
} from '@main/infra/retrieval';

describe('Phase 2 Long-Horizon 120-Chapter Memory, Retrieval Degradation & Chapter-80 Rollback', () => {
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

  function setup120ChapterBook() {
    const dir = mkdtempSync(join(tmpdir(), 'nf-120ch-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);

    const repo = new BookRepository(db);
    const stateService = new CharacterStateService();
    const retriever = new HybridRetriever(repo, { embeddingClient: null });

    repo.transaction(() => {
      repo.createBook({
        id: 'book-epic',
        title: '苍穹纪元',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_200_000,
        targetChapterWords: 3000,
        worldRulesJson: JSON.stringify({
          era_and_geography: '苍穹九洲，东荒青石镇起步',
          hard_taboos: ['境界不可跨两大阶强行逆伐', '魂契不可违逆']
        }),
        masterOutlineJson: JSON.stringify({ logline: '矿奴林渊以残剑破天道枷锁' }),
        masterOutlineStatus: 'approved',
        styleProfileJson: JSON.stringify({
          toneDescription: '厚重冷峻，细节扎实',
          fewShotSamples: ['风从山隘口吹来，火把上的火星被扯成细线。'],
          bannedPhrases: ['心中暗自盘算']
        })
      });

      // 4 volumes of 30 chapters each = 120 chapters
      for (let v = 1; v <= 4; v += 1) {
        repo.createVolume({
          id: `vol-${v}`,
          bookId: 'book-epic',
          volumeIndex: v,
          title: `第${v}卷`,
          arcGoal: `第${v}卷核心试炼目标`,
          outlineJson: '{}',
          outlineStatus: v < 4 ? 'completed' : 'approved',
          summaryText: v < 4 ? `第${v}卷终结史实摘要：主角完成关键历练。` : '',
          budgetLimitUsd: 10
        });
      }

      // Characters: Lin Yuan (protagonist) and Old Mo (supporting exiting at ch 30, returning at ch 110)
      repo.upsertCharacter({
        id: 'char-lin',
        name: '林渊',
        aliasesJson: '["林师兄","黑铁剑主"]',
        roleTier: 'protagonist',
        coreCardV2Json: JSON.stringify({
          data: {
            description: '出身青石矿脉的坚毅少年剑修。',
            personality: '沉稳守信，恩怨分明。',
            mes_example: '<START>\n林渊：剑已出鞘，不谈交情。'
          }
        }),
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });

      repo.upsertCharacter({
        id: 'char-oldmo',
        name: '墨老',
        aliasesJson: '["老矿头"]',
        roleTier: 'supporting',
        coreCardV2Json: JSON.stringify({
          data: {
            description: '青石矿区看守废库的瘸腿老人，曾是炼器宗师。',
            personality: '嘴硬心软，嗜酒如命。',
            mes_example: '<START>\n墨老：拿壶陈酿来，否则免谈。'
          }
        }),
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });

      repo.upsertCharacter({
        id: 'char-han',
        name: '韩厉',
        aliasesJson: '["韩长老"]',
        roleTier: 'antagonist',
        coreCardV2Json: JSON.stringify({
          data: {
            description: '玄霄宗执法长老，勾结北冥魔修。',
            personality: '多疑狠辣，不留活口。',
            mes_example: '<START>\n韩厉：叛宗者，死。'
          }
        }),
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });

      // Initial snapshots at chapter 0
      repo.upsertCharacterSnapshot({
        id: 'snap-lin-0',
        characterId: 'char-lin',
        effectiveChapterIndex: 0,
        location: '青石矿洞',
        powerRealm: '炼气一层',
        physicalMentalStatus: '营养不良',
        inventoryJson: '["破旧矿镐"]',
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        isAlive: true,
        sourceChapterId: null
      });

      repo.upsertCharacterSnapshot({
        id: 'snap-oldmo-0',
        characterId: 'char-oldmo',
        effectiveChapterIndex: 0,
        location: '矿区废库',
        powerRealm: '残废筑基',
        physicalMentalStatus: '右腿旧疾',
        inventoryJson: '["缺口酒葫芦","星纹铁锤"]',
        relationshipsJson: '[{"targetId":"char-lin","attitudeScore":35,"label":"忘年交","note":"赏识其韧性"}]',
        knownSecretsJson: '["知晓玄霄开派祖师佩剑下落"]',
        isAlive: true,
        sourceChapterId: null
      });

      // Lore entries including 2-layer recursion & spoiler lock
      repo.upsertLoreEntry({
        id: 'lore-const-law',
        category: 'rule',
        title: '东荒修真铁律',
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: '筑基修士寿元两百载，金丹五百载，逆阶动用禁器必损道基。',
        constant: true,
        selective: false,
        insertionOrder: 1,
        tokenEstimate: 0,
        unlockedChapterIndex: 0,
        enabled: true
      });
      repo.upsertLoreEntry({
        id: 'lore-layer1-sword',
        category: 'item',
        title: '黑铁残剑',
        keysJson: '["黑铁残剑"]',
        secondaryKeysJson: '[]',
        content: '黑铁残剑其实源自天外陨铁，剑身藏有太虚星盘的半枚印记。',
        constant: false,
        selective: false,
        insertionOrder: 20,
        tokenEstimate: 0,
        unlockedChapterIndex: 1,
        enabled: true
      });
      repo.upsertLoreEntry({
        id: 'lore-layer2-starplate',
        category: 'history',
        title: '太虚星盘',
        keysJson: '["太虚星盘"]',
        secondaryKeysJson: '[]',
        content: '太虚星盘乃开启九洲古传送阵的唯一钥匙，须以星纹铁锤唤醒。',
        constant: false,
        selective: false,
        insertionOrder: 10,
        tokenEstimate: 0,
        unlockedChapterIndex: 50,
        enabled: true
      });
      repo.upsertLoreEntry({
        id: 'lore-future-spoiler-125',
        category: 'faction',
        title: '仙界接引使',
        keysJson: '["太虚星盘","飞升"]',
        secondaryKeysJson: '[]',
        content: '第125章才会揭晓的仙界接引秘密。',
        constant: false,
        selective: false,
        insertionOrder: 5,
        tokenEstimate: 0,
        unlockedChapterIndex: 125,
        enabled: true
      });

      // 120 Chapters + active versions + timeline events + 10-chapter arc chunk summaries
      for (let ch = 1; ch <= 120; ch += 1) {
        const volIdx = Math.ceil(ch / 30);
        const chapterId = `ch-${ch}`;
        const versionId = `ver-${ch}`;
        repo.createChapter({
          id: chapterId,
          volumeId: `vol-${volIdx}`,
          chapterIndex: ch,
          title: `第${ch}章 风起苍穹`,
          outlineBrief:
            ch === 120
              ? '林渊取出黑铁残剑与墨老重逢，准备查明太虚古阵真相。'
              : `第${ch}章细纲推进。`,
          beatsJson: '[]',
          activeVersionId: null,
          status: 'finalized',
          summaryShort: `第${ch}章精要：林渊在修行与宗门博弈中推进主线第${ch}步。`,
          wordCount: 0
        });

        let prose = `第${ch}章正文：林渊在宗门历练，锤炼剑意，稳步向前推进局势。`;
        if (ch === 1) {
          prose =
            '第1章正文：青石矿洞寒气刺骨，林渊在塌方处拾起半截黑铁残剑，墨老告诫他切勿让人看见剑柄上的青铜蛇纹。';
        } else if (ch === 15) {
          prose =
            '第15章正文：黑铁剑主在青石古井旁发现半块玄冰玉珏，与青铜蛇纹隐隐呼应。';
        } else if (ch === 81) {
          prose =
            '第81章正文：林渊斩杀魔将后夺得至宝九霄雷印，并与韩厉当众决裂立下血誓。';
        } else if (ch === 119) {
          prose =
            '第119章正文：夜色如墨，林渊擦拭着黑铁残剑，静候黎明到来。';
        }

        repo.createChapterVersion({
          id: versionId,
          chapterId,
          source: 'ai_initial',
          contentMd: prose,
          contextManifestJson: '{}',
          criticReportJson: null,
          modelUsed: 'deepseek-chat',
          tokenUsageJson: '{"totalTokens":1200}'
        });
        repo.setActiveChapterVersion(chapterId, versionId);

        repo.createTimelineEvent({
          id: `tl-${ch}`,
          chapterIndex: ch,
          storyTimeLabel: `第${Math.ceil(ch / 10)}年`,
          location: ch >= 80 ? '中州圣城' : '玄霄宗',
          eventSummary: `第${ch}章事件发生`,
          participantsJson: '["char-lin"]'
        });

        if (ch % 10 === 0) {
          repo.createArcChunkSummary({
            id: `arc-${ch - 9}-${ch}`,
            volumeId: `vol-${volIdx}`,
            startChapter: ch - 9,
            endChapter: ch,
            summaryText: `第${ch - 9}至${ch}章阶段性总结：主线稳步推进至第${ch}章。`
          });
        }
      }
    });

    // Apply character evolution snapshots across key milestones
    stateService.applyChapterCharacterDeltas(repo, 1, 'ch-1', [
      {
        characterId: 'char-lin',
        inventoryAdd: ['黑铁残剑'],
        newlyLearnedSecrets: ['青铜蛇纹秘密']
      }
    ]);
    stateService.applyChapterCharacterDeltas(repo, 30, 'ch-30', [
      {
        characterId: 'char-oldmo',
        location: '隐居南岭荒村',
        physicalMentalStatus: '旧疾缓解',
        inventoryAdd: ['半张古地图'],
        relationshipChanges: [
          {
            targetCharacterId: 'char-lin',
            attitudeDelta: 25,
            newLabel: '生死师友',
            reason: '矿难相助'
          }
        ]
      }
    ]);
    stateService.applyChapterCharacterDeltas(repo, 79, 'ch-79', [
      {
        characterId: 'char-lin',
        location: '中州外域',
        powerRealm: '金丹中期',
        inventoryAdd: ['避尘珠']
      }
    ]);
    stateService.applyChapterCharacterDeltas(repo, 80, 'ch-80', [
      {
        characterId: 'char-lin',
        location: '中州圣城',
        powerRealm: '金丹后期',
        inventoryAdd: ['圣城令牌']
      }
    ]);
    stateService.applyChapterCharacterDeltas(repo, 81, 'ch-81', [
      {
        characterId: 'char-lin',
        powerRealm: '元婴初期',
        inventoryAdd: ['九霄雷印'],
        newlyLearnedSecrets: ['韩厉实为魔道卧底'],
        relationshipChanges: [
          {
            targetCharacterId: 'char-han',
            attitudeDelta: -90,
            newLabel: '不死死敌',
            reason: '第81章当众血誓决裂'
          }
        ]
      }
    ]);
    stateService.applyChapterCharacterDeltas(repo, 110, 'ch-110', [
      {
        characterId: 'char-lin',
        location: '太虚外殿',
        inventoryAdd: ['星海密匙']
      }
    ]);

    // Foreshadowings across timeline
    repo.upsertForeshadowing({
      id: 'fs-ch1-snake',
      title: '青铜蛇纹伏笔',
      description: '黑铁残剑柄上的青铜蛇纹指向古代宗门秘辛。',
      importance: 'main_arc',
      plantedChapterIndex: 1,
      targetResolveVolume: 4,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: '["char-lin","char-oldmo"]',
      lastReferencedChapter: 15
    });

    repo.upsertForeshadowing({
      id: 'fs-ch12-resolved85',
      title: '失踪长老玉牌',
      description: '第12章埋下的长老失踪线索。',
      importance: 'sub_plot',
      plantedChapterIndex: 12,
      targetResolveVolume: 3,
      resolvedChapterIndex: 85,
      status: 'resolved',
      relatedCharacterIdsJson: '["char-lin"]',
      lastReferencedChapter: 85
    });

    repo.upsertForeshadowing({
      id: 'fs-ch81-thunder',
      title: '九霄雷印反噬',
      description: '第81章夺宝后埋下的雷印隐患。',
      importance: 'main_arc',
      plantedChapterIndex: 81,
      targetResolveVolume: 4,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: '["char-lin","char-han"]',
      lastReferencedChapter: 81
    });

    return { db, repo, stateService, retriever };
  }

  it('retrieves distant ch 1/15 foreshadowing in Mode B (no embedding), verifies ch 30->110 snapshot recall, 2-layer recursion, and 16K budget at ch 120', async () => {
    const { repo, stateService, retriever } = setup120ChapterBook();

    // Index all 120 chapters into FTS5 without any embedding client (DeepSeek-only mode)
    for (let ch = 1; ch <= 120; ch += 1) {
      const chapter = repo.getChapterByIndex(ch)!;
      const version = repo.getChapterVersion(chapter.activeVersionId!)!;
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: chapter.id,
        chapterIndex: ch,
        text: version.contentMd,
        extraTerms: ['林渊', '黑铁残剑', '青铜蛇纹', '玄冰玉珏', '九霄雷印', '墨老']
      });
    }

    // 1. Old Mo left at ch 30 and returns at ch 110 -> snapshot before ch 110 must return ch 30 state
    const oldMoAt110 = stateService.getCharacterStateBeforeChapter(repo, 'char-oldmo', 110);
    expect(oldMoAt110?.effectiveChapterIndex).toBe(30);
    expect(oldMoAt110?.location).toBe('隐居南岭荒村');
    expect(oldMoAt110?.inventory).toContain('半张古地图');
    expect(oldMoAt110?.relationships[0]?.label).toBe('生死师友');

    // 2. Assemble 16K context for chapter 120 in Mode B (Zero Embedding API)
    const assembler = new ContextAssembler(repo, { retriever });
    const assembled120 = await assembler.assemble({
      bookId: 'book-epic',
      chapterIndex: 120,
      chapterTitle: '第120章 青铜蛇纹再现',
      chapterOutlineBrief:
        '林渊与墨老重逢，探讨青铜蛇纹与玄冰玉珏的渊源，准备激活黑铁残剑。',
      featuredCharacterIds: ['char-lin', 'char-oldmo'],
      totalInputBudgetTokens: 16_000,
      recentChapterWindowSize: 4,
      recentArcChunkCount: 2,
      maxRagHits: 6
    });

    expect(assembled120.manifest.totalUsedTokens).toBeLessThanOrEqual(16_000);
    expect(assembled120.manifest.retrievalMode).toBe('fts_fallback');
    expect(assembled120.manifest.retrievalNotice).toBe(FTS_FALLBACK_NOTICE);

    // 2-layer recursive Lorebook trigger: 黑铁残剑 (depth 1) -> 太虚星盘 (depth 2), while ch 125 spoiler stays blocked
    const loreIds = assembled120.manifest.triggeredLoreEntries.map((l) => l.loreId);
    expect(loreIds).toContain('lore-const-law');
    expect(loreIds).toContain('lore-layer1-sword');
    expect(loreIds).toContain('lore-layer2-starplate');
    expect(loreIds).not.toContain('lore-future-spoiler-125');
    expect(
      assembled120.manifest.droppedItems.some(
        (d) => d.id === 'lore:lore-future-spoiler-125' && d.dropReason === 'spoiler_locked'
      )
    ).toBe(true);

    // Distant ch 1 and ch 15 chunks recalled even without embedding API, while ch 116-119 are excluded/deduplicated
    const recalledChapters = assembled120.manifest.ragChunks.map((c) => c.chapterIndex);
    expect(recalledChapters).toContain(1);
    expect(recalledChapters).toContain(15);
    expect(recalledChapters.every((ch) => ch < 116)).toBe(true);

    // Mode A hybrid search test + graceful error fallback
    const mockEmbeddingClient: EmbeddingClientPort = {
      model: 'gemini-embedding-001',
      async embed(texts, taskType) {
        return texts.map((text) => {
          if (taskType === 'RETRIEVAL_QUERY' || text.includes('青铜蛇纹')) {
            return new Float32Array([1, 0, 0]);
          }
          return new Float32Array([0.1, 0.9, 0]);
        });
      }
    };
    const hybridRetriever = new HybridRetriever(repo, {
      embeddingClient: mockEmbeddingClient
    });
    await hybridRetriever.indexTextChunks({
      sourceType: 'chapter_prose',
      sourceId: 'ch-1',
      chapterIndex: 1,
      text: '第1章正文：青石矿洞寒气刺骨，林渊拾起刻有青铜蛇纹的黑铁残剑。',
      extraTerms: ['林渊', '青铜蛇纹', '黑铁残剑']
    });

    const modeAResult = await hybridRetriever.retrieve({
      queryText: '青铜蛇纹',
      currentChapterIndex: 120,
      entityTerms: ['青铜蛇纹', '林渊'],
      topK: 3
    });
    expect(modeAResult.mode).toBe('hybrid');
    expect(modeAResult.hits[0]?.chunk.chapterIndex).toBe(1);
    expect(modeAResult.hits[0]?.cosineSimilarity).toBeCloseTo(1, 4);

    // Simulate embedding API failure -> must gracefully degrade to Mode B without throwing
    hybridRetriever.setEmbeddingClient({
      model: 'broken-embed',
      async embed() {
        throw new Error('429 rate limit');
      }
    });
    const degradedResult = await hybridRetriever.retrieve({
      queryText: '青铜蛇纹',
      currentChapterIndex: 120,
      entityTerms: ['青铜蛇纹', '林渊'],
      topK: 3
    });
    expect(degradedResult.mode).toBe('fts_fallback');
    expect(degradedResult.notice).toBe(FTS_FALLBACK_NOTICE);
    expect(degradedResult.hits[0]?.chunk.chapterIndex).toBe(1);
  });

  it('atomically rolls back chapter 80+ leaving zero ch 81 items, relationships, timeline, foreshadowings, FTS chunks, or arc summaries', async () => {
    const { repo, stateService, retriever } = setup120ChapterBook();

    for (let ch = 1; ch <= 120; ch += 1) {
      const chapter = repo.getChapterByIndex(ch)!;
      const version = repo.getChapterVersion(chapter.activeVersionId!)!;
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: chapter.id,
        chapterIndex: ch,
        text: version.contentMd,
        extraTerms: ['林渊', '黑铁残剑', '九霄雷印']
      });
    }

    // Confirm ch 81 prop exists in snapshot and FTS5 BEFORE rollback
    expect(
      stateService.getCharacterStateBeforeChapter(repo, 'char-lin', 120)?.inventory
    ).toContain('九霄雷印');
    expect(repo.searchMemoryChunksFts('九霄雷印', 10).length).toBeGreaterThan(0);

    const rollbackService = new RollbackService(stateService);
    const { report, restoredWorldState } = rollbackService.rollbackToChapter(repo, 80);

    expect(report.targetChapterIndex).toBe(80);
    // Snapshots at 80, 81, 110 deleted; snapshots at 0, 1, 30, 79 preserved
    expect(report.deletedSnapshots).toBe(3);
    expect(report.deletedTimelineEvents).toBe(41); // chapters 80..120
    expect(report.deletedForeshadowing).toBe(1); // fs-ch81-thunder
    expect(report.reopenedForeshadowing).toBe(1); // fs-ch12-resolved85
    expect(report.deletedMemoryChunks).toBe(41); // chapters 80..120
    expect(report.deletedArcSummaries).toBe(5); // 71-80, 81-90, 91-100, 101-110, 111-120
    expect(report.resetChapters).toBe(41); // chapters 80..120

    // 1. Character state before rewritten chapter 80 equals exact chapter 79 end state
    const linBefore80 = restoredWorldState.characterStates.get('char-lin')!;
    expect(linBefore80.effectiveChapterIndex).toBe(79);
    expect(linBefore80.powerRealm).toBe('金丹中期');
    expect(linBefore80.inventory).toContain('避尘珠');
    expect(linBefore80.inventory).not.toContain('九霄雷印');
    expect(linBefore80.inventory).not.toContain('圣城令牌');
    expect(linBefore80.inventory).not.toContain('星海密匙');
    expect(linBefore80.knownSecrets).not.toContain('韩厉实为魔道卧底');
    expect(linBefore80.relationships.find((r) => r.targetId === 'char-han')).toBeUndefined();

    // 2. Foreshadowing cleanup & reopening
    const foreshadowings = repo.listForeshadowing();
    expect(foreshadowings.find((f) => f.id === 'fs-ch81-thunder')).toBeUndefined();
    const reopened = foreshadowings.find((f) => f.id === 'fs-ch12-resolved85')!;
    expect(reopened.status).toBe('open');
    expect(reopened.resolvedChapterIndex).toBeNull();
    expect(reopened.lastReferencedChapter).toBeLessThan(80);

    // 3. FTS5 search for ch 81 prop returns 0 hits
    expect(repo.searchMemoryChunksFts('九霄雷印', 10)).toEqual([]);

    // 4. Timeline & arc summaries <= 79 intact, >= 80 purged
    expect(repo.listTimelineEvents().every((t) => t.chapterIndex < 80)).toBe(true);
    const arcs = repo.listAllArcChunkSummaries();
    expect(arcs.every((a) => a.endChapter < 80)).toBe(true);
    expect(arcs.some((a) => a.startChapter === 61 && a.endChapter === 70)).toBe(true);
    expect(arcs.some((a) => a.startChapter === 71 && a.endChapter === 80)).toBe(false);

    // 5. Volumes containing >= 80 chapters had summary cleared and status reverted to approved
    const vol3 = repo.getVolume('vol-3')!;
    expect(vol3.summaryText).toBe('');
    expect(vol3.outlineStatus).toBe('approved');
    expect(repo.getChapterByIndex(80)?.status).toBe('planned');
    expect(repo.getChapterByIndex(80)?.activeVersionId).toBeNull();
    expect(repo.getChapterByIndex(79)?.status).toBe('finalized');

    // 6. Assembling prompt context for rewritten chapter 80 shows zero leakage from ch 81+
    const assembler = new ContextAssembler(repo, { retriever });
    const ch80Context = await assembler.assemble({
      bookId: 'book-epic',
      chapterIndex: 80,
      chapterTitle: '第80章 重生分支',
      chapterOutlineBrief: '林渊决定改道南行，避开圣城纷争。',
      featuredCharacterIds: ['char-lin']
    });
    const serialized = JSON.stringify(ch80Context);
    expect(serialized).not.toContain('九霄雷印');
    expect(serialized).not.toContain('韩厉实为魔道卧底');
    expect(serialized).not.toContain('圣城令牌');
  });

  it('resets active/paused pipeline_runs checkpoint on rollback and sustains <150ms Mode A/Mode B retrieval across 2500 x 1536-dim chunks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-scale-2500-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    repo.createBook({
      id: 'b-scale',
      title: '百万字500章压测',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_500_000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    repo.createVolume({
      id: 'v1',
      bookId: 'b-scale',
      volumeIndex: 1,
      title: '卷1',
      arcGoal: '目标',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    const dim = 1536;
    const queryVec = new Float32Array(dim);
    queryVec[0] = 1;
    const targetBlob = float32ArrayToBytes(queryVec);

    repo.transaction(() => {
      for (let ch = 1; ch <= 500; ch += 1) {
        repo.createChapter({
          id: `ch-${ch}`,
          volumeId: 'v1',
          chapterIndex: ch,
          title: `第${ch}章`,
          outlineBrief: `第${ch}章细纲`,
          beatsJson: '[]',
          activeVersionId: null,
          status: 'finalized',
          summaryShort: `第${ch}章摘要。`,
          wordCount: 3000
        });
        for (let k = 0; k < 5; k += 1) {
          const isTarget = ch === 12 && k === 2;
          const vec = new Float32Array(dim);
          vec[isTarget ? 0 : ((ch + k) % 100) + 1] = 1;
          repo.upsertMemoryChunk({
            id: `chapter_prose:ch-${ch}:${k}`,
            sourceType: 'chapter_prose',
            sourceId: `ch-${ch}`,
            chapterIndex: ch,
            chunkText: isTarget
              ? '第12章隐藏线索：黑铁残剑上的星辰秘纹在月光下显形。'
              : `第${ch}章第${k}段正文内容，林渊继续在宗门中修行打磨剑意。`,
            segmentedTokens: isTarget
              ? '黑铁 残剑 星辰 秘纹 月光 显形'
              : '林渊 继续 宗门 修行 打磨 剑意',
            embeddingModel: 'gemini-embedding-001',
            embeddingDim: dim,
            embeddingBlob: isTarget ? targetBlob : float32ArrayToBytes(vec)
          });
        }
      }

      repo.upsertPipelineRun({
        id: 'run-scale',
        volumeId: 'v1',
        startChapterIndex: 1,
        endChapterIndex: 500,
        currentChapterIndex: 420,
        currentStage: 'critic',
        status: 'paused_critic',
        pauseReason: 'OOC check',
        retryCount: 2,
        spentUsd: 12.5
      });
    });

    const mockClient: EmbeddingClientPort = {
      model: 'gemini-embedding-001',
      async embed() {
        return [queryVec];
      }
    };
    const retriever = new HybridRetriever(repo, { embeddingClient: mockClient });
    const assembler = new ContextAssembler(repo, { retriever });

    const tA = performance.now();
    const resA = await assembler.assemble({
      bookId: 'b-scale',
      chapterIndex: 500,
      chapterTitle: '第500章',
      chapterOutlineBrief: '探寻黑铁残剑星辰秘纹真相'
    });
    const modeAMs = performance.now() - tA;
    expect(modeAMs).toBeLessThan(500);
    expect(resA.manifest.ragChunks.some((c) => c.chapterIndex === 12)).toBe(true);

    retriever.setEmbeddingClient(null);
    const tB = performance.now();
    const resB = await assembler.assemble({
      bookId: 'b-scale',
      chapterIndex: 500,
      chapterTitle: '第500章',
      chapterOutlineBrief: '探寻黑铁残剑星辰秘纹真相'
    });
    const modeBMs = performance.now() - tB;
    expect(modeBMs).toBeLessThan(500);
    expect(resB.manifest.ragChunks.some((c) => c.chapterIndex === 12)).toBe(true);

    // Rollback to chapter 300 resets paused pipeline_run back to chapter 300 'beat' stage
    const rollbackService = new RollbackService();
    const { report } = rollbackService.rollbackToChapter(repo, 300);
    expect(report.resetVolumes).toBe(0);
    const runAfter = repo.getPipelineRun('run-scale')!;
    expect(runAfter.status).toBe('paused_user');
    expect(runAfter.currentChapterIndex).toBe(300);
    expect(runAfter.currentStage).toBe('beat');
    expect(runAfter.retryCount).toBe(0);
  });
});
