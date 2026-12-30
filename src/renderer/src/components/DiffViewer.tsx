import { useMemo } from 'react';
import { computeLineDiff } from '@shared/utils/textDiff';

export { computeLineDiff };

export function DiffViewer({
  beforeLabel,
  afterLabel,
  beforeText,
  afterText
}: {
  beforeLabel: string;
  afterLabel: string;
  beforeText: string;
  afterText: string;
}) {
  const ops = useMemo(
    () => computeLineDiff(beforeText, afterText),
    [beforeText, afterText]
  );

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const op of ops) {
      if (op.type === 'add') added += 1;
      if (op.type === 'del') removed += 1;
    }
    return { added, removed };
  }, [ops]);

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
    >
      <div
        className="flex items-center justify-between border-b px-3.5 py-2 text-[11.5px]"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      >
        <div className="flex items-center gap-2">
          <span style={{ color: 'var(--status-danger)' }}>− {beforeLabel}</span>
          <span style={{ color: 'var(--text-muted)' }}>→</span>
          <span style={{ color: 'var(--status-ok)' }}>+ {afterLabel}</span>
        </div>
        <div className="font-mono-data flex items-center gap-2.5 text-[11px]">
          <span style={{ color: 'var(--status-ok)' }}>+{stats.added}</span>
          <span style={{ color: 'var(--status-danger)' }}>−{stats.removed}</span>
        </div>
      </div>

      <div className="pane-scroll min-h-0 flex-1 overflow-auto p-1.5">
        {ops.length === 0 ? (
          <p className="p-4 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            两版本内容均为空
          </p>
        ) : (
          <div className="space-y-0.5 text-[13.5px] leading-relaxed">
            {ops.map((op, idx) => {
              const bg =
                op.type === 'add'
                  ? 'var(--diff-add-bg)'
                  : op.type === 'del'
                    ? 'var(--diff-del-bg)'
                    : 'transparent';
              const color =
                op.type === 'add'
                  ? 'var(--diff-add-text)'
                  : op.type === 'del'
                    ? 'var(--diff-del-text)'
                    : 'var(--text-secondary)';
              const marker = op.type === 'add' ? '+' : op.type === 'del' ? '−' : ' ';
              const markBg =
                op.type === 'add'
                  ? 'color-mix(in srgb, var(--status-ok) 30%, transparent)'
                  : 'color-mix(in srgb, var(--status-danger) 30%, transparent)';
              return (
                <div
                  key={`${idx}-${op.type}`}
                  className="grid grid-cols-[2rem_2rem_1rem_1fr] items-start gap-2 rounded-[4px] px-2 py-0.5"
                  style={{ background: bg, color }}
                >
                  <span className="font-mono-data text-right text-[10.5px] opacity-45">
                    {op.oldLine ?? ''}
                  </span>
                  <span className="font-mono-data text-right text-[10.5px] opacity-45">
                    {op.newLine ?? ''}
                  </span>
                  <span className="font-mono-data select-none text-center text-[11px] font-semibold">
                    {marker}
                  </span>
                  <span className="whitespace-pre-wrap break-words">
                    {op.inlineSegments && op.inlineSegments.length > 0 ? (
                      op.inlineSegments.map((seg, sIdx) =>
                        seg.changed ? (
                          <mark
                            key={sIdx}
                            className="rounded-[2px] px-[1px] text-inherit"
                            style={{ background: markBg }}
                            data-testid={op.type === 'add' ? 'diff-inline-add' : 'diff-inline-del'}
                          >
                            {seg.text}
                          </mark>
                        ) : (
                          <span key={sIdx}>{seg.text}</span>
                        )
                      )
                    ) : (
                      op.text || '\u00a0'
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
