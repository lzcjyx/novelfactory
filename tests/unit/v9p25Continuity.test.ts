import { describe, expect, it } from 'vitest';
import { buildContinuityFrame, reviewContinuity, type ContinuityFrame } from '@main/domain/memory/continuity';
import { decideCriticPass } from '@main/domain/pipeline/criticDecision';
import { itemsBeforeChapter } from '@main/domain/state/itemTimeline';
import type { UniqueItemRecord } from '@shared/types/domain';
import { getEvalChapters } from '../eval/fixture';
import { collectContinuityIssues, summarizeContinuity } from '../eval/evalHarnessHelpers';

const previousTail = getEvalChapters(2)[1]!.mockDraft;
const namesById = new Map([['lin', '林渊'], ['su', '苏砚']]);
const base = { namesById, previousTail, chapterIndex: 3, snapshots: new Map(), priorItems: [] };
const pending: ContinuityFrame = {
  chapterIndex: 3, names: [...namesById.values()], custody: [],
  unaware: [{ actor: '苏砚', topic: '守将已死', sourceChapter: 1 }]
};
const sealed: UniqueItemRecord = { id: 'letter', isUnique: true, name: '油纸信封', location: '驿站',
  currentHolderId: 'lin', holderHistoryJson: '[]', lastChapterIndex: 2, description: '封口未开', updatedAt: 1 };

describe('V9 P2.5-2 evidence precedes a verdict', () => {
  it('compares explicit knowledge against the correct character, preserving chronology and verbatim evidence', () => {
    const claim = '苏砚早就知道守将已死。';
    expect(reviewContinuity(pending, claim + '苏砚这才读到守将已死的军报。')).toEqual([{
      actor: '苏砚', kind: 'knowledge_gap', subject: '守将已死',
      prior: '苏砚此前不知「守将已死」', source: 'snapshot', sourceChapter: 1, quote: claim
    }]);
    expect(reviewContinuity(pending, '苏砚亲眼看见守将已死。苏砚说：“守将已死。”')).toEqual([]);
    expect(reviewContinuity(pending, '林渊告诉苏砚，守将已死。苏砚断言守将已死。')).toEqual([]);
    expect(reviewContinuity(pending, '林渊亲眼看见守将已死。苏砚断言守将已死。')).toHaveLength(1);
    expect(reviewContinuity(undefined, claim)).toEqual([]);
  });

  it.each([
    '守将已死，苏砚还不知道。', '林渊知道守将已死。', '苏砚不知道守将已死。',
    '苏砚说：“守将已死？”', '苏砚试探着问：“莫非守将已死？”',
    '苏砚看着白幡，猜想守将已死。', '苏砚以为守将已死。', '苏砚说：“也许守将已死。”'
  ])('does not treat reader knowledge, speculation or a question as confirmation: %s', (text) => {
    expect(reviewContinuity(pending, text)).toEqual([]);
  });

  it('replays the real missing handoff as a non-blocking lead, without making it a ledger fact', () => {
    const frame = buildContinuityFrame(base);
    const original = '苏砚伏在他身后，油纸信封贴在胸前，另一只手死死攥着麻绳。';
    expect(reviewContinuity(frame, original)).toMatchObject([{
      kind: 'custody_gap', source: 'previous_tail', sourceChapter: 2, subject: '油纸信封', actor: '苏砚', quote: original
    }]);
    const handoff = '林渊把油纸信封递给苏砚。';
    const returned = '苏砚把油纸信封还给林渊。';
    expect(reviewContinuity(frame, handoff + original + returned + '林渊拆开油纸信封。')).toEqual([]);
    expect(reviewContinuity(frame, handoff + original + '林渊拆开油纸信封。')).toMatchObject([{
      source: 'current_prose', actor: '林渊', prior: handoff
    }]);
    expect(reviewContinuity(frame, original + handoff)).toHaveLength(1);
    expect(reviewContinuity(frame, '苏砚从林渊手中接过油纸信封。苏砚拆开油纸信封。')).toEqual([]);
    expect(reviewContinuity(frame, '林渊把铜印递给苏砚，自己握着油纸信封。苏砚取出油纸信封。')).toHaveLength(1);
    expect(frame.custody[0]?.holder).toBe('林渊');
    expect(buildContinuityFrame({ ...base, previousTail: previousTail + handoff }).custody).toEqual([]);
  });

  it('prefers the dated ledger, and does not infer possession from sight or discussion', () => {
    const frame = buildContinuityFrame({ ...base, priorItems: [{ ...sealed, currentHolderId: 'su' }] });
    expect(frame.custody).toHaveLength(1);
    expect(reviewContinuity(frame, '苏砚手握油纸信封。林渊看见油纸信封。林渊发现苏砚握着油纸信封。')).toEqual([]);
    expect(reviewContinuity(frame, '林渊问：“能给我看看油纸信封吗？”')).toEqual([]);
    expect(reviewContinuity(frame, '苏砚并未把油纸信封交给林渊。林渊掏出油纸信封。')).toMatchObject([{
      kind: 'custody_gap', source: 'ledger', prior: '苏砚持有「油纸信封」'
    }]);
  });

  it('never projects future ownership, descriptions or locations backward, even with unordered legacy history', () => {
    const item = { ...sealed, lastChapterIndex: 5, location: '未来密室', description: '未来已拆封',
      currentHolderId: 'su', holderHistoryJson: JSON.stringify([
        { chapterIndex: 5, holderId: 'su' }, { chapterIndex: 2, holderId: 'lin' }
      ]) };
    expect(itemsBeforeChapter([item], 2)).toEqual([]);
    expect(itemsBeforeChapter([item], 5)[0]).toMatchObject({
      currentHolderId: 'lin', location: '', description: '', lastChapterIndex: 2
    });
    expect(itemsBeforeChapter([item], 6)).toEqual([item]);
    expect(itemsBeforeChapter([{ ...item, holderHistoryJson: '{' }], 4)).toEqual([]);
    expect(itemsBeforeChapter([{ ...item, isUnique: false }], 6)).toEqual([]);
  });

  it('separates blocking leaks, ordinary OOC and quote coverage without relaxing the existing gate', () => {
    const detail = { quote: '苏砚知道守将已死。', explanation: '未拆封', fix_instruction: '改为猜测' };
    const issues = collectContinuityIssues([
      { ...detail, category: 'info_leak', severity: 'major' },
      { ...detail, category: 'info_leak', severity: 'critical', quote: '改写的引文' },
      { ...detail, category: 'info_leak', severity: 'minor' },
      { ...detail, category: 'ooc', severity: 'major' },
      { ...detail, category: 'ooc', severity: 'critical' },
      { ...detail, category: 'lore_conflict', severity: 'major' }
    ], 3, detail.quote);
    expect(summarizeContinuity(issues)).toMatchObject({
      blockingLeaks: { count: 2, chapters: [3], exactQuotes: 1 }, minorLeaks: { count: 1 },
      generalOoc: { count: 1 }, blockingOoc: { count: 1 }
    });
    expect(decideCriticPass({ total_score: 95, issues: issues.slice(2, 4) }).passed).toBe(true);
    expect(decideCriticPass({ total_score: 95, issues: issues.slice(0, 1) }).passed).toBe(false);
  });
});
