import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

async function startMockWriterExtractorServer() {
  const receivedPrompts: string[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      const body = JSON.parse(await readBody(req)) as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
      };
      const prompt = (body.messages ?? []).map((m) => m.content).join('\n');
      receivedPrompts.push(prompt);

      const isExtract = prompt.includes('chapter_summary_short');
      const content = isExtract
        ? JSON.stringify({
            chapter_summary_short: '人工修订同步：沈烬在矿坑口识破暗桩暗号并决定夜探渡口。',
            timeline_event: {
              story_time_label: '第1年秋 子夜',
              location: '黑铁矿口',
              event_summary: '沈烬同步改稿状态，识破暗桩暗号。',
              participant_character_ids: []
            },
            new_characters: [],
            character_deltas: [],
            foreshadowing_updates: [],
            new_lore_candidates: [
              {
                category: 'rule',
                title: '矿口三梆令',
                keys: ['三梆令', '矿口梆响'],
                content: '执秤司暗探以三短一长梆声封锁矿口。'
              }
            ],
            update_lore_candidates: []
          })
        : '雾灯忽明忽暗，沈烬压低呼吸退入石柱阴影。';

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-v3p1',
          object: 'chat.completion',
          model: body.model ?? 'mock-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop'
            }
          ],
          usage: {
            prompt_tokens: 180,
            completion_tokens: 60,
            total_tokens: 240
          }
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
    receivedPrompts,
    close: () => new Promise<void>((r) => server.close(() => r()))
  };
}

test('V3 P1: floating selection AI toolbar with Diff replace, and manual edit re-extract state flow', async () => {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const tempUserData = mkdtempSync(join(tmpdir(), 'nf-e2e-v3p1-'));
  const mockServer = await startMockWriterExtractorServer();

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

    await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });

    const seeded = await window.evaluate(async (baseUrl) => {
      const api = (
        globalThis as unknown as {
          novelFactory: {
            saveProvider: (input: Record<string, unknown>) => Promise<unknown>;
            saveRoute: (input: Record<string, unknown>) => Promise<unknown>;
            createBook: (input: Record<string, unknown>) => Promise<{ book: { id: string } }>;
            createVolume: (input: Record<string, unknown>) => Promise<{ id: string }>;
            createChapter: (input: Record<string, unknown>) => Promise<{ id: string }>;
            saveHumanEdit: (input: Record<string, unknown>) => Promise<unknown>;
          };
        }
      ).novelFactory;

      await api.saveProvider({
        id: 'mock-p1',
        name: 'Mock P1',
        providerType: 'openai_compatible',
        baseUrl,
        apiKey: 'mock-key-v3p1',
        timeoutMs: 10000,
        isEnabled: true
      });
      for (const role of ['writer', 'extractor']) {
        await api.saveRoute({
          role,
          primary: { providerId: 'mock-p1', model: 'mock-writer' }
        });
      }

      const created = await api.createBook({
        title: '雾灯混编录',
        genrePreset: 'cn_xuanhuan',
        povMode: 'third_limited',
        targetTotalWords: 200000,
        targetChapterWords: 5500
      });
      const bookId = created.book.id;
      const vol = await api.createVolume({
        bookId,
        title: '第一卷',
        arcGoal: '混编工作流验证'
      });
      const ch1 = await api.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 1,
        title: '矿口夜梆',
        outlineBrief: '沈烬人工改稿识破暗桩。'
      });
      await api.createChapter({
        bookId,
        volumeId: vol.id,
        chapterIndex: 2,
        title: '渡口借火',
        outlineBrief: '未写后续章，触发重规划引导。'
      });
      await api.saveHumanEdit({
        bookId,
        chapterId: ch1.id,
        contentMd:
          '矿道尽头的冷风卷着铁屑扑面而来。\n\n雾灯在头顶非常缓慢地摇晃了很久，沈烬心里不禁感到一丝紧张，缓缓压低呼吸退到了冰冷粗糙的石柱阴影里面。\n\n远处传来三短一长的铜梆声。'
      });
      return { bookId, ch1Id: ch1.id };
    }, mockServer.url);

    await window.reload();
    await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });
    await window.getByTestId('nav-studio').click();
    await window.getByTestId('toggle-editor-mode-btn').click();
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue(/非常缓慢地摇晃/);

    // 1. Select prose -> floating AI toolbar appears near selection
    const selectSnippet = async () => {
      await window.getByTestId('studio-prose-textarea').evaluate((el) => {
        const ta = el as HTMLTextAreaElement;
        const needle = '雾灯在头顶非常缓慢地摇晃了很久，沈烬心里不禁感到一丝紧张，缓缓压低呼吸退到了冰冷粗糙的石柱阴影里面。';
        const idx = ta.value.indexOf(needle);
        if (idx < 0) throw new Error('Snippet not found');
        ta.focus();
        ta.setSelectionRange(idx, idx + needle.length);
        ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
    };

    await selectSnippet();
    const toolbar = window.getByTestId('selection-floating-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(toolbar).toContainText('去 AI 味');
    await expect(toolbar).toContainText('压缩节奏');
    await expect(toolbar).toContainText('画面感');
    await window.waitForTimeout(160);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p1-floating-toolbar-dark.png') });

    // Light narrow 1080x700 overflow check with floating toolbar visible
    await window.setViewportSize({ width: 1080, height: 700 });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.waitForTimeout(150);
    const hasOverflow = await window.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p1-floating-toolbar-light-narrow.png') });
    await window.keyboard.press('Control+k');
    await window.getByTestId('palette-item-cmd-theme').click();
    await window.setViewportSize({ width: 1280, height: 800 });

    // 2. Click "压缩节奏" -> opens Diff popover immediately and runs tighten prompt
    await window.getByTestId('selection-action-tighten').click();
    await expect(window.getByTestId('partial-rewrite-diff')).toBeVisible({ timeout: 10_000 });
    await expect(window.getByTestId('partial-rewrite-popover')).toContainText('压缩节奏');
    await expect(window.getByTestId('partial-rewrite-diff')).toContainText('退入石柱阴影');
    await window.waitForTimeout(150);
    await window.screenshot({ path: join(SCREENSHOT_DIR, 'v3p1-rewrite-diff-dark.png') });
    expect(mockServer.receivedPrompts.some((p) => p.includes('压缩节奏'))).toBe(true);

    // Apply -> creates v2 partial_regen, preserves v1
    await window.getByTestId('partial-rewrite-apply-btn').click();
    await expect(window.getByTestId('studio-prose-textarea')).toHaveValue(/退入石柱阴影/);
    const versions = await window.evaluate(
      async (args) => {
        const api = (
          globalThis as unknown as {
            novelFactory: {
              listChapterVersions: (input: { bookId: string; chapterId: string }) => Promise<Array<{ source: string }>>;
            };
          }
        ).novelFactory;
        return api.listChapterVersions(args);
      },
      { bookId: seeded.bookId, chapterId: seeded.ch1Id }
    );
    expect(versions).toHaveLength(2);
    expect(versions.some((v) => v.source === 'partial_regen')).toBe(true);

    // 3. Re-extract chapter state -> banner + pending lore + jump to rolling replan
    await window.getByTestId('reextract-chapter-state-btn').click();
    const banner = window.getByTestId('reextract-result-banner');
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await expect(banner).toContainText('待审词条 +1');
    await expect(window.getByTestId('reextract-goto-replan-btn')).toBeVisible();
    await window.getByTestId('reextract-goto-replan-btn').click();
    await expect(window.getByTestId('rolling-replan-panel')).toBeVisible();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    if (!closed) {
      await app.close();
      closed = true;
    }
    await mockServer.close();
    rmSync(tempUserData, { recursive: true, force: true });
  }
});
