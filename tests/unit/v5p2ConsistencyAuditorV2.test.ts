import { describe, expect, it } from 'vitest';
import { auditBookConsistency } from '@main/domain/state/consistencyAuditor';
import type {
  ChapterRecord,
  CharacterRecord,
  CharacterSnapshotRecord,
  ForeshadowingRecord,
  TimelineEventRecord,
  UniqueItemRecord,
  VolumeRecord
} from '@shared/types/domain';

describe('V5 P2: ConsistencyAuditor 11 deterministic zero-token rules', () => {
  const volumes: VolumeRecord[] = [
    {
      id: 'v1',
      bookId: 'b1',
      volumeIndex: 1,
      title: '第一卷',
      arcGoal: '破局',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    }
  ];

  const chars: CharacterRecord[] = [
    {
      id: 'c1',
      name: '陆沉',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({ data: { mes_example: '“算清这笔账再走。”' } }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      createdAt: 1,
      updatedAt: 1
    },
    {
      id: 'c2',
      name: '顾玄',
      aliasesJson: '[]',
      roleTier: 'major',
      coreCardV2Json: JSON.stringify({ data: { mes_example: '“规矩就是规矩。”' } }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      createdAt: 1,
      updatedAt: 1
    }
  ];

  const chapters: ChapterRecord[] = [
    {
      id: 'ch1',
      volumeId: 'v1',
      chapterIndex: 1,
      title: '开局',
      outlineBrief: '',
      beatsJson: '[]',
      activeVersionId: 'cv1',
      status: 'finalized',
      summaryShort: '',
      wordCount: 500,
      foreshadowingActionsJson: '[]',
      createdAt: 1,
      updatedAt: 1
    },
    {
      id: 'ch2',
      volumeId: 'v1',
      chapterIndex: 2,
      title: '异变',
      outlineBrief: '',
      beatsJson: '[]',
      activeVersionId: 'cv2',
      status: 'finalized',
      summaryShort: '',
      wordCount: 500,
      foreshadowingActionsJson: '[]',
      createdAt: 1,
      updatedAt: 1
    },
    {
      id: 'ch8',
      volumeId: 'v1',
      chapterIndex: 8,
      title: '终局',
      outlineBrief: '',
      beatsJson: '[]',
      activeVersionId: 'cv8',
      status: 'finalized',
      summaryShort: '',
      wordCount: 500,
      foreshadowingActionsJson: JSON.stringify([{ action: 'resolve', title: '残破铜镜' }]),
      createdAt: 1,
      updatedAt: 1
    }
  ];

  it('catches all 7 new deterministic lint issues with high precision', () => {
    const snapshots: CharacterSnapshotRecord[] = [
      {
        id: 's1',
        characterId: 'c1',
        effectiveChapterIndex: 1,
        location: '北境孤城',
        powerRealm: '金丹后期',
        physicalMentalStatus: '完好',
        inventoryJson: JSON.stringify(['赤霄断剑']),
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        permanentTraitsJson: JSON.stringify(['左臂断']),
        asymmetricBeliefsJson: '[]',
        isAlive: true,
        sourceChapterId: 'ch1',
        createdAt: 1
      },
      {
        id: 's2',
        characterId: 'c1',
        effectiveChapterIndex: 2,
        location: '南疆十万大山',
        powerRealm: '筑基中期',
        physicalMentalStatus: '平静',
        inventoryJson: JSON.stringify(['赤霄断剑']),
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        permanentTraitsJson: JSON.stringify(['左臂断']),
        asymmetricBeliefsJson: '[]',
        isAlive: true,
        sourceChapterId: 'ch2',
        createdAt: 2
      },
      {
        id: 's3',
        characterId: 'c2',
        effectiveChapterIndex: 2,
        location: '北境孤城',
        powerRealm: '元婴初期',
        physicalMentalStatus: '完好',
        inventoryJson: JSON.stringify(['赤霄断剑']),
        relationshipsJson: '[]',
        knownSecretsJson: '[]',
        isAlive: true,
        sourceChapterId: 'ch2',
        createdAt: 2
      }
    ];

    const uniqueItems: UniqueItemRecord[] = [
      {
        id: 'item1',
        name: '赤霄断剑',
        description: '唯一神兵',
        isUnique: true,
        currentHolderId: 'c1',
        holderHistoryJson: '[]',
        location: '未知',
        lastChapterIndex: 2,
        updatedAt: 2
      }
    ];

    const timelineEvents: TimelineEventRecord[] = [
      {
        id: 't1',
        chapterIndex: 1,
        storyTimeLabel: '冬月初一',
        location: '北境孤城',
        eventSummary: '启程',
        participantsJson: '["c1"]',
        storyDayOffset: 5
      },
      {
        id: 't2',
        chapterIndex: 2,
        storyTimeLabel: '冬月初一',
        location: '南疆',
        eventSummary: '遇袭',
        participantsJson: '["c1"]',
        storyDayOffset: 5
      },
      {
        id: 't3',
        chapterIndex: 8,
        storyTimeLabel: '十月廿九',
        location: '南疆',
        eventSummary: '终战',
        participantsJson: '["c1"]',
        storyDayOffset: 2
      }
    ];

    const foreshadowing: ForeshadowingRecord[] = [
      {
        id: 'f1',
        title: '残破铜镜',
        description: '隐藏秘密',
        importance: 'main_arc',
        plantedChapterIndex: 1,
        targetResolveVolume: 1,
        resolvedChapterIndex: 8,
        status: 'resolved',
        relatedCharacterIdsJson: '["c1"]',
        lastReferencedChapter: 1
      }
    ];

    const report = auditBookConsistency({
      volumes,
      chapters,
      characters: chars,
      snapshots,
      loreEntries: [],
      foreshadowing,
      uniqueItems,
      timelineEvents,
      povMode: 'third_limited',
      chapterTexts: {
        '2': '我看着眼前的黑雾，我咬牙挥剑，我觉得我快撑不住了，我必须立刻后退。' + '风声呼啸着掠过枯枝。'.repeat(12),
        '8': '陆沉深吸一口气，随后双手结印挡下了这一击。'
      }
    });

    const kinds = new Set(report.issues.map((i) => i.kind));
    expect(kinds.has('unique_item_multi_holder')).toBe(true);
    expect(kinds.has('power_realm_regression')).toBe(true);
    expect(kinds.has('location_teleport')).toBe(true);
    expect(kinds.has('timeline_regression')).toBe(true);
    expect(kinds.has('pov_drift_trend')).toBe(true);
    expect(kinds.has('deus_ex_machina_foreshadowing')).toBe(true);
    expect(kinds.has('permanent_trait_contradiction')).toBe(true);
    expect(report.summary.uniqueItemMultiHolderCount).toBe(1);
    expect(report.summary.timelineRegressionCount).toBe(1);
    expect(report.summary.permanentTraitContradictionCount).toBe(1);
  });

  it('respects excuse markers (flashback, realm drop injury, teleport, prosthetic)', () => {
    const report = auditBookConsistency({
      volumes,
      chapters: chapters.slice(0, 2),
      characters: [chars[0]!],
      snapshots: [
        {
          id: 's1',
          characterId: 'c1',
          effectiveChapterIndex: 1,
          location: '北境',
          powerRealm: '金丹后期',
          physicalMentalStatus: '完好',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          permanentTraitsJson: JSON.stringify(['断臂']),
          isAlive: true,
          sourceChapterId: 'ch1',
          createdAt: 1
        },
        {
          id: 's2',
          characterId: 'c1',
          effectiveChapterIndex: 2,
          location: '南疆',
          powerRealm: '筑基初期',
          physicalMentalStatus: '重伤跌境，修为封印',
          inventoryJson: '[]',
          relationshipsJson: '[]',
          knownSecretsJson: '[]',
          permanentTraitsJson: JSON.stringify(['断臂']),
          isAlive: true,
          sourceChapterId: 'ch2',
          createdAt: 2
        }
      ],
      loreEntries: [],
      foreshadowing: [],
      timelineEvents: [
        { id: 't1', chapterIndex: 1, storyTimeLabel: '第一日', location: '北境', eventSummary: '启动', participantsJson: '[]', storyDayOffset: 10 },
        { id: 't2', chapterIndex: 2, storyTimeLabel: '回忆当年', location: '南疆', eventSummary: '前世片段', participantsJson: '[]', storyDayOffset: 1 }
      ],
      chapterTexts: {
        '2': '陆沉催动空间传送阵，并用装好的玄铁义肢双手结印。'
      }
    });
    expect(report.issues).toHaveLength(0);
  });
});
