import type { BookRecord, VolumeRecord } from '@shared/types/domain';

export interface EvalFixtureChapter {
  chapterIndex: number;
  title: string;
  outlineBrief: string;
  sceneType: 'golden_opening' | 'action' | 'intrigue';
  mockDraft: string;
}

export const EVAL_BOOK_FIXTURE: {
  book: Omit<BookRecord, 'createdAt' | 'updatedAt'>;
  volume: VolumeRecord;
  chapters: EvalFixtureChapter[];
  characters: Array<{
    id: string;
    name: string;
    roleTier: 'protagonist' | 'major' | 'antagonist';
    description: string;
    personality: string;
    speechStyle: string;
  }>;
} = {
  book: {
    id: 'eval-book-1',
    title: '寒铁烬录（基准夹具）',
    genrePreset: 'cn_xuanhuan',
    povMode: 'third_limited',
    targetTotalWords: 120_000,
    targetChapterWords: 900,
    worldRulesJson: JSON.stringify({
      era_and_geography: '北境寒铁关与黑水驿',
      power_or_tech_system: [
        {
          tier_order: 1,
          name: '引火境',
          capability_boundary: '短促催动赤铁温脉，过度消耗致掌心冻裂'
        }
      ],
      hard_taboos: ['引火境绝不能御空飞行', '死人不能无代价复生']
    }),
    masterOutlineJson: JSON.stringify({
      logline: '守关废卒林渊在寒铁私运案中以命破局。',
      central_conflict: '寒铁关军需亏空背后的边军与宗门合谋。'
    }),
    masterOutlineStatus: 'approved',
    styleProfileJson: JSON.stringify({
      toneDescription: '冷峻克制，动作驱动，短句有力，杜绝大纲腔',
      bannedPhrases: ['嘴角勾起一抹弧度', '眼神微眯', '空气仿佛凝固了']
    })
  },
  volume: {
    id: 'eval-vol-1',
    bookId: 'eval-book-1',
    volumeIndex: 1,
    title: '黑水驿变',
    arcGoal: '查清寒铁私运源头并在封关前保命突围。',
    outlineJson: '{}',
    outlineStatus: 'approved',
    summaryText: '',
    budgetLimitUsd: 5
  },
  characters: [
    {
      id: 'char-lin',
      name: '林渊',
      roleTier: 'protagonist',
      description: '寒铁关弃卒，左掌留有灼疤，精于铁器鉴伪。',
      personality: '冷静隐忍、重利守底线，绝不盲目逞强。',
      speechStyle: '言简意赅，少用形容词，常以反问试探。'
    },
    {
      id: 'char-su',
      name: '苏砚',
      roleTier: 'major',
      description: '驿站女掌柜，暗中收集边军账目。',
      personality: '精明圆滑，说话留三分余地。',
      speechStyle: '惯用账房比喻与轻缓反诘。'
    }
  ],
  chapters: [
    {
      chapterIndex: 1,
      title: '雪夜断秤',
      sceneType: 'golden_opening',
      outlineBrief: '林渊验铁发现秤砣夹铅，军需官周虎堵门灭口，章末铜印失踪。',
      mockDraft: [
        '雪沫打在灯笼纸上，发出细碎的爆响。林渊按住秤杆，指腹擦过冰凉的铸铁刻痕，没急着开口。',
        '秤盘沉得不对劲。三十斤寒铁胚子，压在老铜秤上却翘起了两寸尾巴。',
        '“小卒子，你看够了吗？”周虎靴底碾过门廊积雪，铁甲片咔啦作响，腰间刀鞘斜斜顶开帘子。',
        '林渊收回手，顺势把铜秤往账桌里推了半寸。“军爷的铁没问题，是我这杆老秤冻僵了。”',
        '“冻僵了就砸了重铸。”周虎盯了他两息，忽然伸手去按秤砣底部的蜡封。',
        '苏砚端着热姜汤从柜台后转出来，笑声轻得像纸片。“军爷大老远来查账，总得先把汤喝了，账本就在这儿。”',
        '汤碗重重搁下，溅出的姜汁刚好盖住秤砣底那圈暗红印泥。林渊垂眼扫过窗外，巷口不知何时多了两道提刀的影子。',
        '他指尖悄悄扣住袖底的断刃，听见门外马蹄骤停，有人压低声音敲了三下木板。'
      ].join('\n\n')
    },
    {
      chapterIndex: 2,
      title: '马厩血契',
      sceneType: 'action',
      outlineBrief: '黑水驿后院伏击爆发，林渊借马料粉尘脱身并截下残页密信。',
      mockDraft: [
        '木板响过第三声，门闩砰地裂成两截。林渊掀翻案桌，冷风卷着炭灰直扑来人面门。',
        '刀光贴着肩胛削过，棉袍裂开一道口子，寒气顺着皮肤往骨头缝里钻。',
        '“别让他进后院！”周虎厉喝，反手挥刀砍断廊柱。',
        '林渊没回头，踩着散落的柴捆撞破后窗。马厩里几匹瘦马受惊嘶鸣，蹄铁踢起干草和碎雪。',
        '他猛抓一把麸皮撒进风口，趁伏击者挥袖遮眼的空档，断刃自下而上挑开对方腕筋。铁刀当啷坠地。',
        '苏砚从草垛后探出手，抛来一条浸油麻绳。“左面那匹青骢刚喂过草，别恋战。”',
        '林渊翻身抄起地上掉出的油纸信封，指腹摸到一枚缺角的硬物。他指尖刚要发力，身后廊檐已响起弓弦绷紧的脆响。',
        '箭羽擦着马耳钉进木槽，尾羽剧烈震颤。'
      ].join('\n\n')
    },
    {
      chapterIndex: 3,
      title: '灰炉辨印',
      sceneType: 'intrigue',
      outlineBrief: '破庙灰炉旁拆解密信，揭示苏砚暗账与寒铁关主将的交易，抛更大钩子。',
      mockDraft: [
        '破庙里的残火快熄了，林渊拨开一层薄灰，把那枚缺角铁牌凑到火光边。',
        '牌面只刻着一个瘦金体“七”字，边沿却磨出细密的赤铁粉。这根本不是驿站私货，而是边军第七营的调令副牌。',
        '“你早知道周虎要查秤？”林渊头也不抬，把铁牌扔进苏砚脚边的炭堆。',
        '苏砚蹲下身，拿树枝拨出铁牌，拍掉灰。“我知道他会来杀人，可我不知道你会顺手把副牌摸出来。”',
        '“代价呢？”',
        '“把副牌留给我，我告诉你是谁在关外收这批铁。”苏砚抬起眼，火光在她瞳孔里跳了两下，“这笔买卖不亏。”',
        '林渊盯着她沾着墨渍的右手食指，默数了三息。“写信的人左手残了两指，而你抽屉里的算盘缺了第五档珠子。苏掌柜，这笔账你打算怎么平？”',
        '庙外风声陡然一停，石阶上落下一双沾满黑泥的官靴。'
      ].join('\n\n')
    }
  ]
};
