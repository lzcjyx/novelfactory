import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BookGateService } from '@main/app/bookGateService';
import type { LlmClientPort, LlmStructuredJsonResponse } from '@main/domain/ports';
import { buildLongRangePlanningContext } from '@main/domain/pipeline/planningContext';
import { CharacterStateService } from '@main/domain/state/characterStateService';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations
} from '@main/infra/db';
import {
  estimateAvgChaptersPerVolume,
  parseVolumeEstimatedChapters,
  recommendVolumeCount
} from '@shared/utils/volumeSizing';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
  }
});

describe('v0.4 P0: volume sizing & rich long-range planning context for P2 continuation', () => {
  it('recommends ~25-30 chapters / ~150k words per volume (6-7 volumes for 1M words)', () => {
    expect(recommendVolumeCount(1_000_000, 5_500)).toBe(7);
    expect(recommendVolumeCount(900_000, 5_500)).toBe(6);
    expect(recommendVolumeCount(500_000, 5_500)).toBe(4);
    expect(recommendVolumeCount(150_000, 5_500)).toBe(1);
    expect(estimateAvgChaptersPerVolume(1_000_000, 5_500, 7)).toBe(26);
    expect(parseVolumeEstimatedChapters(JSON.stringify({ estimated_chapters: 26 }))).toBe(26);
    expect(parseVolumeEstimatedChapters('{}')).toBeNull();
  });

  it('injects same-volume summaries, arc summaries, factions, master outline, tail prose/hook, persona, and overdue foreshadowing into P2', async () => {
    const dir = makeTempDir('nf-v4p0-p2-');
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const bookId = 'book-v4p0';
    repo.createBook({
      id: bookId,
      title: '灰烬秤录',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 1_000_000,
      targetChapterWords: 5_500,
      worldRulesJson: JSON.stringify({
        era_and_geography: '灰烬纪元，北境十二矿城',
        power_or_tech_system: [
          { tier_order: 1, name: '引火境', capability_boundary: '短时燃灯驱寒', scarce_resource: '烬晶' }
        ],
        factions: [
          { name: '司灯会', alignment: '秩序守旧', core_interest: '垄断矿口烬晶税权', keys: ['司灯'] }
        ],
        hard_taboos: ['凡人不得在无灯时越过黑雾墙']
      }),
      masterOutlineJson: JSON.stringify({
        logline: '守夜学徒借残破青铜秤追查父亲死因并撼动司灯秩序',
        central_conflict: '灰烬世界寿命折损与司灯会垄断光源之间的生死对立',
        volumes: [
          {
            volume_index: 1,
            title: '矿口孤灯',
            estimated_chapters: 26,
            arc_goal: '揭开矿口假账并逼退执事',
            protagonist_growth: '从学徒成长为黑市中间人',
            key_foreshadowing_to_plant: ['铜秤背面的缺失铭文'],
            transition_hook: '北境大雪封路，总坛督查使亲至'
          },
          {
            volume_index: 2,
            title: '雾墙旧约',
            estimated_chapters: 26,
            arc_goal: '随商队潜入雾墙外寻找旧炉遗迹',
            protagonist_growth: '突破二阶掌握烬晶锻造',
            key_foreshadowing_to_plant: [],
            transition_hook: '发现司灯初代账本'
          }
        ]
      }),
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });

    const vol = repo.createVolume({
      id: 'vol-1',
      bookId,
      volumeIndex: 1,
      title: '矿口孤灯',
      arcGoal: '揭开矿口假账并逼退执事',
      outlineJson: JSON.stringify({
        estimated_chapters: 26,
        transition_hook: '北境大雪封路，总坛督查使亲至',
        chapters: [
          {
            chapter_index: 10,
            title: '雪夜对簿',
            chapter_hook: '地窖木箱里赫然躺着总坛密令残页'
          }
        ]
      }),
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });

    // Seed protagonist with persona + snapshot
    repo.upsertCharacter({
      id: 'char-shen',
      name: '沈砚',
      aliasesJson: '["阿砚"]',
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          name: '沈砚',
          description: '矿口守夜人',
          personality: '冷静隐忍但护短',
          scenario: '',
          first_mes: '',
          mes_example: '',
          creator_notes: '',
          system_prompt: '',
          post_history_instructions: '',
          alternate_greetings: [],
          tags: [],
          creator: 'test',
          character_version: '1.0',
          extensions: {
            novelFactory: {
              speechStyle: '话少务实，句尾常带冷淡反问'
            }
          }
        }
      }),
      avatarPng: null,
      arcPlanJson: JSON.stringify({ coreMotivation: '查清父亲失踪真相并保住矿村弟妹' }),
      isActive: true
    });
    // Seed chapters 1..10 finalized in volume 1
    for (let i = 1; i <= 10; i += 1) {
      const chId = `ch-${i}`;
      const verId = `ver-${i}`;
      repo.createChapter({
        id: chId,
        volumeId: vol.id,
        chapterIndex: i,
        title: i === 10 ? '雪夜对簿' : `第${i}章标题`,
        outlineBrief: `第${i}章细纲`,
        beatsJson: '[]',
        activeVersionId: null,
        status: 'finalized',
        summaryShort: i === 10 ? '沈砚在地窖撞破执事暗账并夺下铁盒。' : `第${i}章精要事件`,
        wordCount: 5500
      });
      repo.createChapterVersion({
        id: verId,
        chapterId: chId,
        source: 'ai_initial',
        contentMd:
          i === 10
            ? '风雪拍打着木栅门。沈砚撬开铜锁，火光扫过夹层，露出半页盖着赤蜡印的密令。'
            : `第${i}章正文内容。`,
        contextManifestJson: '{}',
        criticReportJson: null,
        modelUsed: 'mock',
        tokenUsageJson: '{}'
      });
      repo.setActiveChapterVersion(chId, verId);
    }

    repo.upsertCharacterSnapshot({
      id: 'snap-shen-10',
      characterId: 'char-shen',
      effectiveChapterIndex: 10,
      location: '西矿旧地窖',
      powerRealm: '引火境初阶',
      physicalMentalStatus: '左臂轻伤',
      inventoryJson: '["青铜秤"]',
      relationshipsJson: '[]',
      knownSecretsJson: '["执事私吞三成烬晶"]',
      isAlive: true,
      sourceChapterId: 'ch-10'
    });

    repo.createArcChunkSummary({
      id: 'arc-1-10',
      volumeId: vol.id,
      startChapter: 1,
      endChapter: 10,
      summaryText: '前十章沈砚从守夜学徒卷入假账风波，逐步取得矿工信任。'
    });
    repo.createTimelineEvent({
      id: 'tl-10',
      chapterIndex: 10,
      storyTimeLabel: '冬月初九夜',
      location: '西矿旧地窖',
      eventSummary: '沈砚夺下密令残页',
      participantsJson: '["char-shen"]'
    });
    repo.upsertForeshadowing({
      id: 'fs-main',
      title: '青铜秤背铭文',
      description: '缺失的第三行铭文似乎指向总坛旧案',
      importance: 'main_arc',
      plantedChapterIndex: 1,
      targetResolveVolume: 3,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: '["char-shen"]',
      lastReferencedChapter: 1
    });
    repo.upsertLoreEntry({
      id: 'lore-1',
      category: 'rule',
      title: '赤蜡密令',
      keysJson: '["赤蜡"]',
      secondaryKeysJson: '[]',
      content: '仅总坛大执事可用赤蜡封口传递密信。',
      constant: true,
      selective: false,
      insertionOrder: 10,
      tokenEstimate: 30,
      unlockedChapterIndex: 0,
      enabled: true
    });

    let capturedUserPrompt = '';
    const mockLlm: LlmClientPort = {
      generateTextForRole: async () => {
        throw new Error('unused');
      },
      generateStreamForRole: async function* () {
        throw new Error('unused');
      },
      generateStructuredJsonForRole: async (_role, req) => {
        capturedUserPrompt = req.userPrompt ?? '';
        return {
          data: {
            chapters: [
              {
                chapter_index: 11,
                title: '赤蜡疑云',
                outline_brief: '沈砚带残页回棚屋比对旧账，发现执事正准备灭口。',
                featured_character_names: ['沈砚'],
                chapter_hook: '矿道口响起三声急梆',
                foreshadowing_actions: []
              }
            ]
          },
          rawText: '{}',
          model: 'mock',
          providerId: 'mock',
          usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
          costUsd: 0.001,
          latencyMs: 10
        } as unknown as LlmStructuredJsonResponse<never>;
      }
    };

    const gateService = new BookGateService(mockLlm);
    const res = await gateService.generateVolumeChapters(repo, bookId, vol.id, {
      chapterCount: 1
    });
    expect(res.chapters).toHaveLength(1);
    expect(res.chapters[0]!.chapterIndex).toBe(11);

    // Verify all previously missing context signals are now injected into P2!
    expect(capturedUserPrompt).toContain('守夜学徒借残破青铜秤追查父亲死因');
    expect(capturedUserPrompt).toContain('灰烬世界寿命折损与司灯会垄断光源');
    expect(capturedUserPrompt).toContain('雾墙旧约');
    expect(capturedUserPrompt).toContain('司灯会');
    expect(capturedUserPrompt).toContain('第1-10章阶段摘要');
    expect(capturedUserPrompt).toContain('[本卷] 第10章《雪夜对簿》');
    expect(capturedUserPrompt).toContain('地窖木箱里赫然躺着总坛密令残页');
    expect(capturedUserPrompt).toContain('火光扫过夹层，露出半页盖着赤蜡印的密令');
    expect(capturedUserPrompt).toContain('动机=查清父亲失踪真相');
    expect(capturedUserPrompt).toContain('性格=冷静隐忍但护短');
    expect(capturedUserPrompt).toContain('声线=话少务实');
    expect(capturedUserPrompt).toContain('已隔9章未提');
    expect(capturedUserPrompt).toContain('赤蜡密令');

    // Verify tight token budget trims lore entries before dropping critical anchors
    const trimmed = buildLongRangePlanningContext({
      repo,
      stateService: new CharacterStateService(),
      book: repo.getBook(bookId)!,
      volume: vol,
      anchorChapterIndex: 10,
      includeTailProse: true,
      maxContextTokens: 800
    });
    expect(trimmed.masterOutlineCompact).toContain('守夜学徒');
    expect(trimmed.previousChapterAnchor).toContain('雪夜对簿');
    expect(trimmed.foreshadowingLedgerBlock).toContain('青铜秤背铭文');

    db.close();
  });
});
