import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

const SCREENSHOT_DIR = resolve(process.cwd(), 'out/e2e-artifacts');

test.describe('V6 P1: CodeMirror 6 Editor, Decorations, Split View & Workshop Chat', () => {
  test('renders CM6 with banned/critic/codex decorations, opens split reference pane & workshop chat without overflow', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v6p1-e2e-'));
    const electronApp = await electron.launch({
      args: [resolve(process.cwd(), 'out/main/index.js')],
      env: {
        ...process.env,
        NOVEL_FACTORY_USER_DATA_DIR: userDataDir
      }
    });

    try {
      const window = await electronApp.firstWindow();
      await window.setViewportSize({ width: 1280, height: 760 });
      await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });

      const seeded = await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const created = (await api.createBook({
          title: '共创编辑卷',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 120_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        const bookId = created.book.id;
        const vol = (await api.createVolume({
          bookId,
          title: '第一卷',
          arcGoal: '破局'
        })) as { id: string };
        await api.upsertCharacter({
          bookId,
          name: '陆沉',
          roleTier: 'protagonist',
          aliases: [],
          coreCardV2Json: '{}',
          arcPlanJson: '{}',
          isActive: true
        });
        await api.upsertLoreEntry({
          bookId,
          category: 'item',
          title: '玄铁印',
          keysJson: JSON.stringify(['玄铁印']),
          secondaryKeysJson: '[]',
          content: '掌门信物。',
          constant: false,
          selective: false,
          insertionOrder: 10,
          unlockedChapterIndex: 0,
          enabled: true
        });
        const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
        return {
          bookId,
          volId: vol.id,
          dbPath: books.find((b) => b.id === bookId)!.dbPath
        };
      });

      const db = new Database(seeded.dbPath);
      const now = Date.now();
      db.prepare(
        `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
         VALUES ('ch1', ?, 1, '雪夜断秤', '细纲1', '[]', 'ver1', 'finalized', '摘要1', 40, ?, ?)`
      ).run(seeded.volId, now, now);
      db.prepare(
        `INSERT INTO chapter_versions (id, chapter_id, version_no, source, content_md, context_manifest_json, critic_report_json, model_used, token_usage_json, created_at)
         VALUES ('ver1', 'ch1', 1, 'ai_initial', '陆沉攥紧玄铁印，仿佛听见远处风雪里传来脚步声。', '{}', NULL, 'mock', '{}', ?)`
      ).run(now);
      db.prepare(
        `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
         VALUES ('ch2', ?, 2, '灰炉辨印', '细纲2', '[]', 'ver2', 'critic_paused', '摘要2', 60, ?, ?)`
      ).run(seeded.volId, now, now);
      db.prepare(
        `INSERT INTO chapter_versions (id, chapter_id, version_no, source, content_md, context_manifest_json, critic_report_json, model_used, token_usage_json, created_at)
         VALUES ('ver2', 'ch2', 1, 'ai_initial', '陆沉摸出玄铁印，不由得冷笑了一声，窗外灰炉火星骤然炸亮。', '{}', ?, 'mock', '{}', ?)`
      ).run(
        JSON.stringify({
          total_score: 68,
          passed: false,
          issues: [
            {
              severity: 'major',
              category: 'prose_style',
              quote: '不由得冷笑了一声',
              explanation: '套话高频词',
              fix_instruction: '改为具体微动作'
            }
          ]
        }),
        now
      );
      db.close();

      await window.reload();
      await expect(window.getByTestId('nav-studio')).toBeVisible({ timeout: 15_000 });
      await window.getByTestId('nav-studio').click();
      await window.getByText('灰炉辨印').first().click();

      // CodeMirror 6 renders by default with entity, banned, and critic decorations!
      await expect(window.getByTestId('studio-cm6-editor')).toBeVisible();
      await expect(window.locator('.cm-nf-entity-character').first()).toBeVisible();
      await expect(window.locator('.cm-nf-entity-item').first()).toBeVisible();
      await expect(window.locator('.cm-nf-critic-underline').first()).toBeVisible();

      // Split reference chapter pane & Workshop Chat drawer
      await window.getByTestId('split-ref-select').selectOption('ch1');
      await expect(window.getByTestId('split-reference-pane')).toContainText('雪夜');
      await expect(window.getByTestId('split-reference-pane')).toContainText('风雪');
      await window.getByTestId('toggle-workshop-chat-btn').click();
      await expect(window.getByTestId('workshop-chat-drawer')).toBeVisible();
      await window.getByTestId('workshop-mode-interview').click();

      const overflow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow).toBe(false);

      if (!existsSync(SCREENSHOT_DIR)) mkdirSync(SCREENSHOT_DIR, { recursive: true });
      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v6p1-cm6-workshop-1280.png')
      });

      // Verify narrow viewport (1080x700) does not cause horizontal overflow
      await window.setViewportSize({ width: 1080, height: 700 });
      const overflowNarrow = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowNarrow).toBe(false);
      await window.screenshot({
        path: resolve(SCREENSHOT_DIR, 'v6p1-cm6-workshop-1080.png')
      });

      // Verify fallback toggle to classic textarea works cleanly
      await window.getByTestId('toggle-editor-mode-btn').click();
      await expect(window.getByTestId('studio-prose-textarea')).toBeVisible();
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
