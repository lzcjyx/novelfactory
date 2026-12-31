import type { BookRecord, ChapterForeshadowingAction, VolumeRecord } from '@shared/types/domain';
import type { PlantTask } from '@shared/utils/plantEvidence';

export const EVAL_WORD_RANGE = { minWords: 700, maxWords: 1100 } as const;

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

export const EVAL_LONG_CONTINUATION_CHAPTERS: EvalFixtureChapter[] = [
  {
    chapterIndex: 4,
    title: '黑水渡口',
    sceneType: 'action',
    outlineBrief: '黑水驿封渡追查第七营副牌，林渊借货船雾气脱身并留暗记。',
    mockDraft: [
      '浓雾压在黑水渡口上，巡检锣声隔着水面闷闷滚来。林渊贴着湿滑的栈桥挪步，袖中指腹仍抵着那片带赤铁粉的冷边。',
      '“所有离岸货船一律开舱！”官兵的长戟横在跳板前，火把照亮舱口堆积如山的麻袋。',
      '林渊没硬闯，把一块碎银滑进船夫掌心。“借你的桐油桶挡个风。”',
      '下一刻船底暗舱轻轻磕碰码头木桩，他听见岸上有人低声报出“第七营”三字。'
    ].join('\n\n')
  },
  {
    chapterIndex: 5,
    title: '七营旧档',
    sceneType: 'intrigue',
    outlineBrief: '潜入军需库翻阅旧档，确认三年前寒铁亏空与北街死账同源。',
    mockDraft: [
      '军需库里弥漫着霉纸与桐油气味。林渊举起火折子，借微弱青焰一页页翻过发脆的入库底簿。',
      '每逢冬至前后，寒铁关都要额外报损三千斤胚铁，签押栏里盖的都是同一枚模糊的赤印。',
      '“这笔损耗，比边军账面多出一倍。”苏砚压低声音站在门缝旁放风，“谁敢连年动军需？”',
      '林渊合上旧档，把夹在页间的干涸血纸收进怀里。门外巡夜人的灯笼骤然停在窗棂下。'
    ].join('\n\n')
  },
  {
    chapterIndex: 6,
    title: '封关夜审',
    sceneType: 'action',
    outlineBrief: '周虎连夜提审驿站伙计逼问铜印去向，林渊借证物反咬拖延封关。',
    mockDraft: [
      '铁链哗啦落地。周虎把炭盆踹翻半寸，火星溅上青砖。“黑水驿昨晚漏了人，谁帮他藏了东西？”',
      '大堂侧门被风推开，林渊缓步走入，手里托着半截断掉的木闩。“周军爷查的是逃犯，还是怕人查清北街的私铁？”',
      '四下甲士握紧刀柄。周虎瞳孔微缩，声音压得像冰下流水：“你哪来的胆子？”',
      '林渊把那张染着姜汁污痕的草单拍上案桌，正好压在官印旁。'
    ].join('\n\n')
  },
  {
    chapterIndex: 7,
    title: '冰裂寒潭',
    sceneType: 'action',
    outlineBrief: '追踪私运车辙至冰裂寒潭，发现寒铁并未出关而是沉藏潭底暗仓。',
    mockDraft: [
      '雪线之上风声如割。林渊蹲在冻结的潭沿，手指抠出冰缝里的细碎铁屑，色泽比关内官铁深了三分。',
      '车辙在这里戛然而止，只有两条湿漉漉的绞索痕迹直通冰面中央的裂口。',
      '“寒铁根本没卖去关外。”林渊望向潭心幽暗的旋涡，“有人在借边关名义屯私甲。”',
      '脚下冰层忽地发出一声清脆裂响，对岸松林里闪出三点幽绿冷箭反光。'
    ].join('\n\n')
  },
  {
    chapterIndex: 8,
    title: '暗桩反水',
    sceneType: 'intrigue',
    outlineBrief: '苏砚交出暗账换取林渊护她脱险，回收第一章老铜秤与暗红印泥伏笔。',
    mockDraft: [
      '破屋炭火噼啪炸裂。林渊取出第1章那杆被他藏进柴捆的老铜秤，翻转秤砣底部，姜汤冲刷后的暗红印泥仍清晰刺眼。',
      '“这枚印泥掺了赤铁矿粉，全寒铁关只有主将印匣用得起。”他盯着苏砚，“你第1章泼那碗姜汤，早就认出它是谁的印。”',
      '苏砚沉默良久，解开腰囊推过半本缺页账册。“我再不交底，今晚沉进寒潭的就是我。”',
      '门板外传来轻促叩响，暗号三短一长——正是周虎的亲卫。'
    ].join('\n\n')
  },
  {
    chapterIndex: 9,
    title: '赤铁炉心',
    sceneType: 'action',
    outlineBrief: '夜袭潭底暗仓销毁私铸炉心，当场比对第3章缺角副牌与军需官印。',
    mockDraft: [
      '赤铁炉心的热浪蒸得石壁渗水。林渊踹开铁闸，把缺角副牌狠狠拍进铸模凹槽——断口严丝合缝。',
      '“秤砣夹铅、暗红印泥，还有灰炉旁那块副牌，全在这里接上了！”林渊短刀挑断绞盘麻绳，千斤铸锤轰然砸碎暗仓铁门。',
      '周虎提刀拦在火光中，嘶声吼道：“毁了炉子你也活不出寒铁关！”',
      '林渊踏过滚烫碎炭，左掌灼疤发烫，引火境仅存的一线热流顺刃口骤然炸开。'
    ].join('\n\n')
  },
  {
    chapterIndex: 10,
    title: '破晓回执',
    sceneType: 'intrigue',
    outlineBrief: '天明开关于监军面前呈上老铜秤、暗红印泥与副牌铁证，留下更高层悬念。',
    mockDraft: [
      '破晓号角吹散关口残雾。林渊将老铜秤、染着暗红印泥的蜡封与缺角副牌一并摆上监军长案，字字清晰报出三千斤寒铁去向。',
      '监军指节叩响桌面，扫过那份与北街死账严丝合缝的旧档，脸色骤冷。“周虎即刻收押。”',
      '人群散去后，苏砚把一张盖着京城私章的回执塞进林渊掌心。“寒铁关只是第一站，真正的买家还在南面。”',
      '林渊收好回执，抬眼望向远方雪原尽头缓缓升起的黑色旗帜。'
    ].join('\n\n')
  }
];

export interface EvalForeshadowingSeed extends PlantTask {
  id: string;
  keywords: readonly string[];
  plantedChapterIndex: number;
  expectedRecallMinChapter: number;
  payoffChapters: readonly number[];
}

export const EVAL_FORESHADOWING_SEEDS: readonly EvalForeshadowingSeed[] = [
  {
    id: 'fs-copper-scale',
    title: '老铜秤与暗红印泥',
    requiredTerms: ['老铜秤', '暗红印泥'],
    note: '验秤时让林渊瞥见秤砣底部的印泥，暂不解释来源。',
    payoffChapters: [8, 10],
    keywords: ['老铜秤', '暗红印泥', '秤砣'],
    plantedChapterIndex: 1,
    expectedRecallMinChapter: 8
  },
  {
    id: 'fs-badge-half',
    title: '缺角副牌',
    requiredTerms: ['副牌'],
    note: '借灰炉火光辨出缺角硬物是调令副牌，不提前解释其用途。',
    payoffChapters: [9, 10],
    keywords: ['副牌', '缺角'],
    plantedChapterIndex: 3,
    expectedRecallMinChapter: 8
  }
] as const;

export function evalPlantActions(chapterIndex: number): ChapterForeshadowingAction[] {
  return EVAL_FORESHADOWING_SEEDS.filter((s) => s.plantedChapterIndex === chapterIndex)
    .map((s) => ({ action: 'plant', title: s.title, note: `[必现:${s.requiredTerms.join('、')}] ${s.note}` }));
}

export function getEvalChapters(count = 3): EvalFixtureChapter[] {
  const safeCount = Math.max(1, Math.min(10, Math.floor(count)));
  return [...EVAL_BOOK_FIXTURE.chapters, ...EVAL_LONG_CONTINUATION_CHAPTERS].slice(
    0,
    safeCount
  );
}
