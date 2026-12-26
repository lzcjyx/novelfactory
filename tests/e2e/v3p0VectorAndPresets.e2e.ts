import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

async function startMockEmbedServer() {
  let embedCalls = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'POST' && req.url?.includes('/embeddings')) {
      embedCalls += 1;
      const body = JSON.parse(await readBody(req)) as { input: string[] | string; model: string };
      const texts = Array.isArray(body.input) ? body.input : [body.input];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          object: 'list',
          model: body.model,
          data: texts.map((t, idx) => ({
            object: 'embedding',
            index: idx,
            embedding: [t.length * 0.01, 0.25, 0.5, 0.75]
          })),
          usage: { prompt_tokens: texts.length * 10, total_tokens: texts.length * 10 }
        })
      );
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    getCalls: () => embedCalls,
    close: () => new Promise<void>((r) => server.close(() => r()))
  };
}

test('V3 P0: heterogeneous preset guidance, Mode A vector index rebuild, and post-replace reindex prompt', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-v3p0-'));
  const embedServer = await startMockEmbedServer();

  const app = await electron.launch({
    args: [resolve(process.cwd(), 'out/main/index.js')],
    env: {
      ...process.env,
      NOVEL_FACTORY_USER_DATA_DIR: tempUserData
    }
  });

  let closed = false;
  try {
    const window = await app.firstWindow();
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    window.on('pageerror', (err) => pageErrors.push(err.message));
    window.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });

    const seeded = await window.evaluate(async (embedBaseUrl) => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            saveProvider: (input: Record<string, unknown>) => Promise<unknown>;
            saveRoute: (input: Record<string, unknown>) => Promise<unknown>;
            saveEmbeddingBinding: (input: { binding: { providerId: string; model: string } }) => Promise<unknown>;
            createBook: (input: Record<string, unknown>) => Promise<{ book: { id: string } }>;
            createVolume: (input: Record<string, unknown>) => Promise<{ id: string }>;
            createChapter: (input: Record<string, unknown>) => Promise<{ id: string }>;
            saveHumanEdit: (input: Record<string, unknown>) => Promise<unknown>;
            listBooks: () => Promise<Array<{ id: string; dbPath: string }>>;
          };
        }
      ).novelFactory;

      await api.saveProvider({
        id: 'mock-embed-prov',
        name: 'Mock Embed',
        providerType: 'openai_compatible',
        baseUrl: embedBaseUrl,
        apiKey: 'mock-key-v3p0',
        timeoutMs: 10000,
        isEnabled: true
      });
      await api.saveRoute({
        role: 'writer',
        primary: { providerId: 'mock-embed-prov', model: 'my-custom-writer' }
      });
      await api.saveEmbeddingBinding({
        binding: { providerId: 'mock-embed-prov', model: 'BAAI/bge-m3' }
      });

      const created = await api.createBook({
        title: '向量重索引测试',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 200000,
        targetChapterWords: 5500
      });
      const bookId = created.book.id;
      const vol = await api.createVolume({
        bookId,
        title: '第一卷',
        arcGoal: '验证向量重建'
      });
      const ch1 = await api.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 1,
        title: '青云宗旧碑',
        outlineBrief: '沈烬路过青云宗。'
      });
      const ch2 = await api.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 2,
        title: '雾夜断桥',
        outlineBrief: '雾夜过桥。'
      });
      await api.saveHumanEdit({
        bookId,
        chapterId: ch1.id,
        contentMd: '沈烬在青云宗旧碑前停下脚步。'
      });
      await api.saveHumanEdit({
        bookId,
        chapterId: ch2.id,
        contentMd: '夜雾漫过断桥，远灯摇晃。'
      });
      const books = await api.listBooks();
      return { bookId, ch1Id: ch1.id, ch2Id: ch2.id, dbPath: books.find((b) => b.id === bookId)!.dbPath };
    }, embedServer.url);

    // Seed 1 stale-model chunk (ch1) + 1 missing-vector chunk (ch2) directly in book SQLite
    const bookDb = new Database(seeded.dbPath, { timeout: 5000 });
    try {
      const insertChunk = bookDb.prepare(`
        INSERT INTO memory_chunks (
          id, source_type, source_id, chapter_index, chunk_text, segmented_tokens,
          embedding_model, embedding_dim, embedding_blob
        ) VALUES (?, 'chapter_prose', ?, ?, ?, ?, ?, ?, ?)
      `);
      const fakeBlob = Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer);
      insertChunk.run('chapter_prose:ch1-old:0', seeded.ch1Id, 1, '沈烬在青云宗旧碑前停下脚步。', '沈烬 青云宗', 'legacy-embed-v1', 4, fakeBlob);
      insertChunk.run('chapter_prose:ch2-miss:0', seeded.ch2Id, 2, '夜雾漫过断桥，远灯摇晃。', '夜雾 断桥', null, null, null);
    } finally {
      bookDb.close();
    }

    await window.reload();
    await expect(window.getByTestId('nav-factory')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-factory').click();

    // 1. Check VectorIndexPanel detects 1 missing + 1 stale-model = 2 pending chunks
    const vecPanel = window.getByTestId('vector-index-panel');
    await expect(vecPanel).toBeVisible();
    await expect(vecPanel).toContainText('待补建 2 个切片');
    await expect(vecPanel).toContainText('缺失：1');
    await expect(vecPanel).toContainText('旧模型：1');

    // 2. Click heterogeneous_economy preset -> asserts note + role hints shown AND custom writer model preserved
    await window.getByTestId('route-preset-heterogeneous_economy').click();
    await expect(window.getByTestId('route-preset-note')).toContainText('gemini-4-hydrogen');
    await expect(window.getByTestId('route-role-hint-extractor')).toContainText('deepseek-flash');
    await expect(window.getByTestId('route-primary-model-input-writer')).toHaveValue('my-custom-writer');

    await vecPanel.scrollIntoViewIfNeeded();
    await window.waitForTimeout(180);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p0-factory-presets-vectors-dark.png') });

    // Light narrow 1080x700 overflow check
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.waitForTimeout(180);
    const hasOverflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p0-factory-presets-vectors-light-narrow.png') });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.setViewportSize({ width: 1280, height: 800 });

    // 3. Trigger missing_or_stale vector rebuild and assert progress + 0 pending
    await window.getByTestId('rebuild-vectors-missing-btn').click();
    await expect(window.getByTestId('vector-rebuild-progress')).toContainText('共更新 2 个切片', {
      timeout: 10_000
    });
    await expect(vecPanel).toContainText('已匹配：2');
    await expect(vecPanel).toContainText('缺失：0');
    await expect(vecPanel).toContainText('旧模型：0');
    expect(embedServer.getCalls()).toBeGreaterThanOrEqual(1);

    // 4. Cross-chapter replace triggers one-click post-replace vector sync prompt
    await window.keyboard.press('Control+Shift+h');
    await window.getByTestId('replace-find-input').fill('青云宗');
    await window.getByTestId('replace-with-input').fill('太玄宗');
    await window.getByTestId('replace-preview-btn').click();
    await expect(window.getByTestId('replace-hit-1')).toBeVisible({ timeout: 10_000 });
    await window.getByTestId('replace-arm-btn').click();
    await window.getByTestId('replace-confirm-btn').click();
    await expect(window.getByTestId('replace-reindex-vectors-btn')).toBeVisible({ timeout: 10_000 });
    await window.getByTestId('replace-reindex-vectors-btn').click();
    await expect(window.getByTestId('replace-reindex-vectors-btn')).toHaveCount(0, { timeout: 10_000 });

    // Verify no missing/stale chunks remain in VectorIndexPanel
    await window.keyboard.press('Escape');
    await window.getByTestId('refresh-vector-status-btn').click();
    await expect(vecPanel).toContainText('缺失：0');
    await expect(vecPanel).toContainText('旧模型：0');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    if (!closed) {
      await app.close();
      closed = true;
    }
    await embedServer.close();
    rmSync(tempUserData, { recursive: true, force: true });
  }
});
