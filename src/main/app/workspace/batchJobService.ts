import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import { estimateTokenCount } from '@main/domain/memory/tokenCounter';
import type { BatchJobRecord } from '@shared/types/domain';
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
    const userPrompt = `请创作第${ch.chapterIndex}章《${ch.title}》，目标约 ${book.targetChapterWords} 字。\n细纲：${ch.outlineBrief || '按卷纲推进。'}\n章末钩子：${ch.chapterHook ?? '留悬念。'}`;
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
