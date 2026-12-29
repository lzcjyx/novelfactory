import { useState } from 'react';
import { CalendarClock, Plus, Trash2 } from 'lucide-react';
import type { BookIndexRecord, SeriesWithBooks } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { getApi } from '@renderer/lib/ipc';

interface SharedTimelineEvent {
  id: string;
  eraOrder: number;
  eraLabel: string;
  title: string;
  note: string;
  bookId: string | null;
}

function parseSharedTimeline(raw: string): SharedTimelineEvent[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
      .map((e, idx) => ({
        id: typeof e.id === 'string' && e.id ? e.id : `ev-${idx}`,
        eraOrder: typeof e.eraOrder === 'number' ? e.eraOrder : idx + 1,
        eraLabel: typeof e.eraLabel === 'string' ? e.eraLabel : `纪元 ${idx + 1}`,
        title: typeof e.title === 'string' ? e.title : '',
        note: typeof e.note === 'string' ? e.note : '',
        bookId: typeof e.bookId === 'string' ? e.bookId : null
      }))
      .filter((e) => e.title.trim().length > 0)
      .sort((a, b) => a.eraOrder - b.eraOrder);
  } catch {
    return [];
  }
}

export function SeriesTimelineEditor({
  series,
  books,
  onSaved
}: {
  series: SeriesWithBooks;
  books: readonly BookIndexRecord[];
  onSaved: () => Promise<void>;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const events = parseSharedTimeline(series.sharedTimelineJson);
  const bookMap = new Map(books.map((b) => [b.id, b.title]));

  const [eraOrder, setEraOrder] = useState(
    events.length > 0 ? Math.max(...events.map((e) => e.eraOrder)) + 1 : 1
  );
  const [eraLabel, setEraLabel] = useState('');
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [bookId, setBookId] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const persist = async (nextEvents: SharedTimelineEvent[]) => {
    setIsBusy(true);
    try {
      await getApi().upsertSeries({
        id: series.id,
        name: series.name,
        description: series.description,
        sharedTimelineJson: JSON.stringify(nextEvents)
      });
      await onSaved();
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleAdd = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      pushToast('warn', '请填写跨书事件标题');
      return;
    }
    const next: SharedTimelineEvent[] = [
      ...events,
      {
        id: `ste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        eraOrder: Number.isFinite(eraOrder) ? eraOrder : events.length + 1,
        eraLabel: eraLabel.trim() || `纪元 ${eraOrder}`,
        title: cleanTitle,
        note: note.trim(),
        bookId: bookId || null
      }
    ].sort((a, b) => a.eraOrder - b.eraOrder);
    await persist(next);
    setEraOrder((v) => v + 1);
    setEraLabel('');
    setTitle('');
    setNote('');
    pushToast('ok', '已添加跨书共享时间线事件');
  };

  const handleDelete = async (id: string) => {
    const next = events.filter((e) => e.id !== id);
    await persist(next);
  };

  return (
    <div
      className="space-y-2 border-t pt-2.5 text-xs"
      style={{ borderColor: 'var(--border-subtle)' }}
      data-testid={`series-timeline-${series.id}`}
    >
      <div className="flex items-center gap-1.5 font-medium" style={{ color: 'var(--text-secondary)' }}>
        <CalendarClock size={12.5} style={{ color: 'var(--mark-warm)' }} />
        <span>跨书共享时间线 ({events.length})</span>
      </div>

      {events.length > 0 && (
        <div className="space-y-1">
          {events.map((ev) => (
            <div
              key={ev.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11.5px]"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
            >
              <div className="min-w-0 flex-1 space-x-2">
                <span className="font-mono-data text-[10.5px]" style={{ color: 'var(--mark-warm)' }}>
                  #{ev.eraOrder}
                </span>
                <Badge tone="neutral">{ev.eraLabel}</Badge>
                <span className="font-medium">{ev.title}</span>
                {ev.bookId && bookMap.get(ev.bookId) && (
                  <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    《{bookMap.get(ev.bookId)}》
                  </span>
                )}
                {ev.note && (
                  <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    · {ev.note}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleDelete(ev.id)}
                className="nf-btn-ghost p-0.5"
                aria-label="删除时间线事件"
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="number"
          value={eraOrder}
          onChange={(e) => setEraOrder(Number(e.target.value) || 1)}
          className="nf-input font-mono-data w-14 px-2 py-1 text-[11px]"
          aria-label="顺序号"
          title="时间先后顺序号"
        />
        <input
          value={eraLabel}
          onChange={(e) => setEraLabel(e.target.value)}
          placeholder="纪元/年份（如：天启三年）"
          data-testid="series-timeline-era-input"
          className="nf-input w-36 px-2 py-1 text-[11px]"
        />
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="关键跨书事件"
          data-testid="series-timeline-title-input"
          className="nf-input min-w-[140px] flex-1 px-2 py-1 text-[11px]"
        />
        <select
          value={bookId}
          onChange={(e) => setBookId(e.target.value)}
          className="nf-input px-2 py-1 text-[11px]"
          aria-label="所属作品"
        >
          <option value="">跨书通用</option>
          {books.map((b) => (
            <option key={b.id} value={b.id}>
              《{b.title}》
            </option>
          ))}
        </select>
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="备注（可选）"
          className="nf-input min-w-[120px] flex-1 px-2 py-1 text-[11px]"
        />
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void handleAdd()}
          data-testid="series-timeline-add-btn"
          className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
        >
          <Plus size={11} />
          添加事件
        </button>
      </div>
    </div>
  );
}
