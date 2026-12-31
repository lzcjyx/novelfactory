import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, _electron as electron } from '@playwright/test';

test.describe('V8 P1: Audit Inline Jump, Batch JSONL Wizard & Updater Card', () => {
  test('jumps from audit conflict into CM6 quick fix, previews/imports Batch JSONL, and renders updater fallback link', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'nf-v8p1-e2e-'));
    const electronApp = await electron.launch({
      args: [resolve(process.cwd(), 'out/main/index.js')],
      env: {
        ...process.env,
        NOVEL_FACTORY_USER_DATA_DIR: userDataDir
      }
    });

    try {
      const window = await electronApp.firstWindow();
      await window.setViewportSize({ width: 1080, height: 700 });
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });

      const seeded = await window.evaluate(async () => {
        const api = (
          globalThis as unknown as {
            novelFactory: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).novelFactory;
        const created = (await api.createBook({
          title: '寒铁卷',
          genrePreset: 'cn_xuanhuan',
          povMode: 'third_limited',
          targetTotalWords: 100_000,
          targetChapterWords: 1200
        })) as { book: { id: string } };
        const bookId = created.book.id;
        const vol = (await api.createVolume({
          bookId,
          title: '第一卷',
          arcGoal: '查案'
        })) as { id: string };
        const ch = (await api.upsertCharacter({
          bookId,
          name: '林渊',
          roleTier: 'protagonist',
          aliases: [],
          coreCardV2Json: '{}',
          arcPlanJson: '{}',
          isActive: true
        })) as { id: string };
        const books = (await api.listBooks()) as Array<{ id: string; dbPath: string }>;
        return {
          bookId,
          volId: vol.id,
          charId: ch.id,
          dbPath: books.find((b) => b.id === bookId)!.dbPath
        };
      });

      const db = new Database(seeded.dbPath);
      try {
        const now = Date.now();
        db.prepare(
          `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
           VALUES ('ch-audit-1', ?, 1, '雨夜断臂', '细纲1', '[]', 'ver-audit-1', 'approved', '摘要1', 28, ?, ?)`
        ).run(seeded.volId, now, now);
        db.prepare(
          `INSERT INTO chapter_versions (id, chapter_id, version_no, source, content_md, context_manifest_json, critic_report_json, model_used, token_usage_json, created_at)
           VALUES ('ver-audit-1', 'ch-audit-1', 1, 'ai_initial', '暴雨倾盆。林渊站在檐下，双手抱拳迎了上去。', '{}', NULL, 'mock', '{}', ?)`
        ).run(now);
        db.prepare(
          `INSERT INTO chapters (id, volume_id, chapter_index, title, outline_brief, beats_json, active_version_id, status, summary_short, word_count, created_at, updated_at)
           VALUES ('ch-batch-2', ?, 2, '黑水渡口', '细纲2', '[]', NULL, 'planned', '', 0, ?, ?)`
        ).run(seeded.volId, now, now);
        db.prepare('UPDATE chapters SET foreshadowing_actions_json = ? WHERE id = ?').run(
          JSON.stringify([{ action: 'plant', title: '缺角副牌', note: '[必现:副牌]' }]), 'ch-batch-2'
        );
        db.prepare(
          `INSERT INTO character_snapshots (id, character_id, effective_chapter_index, is_alive, location, power_realm, physical_mental_status, inventory_json, known_secrets_json, relationships_json, permanent_traits_json, asymmetric_beliefs_json, created_at)
           VALUES ('snap-1', ?, 0, 1, '黑水驿', '引火境', '左臂重伤', '[]', '[]', '[]', '["左臂断"]', '[]', ?)`
        ).run(seeded.charId, now);
      } finally {
        db.close();
      }

      await window.reload();
      await expect(window.getByTestId('nav-codex')).toBeVisible({ timeout: 15_000 });

      // Item 2: Consistency Audit -> inline jump into Studio CM6 + prefilled quick fix popover
      await window.getByTestId('nav-codex').click();
      await window.getByTestId('codex-tab-audit').click();
      await window.getByTestId('run-consistency-audit-btn').click();
      const jumpBtn = window.getByTestId('audit-jump-permanent_trait_contradiction').first();
      await expect(jumpBtn).toBeVisible();
      await expect(jumpBtn).toContainText('定位并修补');
      await jumpBtn.click();

      await expect(window.getByTestId('partial-rewrite-popover')).toBeVisible({ timeout: 8_000 });
      await expect(window.getByTestId('partial-rewrite-instruction-input')).toHaveValue(
        /.+/
      );

      // Item 3 & Item 4: Factory Batch JSONL visual wizard + updater manual download link & checksum
      await window.getByTestId('nav-factory').click();
      await expect(window.getByTestId('batch-jsonl-wizard')).toBeVisible();
      await window.getByTestId('batch-jsonl-wizard').scrollIntoViewIfNeeded();
      await window.getByTestId('export-batch-jsonl-btn').click();
      await expect(window.getByTestId('batch-job-tracker')).toBeVisible();

      const sampleJsonlPath = join(userDataDir, 'batch-result.jsonl');
      writeFileSync(
        sampleJsonlPath,
        JSON.stringify({
          custom_id: 'ch-2-ch-batch-2',
          response: {
            body: {
              model: 'batch-openai-test',
              choices: [
                { message: { content: '浓雾压在黑水渡口，林渊借货船雾气悄然脱身。' } }
              ]
            }
          }
        }) + '\n',
        'utf8'
      );
      await window.getByTestId('import-batch-jsonl-input').setInputFiles(sampleJsonlPath);
      const preview = window.getByTestId('batch-import-preview');
      await expect(preview).toBeVisible();
      await expect(preview).toContainText('黑水渡口');
      await expect(preview).toContainText('0字 →');
      await window.getByTestId('batch-import-confirm-btn').click();
      await expect(window.getByTestId('batch-job-tracker')).toContainText('已回填完成');

      // Item 4: Updater card manual download fallback & checksum hint
      const updaterCard = window.getByTestId('windows-updater-card');
      await updaterCard.scrollIntoViewIfNeeded();
      const link = window.getByTestId('updater-manual-download-link');
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute(
        'href',
        'https://github.com/lzcjyx/novelfactory/releases/latest'
      );
      await expect(window.getByTestId('updater-checksum-hint')).toBeVisible();

      const overflowFactory = await window.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflowFactory).toBe(false);

      // Verify imported chapter draft is immediately visible in Studio
      await window.getByTestId('nav-studio').click();
      await window.getByText('黑水渡口').first().click();
      await expect(window.locator('.cm-content')).toContainText('浓雾压在黑水渡口');
      await window.getByTestId('inspector-tab-critic').click();
      await expect(window.getByTestId('plant-evidence')).toContainText('缺少原词：副牌');
    } finally {
      await electronApp.close();
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
