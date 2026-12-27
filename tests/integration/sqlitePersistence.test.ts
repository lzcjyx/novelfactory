import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AiProviderAdapterPort } from '@main/domain/ports';
import { ProviderConfigInputSchema } from '@shared/contracts/ai';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import { RetryPolicy } from '@main/infra/ai/retryPolicy';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  getSchemaVersion,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import {
  ElectronSecretVault,
  type SafeStorageBackend
} from '@main/infra/security/secretVault';

function createTestSafeStorage(): SafeStorageBackend {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) =>
      Buffer.from(`VAULT::${plainText}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf8');
      if (!text.startsWith('VAULT::')) {
        throw new Error('Invalid cipher');
      }
      return text.slice(7);
    }
  };
}

describe('Phase 1 SQLite & AI Gateway Integration', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'novel-factory-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('initializes global.sqlite with WAL, FK, encrypted keys, routing, and usage logs', async () => {
    const dir = makeTempDir();
    const db = openSqliteDatabase(join(dir, 'global.sqlite'));
    openDbs.push(db);

    const appliedFirst = runSqliteMigrations(db, GLOBAL_MIGRATIONS);
    expect(appliedFirst).toHaveLength(GLOBAL_MIGRATIONS.length);
    const appliedSecond = runSqliteMigrations(db, GLOBAL_MIGRATIONS);
    expect(appliedSecond).toHaveLength(0);
    expect(getSchemaVersion(db)).toBe(GLOBAL_MIGRATIONS.length);

    const journalMode = db.pragma('journal_mode', { simple: true });
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    expect(String(journalMode).toLowerCase()).toBe('wal');
    expect(foreignKeys).toBe(1);

    const vault = new ElectronSecretVault(createTestSafeStorage());
    const globalRepo = new GlobalRepository(db, vault);

    const fakeSecret = 'sk-deepseek-integration-key-123456';
    const savedMeta = globalRepo.saveProvider({
      id: 'deepseek-main',
      name: 'DeepSeek Official',
      providerType: 'deepseek',
      apiKey: fakeSecret
    });

    expect(savedMeta.hasApiKey).toBe(true);
    expect(savedMeta.apiKeyMasked).toBe('sk-***3456');

    // Inspect raw database column directly to prove plaintext never reaches SQLite.
    const rawRow = db
      .prepare<[string], { encrypted_api_key: string | null }>(
        'SELECT encrypted_api_key FROM ai_providers WHERE id = ?'
      )
      .get('deepseek-main');
    expect(rawRow?.encrypted_api_key).toMatch(/^dpapi:v1:/);
    expect(rawRow?.encrypted_api_key).not.toContain(fakeSecret);

    // Updating provider metadata without apiKey preserves encrypted key.
    globalRepo.saveProvider({
      id: 'deepseek-main',
      name: 'DeepSeek Official (Updated)',
      providerType: 'deepseek',
      timeoutMs: 90_000
    });
    expect(globalRepo.getDecryptedProvider('deepseek-main')?.apiKey).toBe(
      fakeSecret
    );

    globalRepo.upsertAgentRoute({
      role: 'writer',
      primary: {
        providerId: 'deepseek-main',
        model: 'deepseek-chat',
        temperature: 0.75
      }
    });

    const mockAdapter: AiProviderAdapterPort = {
      supports: (type) => type === 'deepseek',
      async generateText(provider, binding) {
        expect(provider.apiKey).toBe(fakeSecret);
        return {
          text: '长夜尽头，微光初现。',
          model: binding.model,
          providerId: provider.id,
          usage: {
            promptTokens: 1000,
            completionTokens: 2000,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 3000
          },
          // Calculate using GlobalRepository pricing table:
          // 1000 * 0.27/1M + 2000 * 1.1/1M = 0.00027 + 0.0022 = 0.00247
          costUsd: 0.00247
        };
      },
      async *generateStream() {
        throw new Error('unused');
      },
      async generateStructuredJson() {
        throw new Error('unused');
      },
      async embedContent() {
        throw new Error('unused');
      }
    };

    const router = ModelRouter.fromGlobalRepository(globalRepo, {
      adapters: [mockAdapter],
      retryPolicy: new RetryPolicy({ maxRetries: 0 })
    });

    const generated = await router.generateTextForRole('writer', {
      userPrompt: '续写下一段',
      metadata: { bookId: 'book-1', chapterId: 'ch-1' }
    });
    expect(generated.text).toBe('长夜尽头，微光初现。');

    const summary = globalRepo.getUsageSummary({ bookId: 'book-1' });
    expect(summary.totalCalls).toBe(1);
    expect(summary.totalTokens).toBe(3000);
    expect(summary.totalCostUsd).toBeCloseTo(0.00247, 6);

    // Clearing apiKey with null removes ciphertext cleanly and validates via Zod.
    const parsedClearInput = ProviderConfigInputSchema.parse({
      id: 'deepseek-main',
      name: 'DeepSeek Official',
      providerType: 'deepseek',
      apiKey: null
    });
    expect(parsedClearInput.apiKey).toBeNull();
    const cleared = globalRepo.saveProvider(parsedClearInput);
    expect(cleared.hasApiKey).toBe(false);
    expect(globalRepo.getDecryptedProvider('deepseek-main')?.apiKey).toBeNull();

    // Seeded SPEC models (including gemini-2.5-pro) & case-insensitive wildcard pricing.
    const g25Pro = globalRepo.getPricing('gemini', 'Gemini-2.5-Pro');
    expect(g25Pro.inputPerMillionUsd).toBeGreaterThan(0);
    globalRepo.upsertPricing('siliconflow', 'Pro/deepseek-*', {
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 1.2,
      cachedInputPerMillionUsd: 0.1
    });
    expect(
      globalRepo.getPricing('siliconflow', 'Pro/DeepSeek-V3').outputPerMillionUsd
    ).toBe(1.2);
  });

  it('creates all novel.sqlite tables + FTS5, enforces transactions/FK constraints, snapshots, and vector blobs', () => {
    const dir = makeTempDir();
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);

    runSqliteMigrations(db, BOOK_MIGRATIONS);

    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC"
      )
      .all()
      .map((row) => row.name);

    for (const expectedTable of [
      'arc_chunk_summaries',
      'books',
      'chapter_versions',
      'chapters',
      'character_snapshots',
      'characters',
      'foreshadowing_ledger',
      'lore_entries',
      'memory_chunks',
      'memory_chunks_fts',
      'pipeline_runs',
      'schema_migrations',
      'timeline_events',
      'volumes'
    ]) {
      expect(tables).toContain(expectedTable);
    }

    const repo = new BookRepository(db, { nowMs: () => 1_766_000_000_000 });

    // 1. Rollback atomicity test: mid-transaction failure must leave zero rows.
    expect(() =>
      repo.transaction(() => {
        repo.createBook({
          id: 'book-rollback',
          title: '临时失败书',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 500_000,
          targetChapterWords: 3000,
          worldRulesJson: '{}',
          masterOutlineJson: '{}',
          masterOutlineStatus: 'draft',
          styleProfileJson: '{}'
        });
        throw new Error('Simulated crash mid-transaction');
      })
    ).toThrow('Simulated crash mid-transaction');
    expect(repo.getBook('book-rollback')).toBeNull();

    // 2. Foreign key constraint enforcement.
    expect(() =>
      repo.createVolume({
        id: 'vol-orphan',
        bookId: 'non-existent-book',
        volumeIndex: 1,
        title: '孤立卷',
        arcGoal: 'test',
        outlineJson: '{}',
        outlineStatus: 'draft',
        summaryText: '',
        budgetLimitUsd: null
      })
    ).toThrow();

    // 3. Atomic multi-entity creation: book + volume + chapter + version + active pointer.
    repo.transaction(() => {
      repo.createBook({
        id: 'book-1',
        title: '星海问道录',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 1_000_000,
        targetChapterWords: 3000,
        worldRulesJson: '{"hard_taboos":["灵气不可无中生有"]}',
        masterOutlineJson: '{"logline":"少年踏碎古宗枷锁"}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });

      repo.createVolume({
        id: 'vol-1',
        bookId: 'book-1',
        volumeIndex: 1,
        title: '第一卷 青石微末',
        arcGoal: '逃出矿脉并觉醒古剑',
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: 5.0
      });

      repo.createChapter({
        id: 'ch-1',
        volumeId: 'vol-1',
        chapterIndex: 1,
        title: '矿井残剑',
        outlineBrief: '林渊在矿底拾得黑铁残剑。',
        beatsJson: '[]',
        activeVersionId: null,
        status: 'approved',
        summaryShort: '',
        wordCount: 0
      });

      const v1 = repo.createChapterVersion({
        id: 'ver-1',
        chapterId: 'ch-1',
        source: 'ai_initial',
        contentMd: '矿洞深处潮湿阴冷，林渊握紧了手中的黑铁残剑。',
        contextManifestJson: '{"p0": 120}',
        criticReportJson: null,
        modelUsed: 'deepseek-chat',
        tokenUsageJson: '{"totalTokens": 500}'
      });

      expect(v1.versionNo).toBe(1);
      repo.setActiveChapterVersion('ch-1', 'ver-1');
    });

    const chapter = repo.getChapter('ch-1');
    expect(chapter?.activeVersionId).toBe('ver-1');
    expect(chapter?.wordCount).toBe(22);

    // 4. Character snapshots temporal query (< chapterIndex).
    repo.upsertCharacter({
      id: 'char-linyuan',
      name: '林渊',
      aliasesJson: '["林师弟"]',
      roleTier: 'protagonist',
      coreCardV2Json: '{"spec":"chara_card_v2","spec_version":"2.0"}',
      avatarPng: new Uint8Array([137, 80, 78, 71]),
      arcPlanJson: '{}',
      isActive: true
    });

    repo.upsertCharacterSnapshot({
      id: 'snap-0',
      characterId: 'char-linyuan',
      effectiveChapterIndex: 0,
      location: '青石矿区',
      powerRealm: '炼气一层',
      physicalMentalStatus: '健康',
      inventoryJson: '["破旧矿镐"]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });

    repo.upsertCharacterSnapshot({
      id: 'snap-30',
      characterId: 'char-linyuan',
      effectiveChapterIndex: 30,
      location: '玄霄外门',
      powerRealm: '筑基初期',
      physicalMentalStatus: '左肩旧伤',
      inventoryJson: '["黑铁残剑","传讯玉简"]',
      relationshipsJson: '[]',
      knownSecretsJson: '["宗主与魔道勾结"]',
      isAlive: true,
      sourceChapterId: null
    });

    const beforeCh1 = repo.getLatestSnapshotBeforeChapter('char-linyuan', 1);
    expect(beforeCh1?.powerRealm).toBe('炼气一层');
    const beforeCh280 = repo.getLatestSnapshotBeforeChapter('char-linyuan', 280);
    expect(beforeCh280?.powerRealm).toBe('筑基初期');
    expect(beforeCh280?.location).toBe('玄霄外门');

    // Updating an existing snapshot on (character_id, effective_chapter_index) preserves id & createdAt.
    const updatedSnap30 = repo.upsertCharacterSnapshot({
      id: 'ignored-new-id',
      characterId: 'char-linyuan',
      effectiveChapterIndex: 30,
      location: '内门演武场',
      powerRealm: '筑基中期',
      physicalMentalStatus: '痊愈',
      inventoryJson: '["黑铁残剑","传讯玉简"]',
      relationshipsJson: '[]',
      knownSecretsJson: '["宗主与魔道勾结"]',
      isAlive: true,
      sourceChapterId: null
    });
    expect(updatedSnap30.id).toBe('snap-30');
    expect(updatedSnap30.createdAt).toBe(beforeCh280?.createdAt);
    expect(updatedSnap30.powerRealm).toBe('筑基中期');

    // 5. FTS5 search + Float32Array vector storage round-trip.
    const embeddingBytes = new Uint8Array(new Float32Array([0.25, -0.5, 0.75]).buffer);
    repo.upsertMemoryChunk({
      id: 'chunk-1',
      sourceType: 'chapter_prose',
      sourceId: 'ch-1',
      chapterIndex: 1,
      chunkText: '林渊在矿底发现黑铁残剑并藏入袖中',
      segmentedTokens: '林渊 矿底 发现 黑铁 残剑',
      embeddingModel: 'gemini-embedding-001',
      embeddingDim: 3,
      embeddingBlob: embeddingBytes
    });

    const hits = repo.searchMemoryChunksFts('黑铁 残剑', 10);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.chunkId).toBe('chunk-1');
    expect(repo.searchMemoryChunksFts('', 10)).toEqual([]);
    expect(repo.searchMemoryChunksFts('矿底:残剑-test', 10)).toEqual([]);
    // Malformed / standalone FTS5 operators must never throw syntax errors.
    expect(repo.searchMemoryChunksFts('OR', 10)).toEqual([]);
    expect(repo.searchMemoryChunksFts('AND', 10)).toEqual([]);
    expect(repo.searchMemoryChunksFts('NOT', 10)).toEqual([]);
    expect(repo.searchMemoryChunksFts('黑铁 OR', 10)).toHaveLength(1);
    expect(repo.searchMemoryChunksFts('AND 残剑', 10)).toHaveLength(1);
    expect(repo.searchMemoryChunksFts('NOT 黑铁', 10)).toHaveLength(1);
    expect(repo.searchMemoryChunksFts('黑铁 AND OR 残剑', 10)).toHaveLength(1);
    expect(repo.searchMemoryChunksFts('黑铁 NOT 不存在', 10)).toHaveLength(1);
    expect(repo.searchMemoryChunksFts('不存在 OR 残剑', 10)).toHaveLength(1);

    const loadedChunk = repo.getMemoryChunk('chunk-1');
    expect(loadedChunk?.embeddingDim).toBe(3);
    const loadedFloats = new Float32Array(
      loadedChunk!.embeddingBlob!.buffer,
      loadedChunk!.embeddingBlob!.byteOffset,
      3
    );
    expect(loadedFloats[0]).toBeCloseTo(0.25, 5);
    expect(loadedFloats[1]).toBeCloseTo(-0.5, 5);
    expect(loadedFloats[2]).toBeCloseTo(0.75, 5);

    // 6. PipelineRun checkpoint persistence.
    const run = repo.upsertPipelineRun({
      id: 'run-1',
      volumeId: 'vol-1',
      startChapterIndex: 1,
      endChapterIndex: 10,
      currentChapterIndex: 4,
      currentStage: 'critic',
      status: 'paused_critic',
      pauseReason: 'OOC check failed',
      retryCount: 1,
      spentUsd: 0.42
    });
    expect(run.currentStage).toBe('critic');
    expect(repo.getPipelineRun('run-1')?.status).toBe('paused_critic');

    // 7. Cascade delete removes child volumes, chapters, and versions cleanly.
    db.prepare<[string]>('DELETE FROM books WHERE id = ?').run('book-1');
    expect(repo.listVolumes('book-1')).toHaveLength(0);
    expect(repo.getChapter('ch-1')).toBeNull();
    expect(repo.getChapterVersion('ver-1')).toBeNull();
  });

  it('seeds missing default pricing rows without overwriting user-edited prices', () => {
    const dir = makeTempDir();
    const db = openSqliteDatabase(join(dir, 'global.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, GLOBAL_MIGRATIONS);

    const vault = new ElectronSecretVault(createTestSafeStorage());
    const globalRepo = new GlobalRepository(db, vault);

    // Simulate an older DB missing deepseek-flash and BAAI/bge-m3, with custom deepseek-v4-pro rate
    db.prepare(
      "DELETE FROM model_pricing WHERE (provider_type = 'deepseek' AND model_pattern = 'deepseek-flash') OR (provider_type = 'siliconflow' AND model_pattern = 'BAAI/bge-m3')"
    ).run();
    globalRepo.upsertPricing('deepseek', 'deepseek-v4-pro', {
      inputPerMillionUsd: 9.99,
      outputPerMillionUsd: 19.99,
      cachedInputPerMillionUsd: 1.11
    });

    const inserted = globalRepo.ensureDefaultPricingSeeded();
    expect(inserted).toBe(2);
    expect(globalRepo.getPricing('deepseek', 'deepseek-flash').inputPerMillionUsd).toBe(0.3);
    expect(globalRepo.getPricing('siliconflow', 'BAAI/bge-m3').inputPerMillionUsd).toBe(0);
    // User-edited rate must NOT be overwritten
    expect(globalRepo.getPricing('deepseek', 'deepseek-v4-pro').inputPerMillionUsd).toBe(9.99);
    // Idempotent second run
    expect(globalRepo.ensureDefaultPricingSeeded()).toBe(0);
  });
});
