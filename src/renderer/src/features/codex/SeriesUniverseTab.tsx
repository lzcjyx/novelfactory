import { useEffect, useState } from 'react';
import { Globe, Link2, Plus, RefreshCw, Trash2, Unlink } from 'lucide-react';
import type { BookIndexRecord, SeriesWithBooks } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { SeriesTimelineEditor } from './SeriesTimelineEditor';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

export function SeriesUniverseTab() {
  const pushToast = useAppStore((s) => s.pushToast);
  const activeBookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [seriesList, setSeriesList] = useState<SeriesWithBooks[]>([]);
  const [books, setBooks] = useState<BookIndexRecord[]>([]);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [linkBookId, setLinkBookId] = useState<Record<string, string>>({});
  const [linkRole, setLinkRole] = useState<Record<string, string>>({});
  const [sourceBookId, setSourceBookId] = useState('');
  const [targetBookId, setTargetBookId] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const loadAll = async () => {
    try {
      const [s, b] = await Promise.all([getApi().listSeries(), getApi().listBooks()]);
      setSeriesList(s);
      setBooks(b);
      if (!sourceBookId && activeBookId) setSourceBookId(activeBookId);
      if (!targetBookId && b.length >= 2) {
        const other = b.find((x) => x.id !== (activeBookId ?? b[0]!.id));
        if (other) setTargetBookId(other.id);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    void loadAll();
  }, [activeBookId]);

  const bookById = new Map(books.map((b) => [b.id, b]));

  const handleCreate = async () => {
    if (!newName.trim()) {
      pushToast('warn', '请输入系列宇宙名称');
      return;
    }
    setIsBusy(true);
    try {
      await getApi().upsertSeries({ name: newName.trim(), description: newDesc.trim() });
      setNewName('');
      setNewDesc('');
      await loadAll();
      pushToast('ok', '已创建跨书共享宇宙');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDelete = async (seriesId: string) => {
    setIsBusy(true);
    try {
      await getApi().deleteSeries({ seriesId });
      await loadAll();
      pushToast('ok', '已删除系列宇宙');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleLink = async (seriesId: string, existingCount: number) => {
    const bookId = linkBookId[seriesId] || activeBookId || '';
    if (!bookId) return;
    setIsBusy(true);
    try {
      await getApi().linkBookToSeries({
        seriesId,
        bookId,
        readingOrder: existingCount + 1,
        roleLabel: linkRole[seriesId] || '主线'
      });
      await loadAll();
      pushToast('ok', '已将作品关联至系列宇宙');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleUnlink = async (seriesId: string, bookId: string) => {
    setIsBusy(true);
    try {
      await getApi().unlinkBookFromSeries({ seriesId, bookId });
      await loadAll();
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSync = async () => {
    if (!sourceBookId || !targetBookId || sourceBookId === targetBookId) {
      pushToast('warn', '请选择不同的源书与目标书');
      return;
    }
    setIsBusy(true);
    try {
      const res = await getApi().syncEntitiesBetweenBooks({
        sourceBookId,
        targetBookId
      });
      if (targetBookId === activeBookId) {
        await refreshActiveBook();
      }
      pushToast(
        'ok',
        `跨书同步完成：新增角色 ${res.syncedCharacters}、世界书 ${res.syncedLore}（去重跳过 ${res.skippedDuplicates}）`
      );
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="series-universe-tab">
      <section
        className="space-y-3 rounded-lg border p-4"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      >
        <div className="flex items-center gap-2">
          <Globe size={15} style={{ color: 'var(--accent)' }} />
          <h3 className="text-[14px] font-semibold">Series 多书共享宇宙</h3>
          <Badge tone="neutral">{seriesList.length} 个宇宙</Badge>
        </div>
        <p className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
          管理多部曲、前传与番外的阅读顺序，并支持跨书去重同步角色卡与世界书词条。
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="系列名称（如：雾都宇宙）"
            className="nf-input min-w-[180px] flex-1 px-2.5 py-1.5 text-xs"
            data-testid="series-name-input"
          />
          <input
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="宇宙简介 / 核心纪元（可选）"
            className="nf-input min-w-[200px] flex-[1.5] px-2.5 py-1.5 text-xs"
          />
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleCreate()}
            data-testid="series-create-btn"
            className="nf-btn-primary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
          >
            <Plus size={12.5} />
            新建宇宙
          </button>
        </div>
      </section>

      {seriesList.length === 0 ? (
        <div className="py-10 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
          暂无系列宇宙，先在上方创建一个宇宙以关联多部作品。
        </div>
      ) : (
        <div className="space-y-3">
          {seriesList.map((s) => (
            <div
              key={s.id}
              className="space-y-2.5 rounded-lg border p-3.5"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="text-[13.5px] font-semibold">{s.name}</div>
                  {s.description && (
                    <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                      {s.description}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleDelete(s.id)}
                  className="nf-btn-ghost p-1"
                  aria-label="删除宇宙"
                >
                  <Trash2 size={13} />
                </button>
              </div>

              <div className="flex flex-wrap gap-2">
                {s.books.map((link) => {
                  const info = bookById.get(link.bookId);
                  return (
                    <div
                      key={link.bookId}
                      className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11.5px]"
                      style={{
                        borderColor: 'var(--border-subtle)',
                        background: 'var(--bg-rail)'
                      }}
                    >
                      <span className="font-mono-data" style={{ color: 'var(--text-muted)' }}>
                        #{link.readingOrder}
                      </span>
                      <span className="font-medium">{info?.title ?? link.bookId}</span>
                      <Badge tone="neutral">{link.roleLabel}</Badge>
                      <button
                        type="button"
                        onClick={() => void handleUnlink(s.id, link.bookId)}
                        className="nf-btn-ghost p-0.5"
                        title="移出系列"
                      >
                        <Unlink size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                <select
                  value={linkBookId[s.id] ?? activeBookId ?? ''}
                  onChange={(e) => setLinkBookId((prev) => ({ ...prev, [s.id]: e.target.value }))}
                  className="nf-input px-2 py-1 text-xs"
                >
                  {books.map((b) => (
                    <option key={b.id} value={b.id}>
                      《{b.title}》
                    </option>
                  ))}
                </select>
                <select
                  value={linkRole[s.id] ?? '主线'}
                  onChange={(e) => setLinkRole((prev) => ({ ...prev, [s.id]: e.target.value }))}
                  className="nf-input px-2 py-1 text-xs"
                >
                  <option value="主线">主线</option>
                  <option value="前传">前传</option>
                  <option value="续作">续作</option>
                  <option value="番外">番外</option>
                </select>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleLink(s.id, s.books.length)}
                  className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
                >
                  <Link2 size={12} />
                  关联作品
                </button>
              </div>

              <SeriesTimelineEditor series={s} books={books} onSaved={loadAll} />
            </div>
          ))}
        </div>
      )}

      <section
        className="space-y-2.5 rounded-lg border p-4"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      >
        <div className="text-[13px] font-semibold">跨书设定同步（自动去重）</div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            value={sourceBookId}
            onChange={(e) => setSourceBookId(e.target.value)}
            className="nf-input px-2 py-1 text-xs"
            aria-label="源书"
          >
            <option value="">选择源书…</option>
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                源：《{b.title}》
              </option>
            ))}
          </select>
          <span style={{ color: 'var(--text-muted)' }}>→</span>
          <select
            value={targetBookId}
            onChange={(e) => setTargetBookId(e.target.value)}
            className="nf-input px-2 py-1 text-xs"
            aria-label="目标书"
          >
            <option value="">选择目标书…</option>
            {books.map((b) => (
              <option key={b.id} value={b.id}>
                目标：《{b.title}》
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={isBusy || !sourceBookId || !targetBookId || sourceBookId === targetBookId}
            onClick={() => void handleSync()}
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs"
          >
            <RefreshCw size={12} />
            同步角色与世界书
          </button>
        </div>
      </section>
    </div>
  );
}
