import { describe, expect, it } from 'vitest';
import { LoreMatcher } from '@main/domain/memory/loreMatcher';
import {
  importCharaCardV3ToBook,
  internalToCharaCardV3,
  parseCharaCardV3Json
} from '@main/infra/formats/charaCardV3';
import { openSqliteDatabase } from '@main/infra/db/sqliteConnection';
import { runSqliteMigrations } from '@main/infra/db/migrationRunner';
import { BOOK_MIGRATIONS } from '@main/infra/db/migrations/bookMigrations';
import { BookRepository } from '@main/infra/db/repositories/bookRepository';
import type { LoreEntryRecord } from '@shared/types/domain';

function makeLore(partial: Partial<LoreEntryRecord> & { id: string; title: string; keys: string[]; content: string }): LoreEntryRecord {
  return {
    id: partial.id,
    category: partial.category ?? 'rule',
    title: partial.title,
    keysJson: JSON.stringify(partial.keys),
    secondaryKeysJson: partial.secondaryKeysJson ?? '[]',
    content: partial.content,
    constant: partial.constant ?? false,
    selective: partial.selective ?? false,
    insertionOrder: partial.insertionOrder ?? 100,
    tokenEstimate: partial.tokenEstimate ?? 20,
    unlockedChapterIndex: partial.unlockedChapterIndex ?? 0,
    enabled: partial.enabled ?? true,
    v2MetaJson: partial.v2MetaJson
  };
}

describe('V5 P2: LoreMatcher temporal/mutex rules & CCv3 round-trip', () => {
  const matcher = new LoreMatcher();

  it('supports sticky, cooldown, delay, inclusion_group mutex, and recursion guards', () => {
    const entries = [
      makeLore({
        id: 'sticky-entry',
        title: '血契禁制',
        keys: ['血契'],
        content: '血契发动后三章内持续灼烧。',
        v2MetaJson: JSON.stringify({ sticky: 2, cooldown: 2 })
      }),
      makeLore({
        id: 'delay-entry',
        title: '隐藏密室',
        keys: ['密室'],
        content: '第 5 章后才开放的秘密。',
        unlockedChapterIndex: 1,
        v2MetaJson: JSON.stringify({ delay: 4 })
      }),
      makeLore({
        id: 'grp-low',
        title: '宗门旧制',
        keys: ['令牌'],
        content: '低优先级旧制。',
        insertionOrder: 50,
        v2MetaJson: JSON.stringify({ inclusion_group: 'sect_rule', priority: 10 })
      }),
      makeLore({
        id: 'grp-high',
        title: '宗门新法',
        keys: ['令牌'],
        content: '高优先级新法。',
        insertionOrder: 100,
        v2MetaJson: JSON.stringify({ inclusion_group: 'sect_rule', priority: 90 })
      }),
      makeLore({
        id: 'no-rec-seed',
        title: '玄铁印',
        keys: ['玄铁印'],
        content: '提到暗河古道但不应继续递归。',
        v2MetaJson: JSON.stringify({ prevent_recursion: true })
      }),
      makeLore({
        id: 'rec-child',
        title: '暗河古道',
        keys: ['暗河古道'],
        content: '地下通道详情。',
        v2MetaJson: JSON.stringify({ exclude_recursion: true })
      })
    ];

    const ch2 = matcher.scan({
      entries,
      seedText: '陆沉触发血契，亮出令牌，找到密室，摸到玄铁印。',
      currentChapterIndex: 2
    });
    const ch2Ids = ch2.dynamicEntries.map((e) => e.entry.id);
    expect(ch2Ids).toContain('sticky-entry');
    expect(ch2Ids).toContain('grp-high');
    expect(ch2Ids).not.toContain('grp-low');
    expect(ch2Ids).not.toContain('delay-entry');
    expect(ch2Ids).not.toContain('rec-child');
    expect(ch2.suppressedByRuleIds).toContain('grp-low');
    expect(ch2.suppressedByRuleIds).toContain('delay-entry');

    // Chapter 3: sticky holdover keeps sticky-entry active even without keyword!
    const ch3 = matcher.scan({
      entries,
      seedText: '平静无波的一章。',
      currentChapterIndex: 3,
      activationHistory: ch2.nextActivationState
    });
    expect(ch3.dynamicEntries.some((e) => e.entry.id === 'sticky-entry' && e.stickyActive)).toBe(true);

    // Chapter 5: sticky expired (until 4), cooldown active (until 6) -> suppressed even with keyword!
    const ch5 = matcher.scan({
      entries,
      seedText: '再次提到血契与密室。',
      currentChapterIndex: 5,
      activationHistory: ch2.nextActivationState
    });
    expect(ch5.dynamicEntries.map((e) => e.entry.id)).not.toContain('sticky-entry');
    expect(ch5.dynamicEntries.map((e) => e.entry.id)).toContain('delay-entry');
  });

  it('reduces false positives on Chinese negation contexts unless ignoreNegation is set', () => {
    const entries = [
      makeLore({
        id: 'neg-guarded',
        title: '北海冰宫',
        keys: ['北海冰宫'],
        content: '冰宫秘法详情。'
      }),
      makeLore({
        id: 'neg-ignored',
        title: '黑煞殿',
        keys: ['黑煞殿'],
        content: '黑煞殿档案。',
        v2MetaJson: JSON.stringify({ ignore_negation: true })
      })
    ];
    const res = matcher.scan({
      entries,
      seedText: '他从未去过北海冰宫，也不曾听说黑煞殿。',
      currentChapterIndex: 1
    });
    expect(res.dynamicEntries.map((e) => e.entry.id)).toEqual(['neg-ignored']);
  });

  it('round-trips SillyTavern CCv3 cards preserving lore timing metadata', () => {
    const db = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(db, BOOK_MIGRATIONS);
      const repo = new BookRepository(db);
      const v3Input = JSON.stringify({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
          name: '沈青霓',
          description: '冷峻执律使。',
          personality: '果断',
          scenario: '雪夜山门',
          first_mes: '“把令牌交出来。”',
          mes_example: '',
          creator_notes: '',
          system_prompt: '',
          post_history_instructions: '',
          alternate_greetings: [],
          tags: ['执律'],
          creator: 'test',
          character_version: '1.0',
          assets: [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }],
          extensions: {
            novel_factory: { roleTier: 'major', aliases: ['青霓'] }
          },
          character_book: {
            name: '执律秘卷',
            entries: [
              {
                comment: '霜纹印',
                keys: ['霜纹印'],
                content: '执律使身份符印。',
                constant: false,
                selective: false,
                insertion_order: 20,
                sticky: 3,
                cooldown: 2,
                delay: 1,
                inclusion_group: 'sigil',
                priority: 88,
                prevent_recursion: true,
                extensions: { novel_factory: { category: 'item' } }
              }
            ]
          }
        }
      });

      const imported = importCharaCardV3ToBook(repo, v3Input, {
        unlockedChapterIndex: 2
      });
      expect(imported.character.name).toBe('沈青霓');
      expect(imported.importedLoreCount).toBe(1);

      const lore = repo.listLoreEntriesByCharacter(imported.character.id);
      const exported = internalToCharaCardV3({
        character: imported.character,
        loreEntries: lore,
        includeWorldBook: true
      });
      const reparsed = parseCharaCardV3Json(JSON.stringify(exported));
      expect(reparsed.spec).toBe('chara_card_v3');
      expect(reparsed.data.assets).toHaveLength(1);
      const entry = reparsed.data.character_book?.entries[0] as Record<string, unknown>;
      expect(entry.sticky).toBe(3);
      expect(entry.cooldown).toBe(2);
      expect(entry.delay).toBe(1);
      expect(entry.inclusion_group).toBe('sigil');
      expect(entry.prevent_recursion).toBe(true);
    } finally {
      db.close();
    }
  });
});
