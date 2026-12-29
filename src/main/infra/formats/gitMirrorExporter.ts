import type { BookRepositoryPort } from '@main/domain/ports';
import type { ManuscriptExportResult } from '@shared/types/domain';
import { buildZipArchive, type ZipEntry } from './zipBuilder';

function stableSlug(raw: string, maxLen = 40): string {
  return (
    raw
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, maxLen) || 'item'
  );
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Exports a deterministic, Git-friendly plain-text mirror archive (`chapters/*.md` + `codex/*.json`)
 * so authors can version-control, diff, and branch their novel universe outside SQLite.
 */
export function exportGitMirrorArchive(
  repo: BookRepositoryPort,
  bookId: string
): ManuscriptExportResult {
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

  const entries: ZipEntry[] = [];
  const archiveEntries: string[] = [];
  let totalWords = 0;

  const pushFile = (name: string, content: string) => {
    entries.push({ name, data: Buffer.from(content, 'utf8') });
    archiveEntries.push(name);
  };

  pushFile(
    'README.md',
    `# ${book.title} — Git 明文镜像\n\n- 卷数：${volumes.length}\n- 章节数：${chapters.length}\n- 角色数：${characters.length}\n- 世界书词条：${lore.length}\n\n建议直接解压至 Git 仓库根目录，便于 diff 与外部工具协同审阅。\n`
  );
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
    const version = ch.activeVersionId ? repo.getChapterVersion(ch.activeVersionId) : null;
    const body = version?.contentMd.trim() ?? '';
    totalWords += body.replace(/\s+/g, '').length;
    const pad = String(ch.chapterIndex).padStart(4, '0');
    const fileName = `chapters/${pad}-${stableSlug(ch.title)}.md`;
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
      body || `> 【细纲占位】${ch.outlineBrief}`
    ].join('\n');
    pushFile(fileName, `${header}\n`);
  }

  const zipBuf = buildZipArchive(entries);
  return {
    fileName: `${stableSlug(book.title, 50)}-git-mirror.zip`,
    mimeType: 'application/zip',
    contentBase64: zipBuf.toString('base64'),
    byteLength: zipBuf.byteLength,
    chapterCount: chapters.length,
    totalWords,
    format: 'md',
    volumeCount: volumes.length,
    fileCount: entries.length,
    isArchive: true,
    archiveEntries
  };
}
