import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import {
  exportBookManuscript,
  exportGitMirrorArchive
} from '@main/infra/formats';

function readZipEntries(buf: Buffer): Array<{ name: string; data: Buffer }> {
  const out: Array<{ name: string; data: Buffer }> = [];
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? raw : inflateRawSync(raw);
    out.push({ name, data });
    offset = dataStart + compSize;
  }
  return out;
}

describe('V5 P3: Pure-TS DOCX export & Git plain-text mirror archive', () => {
  function seedBook() {
    const db = openSqliteDatabase(':memory:');
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);
    const book = repo.createBook({
      id: 'b-docx',
      title: '山海断剑',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100_000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'approved',
      styleProfileJson: '{}'
    });
    const vol = repo.createVolume({
      id: 'v1',
      bookId: book.id,
      volumeIndex: 1,
      title: '寒灯卷',
      arcGoal: '破局',
      outlineJson: '{}',
      outlineStatus: 'approved',
      summaryText: '',
      budgetLimitUsd: null
    });
    const ch = repo.createChapter({
      id: 'ch1',
      volumeId: vol.id,
      chapterIndex: 1,
      title: '雪夜<断秤>',
      outlineBrief: '开篇冲突',
      beatsJson: '[]',
      activeVersionId: null,
      status: 'finalized',
      summaryShort: '首章',
      wordCount: 50
    });
    const ver = repo.createChapterVersion({
      id: 'ver1',
      chapterId: ch.id,
      source: 'ai_initial',
      contentMd: '**风雪**压境，陆沉冷笑道：“债该清了 & 账要算。”',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: '{}'
    });
    repo.setActiveChapterVersion(ch.id, ver.id);
    repo.upsertCharacter({
      id: 'c1',
      name: '陆沉',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: new Uint8Array([1, 2, 3]),
      arcPlanJson: '{}',
      isActive: true
    });
    return { db, repo, book };
  }

  it('builds a valid OOXML .docx archive with escaped XML and Chinese text', () => {
    const { db, repo, book } = seedBook();
    try {
      const res = exportBookManuscript(repo, {
        bookId: book.id,
        format: 'docx',
        authorName: '测试作者'
      });
      expect(res.format).toBe('docx');
      expect(res.fileName.endsWith('.docx')).toBe(true);
      expect(res.mimeType).toContain('wordprocessingml.document');

      const entries = readZipEntries(Buffer.from(res.contentBase64, 'base64'));
      const names = entries.map((e) => e.name);
      expect(names).toContain('[Content_Types].xml');
      expect(names).toContain('_rels/.rels');
      expect(names).toContain('word/document.xml');
      expect(names).toContain('word/styles.xml');
      expect(names).toContain('word/_rels/document.xml.rels');

      const docXml = entries
        .find((e) => e.name === 'word/document.xml')!
        .data.toString('utf8');
      expect(docXml).toContain('山海断剑');
      expect(docXml).toContain('雪夜&lt;断秤&gt;');
      expect(docXml).toContain('债该清了 &amp; 账要算。');
    } finally {
      db.close();
    }
  });

  it('exports deterministic Git-friendly plain-text mirror archive without binary avatars', () => {
    const { db, repo, book } = seedBook();
    try {
      const res = exportGitMirrorArchive(repo, book.id);
      expect(res.isArchive).toBe(true);
      expect(res.fileName).toContain('git-mirror.zip');

      const entries = readZipEntries(Buffer.from(res.contentBase64, 'base64'));
      const names = entries.map((e) => e.name);
      expect(names).toContain('README.md');
      expect(names).toContain('book.json');
      expect(names).toContain('codex/characters.json');
      expect(names).toContain('codex/lore.json');
      expect(names).toContain('codex/unique_items.json');
      expect(names.some((n) => n.startsWith('chapters/0001-'))).toBe(true);

      const charsJson = entries
        .find((e) => e.name === 'codex/characters.json')!
        .data.toString('utf8');
      expect(charsJson).not.toContain('avatarPng');
      expect(charsJson).toContain('陆沉');
    } finally {
      db.close();
    }
  });
});
