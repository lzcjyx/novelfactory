import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import {
  CharaCardFormatError,
  charaCardV2ToInternal,
  createMinimalPng,
  embedCharaCardV2InPng,
  exportCharacterV2ToPng,
  extractCharaCardV2FromPng,
  importCharaCardV2PngToBook,
  internalToCharaCardV2,
  parsePngChunks,
  serializePngChunks
} from '@main/infra/formats/charaCardV2';
import type { CharaCardV2 } from '@shared/contracts/charaCardV2';

/**
 * Independent strict SillyTavern V2 spec validator mimicking a third-party card checker.
 */
const ThirdPartyV2SpecSchema = z.object({
  spec: z.literal('chara_card_v2'),
  spec_version: z.literal('2.0'),
  data: z.object({
    name: z.string().min(1),
    description: z.string(),
    personality: z.string(),
    scenario: z.string(),
    first_mes: z.string(),
    mes_example: z.string(),
    creator_notes: z.string(),
    system_prompt: z.string(),
    post_history_instructions: z.string(),
    alternate_greetings: z.array(z.string()),
    tags: z.array(z.string()),
    creator: z.string(),
    character_version: z.string(),
    extensions: z.record(z.string(), z.unknown()),
    character_book: z
      .object({
        name: z.string().optional(),
        description: z.string().optional(),
        scan_depth: z.number().optional(),
        token_budget: z.number().optional(),
        recursive_scanning: z.boolean().optional(),
        extensions: z.record(z.string(), z.unknown()),
        entries: z.array(
          z.object({
            keys: z.array(z.string()),
            content: z.string(),
            extensions: z.record(z.string(), z.unknown()),
            enabled: z.boolean(),
            insertion_order: z.number(),
            case_sensitive: z.boolean().optional(),
            name: z.string().optional(),
            priority: z.number().optional(),
            id: z.union([z.number(), z.string()]).optional(),
            comment: z.string().optional(),
            selective: z.boolean().optional(),
            secondary_keys: z.array(z.string()).optional(),
            constant: z.boolean().optional(),
            position: z.string().optional()
          })
        )
      })
      .optional()
  })
});

function createCustomPngWithExtraChunks(): Uint8Array {
  const base = createMinimalPng([120, 40, 200, 255]);
  const chunks = parsePngChunks(base);
  const physData = Buffer.alloc(9);
  physData.writeUInt32BE(2835, 0);
  physData.writeUInt32BE(2835, 4);
  physData.writeUInt8(1, 8);
  const commentChunk = {
    type: 'tEXt',
    data: Buffer.from('Comment\0Preserved artwork metadata', 'latin1')
  };
  const iendIdx = chunks.findIndex((c) => c.type === 'IEND');
  return serializePngChunks([
    ...chunks.slice(0, iendIdx),
    { type: 'pHYs', data: physData },
    commentChunk,
    ...chunks.slice(iendIdx)
  ]);
}

function createItxtCharaPng(card: unknown): Uint8Array {
  const base = createMinimalPng();
  const chunks = parsePngChunks(base);
  const base64 = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
  const itxtData = Buffer.concat([
    Buffer.from('chara\0', 'latin1'),
    Buffer.from([0, 0]),
    Buffer.from('en\0\0', 'latin1'),
    Buffer.from(base64, 'utf8')
  ]);
  const iendIdx = chunks.findIndex((c) => c.type === 'IEND');
  return serializePngChunks([
    ...chunks.slice(0, iendIdx),
    { type: 'iTXt', data: itxtData },
    ...chunks.slice(iendIdx)
  ]);
}

describe('SillyTavern V2 Character Card PNG Codec & Lossless Mapping', () => {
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
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function openMigratedBookRepo(): BookRepository {
    const dir = mkdtempSync(join(tmpdir(), 'nf-cardv2-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    return new BookRepository(db);
  }

  it('losslessly round-trips 3 distinct V2 PNG cards through SQLite and passes third-party validation', () => {
    const repo = openMigratedBookRepo();

    const card1: CharaCardV2 = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '冷月剑尊',
        description: '太虚剑宗隐世长老，白衣胜雪，寡言少语。',
        personality: '外冷内热，守信重诺，绝不背弃同门。',
        scenario: '在万剑崖守墓百年。',
        first_mes: '“剑既出鞘，便无回头之理。”',
        mes_example: '<START>\n{{char}}：多说无益，接剑便是。',
        creator_notes: 'Chinese xuanhuan mentor card',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['xuanhuan', 'mentor'],
        creator: 'novelfactory-test',
        character_version: '1.0',
        extensions: {}
      }
    };

    const card2: CharaCardV2 = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '苏晚晴',
        description: '丹霞谷首席炼丹师，表面温婉，实则精于算计。',
        personality: '冷静谨慎，利益优先，对恩情记账分明。',
        scenario: '坊市暗巷中的密会。',
        first_mes: '“这枚筑基丹的价钱，道友可付得起？”',
        mes_example: '<START>\n{{char}}：账目向来是一码归一码。',
        creator_notes: 'Includes full selective recursive character_book',
        system_prompt: 'Keep voice crisp and mercantile.',
        post_history_instructions: 'Never break mercantile demeanor.',
        alternate_greetings: ['“阁下迟到了半刻钟。”', '“把药草放下吧。”'],
        tags: ['alchemy', 'merchant', 'major'],
        creator: 'creator-b',
        character_version: '2.1',
        extensions: {
          talkativeness: 0.65,
          novelFactory: {
            aliases: ['苏师姐', '苏丹师'],
            roleTier: 'major',
            arcPlan: { midArc: '脱离丹霞谷自立门户' }
          }
        },
        character_book: {
          name: '丹霞秘录',
          description: 'Private lore entries for Su Wanqing',
          scan_depth: 6,
          token_budget: 1200,
          recursive_scanning: true,
          extensions: { risuBookFlag: true },
          entries: [
            {
              keys: ['九转还魂丹', '还魂丹'],
              secondary_keys: ['火候', '灵泉'],
              content: '炼制九转还魂丹需以寒潭灵泉压制三昧真火，否则丹毁人亡。',
              extensions: { depth: 4, role: 0, customTag: 'alchemy-secret' },
              enabled: true,
              insertion_order: 200,
              case_sensitive: false,
              name: '九转还魂丹禁忌',
              priority: 90,
              id: 11,
              selective: true,
              constant: false,
              position: 'before_char'
            },
            {
              keys: ['丹霞谷账本'],
              content: '苏晚晴暗中保存着长老私吞灵石的加密账册。',
              extensions: { customTag: 'ledger' },
              enabled: true,
              insertion_order: 50,
              name: '暗账秘密',
              id: 'entry-ledger'
            }
          ]
        }
      }
    };

    const card3: CharaCardV2 = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Seraphina Vance',
        description: 'Orbital station archivist carrying corrupted navigation shards.',
        personality: 'Analytical, dry humor, deeply distrustful of corporate AI.',
        scenario: 'Aboard Docking Ring 9 during a solar flare.',
        first_mes: 'Check your radiation badge before stepping past the bulkhead.',
        mes_example: '<START>\n{{char}}: Data does not lie, only executives do.',
        creator_notes: 'Sci-fi archivist card with comment-only lore entry',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: ['scifi', 'archivist'],
        creator: 'creator-c',
        character_version: '1.4',
        extensions: {
          chub: { full_path: 'test/seraphina-vance' }
        },
        character_book: {
          name: 'Orbital Archives',
          extensions: {},
          entries: [
            {
              keys: ['Docking Ring 9'],
              content: 'Ring 9 loses external comms during Class-X solar storms.',
              extensions: { position_override: 2 },
              enabled: true,
              insertion_order: 10,
              case_sensitive: true,
              comment: 'Solar Blackout Protocol',
              constant: true,
              position: 'after_char',
              id: 99
            }
          ]
        }
      }
    };

    const fixtures = [
      { id: 'c1', card: card1, basePng: createMinimalPng([10, 20, 30, 255]) },
      { id: 'c2', card: card2, basePng: createMinimalPng([80, 120, 160, 255]) },
      { id: 'c3', card: card3, basePng: createCustomPngWithExtraChunks() }
    ];

    for (const fixture of fixtures) {
      const sourcePng = embedCharaCardV2InPng(fixture.basePng, fixture.card);
      const imported = importCharaCardV2PngToBook(repo, sourcePng, {
        characterId: fixture.id
      });

      expect(imported.character.name).toBe(fixture.card.data.name);

      const exported = exportCharacterV2ToPng(repo, fixture.id);
      const reparsedFromPng = extractCharaCardV2FromPng(exported.pngBytes);

      // Independent third-party schema validation must succeed cleanly
      expect(ThirdPartyV2SpecSchema.parse(reparsedFromPng)).toBeTruthy();

      // Exact metadata preservation checks
      expect(reparsedFromPng.data.name).toBe(fixture.card.data.name);
      expect(reparsedFromPng.data.description).toBe(fixture.card.data.description);
      expect(reparsedFromPng.data.personality).toBe(fixture.card.data.personality);
      expect(reparsedFromPng.data.mes_example).toBe(fixture.card.data.mes_example);
      expect(reparsedFromPng.data.creator_notes).toBe(fixture.card.data.creator_notes);
      expect(reparsedFromPng.data.alternate_greetings).toEqual(
        fixture.card.data.alternate_greetings
      );
      expect(reparsedFromPng.data.tags).toEqual(fixture.card.data.tags);
      expect(reparsedFromPng.data.extensions).toEqual(fixture.card.data.extensions);
      expect(reparsedFromPng.data.character_book).toEqual(
        fixture.card.data.character_book
      );
    }

    // Verify Card 3's custom PNG chunks (pHYs and Comment tEXt) survived re-packing
    const exportedC3 = exportCharacterV2ToPng(repo, 'c3');
    const c3Chunks = parsePngChunks(exportedC3.pngBytes);
    expect(c3Chunks.some((c) => c.type === 'pHYs')).toBe(true);
    expect(
      c3Chunks.some(
        (c) =>
          c.type === 'tEXt' &&
          c.data.toString('latin1').startsWith('Comment\0Preserved artwork metadata')
      )
    ).toBe(true);
    // Exactly one 'chara' tEXt chunk exists after re-embedding
    const charaChunks = c3Chunks.filter(
      (c) => c.type === 'tEXt' && c.data.toString('latin1').startsWith('chara\0')
    );
    expect(charaChunks).toHaveLength(1);
  });

  it('replaces existing chara chunk cleanly, handles iTXt fallback, and reflects edited lore_entries on export', () => {
    const repo = openMigratedBookRepo();

    const initialCard: CharaCardV2 = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: '林渊',
        description: '青石矿区杂役弟子',
        personality: '隐忍果决',
        scenario: '矿洞深处',
        first_mes: '……',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: '',
        character_version: '',
        extensions: {},
        character_book: {
          extensions: {},
          entries: [
            {
              keys: ['黑铁残剑'],
              content: '初入矿洞所得残剑',
              extensions: { origin: 'v2' },
              enabled: true,
              insertion_order: 100
            }
          ]
        }
      }
    };

    // Import from iTXt-encoded PNG
    const itxtPng = createItxtCharaPng(initialCard);
    const imported = importCharaCardV2PngToBook(repo, itxtPng, {
      characterId: 'char-linyuan'
    });
    expect(imported.privateLoreEntries).toHaveLength(1);

    // Modify private lore entry inside SQLite and attach a chapter 30 snapshot
    const entry = imported.privateLoreEntries[0]!;
    repo.upsertLoreEntry({
      ...entry,
      content: '已觉醒剑灵的黑铁残剑',
      enabled: false
    });

    repo.upsertCharacterSnapshot({
      id: 'snap-30',
      characterId: 'char-linyuan',
      effectiveChapterIndex: 30,
      location: '玄霄外门',
      powerRealm: '筑基初期',
      physicalMentalStatus: '左肩微伤',
      inventoryJson: '["黑铁残剑","传讯玉简"]',
      relationshipsJson: '[]',
      knownSecretsJson: '["魔道密谋"]',
      isAlive: true,
      sourceChapterId: null
    });

    const exportedWithSnap = exportCharacterV2ToPng(repo, 'char-linyuan', {
      chapterIndex: 31,
      includeDynamicSnapshot: true
    });

    const reparsed = extractCharaCardV2FromPng(exportedWithSnap.pngBytes);
    expect(reparsed.data.character_book?.entries[0]?.content).toBe(
      '已觉醒剑灵的黑铁残剑'
    );
    expect(reparsed.data.character_book?.entries[0]?.enabled).toBe(false);
    expect(reparsed.data.character_book?.entries[0]?.extensions).toEqual({ origin: 'v2' });
    expect(reparsed.data.scenario).toContain('[Chapter 31 Dynamic State]');
    expect(reparsed.data.scenario).toContain('筑基初期');

    // Static core card stored in DB was NOT mutated by snapshot overlay export
    const pureRoundTrip = internalToCharaCardV2({
      character: repo.getCharacter('char-linyuan')!,
      privateLoreEntries: repo.listLoreEntriesByCharacter('char-linyuan')
    });
    expect(pureRoundTrip.data.scenario).toBe('矿洞深处');
  });

  it('rejects corrupted PNG signatures, invalid CRC32, missing chara chunk, and non-V2 specs', () => {
    expect(() => extractCharaCardV2FromPng(new Uint8Array([1, 2, 3, 4]))).toThrow(
      CharaCardFormatError
    );

    const noCharaPng = createMinimalPng();
    expect(() => extractCharaCardV2FromPng(noCharaPng)).toThrow(CharaCardFormatError);

    // Corrupt a byte inside IDAT to trigger CRC32 failure
    const validPng = embedCharaCardV2InPng(noCharaPng, {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Test',
        description: '',
        personality: '',
        scenario: '',
        first_mes: '',
        mes_example: '',
        creator_notes: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        tags: [],
        creator: '',
        character_version: '',
        extensions: {}
      }
    });
    const corrupted = new Uint8Array(validPng);
    corrupted[corrupted.length - 20] ^= 0xff;
    expect(() => extractCharaCardV2FromPng(corrupted)).toThrow(CharaCardFormatError);

    // Reject V1 card lacking spec === 'chara_card_v2'
    const v1Base64 = Buffer.from(
      JSON.stringify({ name: 'Legacy V1', description: 'old' }),
      'utf8'
    ).toString('base64');
    const baseChunks = parsePngChunks(createMinimalPng());
    const iend = baseChunks.findIndex((c) => c.type === 'IEND');
    const v1Png = serializePngChunks([
      ...baseChunks.slice(0, iend),
      { type: 'tEXt', data: Buffer.from(`chara\0${v1Base64}`, 'latin1') },
      ...baseChunks.slice(iend)
    ]);
    expect(() => extractCharaCardV2FromPng(v1Png)).toThrow(CharaCardFormatError);

    // Also verify charaCardV2ToInternal rejects invalid version
    expect(() =>
      charaCardV2ToInternal({
        spec: 'chara_card_v2',
        spec_version: '3.0',
        data: { name: 'Bad' }
      })
    ).toThrow(CharaCardFormatError);

    // Ensure compressed iTXt fails gracefully rather than returning garbage
    const compressedItxtChunks = parsePngChunks(createMinimalPng());
    const iend2 = compressedItxtChunks.findIndex((c) => c.type === 'IEND');
    const compData = Buffer.concat([
      Buffer.from('chara\0', 'latin1'),
      Buffer.from([1, 0]),
      Buffer.from('en\0\0', 'latin1'),
      deflateSync(Buffer.from('test', 'utf8'))
    ]);
    const compPng = serializePngChunks([
      ...compressedItxtChunks.slice(0, iend2),
      { type: 'iTXt', data: compData },
      ...compressedItxtChunks.slice(iend2)
    ]);
    expect(() => extractCharaCardV2FromPng(compPng)).toThrow(CharaCardFormatError);
  });

  it('handles real-world V2 quirks (zTXt, ccv3 replacement, numeric position, trailing padding, edited title/unlock/cleared extensions)', () => {
    const repo = openMigratedBookRepo();

    const baseChunks = parsePngChunks(createMinimalPng([20, 40, 60, 255]));
    const iend = baseChunks.findIndex((c) => c.type === 'IEND');

    const realWorldQuirkyCard = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      create_date: '2025-11-12 @08h 30m 00s',
      data: {
        name: 'Seraphina Quirky',
        description: 'Archivist',
        personality: 'Sharp',
        scenario: 'Station 9',
        first_mes: 'Hello.',
        mes_example: '',
        creator_notes: null,
        system_prompt: null,
        post_history_instructions: null,
        alternate_greetings: null,
        tags: ['scifi'],
        creator: 'chub-user',
        character_version: '2.0',
        extensions: {
          novelFactory: {
            aliases: ['旧外号'],
            roleTier: 'major',
            arcPlan: { act1: '旧弧光' }
          }
        },
        character_book: {
          entries: [
            {
              keys: ['Ring 9'],
              content: 'Solar blackout lore.',
              enabled: true,
              insertion_order: 10,
              comment: 'Original Comment',
              position: 4,
              id: 0,
              priority: 0,
              case_sensitive: null,
              selective: null,
              constant: null,
              secondary_keys: null
            }
          ]
        }
      }
    };

    const base64 = Buffer.from(JSON.stringify(realWorldQuirkyCard), 'utf8').toString('base64');
    const ztxtData = Buffer.concat([
      Buffer.from('chara\0', 'latin1'),
      Buffer.from([0]),
      deflateSync(Buffer.from(base64, 'latin1'))
    ]);
    const staleCcv3Data = Buffer.from(
      `ccv3\0${Buffer.from(JSON.stringify({ spec: 'chara_card_v3' }), 'utf8').toString('base64')}`,
      'latin1'
    );

    const pngWithZtxtAndTrailing = Buffer.concat([
      Buffer.from(
        serializePngChunks([
          ...baseChunks.slice(0, iend),
          { type: 'zTXt', data: ztxtData },
          { type: 'tEXt', data: staleCcv3Data },
          ...baseChunks.slice(iend)
        ])
      ),
      Buffer.from([0, 0, 0, 0]) // trailing padding bytes after IEND
    ]);

    const imported = importCharaCardV2PngToBook(repo, pngWithZtxtAndTrailing, {
      characterId: 'c-quirky'
    });
    expect(imported.character.name).toBe('Seraphina Quirky');
    expect(imported.privateLoreEntries[0]?.title).toBe('Original Comment');

    // Edit lore title, category, and unlockedChapterIndex; clear aliases and arcPlan
    const lore = imported.privateLoreEntries[0]!;
    repo.upsertLoreEntry({
      ...lore,
      title: 'Updated Blackout Rule',
      category: 'rule',
      unlockedChapterIndex: 18
    });
    repo.upsertCharacter({
      ...imported.character,
      aliasesJson: '[]',
      arcPlanJson: '{}'
    });

    const exported = exportCharacterV2ToPng(repo, 'c-quirky');
    const exportedChunks = parsePngChunks(exported.pngBytes);
    // Stale ccv3 chunk must be stripped so V3 readers never read outdated metadata
    expect(
      exportedChunks.some(
        (c) => c.type === 'tEXt' && c.data.toString('latin1').startsWith('ccv3\0')
      )
    ).toBe(false);

    const reparsed = extractCharaCardV2FromPng(exported.pngBytes);
    expect((reparsed as Record<string, unknown>).create_date).toBe(
      '2025-11-12 @08h 30m 00s'
    );
    expect(reparsed.data.character_book?.entries[0]?.name).toBe('Updated Blackout Rule');
    expect(reparsed.data.character_book?.entries[0]?.position).toBe(4);
    expect(reparsed.data.character_book?.entries[0]?.id).toBe(0);
    expect(reparsed.data.character_book?.entries[0]?.priority).toBe(0);

    const nfExt = reparsed.data.extensions.novelFactory as Record<string, unknown>;
    expect(nfExt.aliases).toBeUndefined();
    expect(nfExt.arcPlan).toBeUndefined();

    // Re-importing exported PNG preserves edited lore category & unlockedChapterIndex
    const reimported = importCharaCardV2PngToBook(repo, exported.pngBytes, {
      characterId: 'c-quirky-2'
    });
    expect(reimported.privateLoreEntries[0]?.category).toBe('rule');
    expect(reimported.privateLoreEntries[0]?.unlockedChapterIndex).toBe(18);
  });
});
