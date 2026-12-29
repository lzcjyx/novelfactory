import { useEffect, useState } from 'react';
import { Package, Plus, Trash2 } from 'lucide-react';
import type { UniqueItemRecord } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { EMPTY_CHARACTERS } from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';

export function UniqueItemsPanel() {
  const pushToast = useAppStore((s) => s.pushToast);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const characters = useWorkspaceStore((s) => s.bookState?.characters ?? EMPTY_CHARACTERS);

  const [items, setItems] = useState<UniqueItemRecord[]>([]);
  const [name, setName] = useState('');
  const [holderId, setHolderId] = useState('');
  const [location, setLocation] = useState('');
  const [description, setDescription] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const loadItems = async (targetBookId: string) => {
    try {
      const list = await getApi().listUniqueItems({ bookId: targetBookId });
      setItems(list);
    } catch {
      setItems([]);
    }
  };

  useEffect(() => {
    if (bookId) {
      void loadItems(bookId);
    }
  }, [bookId]);

  if (!bookId) return null;

  const charNameById = new Map(characters.map((c) => [c.id, c.name]));

  const handleAdd = async () => {
    if (!name.trim()) {
      pushToast('warn', '请输入唯一道具名称');
      return;
    }
    setIsBusy(true);
    try {
      await getApi().upsertUniqueItem({
        bookId,
        item: {
          id: crypto.randomUUID(),
          name: name.trim(),
          description: description.trim(),
          isUnique: true,
          currentHolderId: holderId || null,
          holderHistoryJson: '[]',
          location: location.trim(),
          lastChapterIndex: 0
        }
      });
      setName('');
      setLocation('');
      setDescription('');
      await loadItems(bookId);
      pushToast('ok', '已登记唯一道具');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDelete = async (itemId: string) => {
    setIsBusy(true);
    try {
      await getApi().deleteUniqueItem({ bookId, itemId });
      await loadItems(bookId);
      pushToast('ok', '已移除唯一道具记录');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <section
      className="space-y-3 rounded-lg border p-4"
      style={{
        borderColor: 'var(--border-subtle)',
        backgroundColor: 'var(--bg-elevated)'
      }}
      data-testid="unique-items-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Package size={15} style={{ color: 'var(--mark-warm)' }} />
          <h3 className="text-sm font-semibold">唯一道具账本</h3>
          <Badge tone="neutral">{items.length} 件</Badge>
        </div>
        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          配合一致性体检自动检测多主冲突
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="道具名（如：赤霄断剑）"
          data-testid="unique-item-name-input"
          className="nf-input px-2.5 py-1.5 text-xs"
        />
        <select
          value={holderId}
          onChange={(e) => setHolderId(e.target.value)}
          className="nf-input px-2 py-1.5 text-xs"
        >
          <option value="">（无明确持有者）</option>
          {characters.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          value={location}
          onChange={(e) => setLocation(e.target.value)}
          placeholder="当前位置（可选）"
          className="nf-input px-2.5 py-1.5 text-xs"
        />
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void handleAdd()}
          data-testid="add-unique-item-btn"
          className="nf-btn-primary inline-flex items-center justify-center gap-1 px-3 py-1.5 text-xs"
        >
          <Plus size={12} />
          登记道具
        </button>
      </div>

      <input
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="道具说明 / 限制条件（可选）"
        className="nf-input w-full px-2.5 py-1.5 text-xs"
      />

      {items.length > 0 && (
        <div className="space-y-1.5 pt-1">
          {items.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs"
              style={{
                borderColor: 'var(--border-subtle)',
                backgroundColor: 'var(--bg-surface)'
              }}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{item.name}</span>
                <Badge tone={item.currentHolderId ? 'accent' : 'neutral'}>
                  {item.currentHolderId
                    ? `持有者：${charNameById.get(item.currentHolderId) ?? item.currentHolderId}`
                    : '未持有'}
                </Badge>
                {item.location && (
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    @{item.location}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleDelete(item.id)}
                className="nf-btn-ghost p-1"
                title="删除记录"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
