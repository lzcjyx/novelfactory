import { inflateRawSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  EmbeddingClientPort,
  LlmBaseRequest,
  LlmClientPort,
  LlmStreamEvent,
  LlmStructuredJsonRequest,
  LlmStructuredJsonResponse,
  LlmTextResponse
} from '@main/domain/ports';
import { BookGateService, PipelineRunner } from '@main/app';
import {
  BOOK_MIGRATIONS,
  BookRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { crc32, exportBookManuscript } from '@main/infra/formats';
import { HybridRetriever } from '@main/infra/retrieval';
import type {
  AgentRole,
  ContextManifest
} from '@shared/types/domain';

function parseChapterNumber(req: LlmBaseRequest): number {
  const fromMeta = req.metadata?.chapterId?.match(/^ch-(\d+)$/);
  if (fromMeta) return Number(fromMeta[1]);
  const text = req.userPrompt ?? req.systemPrompt ?? '';
  const match = text.match(/第\s*(\d+)\s*章/);
  return match ? Number(match[1]) : 1;
}

function build3400CharChapterProse(ch: number): string {
  const header = `第${ch}章风雪落定，陆离立在青石廊下，手指抚过袖中旧物。`;
  let body = header;
  if (ch === 1) {
    body +=
      '他在陨星祠暗格里拾得玄铁星晷，晷盘背面刻着天门暗印。北极旧誓由此刻下，陆离默念星晷铭文，确认不可告知苏清。';
  } else if (ch >= 25 && ch <= 27) {
    body +=
      '寒雾漫过观星台，陆离取出玄铁星晷核对北极旧誓的刻度，天门暗印在星光下微微发烫，陈年线索终于严丝合缝。';
  } else if (ch === 28) {
    body +=
      '陆离在天门石碑前嵌合玄铁星晷，北极旧誓彻底应验，天门暗印碎作流萤，他终于向苏清道出尘封二十八章的真相。';
  } else {
    body +=
      '城墙灯火明灭，各方势力围绕星砂矿脉与边关粮道展开试探，陆离暗中记录每一笔往来筹码。';
  }

  const fillers = [
    '风声掠过檐角铜铃，远处巡逻甲士的脚步踏碎薄霜，巷口茶摊的蒸汽在冷夜里散开又聚拢。',
    '案几上的炭盆发出轻微爆响，账册纸页被翻动，墨迹未干的批注静静躺在昏黄灯影之间。',
    '众人在长桌两侧各自权衡得失，无人先掀底牌，目光在茶盏与腰间令牌之间短暂交错。',
    '雪粒子斜斜打在窗纸上，石阶覆上一层浅白，院门外忽然传来马车停驻与车夫压低嗓音的催促。'
  ];
  let idx = 0;
  while (body.replace(/\s+/g, '').length < 3450) {
    body += `\n\n${fillers[idx % fillers.length]!}(段${ch}-${idx + 1})`;
    idx += 1;
  }
  return body;
}

function makeDeterministicVector(text: string): Float32Array {
  const vec = new Float32Array(64);
  const keywords = [
    '玄铁星晷',
    '天门暗印',
    '北极旧誓',
    '陨星祠',
    '星砂矿脉',
    '苏清',
    '陆离',
    '观星台'
  ];
  keywords.forEach((kw, idx) => {
    if (text.includes(kw)) {
      vec[idx] = (vec[idx] ?? 0) + 3;
      vec[idx + 16] = (vec[idx + 16] ?? 0) + 1.5;
    }
  });
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const slot = (code + i) % 64;
    vec[slot] = (vec[slot] ?? 0) + 0.05;
  }
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) sumSq += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sumSq) || 1;
  for (let i = 0; i < vec.length; i += 1) vec[i] = vec[i]! / norm;
  return vec;
}

function verifyZipCrcs(zipBuf: Buffer): string[] {
  const names: string[] = [];
  let offset = 0;
  while (offset + 4 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(offset + 8);
    const crc = zipBuf.readUInt32LE(offset + 14);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw);
    expect(crc32(data)).toBe(crc);
    names.push(name);
    offset = dataStart + compSize;
  }
  return names;
}

describe('Phase 5 Simulated 30-Chapter (~100k-char) Consistency & Stress Test', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db?.open) db.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setup30ChapterBook(opts: { totalChapters: number; chaptersPerVolume: number }) {
    const dir = mkdtempSync(join(tmpdir(), 'nf-stress30-'));
    tempDirs.push(dir);
    const db = openSqliteDatabase(join(dir, 'novel.sqlite'));
    openDbs.push(db);
    runSqliteMigrations(db, BOOK_MIGRATIONS);
    const repo = new BookRepository(db);

    const book = repo.createBook({
      id: 'book-stress',
      title: '星晷纪年',
      genrePreset: 'cn_xuanhuan',
      povMode: 'third_limited',
      targetTotalWords: 120_000,
      targetChapterWords: 3400,
      worldRulesJson: JSON.stringify({
        era_and_geography: '星陨九郡，北极天门封锁百年',
        hard_taboos: ['凡人不可徒手触发天门暗印']
      }),
      masterOutlineJson: JSON.stringify({ logline: '陆离携玄铁星晷追查北极旧誓' }),
      masterOutlineStatus: 'approved',
      styleProfileJson: JSON.stringify({
        toneDescription: '冷冽克制、细节绵密',
        bannedPhrases: ['心中暗自盘算']
      })
    });

    repo.upsertCharacter({
      id: 'char-lu',
      name: '陆离',
      aliasesJson: '["守晷人"]',
      roleTier: 'protagonist',
      coreCardV2Json: JSON.stringify({
        data: {
          description: '陨星祠末代守晷人',
          personality: '审慎果决，言辞克制'
        }
      }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-lu-0',
      characterId: 'char-lu',
      effectiveChapterIndex: 0,
      location: '陨星祠',
      powerRealm: '观星一境',
      physicalMentalStatus: '完好',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });

    repo.upsertCharacter({
      id: 'char-su',
      name: '苏清',
      aliasesJson: '["北府司正"]',
      roleTier: 'major',
      coreCardV2Json: JSON.stringify({
        data: {
          description: '北府司正，擅长推演星历',
          personality: '清醒冷静，讲究实据'
        }
      }),
      avatarPng: null,
      arcPlanJson: '{}',
      isActive: true
    });
    repo.upsertCharacterSnapshot({
      id: 'snap-su-0',
      characterId: 'char-su',
      effectiveChapterIndex: 0,
      location: '北府衙门',
      powerRealm: '观星二境',
      physicalMentalStatus: '完好',
      inventoryJson: '[]',
      relationshipsJson: '[]',
      knownSecretsJson: '[]',
      isAlive: true,
      sourceChapterId: null
    });

    repo.upsertLoreEntry({
      id: 'lore-dial',
      category: 'item',
      title: '玄铁星晷',
      keysJson: '["玄铁星晷","星晷"]',
      secondaryKeysJson: '[]',
      content: '玄铁星晷可测定天门暗印开启时刻，每次启盘折损一丝星力。',
      constant: false,
      selective: false,
      insertionOrder: 10,
      tokenEstimate: 30,
      unlockedChapterIndex: 1,
      enabled: true
    });

    const volCount = Math.ceil(opts.totalChapters / opts.chaptersPerVolume);
    for (let v = 1; v <= volCount; v += 1) {
      repo.createVolume({
        id: `vol-${v}`,
        bookId: book.id,
        volumeIndex: v,
        title: v === 1 ? '陨星拾遗' : v === 2 ? '群城暗流' : '天门启誓',
        arcGoal: `第${v}卷主线推进`,
        outlineJson: '{}',
        outlineStatus: 'approved',
        summaryText: '',
        budgetLimitUsd: 50
      });
    }

    for (let ch = 1; ch <= opts.totalChapters; ch += 1) {
      const volIdx = Math.ceil(ch / opts.chaptersPerVolume);
      const brief =
        ch === 1
          ? '陆离在陨星祠拾得玄铁星晷，发现天门暗印与北极旧誓。'
          : ch >= 25 && ch <= 28
            ? '陆离携带玄铁星晷赴观星台核验北极旧誓与天门暗印，并在第28章回收伏笔。'
            : `第${ch}章：陆离与苏清推进星砂矿脉与边关博弈。`;
      repo.createChapter({
        id: `ch-${ch}`,
        volumeId: `vol-${volIdx}`,
        chapterIndex: ch,
        title: ch === 1 ? '玄铁星晷' : ch === 28 ? '旧誓应验' : `星路第${ch}折`,
        outlineBrief: brief,
        beatsJson: '[]',
        activeVersionId: null,
        status: 'planned',
        summaryShort: '',
        wordCount: 0
      });
    }

    return repo;
  }

  function createStressMockLlm(opts: {
    ch14RepairOnce?: boolean;
    ch22PauseCritic?: boolean;
  }): { client: LlmClientPort; getStats: () => { writerCalls: number; criticCalls: number; extractorCalls: number } } {
    let ch14Attempts = 0;
    let ch22Attempts = 0;
    let writerCalls = 0;
    let criticCalls = 0;
    let extractorCalls = 0;
    let plantedForeshadowingId: string | null = null;

    const usage = {
      promptTokens: 800,
      completionTokens: 1200,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 2000
    };

    const client: LlmClientPort = {
      async generateTextForRole(_role: AgentRole, req: LlmBaseRequest): Promise<LlmTextResponse> {
        return {
          text: `摘要压缩结果：本阶段围绕玄铁星晷、天门暗印与北极旧誓推进（${(req.userPrompt ?? '').slice(0, 24)}）。`,
          model: 'mock-deepseek/deepseek-chat',
          providerId: 'mock-ds',
          usage: { ...usage, totalTokens: 600, promptTokens: 400, completionTokens: 200 },
          costUsd: 0.002,
          finishReason: 'stop'
        };
      },
      async *generateStreamForRole(
        _role: AgentRole,
        req: LlmBaseRequest
      ): AsyncIterable<LlmStreamEvent> {
        writerCalls += 1;
        const ch = parseChapterNumber(req);
        const prose = build3400CharChapterProse(ch);
        yield { type: 'reasoning', delta: `拟写第${ch}章` };
        yield { type: 'text', delta: prose };
        yield {
          type: 'done',
          result: {
            text: prose,
            model: 'mock-deepseek/deepseek-chat',
            providerId: 'mock-ds',
            usage,
            costUsd: 0.01,
            finishReason: 'stop'
          }
        };
      },
      async generateStructuredJsonForRole<T>(
        role: AgentRole,
        req: LlmStructuredJsonRequest<T>
      ): Promise<LlmStructuredJsonResponse<T>> {
        const ch = parseChapterNumber(req);
        let raw: unknown;

        if (role === 'planner') {
          raw = {
            continuity_warning: null,
            beats: [
              {
                beat_index: 1,
                scene_location: ch >= 25 ? '观星台' : '陨星祠',
                pov_character: '陆离',
                characters_present: ch === 1 ? ['陆离'] : ['陆离', '苏清'],
                goal_and_conflict: '推动主线线索与人物试探。',
                information_delta: '核对星晷与局势变化。',
                forbidden_spoilers: [],
                target_words: 3400
              }
            ]
          };
        } else if (role === 'critic') {
          criticCalls += 1;
          if (opts.ch14RepairOnce && ch === 14 && ch14Attempts === 0) {
            ch14Attempts += 1;
            raw = {
              total_score: 64,
              passed: false,
              dimension_scores: {
                world_consistency: 18,
                character_ooc_and_info_gap: 16,
                pacing_and_transition: 16,
                prose_style_and_pov: 14
              },
              issues: [
                {
                  severity: 'major',
                  category: 'transition_jump',
                  quote: '城墙灯火明灭',
                  explanation: '过渡略快',
                  fix_instruction: '补足场景衔接细节'
                }
              ],
              overall_repair_prompt: '补充过渡细节'
            };
          } else if (opts.ch22PauseCritic && ch === 22 && ch22Attempts < 3) {
            ch22Attempts += 1;
            raw = {
              total_score: 62,
              passed: false,
              dimension_scores: {
                world_consistency: 14,
                character_ooc_and_info_gap: 18,
                pacing_and_transition: 15,
                prose_style_and_pov: 15
              },
              issues: [
                {
                  severity: 'critical',
                  category: 'lore_conflict',
                  quote: '北府司正',
                  explanation: '模拟人工裁决卡点',
                  fix_instruction: '需作者确认是否放行'
                }
              ],
              overall_repair_prompt: '确认时间线与权限'
            };
          } else {
            raw = {
              total_score: 89,
              passed: true,
              dimension_scores: {
                world_consistency: 27,
                character_ooc_and_info_gap: 22,
                pacing_and_transition: 22,
                prose_style_and_pov: 18
              },
              issues: [],
              overall_repair_prompt: null
            };
          }
        } else {
          extractorCalls += 1;
          const fidMatch = (req.userPrompt ?? '').match(
            /- ([a-f0-9-]{36}|[a-z0-9_-]{8,}): 《北极旧誓》/
          );
          if (fidMatch) {
            plantedForeshadowingId = fidMatch[1]!;
          }

          const foreshadowingUpdates =
            ch === 1
              ? [
                  {
                    action: 'plant',
                    title: '北极旧誓',
                    description: '玄铁星晷背铭刻有天门暗印与北极旧誓。',
                    importance: 'main_arc',
                    target_resolve_volume: 3,
                    related_character_ids: ['char-lu']
                  }
                ]
              : ch === 28 && plantedForeshadowingId
                ? [
                    {
                      action: 'resolve',
                      foreshadowing_id: plantedForeshadowingId,
                      note: '玄铁星晷嵌合天门石碑，旧誓应验。'
                    }
                  ]
                : [];

          const deltas =
            ch === 1
              ? [
                  {
                    character_id: 'char-lu',
                    location: '陨星祠暗格',
                    power_realm: '观星一境中期',
                    physical_mental_status: '警惕',
                    is_alive: true,
                    inventory_add: ['玄铁星晷'],
                    inventory_remove: [],
                    relationship_changes: [],
                    newly_learned_secrets: ['天门暗印']
                  }
                ]
              : ch === 28
                ? [
                    {
                      character_id: 'char-lu',
                      location: '天门石碑',
                      power_realm: '观星三境',
                      physical_mental_status: '释然',
                      is_alive: true,
                      inventory_add: [],
                      inventory_remove: ['玄铁星晷'],
                      relationship_changes: [
                        {
                          target_character_id: 'char-su',
                          attitude_delta: 40,
                          new_label: '托付生死',
                          reason: '坦白北极旧誓真相'
                        }
                      ],
                      newly_learned_secrets: ['旧誓已解']
                    }
                  ]
                : [];

          raw = {
            chapter_summary_short: `第${ch}章精要：围绕局势推进${ch === 1 ? '并拾得玄铁星晷与天门暗印线索' : ch === 28 ? '并回收北极旧誓伏笔' : ''}。`,
            timeline_event: {
              story_time_label: `第1年 第${ch}日`,
              location: ch >= 25 ? '观星台' : '陨星祠',
              event_summary: `第${ch}章核心事件`,
              participant_character_ids: ['char-lu']
            },
            character_deltas: deltas,
            foreshadowing_updates: foreshadowingUpdates,
            new_lore_candidates: []
          };
        }

        const parsed = req.schema.parse(raw);
        return {
          data: parsed,
          rawText: JSON.stringify(raw),
          repaired: false,
          model: 'mock-deepseek/deepseek-reasoner',
          providerId: 'mock-ds',
          usage: { promptTokens: 400, completionTokens: 300, reasoningTokens: 0, cachedTokens: 0, totalTokens: 700 },
          costUsd: 0.005
        };
      }
    };

    return {
      client,
      getStats: () => ({ writerCalls, criticCalls, extractorCalls })
    };
  }

  it('Scenario A (Mode B FTS5 fallback, simulated): runs 30 chapters (~100k chars) across 3 volumes, recalls ch1 clues at ch25-28, and exports valid split EPUB/MD/TXT', async () => {
    const repo = setup30ChapterBook({ totalChapters: 30, chaptersPerVolume: 10 });
    const retriever = new HybridRetriever(repo, { embeddingClient: null });
    const mock = createStressMockLlm({ ch14RepairOnce: true, ch22PauseCritic: true });
    const runner = new PipelineRunner({
      llm: mock.client,
      gateService: new BookGateService(mock.client),
      retriever,
      chunkBuilder: retriever
    });

    // Volume 1: ch 1-10
    const run1 = await runner.startVolumeRun({
      repo,
      bookId: 'book-stress',
      volumeId: 'vol-1',
      startChapterIndex: 1,
      endChapterIndex: 10,
      options: { passThreshold: 75, maxCriticRetries: 1, inputBudgetTokens: 16_000 }
    });
    expect(run1.status).toBe('completed');

    // Volume 2: ch 11-20 (ch14 auto-repairs once)
    const run2 = await runner.startVolumeRun({
      repo,
      bookId: 'book-stress',
      volumeId: 'vol-2',
      startChapterIndex: 11,
      endChapterIndex: 20,
      options: { passThreshold: 75, maxCriticRetries: 1, inputBudgetTokens: 16_000 }
    });
    expect(run2.status).toBe('completed');

    // Volume 3: ch 21-30 (ch22 pauses for critic, then force_approve resumes to 30)
    const run3 = await runner.startVolumeRun({
      repo,
      bookId: 'book-stress',
      volumeId: 'vol-3',
      startChapterIndex: 21,
      endChapterIndex: 30,
      options: { passThreshold: 75, maxCriticRetries: 1, inputBudgetTokens: 16_000 }
    });
    expect(run3.status).toBe('paused_critic');
    expect(run3.currentChapterIndex).toBe(22);

    const run3Resumed = await runner.resumeRun({
      repo,
      bookId: 'book-stress',
      runId: run3.id,
      action: 'force_approve',
      options: { passThreshold: 75, maxCriticRetries: 1, inputBudgetTokens: 16_000 }
    });
    expect(run3Resumed.status).toBe('completed');

    // Verify ~100k Chinese chars total across 30 chapters
    const allChapters = repo.listChaptersByBook('book-stress');
    expect(allChapters).toHaveLength(30);
    const totalWords = allChapters.reduce((sum, ch) => sum + ch.wordCount, 0);
    expect(totalWords).toBeGreaterThanOrEqual(100_000);

    // Verify 3 arc chunk summaries (1-10, 11-20, 21-30) and 3 volume summaries
    expect(repo.listAllArcChunkSummaries()).toHaveLength(3);
    const vols = repo.listVolumes('book-stress');
    expect(vols.every((v) => v.summaryText.length > 0)).toBe(true);

    // Verify budget ceiling across ALL 30 chapters and rolling summaries on ch30
    for (const ch of allChapters) {
      const ver = repo.getChapterVersion(ch.activeVersionId!)!;
      const manifest = JSON.parse(ver.contextManifestJson) as ContextManifest;
      expect(manifest.totalUsedTokens, `ch${ch.chapterIndex} budget`).toBeLessThanOrEqual(16_000);
      expect(manifest.retrievalMode).toBe('fts_fallback');
    }
    const ch30 = allChapters.find((c) => c.chapterIndex === 30)!;
    const ch30Manifest = JSON.parse(
      repo.getChapterVersion(ch30.activeVersionId!)!.contextManifestJson
    ) as ContextManifest;
    expect(ch30Manifest.rollingSummaries.volumeSummaries).toEqual([1, 2]);
    expect(ch30Manifest.rollingSummaries.arcChunks.length).toBeGreaterThanOrEqual(2);

    // Verify Mode B recall of ch1 planted foreshadowing/item at ch25-28
    const ch26 = allChapters.find((c) => c.chapterIndex === 26)!;
    const ch26Ver = repo.getChapterVersion(ch26.activeVersionId!)!;
    const ch26Manifest = JSON.parse(ch26Ver.contextManifestJson) as ContextManifest;
    expect(ch26Manifest.retrievalMode).toBe('fts_fallback');
    expect(ch26Manifest.totalUsedTokens).toBeLessThanOrEqual(16_000);
    expect(ch26Manifest.foreshadowingIds.length).toBeGreaterThan(0);
    expect(
      ch26Manifest.triggeredLoreEntries.some((l) => l.title === '玄铁星晷')
    ).toBe(true);
    expect(ch26Manifest.ragChunks.some((chunk) => chunk.chapterIndex === 1)).toBe(true);

    // Verify ch28 updated character state & resolved ch1 foreshadowing
    const luSnapAfter28 = repo.getLatestSnapshotBeforeChapter('char-lu', 29)!;
    expect(luSnapAfter28.powerRealm).toBe('观星三境');
    expect(JSON.parse(luSnapAfter28.inventoryJson)).not.toContain('玄铁星晷');
    expect(JSON.parse(luSnapAfter28.knownSecretsJson)).toContain('旧誓已解');

    const foreshadowing = repo.listForeshadowing();
    expect(foreshadowing).toHaveLength(1);
    expect(foreshadowing[0]!.title).toBe('北极旧誓');
    expect(foreshadowing[0]!.status).toBe('resolved');
    expect(foreshadowing[0]!.resolvedChapterIndex).toBe(28);

    // Verify cost ledger & calls (ch14 had 1 extra write+critic, ch22 had retries before force_approve)
    expect(run1.spentUsd + run2.spentUsd + run3Resumed.spentUsd).toBeGreaterThan(0);
    expect(mock.getStats().writerCalls).toBeGreaterThanOrEqual(31);
    expect(mock.getStats().extractorCalls).toBe(30);

    // Export full 100k-char 30-chapter book in all formats + split-volume EPUB ZIP
    const epubFull = exportBookManuscript(repo, { bookId: 'book-stress', format: 'epub' });
    expect(epubFull.chapterCount).toBe(30);
    expect(epubFull.volumeCount).toBe(3);
    expect(epubFull.totalWords).toBeGreaterThanOrEqual(100_000);
    const fullEpubNames = verifyZipCrcs(Buffer.from(epubFull.contentBase64, 'base64'));
    expect(fullEpubNames).toContain('OEBPS/cover.png');
    expect(fullEpubNames).toContain('OEBPS/toc.ncx');
    expect(fullEpubNames).toContain('OEBPS/vol_0003.xhtml');
    expect(fullEpubNames).toContain('OEBPS/ch_0030.xhtml');

    const splitEpub = exportBookManuscript(repo, {
      bookId: 'book-stress',
      format: 'epub',
      splitByVolume: true
    });
    expect(splitEpub.volumeCount).toBe(3);
    const splitNames = verifyZipCrcs(Buffer.from(splitEpub.contentBase64, 'base64'));
    expect(splitNames).toHaveLength(4); // 00-导出清单.txt + 3 volume epubs
  }, 60_000);

  it('Scenario B (Mode A mock Hybrid Embedding + FTS5 RRF, simulated): persists embeddings and recalls ch1 clue at ch10', async () => {
    const repo = setup30ChapterBook({ totalChapters: 10, chaptersPerVolume: 10 });
    const embeddingClient: EmbeddingClientPort = {
      model: 'mock-embedding-64d',
      async embed(texts: string[]) {
        return texts.map((t) => makeDeterministicVector(t));
      }
    };
    const retriever = new HybridRetriever(repo, { embeddingClient });
    const mock = createStressMockLlm({});
    const runner = new PipelineRunner({
      llm: mock.client,
      gateService: new BookGateService(mock.client),
      retriever,
      chunkBuilder: retriever
    });

    const run = await runner.startVolumeRun({
      repo,
      bookId: 'book-stress',
      volumeId: 'vol-1',
      startChapterIndex: 1,
      endChapterIndex: 10,
      options: { passThreshold: 75, maxCriticRetries: 1, inputBudgetTokens: 16_000 }
    });
    expect(run.status).toBe('completed');

    // Verify embeddings were persisted
    const ch1Chunks = repo
      .listMemoryChunks()
      .filter((c) => c.chapterIndex === 1);
    expect(ch1Chunks.length).toBeGreaterThan(0);
    expect(ch1Chunks.every((c) => c.embeddingModel === 'mock-embedding-64d' && c.embeddingDim === 64)).toBe(true);

    // Verify ch10 context manifest ran in hybrid mode (not fts_fallback)
    const ch10 = repo.listChaptersByBook('book-stress').find((c) => c.chapterIndex === 10)!;
    const ch10Ver = repo.getChapterVersion(ch10.activeVersionId!)!;
    const ch10Manifest = JSON.parse(ch10Ver.contextManifestJson) as ContextManifest;
    expect(ch10Manifest.retrievalMode).toBe('hybrid');

    // Verify direct hybrid retrieve for ch1's rare clue returns ch1 chunk
    const hits = await retriever.retrieve({
      queryText: '玄铁星晷 天门暗印 北极旧誓',
      currentChapterIndex: 10,
      topK: 5
    });
    expect(hits.mode).toBe('hybrid');
    expect(hits.hits.some((r) => r.chunk.chapterIndex === 1)).toBe(true);
  }, 30_000);
});
