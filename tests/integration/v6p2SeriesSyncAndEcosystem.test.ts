import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { GLOBAL_MIGRATIONS } from '@main/infra/db/migrations/globalMigrations';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { GlobalRepository } from '@main/infra/db/repositories/globalRepository';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { evaluateDeepSeekOffPeakWindow } from '@main/domain/pipeline/offPeakScheduler';
import { GeminiCacheManager } from '@main/infra/ai/geminiCacheManager';
import {
  linkBookToSeriesImpl,
  listSeriesImpl,
  syncEntitiesBetweenBooksImpl,
  upsertSeriesImpl
} from '@main/app/workspace/seriesService';
import { exportVolumeBatchJsonlImpl } from '@main/app/workspace/batchJobService';
import {
  exportAnfSkillPackImpl,
  importAnfSkillPackImpl
} from '@main/app/workspace/anfSkillPackService';
import {
  getWebDavConfigImpl,
  listWebDavRemoteFilesImpl,
  saveWebDavConfigImpl,
  testWebDavConnectionImpl,
  uploadBytesToWebDavImpl
} from '@main/app/workspace/webdavSyncService';
import { generateImageAssetImpl } from '@main/app/workspace/imageGenService';
import { updateCharacterRelationshipImpl } from '@main/app/workspace/characterOpsService';
import { extractNarrativeDnaZeroToken } from '@main/domain/style/narrativeDna';
import { buildOpmlOutline, buildPrintableBookHtml } from '@main/infra/formats/opmlAndPdfExporter';
import type { OpenedBookContext } from '@main/app/workspace/types';
import type { SecretVaultPort } from '@main/domain/ports';

const mockVault: SecretVaultPort = {
  isEncryptionAvailable: () => true,
  encrypt: (plain) => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
  decrypt: (cipher) => Buffer.from(cipher.replace(/^enc:/, ''), 'base64').toString('utf8')
};

function makeGlobalRepo() {
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, GLOBAL_MIGRATIONS);
  return { db, repo: new GlobalRepository(db, mockVault) };
}

function makeBookRepo(id: string, title: string) {
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  const repo = new BookRepository(db);
  repo.createBook({
    id,
    title,
    genrePreset: 'mystery',
    povMode: 'third_limited',
    targetTotalWords: 100_000,
    targetChapterWords: 3000,
    worldRulesJson: '{"rule":"禁术有代价"}',
    masterOutlineJson: '{}',
    masterOutlineStatus: 'approved',
    styleProfileJson: '{}'
  });
  return { db, repo };
}

describe('V6 P2: Series, Off-Peak, Gemini Cache, Batch JSONL, .anfskill, OPML/PDF, WebDAV & ImageGen', () => {
  it('edits the selected chapter without rewriting an inherited relationship or future snapshots', () => {
    const { db, repo } = makeBookRepo('book', '关系演进');
    try {
      for (const id of ['a', 'b', 'c']) {
        repo.upsertCharacter({
          id, name: id, roleTier: 'major', aliasesJson: '[]', coreCardV2Json: '{}',
          avatarPng: null, arcPlanJson: '{}', isActive: true
        });
      }
      const other = { targetId: 'c', label: '同僚', attitudeScore: 20, note: '同乡' };
      const original = repo.upsertCharacterSnapshot({
        id: 'early', characterId: 'a', effectiveChapterIndex: 1, location: '旧城', powerRealm: '凡人',
        physicalMentalStatus: '负伤', inventoryJson: '["铜秤"]', knownSecretsJson: '["暗号"]',
        permanentTraitsJson: '["旧伤"]', asymmetricBeliefsJson: '[]', isAlive: true, sourceChapterId: null,
        relationshipsJson: JSON.stringify([{ targetId: 'b', label: '死敌', attitudeScore: -80, note: '旧怨' }, other])
      });
      const future = repo.upsertCharacterSnapshot({
        ...original, id: 'future', effectiveChapterIndex: 7, location: '新城', relationshipsJson: '[]'
      });
      const edit = { bookId: 'book', fromCharacterId: 'a', toCharacterId: 'b', asOfChapterIndex: 4, label: '合作', attitudeScore: 30 };
      const changed = updateCharacterRelationshipImpl({ repo }, edit);
      expect(changed.effectiveChapterIndex).toBe(4);
      expect(changed.id).not.toBe(original.id);
      expect(changed).toMatchObject({ location: '旧城', inventoryJson: original.inventoryJson, permanentTraitsJson: original.permanentTraitsJson });
      expect(JSON.parse(changed.relationshipsJson)).toEqual([
        expect.objectContaining({ label: '合作', attitudeScore: 30, note: '旧怨' }), other
      ]);
      const second = updateCharacterRelationshipImpl({ repo }, { ...edit, attitudeScore: 45 });
      expect(second.id).toBe(changed.id);
      expect(JSON.parse(second.relationshipsJson)[0].attitudeScore).toBe(45);
      expect(repo.listCharacterSnapshots('a')).toEqual([original, second, future]);
      expect(() => updateCharacterRelationshipImpl({ repo }, { ...edit, toCharacterId: 'missing' })).toThrow();
      repo.upsertCharacterSnapshot({ ...future, relationshipsJson: '{broken' });
      expect(() => updateCharacterRelationshipImpl({ repo }, { ...edit, asOfChapterIndex: 8 })).toThrow();
      expect(repo.listCharacterSnapshots('a').at(-1)?.relationshipsJson).toBe('{broken');
    } finally {
      db.close();
    }
  });

  it('applies global migration v4, links Series books, and syncs entities across books with dedupe', () => {
    const g = makeGlobalRepo();
    const b1 = makeBookRepo('b-src', '雾都前传');
    const b2 = makeBookRepo('b-dst', '雾都正传');
    try {
      const series = upsertSeriesImpl(g.repo, { name: '雾都宇宙', description: '双部曲' });
      linkBookToSeriesImpl(g.repo, {
        seriesId: series.id,
        bookId: 'b-src',
        readingOrder: 1,
        roleLabel: '前传'
      });
      linkBookToSeriesImpl(g.repo, {
        seriesId: series.id,
        bookId: 'b-dst',
        readingOrder: 2,
        roleLabel: '主线'
      });
      const listed = listSeriesImpl(g.repo);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.books).toHaveLength(2);

      b1.repo.upsertCharacter({
        id: 'c1',
        name: '沈烬',
        aliasesJson: '[]',
        roleTier: 'protagonist',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });
      b1.repo.upsertLoreEntry({
        id: 'l1',
        category: 'item',
        title: '铜秤',
        keysJson: '["铜秤"]',
        secondaryKeysJson: '[]',
        content: '子夜校账。',
        constant: false,
        selective: false,
        insertionOrder: 10,
        tokenEstimate: 12,
        unlockedChapterIndex: 0,
        enabled: true
      });
      b2.repo.upsertCharacter({
        id: 'c-existing',
        name: '沈烬',
        aliasesJson: '[]',
        roleTier: 'protagonist',
        coreCardV2Json: '{}',
        avatarPng: null,
        arcPlanJson: '{}',
        isActive: true
      });

      const res = syncEntitiesBetweenBooksImpl({
        sourceCtx: { bookId: 'b-src', repo: b1.repo } as OpenedBookContext,
        targetCtx: { bookId: 'b-dst', repo: b2.repo } as OpenedBookContext
      });
      expect(res.syncedCharacters).toBe(0);
      expect(res.syncedLore).toBe(1);
      expect(res.skippedDuplicates).toBe(1);
      expect(b2.repo.listLoreEntries().map((l) => l.title)).toContain('铜秤');
    } finally {
      g.db.close();
      b1.db.close();
      b2.db.close();
    }
  });

  it('evaluates DeepSeek off-peak UTC window, manages Gemini cache TTL, and exports OpenAI/Gemini Batch JSONL', () => {
    const offPeakStatus = evaluateDeepSeekOffPeakWindow(Date.UTC(2026, 11, 29, 18, 0, 0));
    expect(offPeakStatus.isOffPeak).toBe(true);
    const stdStatus = evaluateDeepSeekOffPeakWindow(Date.UTC(2026, 11, 29, 8, 0, 0));
    expect(stdStatus.isOffPeak).toBe(false);

    const g = makeGlobalRepo();
    const b = makeBookRepo('b-batch', '长夜');
    const dir = mkdtempSync(join(tmpdir(), 'nf-batch-test-'));
    try {
      let nowMs = 1_000_000;
      const mgr = new GeminiCacheManager(g.repo, { nowMs: () => nowMs });
      mgr.registerCache({
        name: 'cachedContents/short',
        providerId: 'p1',
        model: 'gemini-2.5-pro',
        bookId: 'b-batch',
        tokenCount: 12000,
        ttlSeconds: 60
      });
      mgr.registerCache({
        name: 'cachedContents/long',
        providerId: 'p1',
        model: 'gemini-2.5-pro',
        bookId: 'b-batch',
        tokenCount: 20000,
        ttlSeconds: 3600
      });
      nowMs += 120_000;
      const cleaned = mgr.cleanupExpired();
      expect(cleaned.removedCount).toBe(1);
      expect(mgr.listActive('b-batch')).toHaveLength(1);

      const vol = b.repo.createVolume({
        id: 'v1',
        bookId: 'b-batch',
        volumeIndex: 1,
        title: '第一卷',
        arcGoal: '破晓',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: null
      });
      b.repo.createChapter({
        id: 'ch1',
        volumeId: vol.id,
        chapterIndex: 1,
        title: '残灯',
        outlineBrief: '发现旧信',
        foreshadowingActionsJson: JSON.stringify([{ action: 'plant', title: '缺角副牌', note: '[必现:副牌]' }]),
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
      const job = exportVolumeBatchJsonlImpl({
        ctx: { bookId: 'b-batch', dbPath: join(dir, 'novel.sqlite'), repo: b.repo } as OpenedBookContext,
        globalRepo: g.repo,
        bookId: 'b-batch',
        volumeId: vol.id,
        providerType: 'gemini'
      });
      expect(job.chapterCount).toBe(1);
      const rawLine = readFileSync(job.jsonlPath, 'utf8').trim();
      expect(JSON.parse(rawLine).key).toBe('ch-1-ch1');
      expect(JSON.parse(rawLine).request.contents[0].parts[0].text).toContain('正文须逐一写出原词：副牌');
    } finally {
      g.db.close();
      b.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('round-trips .anfskill ZIP archive, generates OPML/printable HTML, and falls back honestly for image generation', async () => {
    const g = makeGlobalRepo();
    try {
      const realPack = extractNarrativeDnaZeroToken({
        id: 'dna-1',
        name: '冷峻悬疑风',
        sourceTitle: '旧案录',
        genreHint: 'mystery',
        sourceText:
          '雨夜钟楼敲响第三声。沈烬按住冰冷的铜秤，低头盯着桌上那张残缺的借据。“这账不对。”他声音很低，“多出来的一两银子，是谁昨夜偷偷放进来的？”窗外灯影一晃，远处传来急促脚步声。',
        nowMs: Date.now()
      });
      const saved = g.repo.saveStyleSkillPack({
        id: realPack.id,
        name: realPack.name,
        sourceTitle: realPack.sourceTitle,
        genreHint: realPack.genreHint,
        packJson: JSON.stringify(realPack)
      });
      g.repo.setSetting('global_banned_ai_phrases', ['仿佛']);
      const exported = exportAnfSkillPackImpl({ globalRepo: g.repo, packId: saved.id });
      expect(exported.fileName.endsWith('.anfskill')).toBe(true);

      g.repo.deleteStyleSkillPack(saved.id);
      g.repo.setSetting('global_banned_ai_phrases', []);
      const imported = importAnfSkillPackImpl({
        globalRepo: g.repo,
        base64: exported.base64,
        mergeBannedPhrases: true
      });
      expect(imported.pack.name).toBe('冷峻悬疑风');
      expect(imported.mergedBannedPhrases).toBe(1);

      const opml = buildOpmlOutline({
        bookTitle: '雾都',
        volumes: [
          {
            volumeIndex: 1,
            title: '起雾',
            arcGoal: '立局',
            chapters: [{ chapterIndex: 1, title: '夜钟', outlineBrief: '钟声异常', contentMd: '正文内容。' }]
          }
        ]
      });
      expect(opml).toContain('<opml version="2.0">');
      expect(opml).toContain('第1章 夜钟');

      const html = buildPrintableBookHtml({
        bookTitle: '雾都',
        volumes: [
          {
            volumeIndex: 1,
            title: '起雾',
            arcGoal: '立局',
            chapters: [{ chapterIndex: 1, title: '夜钟', outlineBrief: '', contentMd: '正文内容。' }]
          }
        ]
      });
      expect(html).toContain('book-cover');
      expect(html).toContain('正文内容。');

      const img = await generateImageAssetImpl({
        globalRepo: g.repo,
        kind: 'cover',
        prompt: '雨夜灯塔',
        title: '雾都'
      });
      expect(img.usedFallback).toBe(true);
      expect(img.mimeType).toBe('image/svg+xml');
    } finally {
      g.db.close();
    }
  });

  it('encrypts WebDAV password and performs real PROPFIND/PUT against a local HTTP WebDAV server', async () => {
    const g = makeGlobalRepo();
    let storedBytes = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'PROPFIND' && req.headers.depth === '0') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end('<d:multistatus xmlns:d="DAV:" />');
        return;
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          storedBytes = Buffer.concat(chunks).length;
          res.writeHead(201);
          res.end();
        });
        return;
      }
      if (req.method === 'PROPFIND' && req.headers.depth === '1') {
        res.writeHead(207, { 'Content-Type': 'application/xml' });
        res.end(
          `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/nf/book-mirror.zip</d:href><d:propstat><d:prop><d:getcontentlength>${storedBytes}</d:getcontentlength></d:prop></d:propstat></d:response></d:multistatus>`
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    try {
      const meta = saveWebDavConfigImpl({
        globalRepo: g.repo,
        vault: mockVault,
        endpointUrl: `http://127.0.0.1:${addr.port}`,
        username: 'author',
        password: 'super-secret-password',
        remoteDir: '/nf',
        autoSyncEnabled: false
      });
      expect(meta.hasPassword).toBe(true);
      expect(getWebDavConfigImpl(g.repo).username).toBe('author');

      const testRes = await testWebDavConnectionImpl({ globalRepo: g.repo, vault: mockVault });
      expect(testRes.ok).toBe(true);

      const upRes = await uploadBytesToWebDavImpl({
        globalRepo: g.repo,
        vault: mockVault,
        fileName: 'book-mirror.zip',
        content: Buffer.from('PK-demo-archive')
      });
      expect(upRes.ok).toBe(true);
      expect(storedBytes).toBe(15);

      const files = await listWebDavRemoteFilesImpl({ globalRepo: g.repo, vault: mockVault });
      expect(files).toHaveLength(1);
      expect(files[0]!.name).toBe('book-mirror.zip');
    } finally {
      server.close();
      g.db.close();
    }
  });
});
