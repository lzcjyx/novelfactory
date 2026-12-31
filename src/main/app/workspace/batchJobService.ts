import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import type { BatchImportResult, BatchJobRecord } from '@shared/types/domain';
import { buildPlantDirective } from '@main/domain/prompts/plantDirective';
import { resolveChapterArcMeta } from '@shared/utils/chapterArcMeta';
import { checkPlantEvidence, getPlantTasks } from '@shared/utils/plantEvidence';
import { PipelineStateError } from '../pipelineErrors';
import type { OpenedBookContext } from './types';

/**
 * Generates an OpenAI / Gemini Batch API compatible `.jsonl` file for all unwritten
 * chapters in a volume (50% async batch cost discount workflow for overnight runs).
 */
export function exportVolumeBatchJsonlImpl(params: {
  ctx: OpenedBookContext;
  globalRepo: GlobalRepositoryPort;
  bookId: string;
  volumeId: string;
  providerType?: 'openai' | 'gemini';
}): BatchJobRecord {
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }
  const volume = params.ctx.repo.getVolume(params.volumeId);
  if (!volume || volume.bookId !== params.bookId) {
    throw new PipelineStateError(`Volume "${params.volumeId}" not found.`);
  }
  const providerType = params.providerType ?? 'openai';
  const chapters = params.ctx.repo
    .listChaptersByVolume(volume.id)
    .filter((ch) => !ch.activeVersionId || ch.status === 'planned')
    .sort((a, b) => a.chapterIndex - b.chapterIndex);

  if (chapters.length === 0) {
    throw new PipelineStateError('当前卷暂无待生成的规划章节，无需导出 Batch JSONL。');
  }

  const lines: string[] = [];
  let estInputTokens = 0;
  let estOutputTokens = 0;
  const sysPrefix = `你是长篇小说《${book.title}》的资深网文作家。视角：${book.povMode}。世界铁律：${book.worldRulesJson.slice(0, 1600)}`;

  for (const ch of chapters) {
    const arc = resolveChapterArcMeta(ch, volume);
    const userPrompt = [
      `请创作第${ch.chapterIndex}章《${ch.title}》，目标约 ${book.targetChapterWords} 字。`,
      `细纲：${ch.outlineBrief || '按卷纲推进。'}`,
      `章末钩子：${arc.chapterHook || '留悬念。'}`,
      buildPlantDirective(getPlantTasks(arc.foreshadowingActions))
    ].filter(Boolean).join('\n');
    estInputTokens += estimateTokenCount(sysPrefix) + estimateTokenCount(userPrompt);
    estOutputTokens += Math.round(book.targetChapterWords * 1.4);

    if (providerType === 'gemini') {
      lines.push(
        JSON.stringify({
          key: `ch-${ch.chapterIndex}-${ch.id}`,
          request: {
            systemInstruction: { parts: [{ text: sysPrefix }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: { temperature: 0.78 }
          }
        })
      );
    } else {
      lines.push(
        JSON.stringify({
          custom_id: `ch-${ch.chapterIndex}-${ch.id}`,
          method: 'POST',
          url: '/v1/chat/completions',
          body: {
            model: 'gpt-4o-mini',
            temperature: 0.78,
            messages: [
              { role: 'system', content: sysPrefix },
              { role: 'user', content: userPrompt }
            ]
          }
        })
      );
    }
  }

  const batchDir = join(dirname(params.ctx.dbPath), 'batch-jobs');
  mkdirSync(batchDir, { recursive: true });
  const jobId = `batch-${randomUUID().slice(0, 10)}`;
  const jsonlPath = join(batchDir, `${jobId}-${providerType}.jsonl`);
  writeFileSync(jsonlPath, `${lines.join('\n')}\n`, 'utf8');

  // Conservative 50% batch discount estimate (~$0.075/1M in, $0.30/1M out baseline).
  const estimatedCostUsd = Number(
    ((estInputTokens / 1_000_000) * 0.075 + (estOutputTokens / 1_000_000) * 0.3).toFixed(4)
  );

  const record = {
    id: jobId,
    bookId: params.bookId,
    volumeId: params.volumeId,
    providerType,
    status: 'exported' as const,
    jsonlPath,
    chapterCount: chapters.length,
    estimatedCostUsd
  };
  return params.globalRepo.upsertBatchJob
    ? params.globalRepo.upsertBatchJob(record)
    : { ...record, createdAt: Date.now(), updatedAt: Date.now() };
}

export type BatchImportResultSummary = BatchImportResult;

function parseBatchLinePayload(
  line: string
): { key: string; content: string; model: string } | null {
  const parsed = JSON.parse(line) as Record<string, unknown>;
  // OpenAI Batch API result shape
  if (typeof parsed.custom_id === 'string') {
    const resp = parsed.response as { body?: { model?: string; choices?: Array<{ message?: { content?: string } }> } } | undefined;
    const text = resp?.body?.choices?.[0]?.message?.content;
    if (typeof text === 'string' && text.trim()) {
      return {
        key: parsed.custom_id,
        content: text.trim(),
        model: typeof resp?.body?.model === 'string' ? resp.body.model : 'batch-openai'
      };
    }
    return null;
  }
  // Gemini Batch API result shape
  if (typeof parsed.key === 'string') {
    const resp = parsed.response as {
      modelVersion?: string;
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    } | undefined;
    const text = resp?.candidates?.[0]?.content?.parts
      ?.map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('');
    if (typeof text === 'string' && text.trim()) {
      return {
        key: parsed.key,
        content: text.trim(),
        model: typeof resp?.modelVersion === 'string' ? resp.modelVersion : 'batch-gemini'
      };
    }
    return null;
  }
  return null;
}

/**
 * Imports completed OpenAI / Gemini Batch API `.jsonl` outputs into `chapter_versions`
 * as `ai_initial` drafts and optionally marks the tracked `batch_jobs` row as `completed`.
 */
export function importBatchResultJsonlImpl(params: {
  ctx: OpenedBookContext;
  globalRepo: GlobalRepositoryPort;
  bookId: string;
  rawJsonl: string;
  jobId?: string;
}): BatchImportResultSummary {
  const book = params.ctx.repo.getBook(params.bookId);
  if (!book) {
    throw new PipelineStateError(`Book "${params.bookId}" not found.`);
  }
  const lines = params.rawJsonl
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let importedCount = 0;
  let skippedCount = 0;
  const errors: string[] = [];
  const updatedChapterIds: string[] = [];
  const plantPausedChapters: number[] = [];

  params.ctx.repo.transaction(() => {
    for (let i = 0; i < lines.length; i += 1) {
      let item: { key: string; content: string; model: string } | null = null;
      try {
        item = parseBatchLinePayload(lines[i]!);
      } catch (err) {
        errors.push(`第 ${i + 1} 行 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
        skippedCount += 1;
        continue;
      }
      if (!item) {
        skippedCount += 1;
        continue;
      }
      // Key format produced by exportVolumeBatchJsonlImpl: `ch-<index>-<chapterId>`
      const m = item.key.match(/^ch-(\d+)-(.+)$/);
      const chapter =
        (m ? params.ctx.repo.getChapter(m[2]!) : null) ??
        (m ? params.ctx.repo.getChapterByIndex(Number(m[1])) : null);
      if (!chapter) {
        errors.push(`第 ${i + 1} 行未找到对应章节：${item.key}`);
        skippedCount += 1;
        continue;
      }
      const wordCount = item.content.replace(/\s+/g, '').length;
      const volume = params.ctx.repo.getVolume(chapter.volumeId);
      const tasks = getPlantTasks(resolveChapterArcMeta(chapter, volume).foreshadowingActions);
      const missing = checkPlantEvidence(tasks, item.content).some((row) => row.status === 'missing');
      if (missing) plantPausedChapters.push(chapter.chapterIndex);
      const version = params.ctx.repo.createChapterVersion({
        id: `ver-batch-${randomUUID().slice(0, 12)}`,
        chapterId: chapter.id,
        source: 'ai_initial',
        contentMd: item.content,
        contextManifestJson: JSON.stringify({ source: 'batch_jsonl', batchKey: item.key }),
        criticReportJson: null,
        modelUsed: item.model,
        tokenUsageJson: '{}'
      });
      params.ctx.repo.updateChapter(chapter.id, {
        activeVersionId: version.id,
        wordCount,
        status: missing ? 'critic_paused' : 'approved'
      });
      importedCount += 1;
      updatedChapterIds.push(chapter.id);
    }
  });

  if (params.jobId && params.globalRepo.listBatchJobs && params.globalRepo.upsertBatchJob) {
    const existing = params.globalRepo.listBatchJobs(params.bookId).find((j) => j.id === params.jobId);
    if (existing) {
      params.globalRepo.upsertBatchJob({
        ...existing,
        status: importedCount > 0 ? 'completed' : 'failed'
      });
    }
  }

  return { importedCount, skippedCount, errors, updatedChapterIds, plantPausedChapters };
}
