import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LlmBaseRequest,
  LlmClientPort,
  LlmStreamEvent,
  LlmStructuredJsonRequest,
  LlmStructuredJsonResponse,
  LlmTextResponse
} from '@main/domain/ports';
import { RollingReplanner, StateExtractor } from '@main/domain/pipeline';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { HybridRetriever } from '@main/infra/retrieval';
import { parseCharaCardV2Json } from '@main/infra/formats/charaCardV2';
import type { ModelRouter } from '@main/infra/ai/modelRouter';

const ZERO_USAGE = {
  promptTokens: 120,
  completionTokens: 80,
  reasoningTokens: 0,
  cachedTokens: 0,
  totalTokens: 200
};

function createFakeLlm(handlers: {
  onJson: (
    role: string,
    req: LlmStructuredJsonRequest<unknown>
  ) => Promise<LlmStructuredJsonResponse<unknown>>;
  onText?: (role: string, req: LlmBaseRequest) => Promise<LlmTextResponse>;
}): LlmClientPort {
  return {
    async generateTextForRole(role, req) {
      if (!handlers.onText) {
        throw new Error(`Unexpected text call for role ${role}`);
      }
      return handlers.onText(role, req);
    },
    async generateStructuredJsonForRole(role, req) {
      const res = await handlers.onJson(role, req as LlmStructuredJsonRequest<unknown>);
      return {
        ...res,
        data: req.schema.parse(res.data)
      };
    },
    generateStreamForRole(role): AsyncIterable<LlmStreamEvent> {
      throw new Error(`Unexpected stream call for role ${role}`);
    }
  };
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('Draft Character Extraction, Lore Review Queue & Rolling Replanning', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];
  const managers: BookWorkspaceManager[] = [];

  afterEach(() => {
    while (managers.length > 0) {
      managers.pop()!.closeAll();
    }
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createWorkspace(fakeLlm?: LlmClientPort) {
    const rootDir = mkdtempSync(join(tmpdir(), 'nf-boost-'));
    tempDirs.push(rootDir);
    const globalDbPath = join(rootDir, 'global.sqlite');
    const globalDb = openSqliteDatabase(globalDbPath);
    openDbs.push(globalDb);
    runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
    const globalRepo = new GlobalRepository(globalDb, {
      isEncryptionAvailable: () => false,
      encrypt: (v) => v,
      decrypt: (v) => v
    });
    const modelRouter = (fakeLlm ?? {
      generateTextForRole: vi.fn(),
      generateStructuredJsonForRole: vi.fn(),
      generateStreamForRole: vi.fn()
    }) as unknown as ModelRouter;
    const manager = new BookWorkspaceManager({
      booksRootDir: join(rootDir, 'books'),
      userDataDir: rootDir,
      globalDbPath,
      globalRepo,
      modelRouter
    });
    managers.push(manager);
    const state = manager.createBook({
      title: '测试长篇',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 200_000,
      targetChapterWords: 3000
    });
    const ctx = manager.ensureOpened(state.book.id);
    return { manager, ctx, book: state.book };
  }

  it('keeps src/main/domain free of forbidden infra/app/electron/sdk imports', () => {
    const domainDir = resolve(process.cwd(), 'src/main/domain');
    const files = collectTsFiles(domainDir);
    const forbidden = [
      /from\s+['"]electron['"]/,
      /from\s+['"]better-sqlite3['"]/,
      /from\s+['"]@google\/genai['"]/,
      /from\s+['"]openai['"]/,
      /from\s+['"]@main\/infra/,
      /from\s+['"]@main\/app/
    ];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbidden) {
        expect(content, `${file} matched forbidden import ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it('upgrades a v2 book database cleanly to v3 without losing existing characters or lore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nf-mig-v3-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);

    runSqliteMigrations(db, BOOK_MIGRATIONS.slice(0, 2));
    const repo = new BookRepository(db);
    repo.createBook({
      id: 'b1',
      title: '旧版书',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 100_000,
      targetChapterWords: 3000,
      worldRulesJson: '{}',
      masterOutlineJson: '{}',
      masterOutlineStatus: 'draft',
      styleProfileJson: '{}'
    });
    db.prepare(
      `INSERT INTO characters (
        id, name, aliases_json, role_tier, core_card_v2_json,
        avatar_png, arc_plan_json, is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('c1', '旧角色', '[]', 'protagonist', '{}', null, '{}', 1, 1000, 1000);

    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const chars = repo.listCharacters();
    expect(chars).toHaveLength(1);
    expect(chars[0]?.isDraft).toBe(false);
    expect(chars[0]?.sourceChapterIndex).toBeNull();
    expect(repo.listLoreCandidates()).toEqual([]);
    expect(repo.listReplanProposals()).toEqual([]);
  });

  it('auto-extracts deduplicated draft character cards with temp_id linking, delta merging, atomic rollback, and promote/delete lifecycle', async () => {
    const { manager, ctx, book } = createWorkspace();
    const { repo } = ctx;
    const volume = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch1 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '风起黑市',
      outlineBrief: '陆青初入黑市遇到林伯与周七。'
    });
    const ver1 = repo.createChapterVersion({
      id: 'v-1',
      chapterId: ch1.id,
      source: 'ai_initial',
      contentMd: '陆青在黑市遇见独眼林伯与少年周七。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(ZERO_USAGE)
    });
    repo.upsertCharacter({
      id: 'char-hero',
      name: '陆青',
      aliasesJson: JSON.stringify(['阿青']),
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-hero-0',
      characterId: 'char-hero',
      effectiveChapterIndex: 0,
      location: '山脚',
      powerRealm: '炼气一层',
      physicalMentalStatus: '正常',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });

    const extractorLlm = createFakeLlm({
      async onJson() {
        return {
          data: {
            chapter_summary_short: '陆青结识黑市掌柜林伯与暗哨周七。',
            timeline_event: {
              story_time_label: '第1日 夜',
              location: '青崖黑市',
              event_summary: '黑市交易遇袭后结盟。',
              participant_character_ids: ['char-hero', 'new_linbo', 'new_zhouqi', 'unknown_x']
            },
            new_characters: [
              {
                temp_id: 'new_linbo',
                name: '林伯',
                aliases: ['老林', '林伯'],
                role_tier: 'supporting',
                description: '黑市旧物摊主，左眼覆黑布。',
                personality: '老练谨慎',
                speech_style: '慢条斯理',
                initial_location: '青崖黑市',
                initial_power_realm: '炼气三层',
                physical_mental_status: '左眼失明',
                inventory: ['铜铃'],
                known_secrets: ['认得青铜残片'],
                is_alive: true,
                relationships: [
                  {
                    target_character_id: 'char-hero',
                    attitude_delta: 20,
                    new_label: '交易客',
                    reason: '初次交易'
                  },
                  {
                    target_character_id: 'new_zhouqi',
                    attitude_delta: 40,
                    new_label: '照拂',
                    reason: '旧识'
                  }
                ]
              },
              {
                temp_id: 'new_zhouqi',
                name: '周七',
                aliases: [],
                role_tier: 'supporting',
                description: '黑市消息贩子。',
                initial_location: '青崖黑市',
                inventory: ['竹哨'],
                relationships: [
                  {
                    target_character_id: 'new_linbo',
                    attitude_delta: 35,
                    new_label: '依靠',
                    reason: '受林伯照拂'
                  }
                ]
              },
              // Duplicate by name inside batch
              {
                temp_id: 'new_linbo_dup',
                name: '林伯',
                description: '重复项'
              },
              // Duplicate against existing character name & alias
              {
                temp_id: 'dup_hero',
                name: '陆青',
                description: '不应重复创建'
              },
              {
                temp_id: 'dup_alias',
                name: '阿青',
                description: '按别名命中已有主角'
              }
            ],
            character_deltas: [
              {
                character_id: 'new_zhouqi',
                physical_mental_status: '右臂擦伤',
                inventory_add: ['旧地图'],
                newly_learned_secrets: ['黑市将在子时封门']
              },
              {
                character_id: 'ghost-char-id',
                location: '虚空'
              }
            ],
            foreshadowing_updates: [
              {
                action: 'plant',
                title: '林伯左眼旧伤',
                description: '与十年前矿难有关',
                importance: 'sub_plot',
                related_character_ids: ['new_linbo', 'dup_alias']
              }
            ],
            new_lore_candidates: []
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.005
        };
      }
    });

    const extractor = new StateExtractor(extractorLlm, { chunkBuilder: ctx.retriever });

    // Simulated transaction error rolls back draft characters too
    await expect(
      extractor.extractAndCommit({
        repo,
        book,
        volume,
        chapter: ch1,
        versionId: ver1.id,
        finalProse: ver1.contentMd,
        enableVolumeSummary: false,
        onCommitInTransaction: () => {
          throw new Error('BOOM');
        }
      })
    ).rejects.toThrow('BOOM');
    expect(repo.listCharacters()).toHaveLength(1);

    const out = await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: ver1.id,
      finalProse: ver1.contentMd,
      enableVolumeSummary: false
    });

    expect(out.createdDraftCharacterCount).toBe(2);
    expect(out.skippedReferences.some((r) => r.includes('ghost-char-id'))).toBe(true);

    const chars = repo.listCharacters();
    expect(chars).toHaveLength(3);
    const linbo = chars.find((c) => c.name === '林伯')!;
    const zhouqi = chars.find((c) => c.name === '周七')!;
    expect(linbo.isDraft).toBe(true);
    expect(linbo.sourceChapterIndex).toBe(1);
    expect(JSON.parse(linbo.aliasesJson)).toEqual(['老林']);
    const linboV2 = parseCharaCardV2Json(JSON.parse(linbo.coreCardV2Json));
    expect(linboV2.data.tags).toContain('auto_draft');

    // Cross-chapter-batch temp_id relationships resolved to real UUIDs
    const linboSnap = repo.getLatestSnapshotBeforeChapter(linbo.id, 2)!;
    expect(linboSnap.location).toBe('青崖黑市');
    const linboRels = JSON.parse(linboSnap.relationshipsJson) as Array<{ targetId: string }>;
    expect(linboRels.map((r) => r.targetId).sort()).toEqual(['char-hero', zhouqi.id].sort());

    // Initial state + character_deltas merged cleanly for 周七
    const zhouqiSnap = repo.getLatestSnapshotBeforeChapter(zhouqi.id, 2)!;
    expect(zhouqiSnap.location).toBe('青崖黑市');
    expect(zhouqiSnap.physicalMentalStatus).toBe('右臂擦伤');
    expect(JSON.parse(zhouqiSnap.inventoryJson)).toEqual(['竹哨', '旧地图']);
    expect(JSON.parse(zhouqiSnap.knownSecretsJson)).toEqual(['黑市将在子时封门']);

    // Timeline participants & foreshadowing links resolved (and duplicate alias mapped to hero)
    const ev = repo.listTimelineEvents()[0]!;
    expect(JSON.parse(ev.participantsJson).sort()).toEqual(
      ['char-hero', linbo.id, zhouqi.id].sort()
    );
    const fs = repo.listForeshadowing()[0]!;
    expect(JSON.parse(fs.relatedCharacterIdsJson).sort()).toEqual(
      ['char-hero', linbo.id].sort()
    );

    // Editing a draft card without explicit isDraft preserves isDraft=true
    const edited = manager.upsertCharacter({
      bookId: book.id,
      id: linbo.id,
      name: '林伯',
      aliasesJson: linbo.aliasesJson,
      roleTier: 'major',
      coreCardV2Json: linbo.coreCardV2Json,
      arcPlanJson: '{}',
      isActive: true
    });
    expect(edited.isDraft).toBe(true);

    // Promote 林伯 -> becomes formal card and cannot be deleted via deleteCharacterDraft
    const promoted = manager.promoteCharacterDraft({
      bookId: book.id,
      characterId: linbo.id
    });
    expect(promoted.isDraft).toBe(false);
    expect(parseCharaCardV2Json(JSON.parse(promoted.coreCardV2Json)).data.tags).not.toContain(
      'auto_draft'
    );
    expect(() =>
      manager.deleteCharacterDraft({ bookId: book.id, characterId: linbo.id })
    ).toThrow(/正式角色卡/);

    // Rollback to ch 2 removes draft chars from ch >= 2, keeps ch 1 draft & formal cards
    const draftCh2 = repo.upsertCharacter({
      id: 'draft-ch2',
      name: '秦二',
      aliasesJson: '[]',
      roleTier: 'supporting',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      isDraft: true,
      sourceChapterIndex: 2
    });
    expect(draftCh2.isDraft).toBe(true);
    // Attach private lore + indexed memory chunk owned by draft-ch2 at chapter 1 (< rollback target 2)
    repo.upsertLoreEntry({
      id: 'draft-ch2-lore',
      category: 'item',
      title: '秦二旧印',
      keysJson: '["旧印"]',
      secondaryKeysJson: '[]',
      content: '草稿角色私有词条',
      constant: false,
      selective: true,
      insertionOrder: 50,
      tokenEstimate: 8,
      unlockedChapterIndex: 1,
      enabled: true,
      ownerCharacterId: draftCh2.id
    });
    repo.upsertMemoryChunk({
      id: 'lore:draft-ch2-lore:0',
      sourceType: 'lore',
      sourceId: 'draft-ch2-lore',
      chapterIndex: 1,
      chunkText: '秦二旧印 草稿角色私有词条',
      segmentedTokens: '秦二 旧印 草稿',
      embeddingModel: null,
      embeddingDim: null,
      embeddingBlob: null
    });

    const rb = manager.rollbackToChapter({ bookId: book.id, targetChapterIndex: 2 });
    expect(rb.deletedDraftCharacters).toBe(1);
    expect(repo.getCharacter('draft-ch2')).toBeNull();
    expect(repo.listMemoryChunks().some((m) => m.sourceId === 'draft-ch2-lore')).toBe(false);
    expect(repo.searchMemoryChunksFts('秦二', 5)).toEqual([]);
    expect(repo.getCharacter(zhouqi.id)).not.toBeNull();
    expect(repo.getCharacter(linbo.id)).not.toBeNull();

    // Delete unpromoted draft card cleanly
    const delRes = manager.deleteCharacterDraft({
      bookId: book.id,
      characterId: zhouqi.id
    });
    expect(delRes.deletedCharacterId).toBe(zhouqi.id);
    expect(repo.getCharacter(zhouqi.id)).toBeNull();
  });

  it('queues new lore candidates for human approval, indexes on approve, prevents duplicates, and respects rejection on re-extract', async () => {
    const { manager, ctx, book } = createWorkspace();
    const { repo } = ctx;
    const volume = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch1 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '初入黑市',
      outlineBrief: '介绍黑市规则与残碑。'
    });
    const ver1 = repo.createChapterVersion({
      id: 'v-1',
      chapterId: ch1.id,
      source: 'ai_initial',
      contentMd: '黑市夜间禁止动武，深处立着一面裂纹石碑。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(ZERO_USAGE)
    });
    await manager.upsertLoreEntry({
      bookId: book.id,
      category: 'rule',
      title: '既有铁律',
      keysJson: '["铁律"]',
      secondaryKeysJson: '[]',
      content: '已有词条内容',
      constant: false,
      selective: true,
      insertionOrder: 100,
      unlockedChapterIndex: 0,
      enabled: true
    });

    const extractorLlm = createFakeLlm({
      async onJson() {
        return {
          data: {
            chapter_summary_short: '陆青探查黑市规矩与裂纹石碑。',
            timeline_event: {
              story_time_label: '第1日 夜',
              location: '黑市',
              event_summary: '得知黑市规矩',
              participant_character_ids: []
            },
            new_characters: [],
            character_deltas: [],
            foreshadowing_updates: [],
            new_lore_candidates: [
              {
                category: 'rule',
                title: '既有铁律',
                keys: ['铁律'],
                content: '重复已有正式词条应忽略'
              },
              {
                category: 'rule',
                title: '黑市禁武令',
                keys: ['禁武令', '黑市'],
                content: '入夜后不得私斗。'
              },
              {
                category: 'rule',
                title: '黑市禁武令',
                keys: ['禁武令'],
                content: '同批重复应去重'
              },
              {
                category: 'item',
                title: '幻觉临时碗',
                keys: ['破碗'],
                content: '临时描写不应入正式书。'
              },
              {
                category: 'location',
                title: '裂纹石碑',
                keys: ['石碑'],
                content: '刻有古篆的残碑。'
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.002
        };
      }
    });

    const retriever = new HybridRetriever(repo);
    const extractor = new StateExtractor(extractorLlm, { chunkBuilder: retriever });
    const out = await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: ver1.id,
      finalProse: ver1.contentMd,
      enableVolumeSummary: false
    });

    expect(out.createdLoreCount).toBe(0);
    expect(out.createdLoreCandidateCount).toBe(3);
    expect(repo.listLoreEntries()).toHaveLength(1);
    expect(repo.searchMemoryChunksFts('黑市禁武令', 10)).toEqual([]);

    const candidates = manager.listLoreCandidates({ bookId: book.id, status: 'pending' });
    expect(candidates).toHaveLength(3);

    const ruleCand = candidates.find((c) => c.title === '黑市禁武令')!;
    const hallucCand = candidates.find((c) => c.title === '幻觉临时碗')!;
    const stoneCand = candidates.find((c) => c.title === '裂纹石碑')!;

    // Approve with inline edits -> enters formal lore + FTS5 index
    const approved = await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: ruleCand.id,
      action: 'approve',
      title: '黑市夜禁令',
      content: '子时后黑市严禁兵刃相见，违者由执事处置。',
      keysJson: JSON.stringify(['夜禁令', '黑市']),
      constant: true,
      unlockedChapterIndex: 1
    });
    expect(approved.candidate.status).toBe('approved');
    expect(approved.loreEntry?.title).toBe('黑市夜禁令');
    expect(approved.loreEntry?.constant).toBe(true);
    expect(repo.listLoreEntries()).toHaveLength(2);
    expect(repo.searchMemoryChunksFts('夜禁令', 5).length).toBeGreaterThanOrEqual(1);

    // Double review rejected
    await expect(
      manager.reviewLoreCandidate({
        bookId: book.id,
        candidateId: ruleCand.id,
        action: 'reject'
      })
    ).rejects.toThrow(/已审核/);

    // Reject hallucinated candidate -> never enters formal lore
    const rejected = await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: hallucCand.id,
      action: 'reject',
      reviewNote: '一次性道具'
    });
    expect(rejected.candidate.status).toBe('rejected');
    expect(rejected.loreEntry).toBeNull();
    expect(repo.listLoreEntries()).toHaveLength(2);

    // Insert an unreviewed pending candidate for ch1 that will NOT be re-emitted on run 2
    const keptPending = repo.upsertLoreCandidate({
      id: 'cand-keep-across-reextract',
      category: 'location',
      title: '旧渡口暗栈',
      keysJson: '["暗栈"]',
      secondaryKeysJson: '[]',
      content: '首次抽取后尚未审核，重抽不应静默丢失。',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: '保留备注'
    });

    // Re-extracting same chapter must NOT resurrect the rejected candidate,
    // must preserve unreviewed pending candidates not re-emitted, and must update
    // matching same-chapter pending candidates in place keeping their ID.
    const out2 = await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: ver1.id,
      finalProse: ver1.contentMd,
      enableVolumeSummary: false
    });
    expect(out2.createdLoreCandidateCount).toBe(1);
    const pendingAfter = manager.listLoreCandidates({ bookId: book.id, status: 'pending' });
    expect(pendingAfter.some((c) => c.title === '幻觉临时碗')).toBe(false);
    expect(pendingAfter.some((c) => c.id === keptPending.id && c.reviewNote === '保留备注')).toBe(true);
    const stoneAfter = pendingAfter.find((c) => c.title === '裂纹石碑');
    expect(stoneAfter?.id).toBe(stoneCand.id);

    // reviewLoreCandidate & batchReviewLoreCandidates must reject punctuation/whitespace duplicate titles
    // and sanitize blank/duplicate trigger keys (falling back to [finalTitle] when none remain).
    const punctDupCand = repo.upsertLoreCandidate({
      id: 'dup-formal-punct',
      category: 'rule',
      title: '「既有 铁律」',
      keysJson: '["  ", ""]',
      secondaryKeysJson: '[]',
      content: '标点与空格变体重复词条',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    await expect(
      manager.reviewLoreCandidate({
        bookId: book.id,
        candidateId: punctDupCand.id,
        action: 'approve'
      })
    ).rejects.toThrow('正式世界书中已存在同名词条「既有 铁律」，请修改标题后再批准或驳回该候选。');

    // Batch approve handles duplicate formal title (including punctuation variant) gracefully via skipped list
    const dupCand = repo.upsertLoreCandidate({
      id: 'dup-formal',
      category: 'rule',
      title: '既有铁律',
      keysJson: '["铁律"]',
      secondaryKeysJson: '[]',
      content: '重复词条',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    const stoneFresh = pendingAfter.find((c) => c.title === '裂纹石碑') ?? stoneCand;
    const batch = await manager.batchReviewLoreCandidates({
      bookId: book.id,
      candidateIds: [dupCand.id, punctDupCand.id, stoneFresh.id],
      action: 'approve'
    });
    expect(batch.reviewedCount).toBe(1);
    expect(batch.createdLoreCount).toBe(1);
    expect(batch.skipped).toHaveLength(2);
    expect(batch.skipped.map((s) => s.candidateId).sort()).toEqual(
      [dupCand.id, punctDupCand.id].sort()
    );

    // Approving keptPending with whitespace-only keys falls back cleanly to [title]
    // and trims/deduplicates secondary keys.
    const approvedKept = await manager.reviewLoreCandidate({
      bookId: book.id,
      candidateId: keptPending.id,
      action: 'approve',
      keysJson: '["  ", ""]',
      secondaryKeysJson: '[" 旧渡口 ", "旧渡口", ""]'
    });
    expect(JSON.parse(approvedKept.loreEntry!.keysJson)).toEqual(['旧渡口暗栈']);
    expect(JSON.parse(approvedKept.loreEntry!.secondaryKeysJson)).toEqual(['旧渡口']);

    // Rollback to ch 2 cleans up future lore candidates only
    repo.upsertLoreCandidate({
      id: 'future-cand',
      category: 'location',
      title: '未来城池',
      keysJson: '["未来"]',
      secondaryKeysJson: '[]',
      content: '第2章抽取',
      sourceChapterId: null,
      sourceChapterIndex: 2,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    const rb = manager.rollbackToChapter({ bookId: book.id, targetChapterIndex: 2 });
    expect(rb.deletedLoreCandidates).toBe(1);
    expect(repo.getLoreCandidate('future-cand')).toBeNull();
  });

  it('generates and selectively resolves rolling replan proposals while protecting written/finalized chapters', async () => {
    let capturedPrompt = '';
    let returnNoop = false;

    const fakeLlm = createFakeLlm({
      async onJson(_role, req) {
        capturedPrompt = req.userPrompt ?? '';
        if (returnNoop) {
          return {
            data: {
              rationale: '所有未写细纲均与当前状态一致。',
              revisions: []
            },
            rawText: '{}',
            repaired: false,
            model: 'mock-arch',
            providerId: 'mock',
            usage: ZERO_USAGE,
            costUsd: 0.003
          };
        }
        return {
          data: {
            rationale: '第1章赵护卫身亡且林伯登场，第2、3章原细纲需顺势修订。',
            revisions: [
              // Invalid finalized chapter (must be skipped)
              {
                chapter_index: 1,
                title: '篡改第1章',
                outline_brief: '禁止修改已定稿章节',
                change_reason: '越界测试'
              },
              // Valid unwritten ch2
              {
                chapter_index: 2,
                title: '雨夜寻踪',
                outline_brief: '陆青携林伯留下的铜铃追踪黑衣刺客，避开赵护卫遗物引发的骚动。',
                change_reason: '赵护卫已于第1章身亡，改由林伯提供线索',
                featured_character_names: ['陆青', '林伯'],
                chapter_hook: '城门贴出新通缉令'
              },
              // Valid unwritten ch3
              {
                chapter_index: 3,
                title: '暗巷对质',
                outline_brief: '陆青在暗巷逼问线人，印证旧玉佩来源。',
                change_reason: '承接第2章新线索'
              },
              // Chapter 4 already has prose (must be skipped)
              {
                chapter_index: 4,
                title: '覆写第4章',
                outline_brief: '不应允许修改已有正文草稿的章节',
                change_reason: '越界测试'
              },
              // Non-existent chapter
              {
                chapter_index: 99,
                title: '幻影章节',
                outline_brief: '不存在',
                change_reason: '越界测试'
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-arch',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.004
        };
      }
    });

    const { manager, ctx, book } = createWorkspace(fakeLlm);
    const { repo } = ctx;
    const volume = manager.createVolume({
      bookId: book.id,
      title: '风起青崖',
      arcGoal: '查清矿难真相'
    });
    repo.updateVolume(volume.id, {
      outlineJson: JSON.stringify({
        transition_hook: '前往郡城',
        chapters: [
          { chapter_index: 1, title: '夜变', outline_brief: '赵护卫护主' },
          { chapter_index: 2, title: '旧第2章', outline_brief: '与赵护卫同行出城' },
          { chapter_index: 3, title: '旧第3章', outline_brief: '旧细纲3' }
        ]
      })
    });

    const ch1 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '夜变',
      outlineBrief: '赵护卫护主'
    });
    const ch2 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '旧第2章',
      outlineBrief: '与赵护卫同行出城'
    });
    const ch3 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '旧第3章',
      outlineBrief: '旧细纲3'
    });
    repo.updateChapter(ch3.id, {
      beatsJson: JSON.stringify([{ beat_index: 1, goal_and_conflict: '旧节拍' }])
    });
    const ch4 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '已有草稿',
      outlineBrief: '原第4章'
    });
    const v4 = repo.createChapterVersion({
      id: 'v-4',
      chapterId: ch4.id,
      source: 'ai_initial',
      contentMd: '已有正文',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(ZERO_USAGE)
    });
    repo.setActiveChapterVersion(ch4.id, v4.id);

    // No finalized chapter yet -> must reject cleanly
    await expect(
      manager.generateReplanProposal({ bookId: book.id, volumeId: volume.id })
    ).rejects.toThrow(/尚无已定稿章节/);

    // Finalize ch1 + record dead guard, draft char, formal lore, pending lore (must NOT leak!), foreshadowing
    repo.updateChapter(ch1.id, {
      status: 'finalized',
      summaryShort: '赵护卫为救陆青战死，林伯赠予铜铃。'
    });
    repo.upsertCharacter({
      id: 'c-guard',
      name: '赵护卫',
      aliasesJson: '[]',
      roleTier: 'supporting',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-guard-1',
      characterId: 'c-guard',
      effectiveChapterIndex: 1,
      location: '山门',
      powerRealm: '炼气四层',
      physicalMentalStatus: '战死',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: false,
      sourceChapterId: ch1.id
    });
    repo.upsertCharacter({
      id: 'c-linbo',
      name: '林伯',
      aliasesJson: '[]',
      roleTier: 'supporting',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      isDraft: true,
      sourceChapterIndex: 1
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-linbo-1',
      characterId: 'c-linbo',
      effectiveChapterIndex: 1,
      location: '黑市',
      powerRealm: '炼气三层',
      physicalMentalStatus: '左眼失明',
      inventoryJson: '["铜铃"]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: ch1.id
    });
    repo.upsertLoreEntry({
      id: 'lore-formal',
      category: 'rule',
      title: '正式世界书铁律',
      keysJson: '["铁律"]',
      secondaryKeysJson: '[]',
      content: '已批准的正式词条内容',
      constant: true,
      selective: false,
      insertionOrder: 10,
      tokenEstimate: 10,
      unlockedChapterIndex: 0,
      enabled: true
    });
    repo.upsertLoreCandidate({
      id: 'lore-pending-secret',
      category: 'rule',
      title: '未审核幻觉词条',
      keysJson: '["幻觉"]',
      secondaryKeysJson: '[]',
      content: '绝不能泄漏到重规划提示词',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });

    // No-op replan returns proposal: null
    returnNoop = true;
    const noopRes = await manager.generateReplanProposal({
      bookId: book.id,
      volumeId: volume.id
    });
    expect(noopRes.proposal).toBeNull();
    expect(noopRes.rationale).toContain('与当前状态一致');
    returnNoop = false;

    const genRes = await manager.generateReplanProposal({
      bookId: book.id,
      volumeId: volume.id,
      maxChapters: 5,
      userInstruction: '强调赵护卫牺牲的余波'
    });
    expect(capturedPrompt).toContain('赵护卫');
    expect(capturedPrompt).toContain('存活=否');
    expect(capturedPrompt).toContain('林伯[草稿]');
    expect(capturedPrompt).toContain('正式世界书铁律');
    expect(capturedPrompt).not.toContain('未审核幻觉词条');
    expect(capturedPrompt).toContain('强调赵护卫牺牲的余波');

    expect(genRes.proposal).not.toBeNull();
    expect(genRes.skippedChapterIndices.sort((a, b) => a - b)).toEqual([1, 4, 99]);
    const proposal = genRes.proposal!;
    expect(proposal.startChapterIndex).toBe(2);
    expect(proposal.endChapterIndex).toBe(3);

    // If ch2 had stale beats before apply, verify apply resets beatsJson -> '[]'
    repo.updateChapter(ch2.id, {
      beatsJson: JSON.stringify([{ beat_index: 1, goal_and_conflict: '旧节拍' }])
    });
    // Apply ch2 with inline edited brief -> updates chapter, resets beatsJson, syncs volume outlineJson
    const partialRes = manager.resolveReplanProposal({
      bookId: book.id,
      proposalId: proposal.id,
      decisions: [
        {
          chapterId: ch2.id,
          action: 'apply',
          outlineBrief: '人工微调后的第2章细纲：陆青凭铜铃潜行出城。'
        }
      ]
    });
    expect(partialRes.proposal.status).toBe('pending');
    expect(repo.getChapter(ch2.id)?.title).toBe('雨夜寻踪');
    expect(repo.getChapter(ch2.id)?.outlineBrief).toBe('人工微调后的第2章细纲：陆青凭铜铃潜行出城。');
    expect(repo.getChapter(ch2.id)?.beatsJson).toBe('[]');
    const syncedVol = JSON.parse(repo.getVolume(volume.id)!.outlineJson) as {
      chapters: Array<{ chapter_index: number; title: string; outline_brief: string }>;
    };
    expect(syncedVol.chapters.find((c) => c.chapter_index === 2)?.title).toBe('雨夜寻踪');

    // If ch3 starts generating before approval, apply must be rejected cleanly
    repo.updateChapterStatus(ch3.id, 'generating');
    expect(() =>
      manager.resolveReplanProposal({
        bookId: book.id,
        proposalId: proposal.id,
        decisions: [{ chapterId: ch3.id, action: 'apply' }]
      })
    ).toThrow(/禁止应用/);

    // Rejecting ch3 succeeds and marks proposal as 'partial'
    const finalRes = manager.resolveReplanProposal({
      bookId: book.id,
      proposalId: proposal.id,
      decisions: [{ chapterId: ch3.id, action: 'reject' }]
    });
    expect(finalRes.proposal.status).toBe('partial');

    // Rollback to ch1 cleans up replan proposals triggered at >= 1
    const rb = manager.rollbackToChapter({ bookId: book.id, targetChapterIndex: 1 });
    expect(rb.deletedReplanProposals).toBe(1);
    expect(repo.listReplanProposals()).toEqual([]);

    // Sanity check direct domain RollingReplanner import works cleanly
    expect(typeof RollingReplanner).toBe('function');
  });

  it('scrubs dangling character references on draft deletion and rollback, restores same-chapter draft snapshots on re-extraction, applies same-chapter inventory_remove, and prevents lore candidate races', async () => {
    const { manager, ctx, book } = createWorkspace();
    const { repo } = ctx;
    const volume = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch1 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '黑市暗局',
      outlineBrief: '初次登场与交易。'
    });
    const ver1 = repo.createChapterVersion({
      id: 'v-r1',
      chapterId: ch1.id,
      source: 'ai_initial',
      contentMd: '林伯将铜铃交给周七，随后周七遗失铜铃。',
      contextManifestJson: '{}',
      criticReportJson: null,
      modelUsed: 'mock',
      tokenUsageJson: JSON.stringify(ZERO_USAGE)
    });

    let onDuringLlm: (() => Promise<void> | void) | null = null;
    let extractPayload: Record<string, unknown> = {
      chapter_summary_short: '林伯与周七在黑市现身，周七遗失铜铃。',
      timeline_event: {
        story_time_label: '第1日 夜',
        location: '黑市',
        event_summary: '交易变故',
        participant_character_ids: ['new_linbo', 'new_zhouqi']
      },
      new_characters: [
        {
          temp_id: 'new_linbo',
          name: '林伯',
          description: '黑市掌柜',
          initial_location: '黑市',
          inventory: ['旧账本'],
          relationships: [
            {
              target_character_id: 'new_zhouqi',
              attitude_delta: 30,
              new_label: '照拂',
              reason: '旧识'
            }
          ]
        },
        {
          temp_id: 'new_zhouqi',
          name: '周七',
          description: '暗哨少年',
          initial_location: '黑市',
          inventory: ['铜铃', '竹哨']
        }
      ],
      character_deltas: [
        {
          character_id: 'new_zhouqi',
          inventory_remove: ['铜铃'],
          inventory_add: ['残页']
        }
      ],
      foreshadowing_updates: [
        {
          action: 'plant',
          title: '周七残页',
          description: '残页去向',
          importance: 'sub_plot',
          related_character_ids: ['new_linbo', 'new_zhouqi']
        }
      ],
      new_lore_candidates: [
        {
          category: 'item',
          title: '黑市铜令',
          keys: ['铜令'],
          content: '通行信物'
        }
      ]
    };

    const extractorLlm = createFakeLlm({
      async onJson() {
        if (onDuringLlm) {
          await onDuringLlm();
        }
        return {
          data: extractPayload,
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.002
        };
      }
    });

    const extractor = new StateExtractor(extractorLlm, {
      chunkBuilder: new HybridRetriever(repo)
    });

    // Run 1: verify same-chapter inventory_remove removes '铜铃' added by new_characters
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: ver1.id,
      finalProse: ver1.contentMd,
      enableVolumeSummary: false
    });

    const linbo = repo.listCharacters().find((c) => c.name === '林伯')!;
    const zhouqi = repo.listCharacters().find((c) => c.name === '周七')!;
    const zhouqiSnap1 = repo.getLatestSnapshotBeforeChapter(zhouqi.id, 2)!;
    expect(JSON.parse(zhouqiSnap1.inventoryJson)).toEqual(['竹哨', '残页']);

    // Run 2: race condition — reject pending lore candidate WHILE async LLM is running,
    // and return 林伯 only inside new_characters (omitted from character_deltas).
    const initialCand = manager.listLoreCandidates({ bookId: book.id, status: 'pending' })[0]!;
    expect(initialCand.title).toBe('黑市铜令');
    onDuringLlm = async () => {
      await manager.reviewLoreCandidate({
        bookId: book.id,
        candidateId: initialCand.id,
        action: 'reject',
        reviewNote: '并发驳回'
      });
    };
    extractPayload = {
      ...extractPayload,
      character_deltas: [],
      foreshadowing_updates: []
    };
    const reRun = await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: ver1.id,
      finalProse: ver1.contentMd,
      enableVolumeSummary: false
    });
    expect(reRun.createdDraftCharacterCount).toBe(0);
    expect(reRun.createdLoreCandidateCount).toBe(0);
    expect(manager.listLoreCandidates({ bookId: book.id, status: 'pending' })).toHaveLength(0);
    expect(manager.listLoreCandidates({ bookId: book.id, status: 'rejected' })).toHaveLength(1);
    // Same-chapter draft character's snapshot was restored (not wiped to 0 snapshots)
    expect(repo.getLatestSnapshotBeforeChapter(linbo.id, 2)?.location).toBe('黑市');
    expect(repo.getLatestSnapshotBeforeChapter(zhouqi.id, 2)?.location).toBe('黑市');

    // Promote 林伯, then re-extract with 林伯 in new_characters with a different location:
    // promoted formal character must NOT be overwritten by new_characters.
    onDuringLlm = null;
    manager.promoteCharacterDraft({ bookId: book.id, characterId: linbo.id });
    extractPayload = {
      ...extractPayload,
      new_characters: [
        {
          temp_id: 'new_linbo',
          name: '林伯',
          description: '不应覆盖正式角色',
          initial_location: '篡改地点'
        }
      ],
      new_lore_candidates: []
    };
    await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: ver1.id,
      finalProse: ver1.contentMd,
      enableVolumeSummary: false
    });
    expect(repo.getLatestSnapshotBeforeChapter(linbo.id, 2)).toBeNull();

    // Restore a snapshot on 林伯 linking to 周七, then delete draft 周七 ->
    // all dangling JSON references across snapshots, timeline events, and foreshadowing must be purged.
    repo.upsertCharacterSnapshot({
      id: 'snap-linbo-rel',
      characterId: linbo.id,
      effectiveChapterIndex: 1,
      location: '黑市',
      powerRealm: '',
      physicalMentalStatus: '',
      inventoryJson: '[]',
      relationshipsJson: JSON.stringify([
        { targetId: zhouqi.id, attitudeScore: 30, label: '照拂', note: '' }
      ]),
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: ch1.id
    });
    repo.createTimelineEvent({
      id: 'ev-ref-check',
      chapterIndex: 1,
      storyTimeLabel: '第1日',
      location: '黑市',
      eventSummary: '关联校验',
      participantsJson: JSON.stringify([linbo.id, zhouqi.id])
    });
    repo.upsertForeshadowing({
      id: 'fs-ref-check',
      title: '关联伏笔',
      description: '验证删除清理',
      importance: 'sub_plot',
      plantedChapterIndex: 1,
      targetResolveVolume: 1,
      resolvedChapterIndex: null,
      status: 'open',
      relatedCharacterIdsJson: JSON.stringify([linbo.id, zhouqi.id]),
      lastReferencedChapter: 1
    });

    manager.deleteCharacterDraft({ bookId: book.id, characterId: zhouqi.id });
    expect(
      JSON.parse(repo.getLatestSnapshotBeforeChapter(linbo.id, 2)!.relationshipsJson)
    ).toEqual([]);
    expect(
      JSON.parse(repo.listTimelineEvents().find((e) => e.id === 'ev-ref-check')!.participantsJson)
    ).toEqual([linbo.id]);
    expect(
      JSON.parse(
        repo.listForeshadowing().find((f) => f.id === 'fs-ref-check')!.relatedCharacterIdsJson
      )
    ).toEqual([linbo.id]);
  });

  it('validates triggerChapterIndex bounds, includes snapshot-less draft characters in replan prompt, and enforces outline drift protection unless forceOverwrite is set', async () => {
    let capturedPrompt = '';
    const fakeLlm = createFakeLlm({
      async onJson(_role, req) {
        capturedPrompt = req.userPrompt ?? '';
        return {
          data: {
            rationale: '按新登场无快照草稿角色修订第2章。',
            revisions: [
              {
                chapter_index: 2,
                title: '剑影重现',
                outline_brief: '无名剑客现身相助，改变第2章冲突走向。',
                change_reason: '衔接第1章新登场草稿角色无名剑客'
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-arch',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.002
        };
      }
    });

    const { manager, ctx, book } = createWorkspace(fakeLlm);
    const { repo } = ctx;
    const volume = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch1 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '开篇',
      outlineBrief: '旧1'
    });
    const ch2 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '旧2',
      outlineBrief: '原细纲2'
    });
    repo.updateChapter(ch1.id, { status: 'planned' });
    repo.updateChapter(ch2.id, { status: 'finalized', summaryShort: '第2章先定稿测试锚点' });

    // No finalized chapter at or before triggerChapterIndex=1 -> must reject
    await expect(
      manager.generateReplanProposal({
        bookId: book.id,
        volumeId: volume.id,
        triggerChapterIndex: 1
      })
    ).rejects.toThrow(/尚无已定稿章节/);

    // Switch back: ch1 finalized, ch2 planned, add snapshot-less draft char from ch1
    repo.updateChapter(ch1.id, { status: 'finalized', summaryShort: '无名剑客初现。' });
    repo.updateChapter(ch2.id, { status: 'planned', summaryShort: '' });
    repo.upsertCharacter({
      id: 'draft-no-snap',
      name: '无名剑客',
      aliasesJson: '[]',
      roleTier: 'supporting',
      coreCardV2Json: JSON.stringify({ data: { description: '背负断剑的神秘过客' } }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true,
      isDraft: true,
      sourceChapterIndex: 1
    });

    const gen = await manager.generateReplanProposal({
      bookId: book.id,
      volumeId: volume.id,
      triggerChapterIndex: 1
    });
    expect(capturedPrompt).toContain('无名剑客[草稿]');
    expect(capturedPrompt).toContain('背负断剑的神秘过客');
    expect(gen.proposal).not.toBeNull();

    // Author manually edits ch2 after proposal was generated
    repo.updateChapter(ch2.id, { outlineBrief: '作者手改后的第2章细纲' });

    // Default apply must fail rather than silently overwriting manual edits
    expect(() =>
      manager.resolveReplanProposal({
        bookId: book.id,
        proposalId: gen.proposal!.id,
        decisions: [{ chapterId: ch2.id, action: 'apply' }]
      })
    ).toThrow(/已被手动修改/);
    expect(repo.getChapter(ch2.id)?.outlineBrief).toBe('作者手改后的第2章细纲');

    // Explicit forceOverwrite applies cleanly
    const forced = manager.resolveReplanProposal({
      bookId: book.id,
      proposalId: gen.proposal!.id,
      decisions: [{ chapterId: ch2.id, action: 'apply', forceOverwrite: true }]
    });
    expect(forced.proposal.status).toBe('applied');
    expect(repo.getChapter(ch2.id)?.title).toBe('剑影重现');
    expect(repo.getChapter(ch2.id)?.outlineBrief).toBe('无名剑客现身相助，改变第2章冲突走向。');
  });

  it('passes existing lore, pending candidates, and same-chapter rejected candidates into StateExtractor prompt and deduplicates bracket/quote variants', async () => {
    let capturedSystem = '';
    let capturedUser = '';
    const fakeLlm = createFakeLlm({
      async onJson(_role, req) {
        capturedSystem = req.systemPrompt ?? '';
        capturedUser = req.userPrompt ?? '';
        return {
          data: {
            chapter_summary_short: '陆衡重查封卷律。',
            timeline_event: {
              story_time_label: '初一子夜',
              location: '验尸房',
              event_summary: '复核律法与旧盐仓。',
              participant_character_ids: []
            },
            new_characters: [],
            character_deltas: [],
            foreshadowing_updates: [],
            new_lore_candidates: [
              {
                category: 'rule',
                title: '雾夜封卷律与检疫复核机制',
                keys: ['雾夜封卷律'],
                content: '重复条目应被归一化去重。'
              },
              {
                category: 'location',
                title: '「九号码头 旧盐仓」',
                keys: ['旧盐仓'],
                content: '本章已驳回条目加括号与空格应仍被去重。'
              },
              {
                category: 'item',
                title: '青铜残灯',
                keys: ['残灯'],
                content: '真正新增的持久器物。'
              }
            ]
          },
          rawText: '{}',
          repaired: false,
          model: 'mock-ext',
          providerId: 'mock',
          usage: ZERO_USAGE,
          costUsd: 0.001
        };
      }
    });

    const { manager, ctx, book } = createWorkspace(fakeLlm);
    const { repo } = ctx;
    const volume = manager.createVolume({ bookId: book.id, title: '第一卷' });
    const ch1 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '雾夜验尸',
      outlineBrief: '首章细纲'
    });
    const ch2 = manager.createChapter({
      bookId: book.id,
      volumeId: volume.id,
      title: '再探码头',
      outlineBrief: '次章细纲'
    });

    repo.upsertLoreEntry({
      id: 'lore-law',
      category: 'rule',
      title: '《雾夜封卷律》与检疫复核机制',
      keysJson: JSON.stringify(['雾夜封卷律', '检疫调令']),
      secondaryKeysJson: '[]',
      content: '锁海期封卷律。',
      constant: false,
      selective: true,
      insertionOrder: 50,
      tokenEstimate: 10,
      unlockedChapterIndex: 1,
      enabled: true
    });
    repo.upsertLoreCandidate({
      id: 'cand-ch1-approved',
      category: 'rule',
      title: '《雾夜封卷律》与检疫复核机制',
      keysJson: JSON.stringify(['雾夜封卷律']),
      secondaryKeysJson: '[]',
      content: '已批准条目',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'approved',
      resolvedLoreId: 'lore-law',
      reviewNote: ''
    });
    repo.upsertLoreCandidate({
      id: 'cand-ch1-rejected',
      category: 'location',
      title: '九号码头旧盐仓',
      keysJson: JSON.stringify(['旧盐仓']),
      secondaryKeysJson: '[]',
      content: '本章驳回条目',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'rejected',
      resolvedLoreId: null,
      reviewNote: ''
    });
    repo.upsertLoreCandidate({
      id: 'cand-ch2-pending',
      category: 'item',
      title: '暗炉锑锡铅坠',
      keysJson: JSON.stringify(['锑锡铅']),
      secondaryKeysJson: '[]',
      content: '他章待审条目',
      sourceChapterId: ch2.id,
      sourceChapterIndex: 2,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    repo.upsertLoreCandidate({
      id: 'cand-ch2-rejected',
      category: 'location',
      title: '无关废墟',
      keysJson: JSON.stringify(['废墟']),
      secondaryKeysJson: '[]',
      content: '他章已驳回不应污染本章提示词',
      sourceChapterId: ch2.id,
      sourceChapterIndex: 2,
      status: 'rejected',
      resolvedLoreId: null,
      reviewNote: ''
    });

    repo.upsertLoreCandidate({
      id: 'cand-ch1-pending-existing',
      category: 'item',
      title: '铜签验牌',
      keysJson: JSON.stringify(['验牌']),
      secondaryKeysJson: '[]',
      content: '本章已有待审条目',
      sourceChapterId: ch1.id,
      sourceChapterIndex: 1,
      status: 'pending',
      resolvedLoreId: null,
      reviewNote: ''
    });
    // Add 65 extra formal entries + an approved candidate for entry #65 (outside top-60 cap)
    // to verify seenFormalKeys checks ALL formal entries before deduplicating [已批准/...] hints.
    for (let i = 1; i <= 65; i += 1) {
      repo.upsertLoreEntry({
        id: `lore-extra-${i}`,
        category: 'history',
        title: `旧卷档案${i}`,
        keysJson: '[]',
        secondaryKeysJson: '[]',
        content: `无关旧档案内容${i}`,
        constant: false,
        selective: true,
        insertionOrder: 100,
        tokenEstimate: 5,
        unlockedChapterIndex: 0,
        enabled: true
      });
    }
    repo.upsertLoreCandidate({
      id: 'cand-extra-approved-65',
      category: 'history',
      title: '旧卷档案1',
      keysJson: '[]',
      secondaryKeysJson: '[]',
      content: '已正式入库的旧档案',
      sourceChapterId: ch2.id,
      sourceChapterIndex: 2,
      status: 'approved',
      resolvedLoreId: 'lore-extra-1',
      reviewNote: ''
    });

    const extractor = new StateExtractor(fakeLlm);
    const result = await extractor.extractAndCommit({
      repo,
      book,
      volume,
      chapter: ch1,
      versionId: 'v1-ch1',
      finalProse: '雾夜验尸房内，陆衡提及雾夜封卷律与九号码头旧盐仓，并拾得一盏青铜残灯。',
      enableVolumeSummary: false
    });

    expect(capturedSystem).toContain('严禁改写标题重复提交');
    expect(capturedUser).toContain('[正式/rule] 《雾夜封卷律》与检疫复核机制');
    expect(capturedUser).toContain('[本章已驳回/location] 九号码头旧盐仓');
    expect(capturedUser).toContain('[本章待审/item] 铜签验牌');
    expect(capturedUser).toContain('[待审/item] 暗炉锑锡铅坠');
    expect(capturedUser).not.toContain('无关废墟');
    // Already-present approved title should not be duplicated as [已批准/...] (even beyond top-60 cap)
    expect(capturedUser).not.toContain('[已批准/rule] 《雾夜封卷律》与检疫复核机制');
    expect(capturedUser).not.toContain('[已批准/history] 旧卷档案1');

    expect(result.createdLoreCandidateCount).toBe(1);
    const ch1Pending = repo
      .listLoreCandidates('pending')
      .filter((c) => c.sourceChapterIndex === 1)
      .map((c) => c.title)
      .sort();
    expect(ch1Pending).toEqual(['铜签验牌', '青铜残灯'].sort());
  });
});
