import { describe, expect, it } from 'vitest';
import {
  analyzeStyle,
  buildStyleAnchor,
  stripQuotedDialogue
} from '@main/domain/style';

describe('StyleGuard & FewShotBuilder', () => {
  it('strips quoted dialogue before POV scanning so dialogue "我" does not trigger false positives', () => {
    const cleanThirdLimitedProse = [
      '林渊推开石门，冷风顺着袖口灌了进来。',
      '“我绝对不会把残剑交给你们！”苏晚晴冷声开口，“就算我今天死在这里也一样。”',
      '赵无极没有说话，只是盯着石台上的灯火。林渊自我克制地退后半步，指节微微发白。'
    ].join('\n');

    const stripped = stripQuotedDialogue(cleanThirdLimitedProse);
    expect(stripped).not.toContain('我绝对不会');
    expect(stripped.length).toBe(cleanThirdLimitedProse.length);

    const report = analyzeStyle({
      prose: cleanThirdLimitedProse,
      povMode: 'third_limited',
      povCharacterName: '林渊',
      nonPovCharacterNames: ['苏晚晴', '赵无极']
    });

    expect(report.povIssues).toEqual([]);
    expect(report.bannedPhraseHits).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('catches third-person POV drift, omniscient mind-reading, banned AI phrases, consecutive paragraph openers, repeated endings, and word count deviation', () => {
    const badProse = [
      '林渊走到崖边，忽然我心里一沉，难道这就是陷阱？',
      '林渊抬起头，嘴角勾起一抹弧度，眼中闪过一丝不易察觉的寒芒。',
      '林渊没有退缩，冷冷看着对面的黑衣人。',
      '赵无极心中暗想这小子果然难缠，随即拔出了长刀，空气仿佛凝固了。',
      '黑衣人冲了上来，一刀劈了下来。',
      '林渊横剑格挡了起来。',
      '碎石顺着崖壁滚落了起来。',
      '远处的钟声也跟着响了起来。',
      '风声呼啸了起来。'
    ].join('\n');

    const report = analyzeStyle({
      prose: badProse,
      povMode: 'third_limited',
      povCharacterName: '林渊',
      nonPovCharacterNames: ['赵无极'],
      customBannedPhrases: ['寒芒'],
      targetChapterWords: 1000,
      wordToleranceRatio: 0.25
    });

    expect(report.passed).toBe(false);
    expect(report.povIssues.some((i) => i.kind === 'first_person_leak')).toBe(true);
    expect(report.povIssues.some((i) => i.kind === 'omniscient_mind_read')).toBe(true);

    const hitPhrases = report.bannedPhraseHits.map((h) => h.phrase);
    expect(hitPhrases).toContain('嘴角勾起一抹弧度');
    expect(hitPhrases).toContain('空气仿佛凝固了');
    expect(hitPhrases).toContain('寒芒');

    expect(
      report.repetitionIssues.some(
        (r) => r.kind === 'consecutive_paragraph_openers' && r.token === '林渊' && r.count === 3
      )
    ).toBe(true);
    expect(
      report.repetitionIssues.some((r) => r.kind === 'repeated_sentence_endings')
    ).toBe(true);

    expect(report.wordCountDeviation?.withinTolerance).toBe(false);
    expect(report.warnings.length).toBeGreaterThanOrEqual(5);
  });

  it('builds Few-Shot style anchor merging default and custom banned phrases within token limits', () => {
    const anchor = buildStyleAnchor({
      povMode: 'third_limited',
      toneDescription: '冷峻克制，少用形容词，动作描写干脆利落',
      fewShotSamples: [
        '样章一：铁锤砸在铁砧上，火星溅上他的眉骨，他连眼皮都没眨。',
        '样章二：雨夜巷口灯笼熄了半盏，脚步声停在三步外。',
        '样章三：茶水凉透时，信已经烧成了灰。',
        '样章四：不应当被纳入超过3段上限。'
      ],
      customBannedPhrases: ['不由自主', '嘴角勾起一抹弧度'],
      maxSampleTokens: 300
    });

    expect(anchor.povInstruction).toContain('third_limited');
    expect(anchor.bannedPhrases).toContain('不由自主');
    expect(
      anchor.bannedPhrases.filter((p) => p === '嘴角勾起一抹弧度')
    ).toHaveLength(1);
    expect(anchor.fewShotBlock).toContain('样章一');
    expect(anchor.fewShotBlock).not.toContain('样章四');
    expect(anchor.combinedText).toContain('冷峻克制');
  });

  it('recovers from unclosed quotes, catches 我的/我冷冷 leaks, guards omniscient POV window, and catches 3000-word sentence ending repetition', () => {
    const unclosedQuoteReport = analyzeStyle({
      prose: [
        '林渊说：“这不可能。',
        '第二段：忽然我心里一沉，我冷冷看着他，这本来就是我的剑。'
      ].join('\n'),
      povMode: 'third_limited',
      povCharacterName: '林渊'
    });
    expect(unclosedQuoteReport.povIssues.some((i) => i.kind === 'first_person_leak')).toBe(
      true
    );

    const mySwordReport = analyzeStyle({
      prose: '林渊走到崖边，我冷冷地看着他，这本来就是我的剑。',
      povMode: 'third_limited',
      povCharacterName: '林渊'
    });
    expect(mySwordReport.povIssues.length).toBeGreaterThanOrEqual(2);

    // Non-POV character followed by POV character mind-reading must NOT false-positive
    const nonFalsePositive = analyzeStyle({
      prose: '苏晚晴推开窗看着远处，林渊心中暗想这事不妙。',
      povMode: 'third_limited',
      povCharacterName: '林渊',
      nonPovCharacterNames: ['苏晚晴']
    });
    expect(nonFalsePositive.povIssues.some((i) => i.kind === 'omniscient_mind_read')).toBe(
      false
    );

    // Non-POV mind reading separated by up to 20 chars MUST be caught
    const wideWindowLeak = analyzeStyle({
      prose: '苏晚晴站在廊下望着雨幕中的身影，心里明白这件事终究躲不过。',
      povMode: 'third_limited',
      povCharacterName: '林渊',
      nonPovCharacterNames: ['苏晚晴']
    });
    expect(wideWindowLeak.povIssues.some((i) => i.kind === 'omniscient_mind_read')).toBe(
      true
    );

    // Varied long-chapter sentences where 9/40 (22.5%) repeat "了起来"
    const variedVerbs = [
      '推开木门',
      '望向远方',
      '收起长剑',
      '坐下调息',
      '擦拭剑锋',
      '翻开古籍',
      '熄灭油灯',
      '吹散烟尘',
      '跃上屋脊',
      '踏过青石',
      '握紧玉简',
      '扫视四周',
      '拨开草丛',
      '扣住铁环',
      '沉声应诺',
      '转身离开'
    ];
    const longChapterProse = [
      ...Array.from({ length: 9 }, (_, i) => `第${i + 1}道剑气猛然震颤了起来。`),
      ...Array.from(
        { length: 31 },
        (_, i) => `林渊沿着第${i + 1}级石阶${variedVerbs[i % variedVerbs.length]!}。`
      )
    ].join('\n');

    const repReport = analyzeStyle({
      prose: longChapterProse,
      povMode: 'third_limited',
      povCharacterName: '林渊'
    });
    expect(
      repReport.repetitionIssues.some(
        (r) => r.kind === 'repeated_sentence_endings' && r.token === '了起来'
      )
    ).toBe(true);
  });
});
