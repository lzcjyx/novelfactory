import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookGateService } from '@main/app/bookGateService';
import { PipelineRunner } from '@main/app/pipelineRunner';
import { PromptTrialService } from '@main/app/workspace/promptTrialService';
import { getDbTotalChanges, type OpenedBookContext } from '@main/app/workspace/types';
import { ContextAssembler } from '@main/domain/memory/contextAssembler';
import { buildPresetTemplate } from '@main/domain/prompts';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import { OpenAICompatAdapter } from '@main/infra/ai/openAiCompatAdapter';
import { HybridRetriever } from '@main/infra/retrieval';
import {
  BOOK_MIGRATIONS, GLOBAL_MIGRATIONS, BookRepository, GlobalRepository,
  openSqliteDatabase, runSqliteMigrations, type SqliteDatabase
} from '@main/infra/db';
import { RunPromptTrialSchema, type PreparePromptTrial } from '@shared/contracts/promptTrial';
import { seedEvalBookDatabase } from '../eval/evalHarnessHelpers';
import { getEvalChapters } from '../eval/fixture';

const primary = { providerId: 'local', model: 'mock-pen', temperature: 0.73, maxOutputTokens: 2048,
  thinking: { enabled: true, level: 'xhigh' as const }, samplingOptions: { minP: 0.15 } };
const reply = {
  providerId: primary.providerId, model: primary.model, text: '风声很轻。“夜深了。”', costUsd: 0.001,
  usage: { promptTokens: 200, completionTokens: 100, cachedTokens: 0, reasoningTokens: 0, totalTokens: 300 }
};
let ctx: OpenedBookContext;
let globalDb: SqliteDatabase;
let globalRepo: GlobalRepository;
let trials: PromptTrialService;
let adapter: OpenAICompatAdapter;
let input: PreparePromptTrial;

beforeEach(() => {
  globalDb = openSqliteDatabase(':memory:');
  runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);
  globalRepo = new GlobalRepository(globalDb, {
    isEncryptionAvailable: () => false,
    encrypt: () => { throw new Error('unexpected vault access'); },
    decrypt: () => { throw new Error('unexpected vault access'); }
  });
  globalRepo.saveProvider({ id: 'local', name: '测试', providerType: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1' });
  globalRepo.upsertAgentRoute({ role: 'writer', primary, fallback: { ...primary, model: 'fallback' } });
  globalRepo.upsertPricing('openai_compatible', primary.model, { inputPerMillionUsd: 2, outputPerMillionUsd: 6 });
  adapter = new OpenAICompatAdapter({ clientFactory: () => { throw new Error('network disabled'); } });
  const router = ModelRouter.fromGlobalRepository(globalRepo, { adapters: [adapter] });
  const db = openSqliteDatabase(':memory:');
  runSqliteMigrations(db, BOOK_MIGRATIONS);
  const repo = new BookRepository(db);
  const { book } = seedEvalBookDatabase(repo, getEvalChapters(3), 1);
  repo.updateBook(book.id, { styleProfileJson: JSON.stringify({ bannedPhrases: ['风声很轻'] }) });
  ctx = {
    db, repo, bookId: book.id, dbPath: ':memory:', retriever: new HybridRetriever(repo),
    gateService: new BookGateService(router), pipelineRunner: new PipelineRunner({ llm: router }),
    lastBackedUpTotalChanges: 0
  };
  trials = new PromptTrialService(globalRepo, router);
  input = { bookId: book.id, chapterId: 'eval-ch-3', inputBudgetTokens: 16000, a: 'active', b: 'fanqie_fast' };
});

afterEach(() => {
  trials.dispose();
  ctx.db.close();
  globalDb.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('V9 P2e writer A/B trials', () => {
  it('upgrades v4 routing rows without losing thinking and round-trips primary and fallback options', () => {
    const legacy = openSqliteDatabase(':memory:');
    try {
      runSqliteMigrations(legacy, GLOBAL_MIGRATIONS.filter((m) => m.version <= 4));
      legacy.prepare(`INSERT INTO ai_providers (id, name, provider_type, created_at, updated_at)
        VALUES ('local', 'Mock', 'openai_compatible', 0, 0)`).run();
      legacy.prepare(`INSERT INTO model_routing_presets (role, primary_provider_id, primary_model, primary_thinking_json, updated_at)
        VALUES ('writer', 'local', 'legacy', ?, 0)`).run(JSON.stringify(primary.thinking));
      runSqliteMigrations(legacy, GLOBAL_MIGRATIONS);
      const store = new GlobalRepository(legacy, {
        isEncryptionAvailable: () => false, encrypt: () => '', decrypt: () => ''
      });
      expect(store.getAgentRoute('writer')?.primary).toEqual({ providerId: 'local', model: 'legacy', thinking: primary.thinking });
      const route = {
        role: 'writer' as const, primary: { ...primary, cacheControl: false },
        fallback: { providerId: 'local', model: 'backup', samplingOptions: { logitBias: { '12': 2 } }, cacheControl: true }
      };
      store.upsertAgentRoute(route);
      expect(store.listAgentRoutes()).toEqual([route]);
    } finally { legacy.close(); }
  });

  it('assembles once locally, pins a single pair, and only saves the adopted book writer', async () => {
    const before = getDbTotalChanges(ctx.db);
    const assemble = vi.spyOn(ContextAssembler.prototype, 'assemble');
    const external = vi.spyOn(ctx.retriever, 'retrieve');
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const generate = vi.spyOn(adapter, 'generateText').mockImplementation(async () => { await gate; return reply; });
    const preview = await trials.prepare(ctx, input);
    expect(assemble).toHaveBeenCalledTimes(1);
    expect(assemble.mock.calls[0]![0].persistLoreActivationState).toBe(false);
    expect(external).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(preview.thinking).toBe('xhigh');
    expect(preview.estimatedUsd).toBeCloseTo(((preview.a.inputTokens + preview.b.inputTokens) * 2 + 4096 * 6) / 1e6, 8);
    const ref = { bookId: ctx.bookId, trialId: preview.trialId };
    expect(RunPromptTrialSchema.safeParse(ref).success).toBe(false);
    expect(RunPromptTrialSchema.safeParse({ ...ref, confirmed: true, model: 'other' }).success).toBe(false);
    const running = trials.run(ctx, { ...ref, confirmed: true });
    expect(generate).toHaveBeenCalledTimes(2);
    await expect(trials.run(ctx, { ...ref, confirmed: true })).rejects.toThrow(/重新估算/);
    await expect(trials.prepare(ctx, input)).rejects.toThrow(/进行中/);
    finish();
    const result = await running;
    const [, bindingA, reqA] = generate.mock.calls[0]!;
    const [, bindingB, reqB] = generate.mock.calls[1]!;
    expect(bindingA).toMatchObject(primary);
    expect(bindingB).toEqual(bindingA);
    expect(reqA.userPrompt).toContain(ctx.repo.getChapter(input.chapterId)!.outlineBrief);
    expect(reqA.userPrompt).toContain('正文须逐一写出原词：副牌');
    expect(reqA.systemPrompt).not.toContain('副牌');
    expect(result.a).toMatchObject({ plantEvidence: [{ status: 'missing', missingTerms: ['副牌'] }] });
    expect(reqA.userPrompt).toBe(reqB.userPrompt);
    expect(reqA.systemPrompt).not.toBe(reqB.systemPrompt);
    expect(result.a).toMatchObject({ ok: true, banned: [{ phrase: '风声很轻', count: 1 }], costUsd: 0.001 });
    expect(globalRepo.listUsageLogs()).toHaveLength(2);
    expect(getDbTotalChanges(ctx.db)).toBe(before);
    expect(ctx.repo.listPipelineRuns()).toEqual([]);
    expect(trials.adopt(ctx, { ...ref, side: 'b' })).toEqual({ versionNo: 1 });
    expect(ctx.repo.listPromptOverrides()).toMatchObject([{ promptKey: 'prose_scene_writer', presetId: 'fanqie_fast' }]);
    expect(globalRepo.listPromptTemplates()).toHaveLength(0);
    expect(ctx.repo.listChapterVersions(input.chapterId)).toHaveLength(0);
    expect(() => trials.adopt(ctx, { ...ref, side: 'b' })).toThrow(/失效/);
  });

  it('keeps the successful draft on a peer failure without leaking diagnostics or trying a fallback', async () => {
    const generate = vi.spyOn(adapter, 'generateText').mockResolvedValueOnce(reply)
      .mockRejectedValueOnce(new Error('sensitive-error-contents'));
    const draft = { ...buildPresetTemplate('prose_scene_writer', 'baseline'), presetId: 'baseline' as const };
    draft.systemTemplate += '\n只描写近景。';
    const { trialId } = await trials.prepare(ctx, { ...input, a: 'draft', b: 'active', draft });
    const ref = { bookId: ctx.bookId, trialId };
    const result = await trials.run(ctx, { ...ref, confirmed: true });
    expect(result.a.ok).toBe(true);
    expect(result.b.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('sensitive-error-contents');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(() => trials.adopt(ctx, { ...ref, side: 'b' })).toThrow(/完整/);
    trials.adopt(ctx, { ...ref, side: 'a' });
    expect(ctx.repo.getPromptOverride('prose_scene_writer')?.systemTemplate).toBe(draft.systemTemplate);
  });

  it('rejects duplicate templates, invalid variables, wrong books, expired quotes and stale settings before sending', async () => {
    const generate = vi.spyOn(adapter, 'generateText').mockResolvedValue(reply);
    await expect(trials.prepare(ctx, { ...input, b: 'baseline' })).rejects.toThrow(/相同/);
    const base = buildPresetTemplate('prose_scene_writer', 'baseline');
    await expect(trials.prepare(ctx, { ...input, b: 'draft', draft: {
      ...base, presetId: 'baseline', userTemplate: `${base.userTemplate} {{bad_var}}`
    } })).rejects.toThrow(/bad_var/);
    const first = await trials.prepare(ctx, input);
    await expect(trials.run(ctx, { bookId: 'other', trialId: first.trialId, confirmed: true })).rejects.toThrow(/失效/);
    ctx.repo.updateChapter(input.chapterId, { outlineBrief: '新细纲' });
    await expect(trials.run(ctx, { ...first, confirmed: true })).rejects.toThrow(/变化/);
    const second = await trials.prepare(ctx, input);
    globalRepo.upsertAgentRoute({ role: 'writer', primary: { ...primary, temperature: 0.1 } });
    await expect(trials.run(ctx, { ...second, confirmed: true })).rejects.toThrow(/变化/);
    vi.useFakeTimers();
    const expired = await trials.prepare(ctx, input);
    vi.advanceTimersByTime(16 * 60_000);
    await expect(trials.run(ctx, { ...expired, confirmed: true })).rejects.toThrow(/失效/);
    vi.spyOn(ctx.pipelineRunner, 'isBookLocked').mockReturnValue(true);
    await expect(trials.prepare(ctx, input)).rejects.toThrow(/流水线/);
    expect(generate).not.toHaveBeenCalled();
  });

  it('aborts both pending requests and invalidates the comparison without saving drafts', async () => {
    const before = getDbTotalChanges(ctx.db);
    let aborts = 0;
    vi.spyOn(adapter, 'generateText').mockImplementation((_p, _b, request) => new Promise((_resolve, reject) => {
      request.abortSignal!.addEventListener('abort', () => { aborts++; reject(new Error('aborted')); });
    }));
    const preview = await trials.prepare(ctx, input);
    const running = trials.run(ctx, { ...preview, confirmed: true });
    trials.cancel(preview);
    expect((await running).cancelled).toBe(true);
    expect(aborts).toBe(2);
    expect(getDbTotalChanges(ctx.db)).toBe(before);
    expect(() => trials.adopt(ctx, { ...preview, side: 'a' })).toThrow(/失效/);
  });

  it('distinguishes missing pricing, truncated output and changed book templates', async () => {
    globalRepo.upsertPricing('openai_compatible', primary.model, { inputPerMillionUsd: 0, outputPerMillionUsd: 0 });
    vi.spyOn(adapter, 'generateText').mockResolvedValueOnce({ ...reply, finishReason: 'MAX_TOKENS' }).mockResolvedValueOnce(reply);
    const preview = await trials.prepare(ctx, input);
    expect(preview.estimatedUsd).toBeNull();
    const result = await trials.run(ctx, { ...preview, confirmed: true });
    expect(result.a).toMatchObject({ ok: true, truncated: true, costUsd: null });
    expect(() => trials.adopt(ctx, { ...preview, side: 'a' })).toThrow(/完整/);
    ctx.repo.savePromptOverride({ promptKey: 'prose_scene_writer', presetId: 'baseline', ...buildPresetTemplate('prose_scene_writer', 'baseline') });
    expect(() => trials.adopt(ctx, { ...preview, side: 'b' })).toThrow(/已更新/);
  });
});
