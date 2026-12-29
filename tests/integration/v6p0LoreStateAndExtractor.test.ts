import { describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { getSchemaVersion, runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { mergeCharacterDelta, parseCharacterSnapshot } from '@main/domain/state/characterStateService';
import { LocalMcpServer } from '@main/infra/mcp/localMcpServer';

describe('V6 P0: Migration v9 lore activation persistence, v8 delta merge, and MCP bookId routing', () => {
  it('persists sticky/cooldown activation state across chapters in ContextAssembler', async () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      expect(getSchemaVersion(db)).toBe(9);
      const repo = new BookRepository(db);
      const book = repo.createBook({
        id: 'b-lore',
        title: '粘性测试书',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 100_000,
        targetChapterWords: 3000,
        worldRulesJson: '{}',
        masterOutlineJson: '{}',
        masterOutlineStatus: 'approved',
        styleProfileJson: '{}'
      });
      repo.upsertLoreEntry({
        id: 'l-sticky',
        category: 'rule',
        title: '血印诅咒',
        keysJson: '["血印"]',
        secondaryKeysJson: '[]',
        content: '触发后持续 2 章生效，随后冷却 2 章。',
        constant: false,
        selective: false,
        insertionOrder: 10,
        tokenEstimate: 15,
        unlockedChapterIndex: 0,
        enabled: true,
        v2MetaJson: JSON.stringify({ sticky: 2, cooldown: 2 })
      });

      const assembler = new ContextAssembler(repo);
      const ch1 = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 1,
        chapterTitle: '触发章',
        chapterOutlineBrief: '主角沾染血印。',
        persistLoreActivationState: true
      });
      expect(ch1.promptVariables.p2_triggered_lore).toContain('血印诅咒');
      expect(repo.getLoreActivationStateMap()['l-sticky']).toEqual({
        lastActivatedChapter: 1,
        stickyUntilChapter: 3,
        cooldownUntilChapter: 5
      });

      // Chapter 2 has NO keyword, yet sticky holdover keeps it injected from SQLite state!
      const ch2 = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 2,
        chapterTitle: '静默章',
        chapterOutlineBrief: '平稳赶路，无关键词。',
        persistLoreActivationState: true
      });
      expect(ch2.promptVariables.p2_triggered_lore).toContain('血印诅咒');

      // Chapter 4 is in cooldown (until 5), so even mentioning keyword stays suppressed!
      const ch4 = await assembler.assemble({
        bookId: book.id,
        chapterIndex: 4,
        chapterTitle: '冷却章',
        chapterOutlineBrief: '再次提到血印。',
        persistLoreActivationState: true
      });
      expect(ch4.promptVariables.p2_triggered_lore).not.toContain('血印诅咒');
    } finally {
      db.close();
    }
  });

  it('merges permanentTraits and asymmetricBeliefs in CharacterStateService', () => {
    const merged = mergeCharacterDelta('c1', 3, 'ch3', null, {
      characterId: 'c1',
      location: '孤城',
      permanentTraitsAdd: ['左臂断', '左臂断'],
      asymmetricBeliefs: [
        { topic: '师父生死', beliefState: 'false_belief', note: '误以为师父已死' }
      ]
    });
    const parsed = parseCharacterSnapshot({ ...merged.nextRecord, createdAt: 1 });
    expect(parsed.permanentTraits).toEqual(['左臂断']);
    expect(parsed.asymmetricBeliefs).toEqual([
      { topic: '师父生死', beliefState: 'false_belief', note: '误以为师父已死' }
    ]);
  });

  it('routes MCP requests to explicit bookId when multiple books are open', async () => {
    const dbA = openSqliteDatabase(':memory:');
    const dbB = openSqliteDatabase(':memory:');
    runSqliteMigrations(dbA, BOOK_MIGRATIONS);
    runSqliteMigrations(dbB, BOOK_MIGRATIONS);
    const repoA = new BookRepository(dbA);
    const repoB = new BookRepository(dbB);
    repoA.upsertCharacter({
      id: 'ca',
      name: '甲书主角',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repoB.upsertCharacter({
      id: 'cb',
      name: '乙书主角',
      aliasesJson: '[]',
      roleTier: 'protagonist',
      coreCardV2Json: '{}',
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });

    const server = new LocalMcpServer({
      getBookId: () => 'book-a',
      getRepo: (id) => (id === 'book-a' ? repoA : id === 'book-b' ? repoB : null)
    });
    try {
      const status = await server.start(0);
      const res = await fetch(status.endpoint!, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${status.token}`
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'search_codex', arguments: { query: '', bookId: 'book-b' } }
        })
      });
      const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
      expect(json.result.content[0]!.text).toContain('乙书主角');
      expect(json.result.content[0]!.text).not.toContain('甲书主角');
    } finally {
      await server.stop();
      dbA.close();
      dbB.close();
    }
  });
});
