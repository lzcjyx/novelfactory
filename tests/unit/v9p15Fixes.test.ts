import { describe, expect, it } from 'vitest';
import { planTargetedRepair } from '@main/domain/pipeline/targetedRepair';
import { buildAntiMotifDirective } from '@main/domain/memory/contextFormatters';
import { countProseWords } from '@main/domain/style/styleGuard';
import { BOOK_MIGRATIONS, openSqliteDatabase, runSqliteMigrations } from '@main/infra/db';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { HybridRetriever } from '@main/infra/retrieval/hybridRetriever';
import { buildRecallDiagnostics } from '../eval/evalHarnessHelpers';
import { EVAL_FORESHADOWING_SEEDS } from '../eval/fixture';

describe('V9 P1.5 targeted fixes', () => {
  it('allows targeted_patch for minor overage with softMaxChapterWords unless length complaint or severe overage', () => {
    const draft = Array.from({ length: 12 }, (_, i) =>
      i === 4
        ? '第5段：苏砚尚未拆开油布包，却脱口说出了里面夹藏的边军密信去向。'
        : `第${i + 1}段：雪夜寒风掠过黑水驿廊檐，油灯微微摇晃，账页在木桌上沙沙作响。`
    ).join('\n\n');
    const words = countProseWords(draft);

    const infoLeakIssue = [
      {
        severity: 'major' as const,
        category: 'info_leak' as const,
        quote: '苏砚尚未拆开油布包，却脱口说出了里面夹藏的边军密信去向',
        explanation: '信息差穿帮，角色此时不知情',
        fix_instruction: '删去提前泄底表述'
      }
    ];

    const base = {
      originalDraft: draft,
      issues: infoLeakIssue,
      overallRepairPrompt: null,
      minChapterWords: 200,
      maxChapterWords: words - 20
    };
    const soft = { ...base, softMaxChapterWords: Math.ceil(base.maxChapterWords * 1.15) };
    expect(planTargetedRepair(base).mode).toBe('full_rewrite');
    expect(planTargetedRepair(soft).mode).toBe('targeted_patch');
    expect(planTargetedRepair({ ...base, softMaxChapterWords: words }).mode).toBe('targeted_patch');
    expect(planTargetedRepair({ ...base, softMaxChapterWords: words - 1 }).mode).toBe('full_rewrite');
    expect(planTargetedRepair({ ...soft, overallRepairPrompt: '请压缩篇幅' }).mode).toBe('full_rewrite');
    expect(planTargetedRepair({
      ...soft,
      issues: [{ ...infoLeakIssue[0]!, explanation: '篇幅过长且信息差穿帮' }]
    }).mode).toBe('full_rewrite');
  });

  it('locates slightly paraphrased multi-clause major/info_leak quotes via bounded fuzzy clause fallback', () => {
    const draft = Array.from({ length: 12 }, (_, i) =>
      i === 6
        ? '第7段：周虎盯着炉火冷笑一声，抬手按住腰间铁刀，声称自己早知寒铁关冬至核账有鬼。'
        : `第${i + 1}段：屋外风雪渐紧，破庙残火忽明忽暗，炭盆里时不时爆出一粒细小火星。`
    ).join('\n\n');

    const plan = planTargetedRepair({
      originalDraft: draft,
      issues: [
        {
          severity: 'major',
          category: 'info_leak',
          quote: '他忽然冷笑，声称自己早知寒铁关冬至核账有鬼（提前泄露）',
          explanation: '提前泄露冬至核账隐情',
          fix_instruction: '改为含糊试探'
        }
      ],
      overallRepairPrompt: null,
      minChapterWords: 150,
      maxChapterWords: 1200
    });

    expect(plan.mode).toBe('targeted_patch');
    if (plan.mode === 'targeted_patch') {
      expect(plan.hunks).toHaveLength(1);
      expect(plan.hunks[0]!.targetText).toContain('声称自己早知寒铁关冬至核账有鬼');
    }
  });

  it('only injects motifs found in at least three distinct chapters', () => {
    const directive = (recentChapters: Array<{ chapterIndex: number; contentMd: string }>) =>
      buildAntiMotifDirective({ recentChapters, characters: [], loreEntries: [], bannedPhrases: [] });
    const pair = [
      { chapterIndex: 1, contentMd: '林渊按住陈年灼疤，核账铜印藏在袖中。' },
      { chapterIndex: 2, contentMd: '他低头看着陈年灼疤，又取出核账铜印。' }
    ];
    expect(directive(pair)).toBe('');
    expect(directive([...pair, { chapterIndex: 2, contentMd: '核账铜印。' }])).toBe('');
    const third = { chapterIndex: 3, contentMd: '风雪渐紧，陈年灼疤隐隐作痛。' };
    const result = directive([...pair, third]);
    expect(result).toContain('陈年灼疤');
    expect(buildAntiMotifDirective({
      recentChapters: [...pair, third], characters: [], loreEntries: [], bannedPhrases: [],
      requiredPlantTerms: ['陈年灼疤']
    })).not.toContain('陈年灼疤');
    expect(result).not.toContain('核账铜印');
    expect(directive([
      { chapterIndex: 1, contentMd: '核账铜印。核账铜印。' },
      pair[1]!, third
    ])).toBe('');
  });

  it('attributes recall diagnostics to each seed plantedChapterIndex instead of hardcoding chapter 1', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const retriever = new HybridRetriever(repo);
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: 'ch-1',
        chapterIndex: 1,
        text: '雪夜寒风呼啸，只有秤砣微凉。'
      });
      await retriever.indexTextChunks({
        sourceType: 'chapter_prose',
        sourceId: 'ch-3',
        chapterIndex: 3,
        text: '破庙灰炉旁露出一枚缺角副牌，边沿磨着赤铁粉。'
      });
      const plantedProseByChapter = new Map<number, string>([
        [1, '雪夜寒风呼啸，只有秤砣微凉。'],
        [3, '破庙灰炉旁露出一枚缺角副牌，边沿磨着赤铁粉。']
      ]);
      const diag = await buildRecallDiagnostics({
        retriever,
        plantedProseByChapter,
        queryChapterIndex: 8,
        seeds: EVAL_FORESHADOWING_SEEDS
      });
      expect(diag[1]!.plantedChapterIndex).toBe(3);
      expect(diag[1]!.seedTermsInPlanted).toContain('副牌');
      expect(diag[1]!.hit).toBe(true);
      expect(diag[1]!.plantedHitRank).toBe(1);
      expect(diag[1]!.seedTermsInCh1).toEqual([]);
      expect(diag[1]!.ch1HitRank).toBeNull();
    } finally {
      db.close();
    }
  });
});
