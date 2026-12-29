import { randomUUID } from 'node:crypto';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type {
  ChapterSwipeCandidate,
  ChapterVersionRecord,
  SwipeNodeType
} from '@shared/types/domain';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

const SWIPE_ANGLES: Record<SwipeNodeType, ReadonlyArray<{ label: string; directive: string; temperature: number }>> = {
  golden_opening: [
    { label: '冲突直入版', directive: '第一句直接抛出危机或对峙，减少背景铺陈，强化生死/利益紧迫感。', temperature: 0.78 },
    { label: '反差悬念版', directive: '从反常细节或诡异物件切入，层层制造“哪里不对劲”的悬念张力。', temperature: 0.92 },
    { label: '氛围强代入版', directive: '用精准感官白描快速定调环境，再借一句带潜台词的对白掀开冲突。', temperature: 1.04 }
  ],
  volume_hook: [
    { label: '危机爆发版', directive: '收尾骤然揭开更大敌人或变故，让角色陷入新困境，留下强烈追读欲。', temperature: 0.78 },
    { label: '反转揭秘版', directive: '在看似尘埃落定处抛出一处颠覆认知的关键真相或背叛线索。', temperature: 0.92 },
    { label: '余韵暗涌版', directive: '表面平静收束，但在细节与对话间埋下令人不安的新伏笔。', temperature: 1.02 }
  ],
  critic_repair: [
    { label: '稳健精修版', directive: '严守原文剧情与人物声线，优先修正硬伤与冗余套话。', temperature: 0.65 },
    { label: '张力强化版', directive: '在修正问题同时压缩解释性旁白，把动作与潜台词节奏拉得更紧。', temperature: 0.85 },
    { label: '重构润色版', directive: '保留核心事件与收束，重排段落与句式节奏以提升网感与可读性。', temperature: 0.98 }
  ]
};

export async function generateChapterSwipesImpl(params: {
  ctx: OpenedBookContext;
  modelRouter: ModelRouter;
  bookId: string;
  chapterId: string;
  nodeType: SwipeNodeType;
  count?: number;
  instruction?: string;
}): Promise<ChapterSwipeCandidate[]> {
  const chapter = params.ctx.repo.getChapter(params.chapterId);
  if (!chapter) {
    throw new PipelineStateError(`Chapter "${params.chapterId}" not found.`);
  }
  const activeVer = chapter.activeVersionId
    ? params.ctx.repo.getChapterVersion(chapter.activeVersionId)
    : null;
  const sourceProse = activeVer?.contentMd.trim() ?? '';
  const targetCount = Math.max(2, Math.min(3, params.count ?? 2));
  const angles = SWIPE_ANGLES[params.nodeType].slice(0, targetCount);

  const candidates: ChapterSwipeCandidate[] = [];
  for (const angle of angles) {
    const res = await params.modelRouter.generateTextForRole('writer', {
      systemPrompt:
        '你是专业中文长篇网文精修主笔。只输出修改后的纯净正文段落，禁止任何解释、标题或开场寒暄。',
      userPrompt: [
        `章节：第${chapter.chapterIndex}章《${chapter.title}》`,
        `节点类型：${params.nodeType}`,
        `候选方向：【${angle.label}】${angle.directive}`,
        params.instruction?.trim() ? `作者补充要求：${params.instruction.trim()}` : '',
        chapter.outlineBrief ? `本章细纲：${chapter.outlineBrief}` : '',
        sourceProse ? `参考原稿：\n${sourceProse.slice(0, 6000)}` : '（当前章节暂无原稿，请按细纲生成）'
      ]
        .filter(Boolean)
        .join('\n\n'),
      temperature: angle.temperature,
      metadata: { bookId: params.bookId, chapterId: chapter.id }
    });
    const text = res.text.trim();
    candidates.push({
      id: randomUUID(),
      label: angle.label,
      contentMd: text,
      wordCount: text.replace(/\s+/g, '').length,
      modelUsed: res.model,
      costUsd: res.costUsd
    });
  }

  return candidates;
}

export function adoptChapterSwipeImpl(params: {
  ctx: OpenedBookContext;
  chapterId: string;
  contentMd: string;
  modelUsed?: string;
}): ChapterVersionRecord {
  const chapter = params.ctx.repo.getChapter(params.chapterId);
  if (!chapter) {
    throw new PipelineStateError(`Chapter "${params.chapterId}" not found.`);
  }
  const clean = params.contentMd.trim();
  if (!clean) {
    throw new PipelineStateError('候选正文为空，无法采纳。');
  }
  return params.ctx.repo.transaction(() => {
    const created = params.ctx.repo.createChapterVersion({
      id: randomUUID(),
      chapterId: chapter.id,
      source: 'partial_regen',
      contentMd: clean,
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: params.modelUsed?.trim() || 'swipe-candidate',
      tokenUsageJson: '{}'
    });
    params.ctx.repo.setActiveChapterVersion(chapter.id, created.id);
    params.ctx.repo.updateChapter(chapter.id, {
      wordCount: clean.replace(/\s+/g, '').length
    });
    return created;
  });
}
