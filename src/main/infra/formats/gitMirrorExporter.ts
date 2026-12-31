import type { BookRepositoryPort } from '@main/domain/ports';
import { MasterOutlineSchema } from '@shared/contracts/pipeline';
import type { BookRecord, ChapterRecord, ManuscriptExportResult, VolumeRecord } from '@shared/types/domain';
import { buildZipArchive, type ZipEntry } from './zipBuilder';

function stableSlug(raw: string, maxLen = 40): string {
  return (
    raw
      .replace(/[\u0000-\u001f\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, maxLen)
      .replace(/[\uD800-\uDBFF]$/, '') || 'item'
  );
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function parseLegacyJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

function chapterPath(ch: ChapterRecord) {
  return `chapters/${String(ch.chapterIndex).padStart(4, '0')}-${stableSlug(ch.title)}.md`;
}

function renderOutline(book: BookRecord, volumes: VolumeRecord[], chapters: ChapterRecord[]): string {
  const lines = [`# ${book.title} · 大纲`, ''];
  const raw = book.masterOutlineJson.trim();
  if (raw && raw !== '{}') {
    const outline = MasterOutlineSchema.safeParse(parseLegacyJson(raw));
    lines.push('## 全书总纲', '');
    if (outline.success) {
      lines.push(outline.data.logline, '', `**核心冲突**：${outline.data.central_conflict}`, '');
      for (const v of outline.data.volumes) {
        lines.push(`- **第${v.volume_index}卷 ${v.title}**（预计 ${v.estimated_chapters} 章）：${v.arc_goal}`);
        if (v.protagonist_growth) lines.push(`  - 成长：${v.protagonist_growth}`);
        if (v.key_foreshadowing_to_plant.length) lines.push(`  - 伏笔：${v.key_foreshadowing_to_plant.join('、')}`);
        if (v.transition_hook) lines.push(`  - 衔接：${v.transition_hook}`);
      }
      lines.push('');
    } else lines.push('```', raw, '```', '');
  }
  const byVolume = new Map<string, ChapterRecord[]>();
  for (const chapter of chapters) {
    const group = byVolume.get(chapter.volumeId) ?? [];
    group.push(chapter);
    byVolume.set(chapter.volumeId, group);
  }
  for (const vol of volumes) {
    lines.push(`## 第${vol.volumeIndex}卷 ${vol.title}`, '');
    if (vol.arcGoal) lines.push(vol.arcGoal, '');
    for (const ch of byVolume.get(vol.id) ?? []) {
      const label = ch.title.replace(/[\[\]\\]/g, '\\$&');
      const link = chapterPath(ch).replace(/%/g, '%25').replace(/#/g, '%23');
      lines.push(`### [第${ch.chapterIndex}章 ${label}](<${link}>)`, '', ch.outlineBrief, '');
      if (ch.chapterHook) lines.push(`章末钩子：${ch.chapterHook}`, '');
    }
  }
  return lines.join('\n');
}

// Both destinations use the same deterministic text, without building or unpacking
// a ZIP for each save. Only the local mirror tracks immutable chapter revisions.
export function collectGitMirrorFiles(
  repo: BookRepositoryPort,
  bookId: string,
  local?: { previousRevisions: ReadonlyMap<string, string> }
) {
  const book = repo.getBook(bookId);
  if (!book) {
    throw new Error(`Book "${bookId}" not found.`);
  }
  const volumes = repo.listVolumes(bookId).slice().sort((a, b) => a.volumeIndex - b.volumeIndex);
  const chapters = repo
    .listChaptersByBook(bookId)
    .slice()
    .sort((a, b) => a.chapterIndex - b.chapterIndex);
  const characters = repo.listCharacters().slice().sort((a, b) => a.name.localeCompare(b.name));
  const lore = repo.listLoreEntries().slice().sort((a, b) => a.title.localeCompare(b.title));
  const foreshadowing = repo
    .listForeshadowing()
    .slice()
    .sort((a, b) => a.plantedChapterIndex - b.plantedChapterIndex);
  const timeline = repo
    .listTimelineEvents()
    .slice()
    .sort((a, b) => a.chapterIndex - b.chapterIndex);
  const uniqueItems = (repo.listUniqueItems?.() ?? [])
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));

  const files = new Map<string, string>();
  const revisions = new Map<string, string>();
  let totalWords = 0;

  const pushFile = (name: string, content: string) => {
    files.set(name, content);
  };

  if (local) {
    pushFile('outline.md', renderOutline(book, volumes, chapters));
    pushFile('codex/world_rules.json', stableJson(parseLegacyJson(book.worldRulesJson)));
  } else {
    pushFile(
      'README.md',
      `# ${book.title} — Git 明文镜像\n\n- 卷数：${volumes.length}\n- 章节数：${chapters.length}\n- 角色数：${characters.length}\n- 世界书词条：${lore.length}\n\n建议直接解压至 Git 仓库根目录，便于 diff 与外部工具协同审阅。\n`
    );
  }
  pushFile('book.json', stableJson({
    id: book.id,
    title: book.title,
    genrePreset: book.genrePreset,
    povMode: book.povMode,
    targetTotalWords: book.targetTotalWords,
    targetChapterWords: book.targetChapterWords,
    masterOutlineStatus: book.masterOutlineStatus
  }));
  pushFile('codex/volumes.json', stableJson(volumes));
  pushFile(
    'codex/characters.json',
    stableJson(
      characters.map(({ avatarPng: _omit, ...rest }) => rest)
    )
  );
  pushFile('codex/lore.json', stableJson(lore));
  pushFile('codex/foreshadowing.json', stableJson(foreshadowing));
  pushFile('codex/timeline.json', stableJson(timeline));
  pushFile('codex/unique_items.json', stableJson(uniqueItems));

  for (const ch of chapters) {
    const fileName = chapterPath(ch);
    if (local) {
      const revision = JSON.stringify([
        ch.id, ch.activeVersionId, ch.title, ch.status, ch.wordCount, ch.activeVersionId ? null : ch.outlineBrief
      ]);
      revisions.set(fileName, revision);
      if (local.previousRevisions.get(fileName) === revision) continue;
    }
    const version = ch.activeVersionId ? repo.getChapterVersion(ch.activeVersionId) : null;
    if (local && ch.activeVersionId && (!version || version.chapterId !== ch.id)) {
      throw new Error(`第 ${ch.chapterIndex} 章的正文版本不可用。`);
    }
    const body = local ? version?.contentMd ?? '' : version?.contentMd.trim() ?? '';
    totalWords += body.replace(/\s+/g, '').length;
    const header = [
      '---',
      `chapter_index: ${ch.chapterIndex}`,
      `title: ${JSON.stringify(ch.title)}`,
      `status: ${ch.status}`,
      `word_count: ${ch.wordCount}`,
      '---',
      '',
      `# 第${ch.chapterIndex}章 ${ch.title}`,
      '',
      local && version ? body : body || `> 【细纲占位】${ch.outlineBrief}`
    ].join('\n');
    pushFile(fileName, local && header.endsWith('\n') ? header : `${header}\n`);
  }

  return { title: book.title, files, revisions, totalWords, chapterCount: chapters.length, volumeCount: volumes.length };
}

export function exportGitMirrorArchive(
  repo: BookRepositoryPort,
  bookId: string
): ManuscriptExportResult {
  const { title, files, totalWords, chapterCount, volumeCount } = collectGitMirrorFiles(repo, bookId);
  const entries: ZipEntry[] = Array.from(files, ([name, text]) => ({ name, data: Buffer.from(text, 'utf8') }));
  const zipBuf = buildZipArchive(entries);
  return {
    fileName: `${stableSlug(title, 50)}-git-mirror.zip`,
    mimeType: 'application/zip',
    contentBase64: zipBuf.toString('base64'),
    byteLength: zipBuf.byteLength,
    chapterCount,
    totalWords,
    format: 'md',
    volumeCount,
    fileCount: entries.length,
    isArchive: true,
    archiveEntries: [...files.keys()]
  };
}
