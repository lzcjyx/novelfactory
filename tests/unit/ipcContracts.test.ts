import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@shared/contracts/channels';
import {
  AiRuntimeSettingsSchema,
  DEFAULT_AI_RUNTIME_SETTINGS,
  resolveAiRuntimeSettings
} from '@shared/contracts/ai';
import {
  BookRestoreBackupInputSchema,
  CreateBookInputSchema,
  CreateChapterInputSchema,
  CreateVolumeInputSchema,
  ExportManuscriptInputSchema,
  ListModelsInputSchema,
  PartialRewriteInputSchema,
  PipelineRuntimeOptionsSchema,
  PipelineStreamEventSchema,
  ReplaceAcrossChaptersInputSchema,
  ResumePipelineInputSchema,
  SaveEmbeddingBindingInputSchema,
  SearchAcrossChaptersInputSchema,
  StartPipelineInputSchema,
  UpsertLoreInputSchema
} from '@shared/contracts/pipeline';

const registeredHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    removeHandler: (channel: string) => {
      registeredHandlers.delete(channel);
    },
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      registeredHandlers.set(channel, handler);
    }
  }
}));

import { registerIpcHandlers } from '@main/ipc/registerHandlers';
import { HealthService } from '@main/app/healthService';

describe('IPC Channels, Zod Contracts & Safe Handler Redaction', () => {
  it('defines unique non-empty IPC channel names', () => {
    const values = Object.values(IPC_CHANNELS);
    expect(values.length).toBeGreaterThan(30);
    expect(new Set(values).size).toBe(values.length);
    for (const ch of values) {
      expect(ch).toMatch(/^[a-z]+:[a-zA-Z0-9]+$/);
    }
  });

  it('validates boundary constraints on key IPC schemas', () => {
    expect(() => CreateBookInputSchema.parse({ title: '   ' })).toThrow();
    expect(() =>
      CreateBookInputSchema.parse({ title: '好书', targetChapterWords: 50 })
    ).toThrow();
    expect(CreateBookInputSchema.parse({ title: '好书' }).genrePreset).toBe(
      'cn_xuanhuan'
    );

    expect(() =>
      StartPipelineInputSchema.parse({
        bookId: 'b1',
        volumeId: 'v1',
        startChapterIndex: 0,
        endChapterIndex: 5
      })
    ).toThrow();

    expect(
      ResumePipelineInputSchema.parse({
        bookId: 'b1',
        runId: 'r1',
        action: 'force_approve',
        newBudgetLimitUsd: 2.5
      }).action
    ).toBe('force_approve');

    expect(() =>
      UpsertLoreInputSchema.parse({
        bookId: 'b1',
        category: 'faction',
        title: '宗门',
        content: '说明',
        unlockedChapterIndex: -1
      })
    ).toThrow();

    const parsedEvt = PipelineStreamEventSchema.parse({
      type: 'writer_text',
      runId: 'r1',
      bookId: 'b1',
      chapterId: 'c1',
      chapterIndex: 1,
      delta: '风起云涌。',
      beatIndex: 2,
      totalBeats: 5,
      timestamp: Date.now()
    });
    expect(parsedEvt.type).toBe('writer_text');
    expect(parsedEvt.type === 'writer_text' && parsedEvt.totalBeats).toBe(5);

    const parsedReset = PipelineStreamEventSchema.parse({
      type: 'writer_beat_reset',
      runId: 'r1',
      bookId: 'b1',
      chapterId: 'c1',
      chapterIndex: 1,
      beatIndex: 2,
      totalBeats: 5,
      attempt: 1,
      maxAttempts: 2,
      reason: 'NETWORK_ERROR（unexpected EOF）',
      timestamp: Date.now()
    });
    expect(parsedReset.type).toBe('writer_beat_reset');
    expect(() =>
      PipelineStreamEventSchema.parse({
        type: 'writer_beat_reset',
        runId: 'r1',
        bookId: 'b1',
        chapterId: 'c1',
        chapterIndex: 1,
        beatIndex: 0,
        attempt: 1,
        maxAttempts: 2,
        reason: 'err',
        timestamp: Date.now()
      })
    ).toThrow();

    expect(SaveEmbeddingBindingInputSchema.parse({ binding: null }).binding).toBeNull();
    expect(
      SaveEmbeddingBindingInputSchema.parse({
        binding: { providerId: 'gem', model: 'gemini-embedding-001' }
      }).binding?.model
    ).toBe('gemini-embedding-001');
    expect(() =>
      ExportManuscriptInputSchema.parse({ bookId: 'b1', format: 'rtf' })
    ).toThrow();
    expect(
      ExportManuscriptInputSchema.parse({ bookId: 'b1', format: 'pdf' }).format
    ).toBe('pdf');
    expect(
      ExportManuscriptInputSchema.parse({ bookId: 'b1', format: 'opml' }).format
    ).toBe('opml');
    expect(
      ExportManuscriptInputSchema.parse({ bookId: 'b1', format: 'epub' }).format
    ).toBe('epub');
    expect(() =>
      PartialRewriteInputSchema.parse({
        bookId: 'b1',
        chapterId: 'c1',
        fullContentMd: '正文',
        selectedText: '',
        selectionStart: 0,
        selectionEnd: 1
      })
    ).toThrow();
    expect(
      CreateVolumeInputSchema.parse({ bookId: 'b1', title: '第一卷' }).title
    ).toBe('第一卷');
    expect(
      CreateChapterInputSchema.parse({ bookId: 'b1', volumeId: 'v1', title: '第一章' }).title
    ).toBe('第一章');
    expect(() => ListModelsInputSchema.parse({ providerId: '' })).toThrow();
    expect(() => ListModelsInputSchema.parse({ providerId: '   ' })).toThrow();
    expect(ListModelsInputSchema.parse({ providerId: '  proxy-1  ' }).providerId).toBe('proxy-1');

    // Runtime throttle / cooldown settings contract bounds
    expect(AiRuntimeSettingsSchema.parse({})).toEqual(DEFAULT_AI_RUNTIME_SETTINGS);
    expect(() =>
      AiRuntimeSettingsSchema.parse({ sessionLimitCooldownMs: -1, interStageDelayMs: 0 })
    ).toThrow();
    expect(() =>
      AiRuntimeSettingsSchema.parse({ sessionLimitCooldownMs: 120_001, interStageDelayMs: 0 })
    ).toThrow();
    expect(() =>
      AiRuntimeSettingsSchema.parse({ sessionLimitCooldownMs: 1000, interStageDelayMs: 60_001 })
    ).toThrow();
    expect(() =>
      AiRuntimeSettingsSchema.parse({ sessionLimitCooldownMs: 1000.5, interStageDelayMs: 0 })
    ).toThrow();
    expect(resolveAiRuntimeSettings({ sessionLimitCooldownMs: -50, interStageDelayMs: 99_999 })).toEqual({
      sessionLimitCooldownMs: 0,
      interStageDelayMs: 60_000
    });
    expect(resolveAiRuntimeSettings({ sessionLimitCooldownMs: null, interStageDelayMs: '' })).toEqual(
      DEFAULT_AI_RUNTIME_SETTINGS
    );
    expect(resolveAiRuntimeSettings({ sessionLimitCooldownMs: false, interStageDelayMs: [] })).toEqual(
      DEFAULT_AI_RUNTIME_SETTINGS
    );
    expect(resolveAiRuntimeSettings({ sessionLimitCooldownMs: ' 7500 ', interStageDelayMs: '2500' })).toEqual({
      sessionLimitCooldownMs: 7500,
      interStageDelayMs: 2500
    });
    expect(PipelineRuntimeOptionsSchema.parse({ interStageDelayMs: 3500 }).interStageDelayMs).toBe(3500);
    expect(() => PipelineRuntimeOptionsSchema.parse({ interStageDelayMs: -10 })).toThrow();
  });

  it('supports ai:getRuntimeSettings and ai:saveRuntimeSettings with validation', async () => {
    registeredHandlers.clear();
    const settings = new Map<string, unknown>();
    const fakeGlobalRepo = {
      listProviders: () => [],
      getDecryptedProvider: () => null,
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: unknown) => {
        settings.set(k, v);
      }
    };
    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({ electronVersion: '45.0.0', nodeVersion: '24.0.0', platform: 'win32' }),
          getAppMeta: () => ({ name: 'AI Novel Factory', version: '0.1.0', isPackaged: false })
        }
      }),
      globalRepo: fakeGlobalRepo as never
    });

    const getSettings = registeredHandlers.get(IPC_CHANNELS.AI_GET_RUNTIME_SETTINGS)!;
    const saveSettings = registeredHandlers.get(IPC_CHANNELS.AI_SAVE_RUNTIME_SETTINGS)!;
    expect(await getSettings({}, undefined)).toEqual({
      sessionLimitCooldownMs: 5000,
      interStageDelayMs: 0
    });
    expect(
      await saveSettings({}, { sessionLimitCooldownMs: 8000, interStageDelayMs: 4000 })
    ).toEqual({
      sessionLimitCooldownMs: 8000,
      interStageDelayMs: 4000
    });
    expect(await getSettings({}, undefined)).toEqual({
      sessionLimitCooldownMs: 8000,
      interStageDelayMs: 4000
    });
    await expect(
      saveSettings({}, { sessionLimitCooldownMs: -1, interStageDelayMs: 0 })
    ).rejects.toThrow();
  });

  it('supports ai:getEmbeddingBinding and ai:saveEmbeddingBinding fallback path cleanly', async () => {
    registeredHandlers.clear();
    const settings = new Map<string, unknown>();
    const fakeGlobalRepo = {
      listProviders: () => [{ id: 'p1', name: 'OpenAI', isEnabled: true }],
      getProviderMeta: (id: string) =>
        id === 'p1' ? { id: 'p1', name: 'OpenAI', isEnabled: true } : null,
      getDecryptedProvider: () => ({ apiKey: 'sk-dummy-123456' }),
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: unknown) => {
        settings.set(k, v);
      }
    };

    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({
            electronVersion: '45.0.0',
            nodeVersion: '24.0.0',
            platform: 'win32'
          }),
          getAppMeta: () => ({
            name: 'AI Novel Factory',
            version: '0.1.0',
            isPackaged: false
          })
        }
      }),
      globalRepo: fakeGlobalRepo as never
    });

    const getEmb = registeredHandlers.get(IPC_CHANNELS.AI_GET_EMBEDDING_BINDING)!;
    const saveEmb = registeredHandlers.get(IPC_CHANNELS.AI_SAVE_EMBEDDING_BINDING)!;

    expect((await getEmb({}, undefined)) as { effectiveMode: string }).toMatchObject({
      effectiveMode: 'fts_fallback'
    });
    expect(
      (await saveEmb({}, { binding: { providerId: 'p1', model: 'text-embedding-3-small' } })) as {
        effectiveMode: string;
      }
    ).toMatchObject({ effectiveMode: 'hybrid' });
    await expect(
      saveEmb({}, { binding: { providerId: 'unknown', model: 'x' } })
    ).rejects.toThrow(/does not exist/i);
    expect((await saveEmb({}, { binding: null })) as { effectiveMode: string }).toMatchObject({
      effectiveMode: 'fts_fallback'
    });

    // Disabled provider in fallback path must still report fts_fallback
    const fakeGlobalRepoDisabled = {
      ...fakeGlobalRepo,
      getProviderMeta: (id: string) =>
        id === 'p-off' ? { id: 'p-off', name: 'Disabled', isEnabled: false } : null
    };
    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({
            electronVersion: '45.0.0',
            nodeVersion: '24.0.0',
            platform: 'win32'
          }),
          getAppMeta: () => ({
            name: 'AI Novel Factory',
            version: '0.1.0',
            isPackaged: false
          })
        }
      }),
      globalRepo: fakeGlobalRepoDisabled as never
    });
    const saveEmbDisabled = registeredHandlers.get(IPC_CHANNELS.AI_SAVE_EMBEDDING_BINDING)!;
    expect(
      (await saveEmbDisabled({}, { binding: { providerId: 'p-off', model: 'm1' } })) as {
        effectiveMode: string;
      }
    ).toMatchObject({ effectiveMode: 'fts_fallback' });

    // DeepSeek provider must be rejected for embedding binding and legacy DeepSeek binding degrades to fts_fallback
    const fakeGlobalRepoDeepSeek = {
      ...fakeGlobalRepo,
      getSetting: () => ({ providerId: 'p-ds', model: 'text-embedding-3-small' }),
      getProviderMeta: (id: string) =>
        id === 'p-ds' ? { id: 'p-ds', name: 'DeepSeek', providerType: 'deepseek', isEnabled: true } : null
    };
    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({
            electronVersion: '45.0.0',
            nodeVersion: '24.0.0',
            platform: 'win32'
          }),
          getAppMeta: () => ({
            name: 'AI Novel Factory',
            version: '0.1.0',
            isPackaged: false
          })
        }
      }),
      globalRepo: fakeGlobalRepoDeepSeek as never
    });
    const getEmbDs = registeredHandlers.get(IPC_CHANNELS.AI_GET_EMBEDDING_BINDING)!;
    const saveEmbDs = registeredHandlers.get(IPC_CHANNELS.AI_SAVE_EMBEDDING_BINDING)!;
    expect((await getEmbDs({}, undefined)) as { effectiveMode: string }).toMatchObject({
      effectiveMode: 'fts_fallback'
    });
    await expect(
      saveEmbDs({}, { binding: { providerId: 'p-ds', model: 'deepseek-flash' } })
    ).rejects.toThrow(/DeepSeek|不支持 Embedding/i);
  });

  it('hardens partialRewrite, saveHumanEdit manifest preservation, book locks, and embedding refresh', async () => {
    registeredHandlers.clear();
    const leakedKey = 'sk-partialRewriteSecret987654321';
    const refreshSpy = vi.fn();
    let isLocked = false;
    let storedVersions: Array<{
      id: string;
      chapterId: string;
      contextManifestJson: string;
      source: string;
    }> = [
      {
        id: 'v1',
        chapterId: 'c1',
        contextManifestJson: '{"chapterIndex":1,"totalBudgetTokens":16000}',
        source: 'ai_initial'
      }
    ];
    let llmReply = '```markdown\n润色后的新句子。\n```';
    let llmError: Error | null = null;

    const fakeCtx = {
      repo: {
        getBook: () => ({
          id: 'b1',
          povMode: 'third_limited',
          styleProfileJson: JSON.stringify({ bannedPhrases: ['仿佛'] })
        }),
        getChapter: (id: string) =>
          id === 'c1' ? { id: 'c1', chapterIndex: 1, title: '起风', activeVersionId: storedVersions[storedVersions.length - 1]!.id } : null,
        getChapterVersion: (vid: string) => storedVersions.find((v) => v.id === vid) ?? null,
        transaction: <T>(fn: () => T): T => fn(),
        createChapterVersion: (v: { id: string; chapterId: string; contextManifestJson: string; source: string }) => {
          storedVersions.push(v);
          return v;
        },
        setActiveChapterVersion: vi.fn()
      },
      pipelineRunner: {
        isBookLocked: () => isLocked
      }
    };
    const fakeWm = {
      ensureOpened: () => fakeCtx,
      syncBookIndex: vi.fn(),
      refreshAllEmbeddingClients: refreshSpy
    };
    const fakeGlobalRepo = {
      listProviders: () => [{ id: 'p1' }],
      getDecryptedProvider: () => ({ apiKey: leakedKey }),
      saveProvider: vi.fn((p: unknown) => p),
      deleteProvider: vi.fn()
    };
    const fakeModelRouter = {
      generateTextForRole: vi.fn(async () => {
        if (llmError) throw llmError;
        return {
          text: llmReply,
          providerId: 'p1',
          model: 'writer-m',
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 15
          },
          costUsd: 0.001
        };
      })
    };

    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({ electronVersion: '45.0.0', nodeVersion: '24.0.0', platform: 'win32' }),
          getAppMeta: () => ({ name: 'AI Novel Factory', version: '0.1.0', isPackaged: false })
        }
      }),
      workspaceManager: fakeWm as never,
      globalRepo: fakeGlobalRepo as never,
      modelRouter: fakeModelRouter as never
    });

    const partialRewrite = registeredHandlers.get(IPC_CHANNELS.CHAPTER_PARTIAL_REWRITE)!;
    const saveEdit = registeredHandlers.get(IPC_CHANNELS.CHAPTER_SAVE_HUMAN_EDIT)!;
    const switchVer = registeredHandlers.get(IPC_CHANNELS.CHAPTER_SWITCH_VERSION)!;
    const saveProv = registeredHandlers.get(IPC_CHANNELS.AI_SAVE_PROVIDER)!;
    const delProv = registeredHandlers.get(IPC_CHANNELS.AI_DELETE_PROVIDER)!;

    // 1. Offset mismatch rejected
    await expect(
      partialRewrite({}, {
        bookId: 'b1',
        chapterId: 'c1',
        fullContentMd: '前文，旧句子，后文。',
        selectedText: '错误的片段',
        selectionStart: 3,
        selectionEnd: 6
      })
    ).rejects.toThrow(/do not match/i);

    // 2. Whitespace-only selection rejected
    await expect(
      partialRewrite({}, {
        bookId: 'b1',
        chapterId: 'c1',
        fullContentMd: '前文   后文',
        selectedText: '   ',
        selectionStart: 2,
        selectionEnd: 5
      })
    ).rejects.toThrow(/empty or whitespace/i);

    // 3. Outer markdown code fence stripped cleanly
    const rewritten = (await partialRewrite({}, {
      bookId: 'b1',
      chapterId: 'c1',
      fullContentMd: '前文，旧句子，后文。',
      selectedText: '旧句子',
      selectionStart: 3,
      selectionEnd: 6,
      mode: 'polish'
    })) as { rewrittenText: string };
    expect(rewritten.rewrittenText).toBe('润色后的新句子。');

    // 4. Secret redacted if writer throws
    llmError = new Error(`Upstream boom with ${leakedKey}`);
    await expect(
      partialRewrite({}, {
        bookId: 'b1',
        chapterId: 'c1',
        fullContentMd: '前文，旧句子，后文。',
        selectedText: '旧句子',
        selectionStart: 3,
        selectionEnd: 6
      })
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(leakedKey) && msg.includes('REDACTED');
    });
    llmError = null;

    // 5. partial_regen preserves active version's contextManifestJson and persists modelUsed + tokenUsage
    const savedPartial = (await saveEdit({}, {
      bookId: 'b1',
      chapterId: 'c1',
      contentMd: '前文，润色后的新句子。，后文。',
      source: 'partial_regen',
      modelUsed: 'p1/writer-m',
      tokenUsage: {
        promptTokens: 10,
        completionTokens: 5,
        reasoningTokens: 2,
        cachedTokens: 0,
        totalTokens: 15
      }
    })) as { version: { contextManifestJson: string; modelUsed: string; tokenUsageJson: string } };
    expect(savedPartial.version.contextManifestJson).toContain('"totalBudgetTokens":16000');
    expect(savedPartial.version.modelUsed).toBe('p1/writer-m');
    expect(JSON.parse(savedPartial.version.tokenUsageJson).totalTokens).toBe(15);

    // Human edits ignore modelUsed/tokenUsage spoofing
    const savedHuman = (await saveEdit({}, {
      bookId: 'b1',
      chapterId: 'c1',
      contentMd: '人工改写正文',
      source: 'human_edit',
      modelUsed: 'spoofed-model',
      tokenUsage: {
        promptTokens: 99,
        completionTokens: 1,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens: 100
      }
    })) as { version: { modelUsed: string; tokenUsageJson: string } };
    expect(savedHuman.version.modelUsed).toBe('human');
    expect(JSON.parse(savedHuman.version.tokenUsageJson).totalTokens).toBe(0);

    // 6. Active pipeline lock blocks saveHumanEdit and switchChapterVersion
    isLocked = true;
    await expect(
      saveEdit({}, { bookId: 'b1', chapterId: 'c1', contentMd: '冲突写入' })
    ).rejects.toThrow(/运行中/);
    await expect(
      switchVer({}, { bookId: 'b1', chapterId: 'c1', versionId: 'v1' })
    ).rejects.toThrow(/运行中/);
    isLocked = false;

    // 7. saveProvider and deleteProvider refresh open embedding clients
    await saveProv({}, { id: 'p1', name: 'OpenAI', providerType: 'openai', isEnabled: false });
    await delProv({}, { providerId: 'p1' });
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });

  it('registers all request channels and redacts API keys on thrown IPC errors', async () => {
    registeredHandlers.clear();
    const leakedKey = 'sk-testSuperSecretKey987654321';
    const fakeGlobalRepo = {
      listProviders: () => [{ id: 'p1' }],
      getDecryptedProvider: () => ({ apiKey: leakedKey }),
      saveProvider: () => {
        throw new Error(`Provider failed with key ${leakedKey} and AIzaSyDummyTestKey123456`);
      }
    };

    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({
            electronVersion: '45.0.0',
            nodeVersion: '24.0.0',
            platform: 'win32'
          }),
          getAppMeta: () => ({
            name: 'AI Novel Factory',
            version: '0.1.0',
            isPackaged: false
          })
        }
      }),
      globalRepo: fakeGlobalRepo as never
    });

    for (const ch of Object.values(IPC_CHANNELS)) {
      if (
        ch === IPC_CHANNELS.PIPELINE_EVENT ||
          ch === IPC_CHANNELS.BOOK_LOCAL_MIRROR_STATUS ||
        ch === IPC_CHANNELS.BOOK_VECTOR_INDEX_PROGRESS
      ) {
        continue;
      }
      expect(registeredHandlers.has(ch)).toBe(true);
    }

    const saveHandler = registeredHandlers.get(IPC_CHANNELS.AI_SAVE_PROVIDER)!;
    await expect(
      saveHandler({}, { id: 'p1', name: 'DeepSeek', providerType: 'deepseek' })
    ).rejects.toSatisfy((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return !msg.includes(leakedKey) && !msg.includes('AIzaSyDummyTestKey123456') && msg.includes('REDACTED');
    });

    // Zod validation rejects malformed IPC input before invoking business service
    const pingHandler = registeredHandlers.get(IPC_CHANNELS.HEALTH_PING)!;
    await expect(pingHandler({}, { clientTime: -5 })).rejects.toThrow();

    // AI_LIST_MODELS validates input and delegates to ModelRouter.listModels
    const listModelsSpy = vi.fn(async (providerId: string) => ({
      ok: true,
      providerId,
      models: [{ id: 'gpt-6.1-sol', isEmbedding: false }],
      latencyMs: 12
    }));
    registerIpcHandlers({
      healthService: new HealthService({
        clock: { nowMs: () => 123 },
        runtime: {
          getVersions: () => ({ electronVersion: '45.0.0', nodeVersion: '24.0.0', platform: 'win32' }),
          getAppMeta: () => ({ name: 'AI Novel Factory', version: '0.1.0', isPackaged: false })
        }
      }),
      globalRepo: fakeGlobalRepo as never,
      modelRouter: { listModels: listModelsSpy } as never
    });
    const listModelsHandler = registeredHandlers.get(IPC_CHANNELS.AI_LIST_MODELS)!;
    await expect(listModelsHandler({}, { providerId: '' })).rejects.toThrow();
    await expect(listModelsHandler({}, { providerId: '   ' })).rejects.toThrow();
    const listRes = (await listModelsHandler({}, { providerId: '  p1  ' })) as {
      ok: boolean;
      models: Array<{ id: string }>;
    };
    expect(listModelsSpy).toHaveBeenCalledWith('p1');
    expect(listRes.ok).toBe(true);
    expect(listRes.models[0]?.id).toBe('gpt-6.1-sol');

    // P2 contract validation: export mutual exclusions, backup filename regex, search/replace schemas
    expect(() =>
      ExportManuscriptInputSchema.parse({
        bookId: 'b1',
        format: 'txt',
        splitByVolume: true,
        splitByChapter: true
      })
    ).toThrow();
    expect(() =>
      ExportManuscriptInputSchema.parse({
        bookId: 'b1',
        format: 'md',
        splitByChapter: true
      })
    ).toThrow();
    expect(() =>
      ExportManuscriptInputSchema.parse({
        bookId: 'b1',
        format: 'bible_md',
        splitByVolume: true
      })
    ).toThrow();
    expect(
      ExportManuscriptInputSchema.parse({
        bookId: 'b1',
        format: 'txt',
        splitByChapter: true,
        indentParagraphs: true
      }).indentParagraphs
    ).toBe(true);
    expect(
      ExportManuscriptInputSchema.parse({
        bookId: 'b1',
        format: 'bible_md'
      }).format
    ).toBe('bible_md');

    expect(() =>
      BookRestoreBackupInputSchema.parse({ bookId: 'b1', fileName: '../global.sqlite' })
    ).toThrow();
    expect(
      BookRestoreBackupInputSchema.parse({
        bookId: 'b1',
        fileName: 'novel-20261226-101112-345-manual-a1b2c3.sqlite'
      }).fileName
    ).toBe('novel-20261226-101112-345-manual-a1b2c3.sqlite');

    expect(() =>
      SearchAcrossChaptersInputSchema.parse({ bookId: 'b1', query: '' })
    ).toThrow();
    expect(() =>
      ReplaceAcrossChaptersInputSchema.parse({
        bookId: 'b1',
        query: 'a',
        replaceWith: 'b',
        chapterIds: []
      })
    ).toThrow();
  });
});
