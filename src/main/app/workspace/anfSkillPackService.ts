import { randomUUID } from 'node:crypto';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import { validateNarrativeDnaPackJson } from '@main/domain/style/narrativeDna';
import { buildZipArchive, readZipEntries } from '@main/infra/formats/zipBuilder';
import type {
  AnfSkillPackImportResult,
  PromptPresetId,
  PromptTemplateKey
} from '@shared/types/domain';
import { PipelineStateError } from '../pipelineErrors';

const ANFSKILL_FORMAT = 'anfskill-v1';

export function exportAnfSkillPackImpl(params: {
  globalRepo: GlobalRepositoryPort;
  packId: string;
}): { fileName: string; base64: string; byteLength: number } {
  const rec = params.globalRepo.getStyleSkillPack?.(params.packId);
  if (!rec) {
    throw new PipelineStateError(`Style skill pack "${params.packId}" not found.`);
  }
  const dna = validateNarrativeDnaPackJson(rec.packJson);
  const prompts = params.globalRepo.listPromptTemplates?.() ?? [];
  const banned = params.globalRepo.getSetting<string[]>('global_banned_ai_phrases') ?? [];

  const manifest = {
    format: ANFSKILL_FORMAT,
    version: 1,
    name: rec.name,
    sourceTitle: rec.sourceTitle,
    genreHint: rec.genreHint,
    createdAt: Date.now()
  };

  const zip = buildZipArchive([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'narrative-dna.json', data: Buffer.from(JSON.stringify(dna, null, 2), 'utf8') },
    { name: 'prompts.json', data: Buffer.from(JSON.stringify(prompts, null, 2), 'utf8') },
    {
      name: 'banned-phrases.json',
      data: Buffer.from(JSON.stringify(banned, null, 2), 'utf8')
    }
  ]);

  const safeName = rec.name.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40) || 'skill';
  return {
    fileName: `${safeName}.anfskill`,
    base64: zip.toString('base64'),
    byteLength: zip.length
  };
}

export function importAnfSkillPackImpl(params: {
  globalRepo: GlobalRepositoryPort;
  base64: string;
  mergeBannedPhrases?: boolean;
}): AnfSkillPackImportResult {
  const buf = Buffer.from(params.base64, 'base64');
  if (buf.length < 22) {
    throw new PipelineStateError('无效的 .anfskill 文件（体积过小）。');
  }
  const entries = readZipEntries(buf, { maxTotalBytes: 8 * 1024 * 1024, maxEntries: 32 });
  const manifestBuf = entries.get('manifest.json');
  const dnaBuf = entries.get('narrative-dna.json');
  if (!manifestBuf || !dnaBuf) {
    throw new PipelineStateError('.anfskill 包缺少 manifest.json 或 narrative-dna.json。');
  }
  const manifest = JSON.parse(manifestBuf.toString('utf8')) as { format?: string };
  if (manifest.format !== ANFSKILL_FORMAT) {
    throw new PipelineStateError(`不支持的 Skill 包格式：${String(manifest.format ?? 'unknown')}`);
  }
  const dna = validateNarrativeDnaPackJson(dnaBuf.toString('utf8'));
  const saved = params.globalRepo.saveStyleSkillPack!({
    id: dna.id || randomUUID(),
    name: dna.name,
    sourceTitle: dna.sourceTitle,
    genreHint: dna.genreHint,
    packJson: JSON.stringify(dna)
  });

  let mergedBannedPhrases = 0;
  if (params.mergeBannedPhrases !== false) {
    const bannedBuf = entries.get('banned-phrases.json');
    if (bannedBuf) {
      const incoming = JSON.parse(bannedBuf.toString('utf8')) as unknown;
      if (Array.isArray(incoming)) {
        const current = params.globalRepo.getSetting<string[]>('global_banned_ai_phrases') ?? [];
        const set = new Set(current);
        for (const item of incoming) {
          if (typeof item === 'string' && item.trim().length >= 2 && !set.has(item.trim())) {
            set.add(item.trim());
            mergedBannedPhrases += 1;
          }
        }
        if (mergedBannedPhrases > 0) {
          params.globalRepo.setSetting('global_banned_ai_phrases', Array.from(set));
        }
      }
    }
  }

  let importedPromptCount = 0;
  const promptsBuf = entries.get('prompts.json');
  if (promptsBuf && params.globalRepo.savePromptTemplate) {
    const incomingPrompts = JSON.parse(promptsBuf.toString('utf8')) as unknown;
    if (Array.isArray(incomingPrompts)) {
      for (const item of incomingPrompts) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { promptKey?: unknown }).promptKey === 'string' &&
          typeof (item as { systemTemplate?: unknown }).systemTemplate === 'string' &&
          typeof (item as { userTemplate?: unknown }).userTemplate === 'string'
        ) {
          const rec = item as {
            promptKey: PromptTemplateKey;
            presetId?: PromptPresetId;
            systemTemplate: string;
            userTemplate: string;
            note?: string;
          };
          try {
            params.globalRepo.savePromptTemplate({
              promptKey: rec.promptKey,
              presetId: rec.presetId ?? 'baseline',
              systemTemplate: rec.systemTemplate,
              userTemplate: rec.userTemplate,
              note: rec.note ?? '自 .anfskill 导入'
            });
            importedPromptCount += 1;
          } catch {
            // Skip unknown prompt keys cleanly
          }
        }
      }
    }
  }

  return {
    pack: saved,
    mergedBannedPhrases,
    importedPromptCount
  };
}
