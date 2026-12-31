import { describe, expect, it } from 'vitest';
import { buildPlantDirective, buildPlantRetention } from '@main/domain/prompts/plantDirective';
import { reviewPlants } from '@main/domain/pipeline/plantReview';
import { getPlantTasks, checkPlantEvidence } from '@shared/utils/plantEvidence';
import { formatForeshadowingActionsEditorText, parseForeshadowingActionsEditorText } from '@shared/utils/chapterArcMeta';
import { evalPlantActions } from '../eval/fixture';

const badge = getPlantTasks(evalPlantActions(3));
const scale = getPlantTasks(evalPlantActions(1));

describe('V9 P2.5-1 literal plant evidence', () => {
  it('round-trips author notes, treats unmarked plans as manual, and ignores hints and resolutions', () => {
    const actions = parseForeshadowingActionsEditorText([
      '埋设：旧印：【必现：铜印、 印泥，铜印】 不要透露产地',
      'plant:她其实是王女:只写礼仪上的破绽',
      'hint:青玉:[必现:青玉]', '回收:旧印:揭晓'
    ].join('\n'));
    const tasks = getPlantTasks(parseForeshadowingActionsEditorText(formatForeshadowingActionsEditorText(actions)));
    expect(tasks).toEqual([
      { title: '旧印', note: '不要透露产地', requiredTerms: ['铜印', '印泥'] },
      { title: '她其实是王女', note: '只写礼仪上的破绽', requiredTerms: [] }
    ]);
    const review = reviewPlants(tasks, '她把铜印按进印泥，微微欠身。');
    expect(review.issues).toEqual([]);
    expect(review.evidence.map((r) => r.status)).toEqual(['matched', 'manual']);
  });

  it('rejects descriptors and headings, but accepts a non-contiguous title in narrative prose', () => {
    const line = '他在火光里翻过那块缺角的铜片。';
    const miss = reviewPlants(badge, '# 缺角副牌\n第三章 副牌\n\n' + line);
    expect(miss.evidence[0]).toMatchObject({ status: 'missing', missingTerms: ['副牌'] });
    expect(miss.issues[0]).toMatchObject({ quote: line, category: 'foreshadowing', severity: 'critical' });
    expect(reviewPlants(badge, line + '\n\n他又摸出一块缺角的石头。').issues[0]?.quote).toBe('');
    expect(reviewPlants(badge, '雪落了。').issues[0]?.quote).toBe('');
    expect(reviewPlants(badge, '铁牌缺角。\n\n他认出那是调令副牌。').issues).toEqual([]);
  });

  it('requires every specified term, retains only in-passage terms, and defers unfinished tasks to the last beat', () => {
    const priorProse = '他扶住老铜秤。';
    expect(checkPlantEvidence(scale, priorProse)[0]).toMatchObject({
      matchedTerms: ['老铜秤'], missingTerms: ['暗红印泥'], status: 'missing'
    });
    const final = buildPlantDirective(scale, { priorProse, last: true });
    expect(final).toContain('最后一拍');
    expect(final).toContain('须逐一写出原词：暗红印泥');
    expect(buildPlantRetention(scale, priorProse)).toBe('【保留本段已有伏笔原词】老铜秤');
    expect(buildPlantRetention(scale, '不相干的片段。')).toBe('');
    expect(buildPlantDirective(scale, { priorProse: priorProse + '暗红印泥', last: true })).toBe('');
    expect(buildPlantDirective([])).toBe('');
  });
});
