import { useMemo } from 'react';

interface DiffOp {
  type: 'same' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

function computeLineDiff(beforeText: string, afterText: string): DiffOp[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  const n = a.length;
  const m = b.length;

  // Guard against quadratic blowup on huge inputs by falling back to prefix/suffix diff.
  if (n * m > 120_000) {
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < n - prefix &&
      suffix < m - prefix &&
      a[n - 1 - suffix] === b[m - 1 - suffix]
    ) {
      suffix += 1;
    }
    const ops: DiffOp[] = [];
    for (let i = 0; i < prefix; i += 1) {
      ops.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: i + 1 });
    }
    for (let i = prefix; i < n - suffix; i += 1) {
      ops.push({ type: 'del', text: a[i]!, oldLine: i + 1 });
    }
    for (let i = prefix; i < m - suffix; i += 1) {
      ops.push({ type: 'add', text: b[i]!, newLine: i + 1 });
    }
    for (let i = 0; i < suffix; i += 1) {
      ops.push({
        type: 'same',
        text: a[n - suffix + i]!,
        oldLine: n - suffix + i + 1,
        newLine: m - suffix + i + 1
      });
    }
    return ops;
  }

  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] =
        a[i] === b[j]
          ? nextRow[j + 1]! + 1
          : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: 'del', text: a[i]!, oldLine: i + 1 });
      i += 1;
    } else {
      ops.push({ type: 'add', text: b[j]!, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', text: a[i]!, oldLine: i + 1 });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'add', text: b[j]!, newLine: j + 1 });
    j += 1;
  }
  return ops;
}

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
      className="flex h-full flex-col overflow-hidden rounded-lg border"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
    >
      <div
        className="flex items-center justify-between border-b px-4 py-2 text-xs"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-surface)' }}
      >
        <div className="flex items-center gap-2">
          <span style={{ color: 'var(--status-danger)' }}>− {beforeLabel}</span>
          <span style={{ color: 'var(--text-muted)' }}>→</span>
          <span style={{ color: 'var(--status-ok)' }}>+ {afterLabel}</span>
        </div>
        <div className="font-mono-data flex items-center gap-3 text-[11px]">
          <span style={{ color: 'var(--status-ok)' }}>+{stats.added}</span>
          <span style={{ color: 'var(--status-danger)' }}>−{stats.removed}</span>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-2">
        {ops.length === 0 ? (
          <p className="p-4 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
            两版本内容均为空
          </p>
        ) : (
          <div className="space-y-0.5 text-sm leading-relaxed">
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
              return (
                <div
                  key={`${idx}-${op.type}`}
                  className="grid grid-cols-[2.25rem_2.25rem_1.25rem_1fr] items-start gap-2 rounded px-2 py-0.5"
                  style={{ background: bg, color }}
                >
                  <span className="font-mono-data text-right text-[11px] opacity-55">
                    {op.oldLine ?? ''}
                  </span>
                  <span className="font-mono-data text-right text-[11px] opacity-55">
                    {op.newLine ?? ''}
                  </span>
                  <span className="font-mono-data select-none text-center text-xs font-semibold">
                    {marker}
                  </span>
                  <span className="font-serif-prose whitespace-pre-wrap break-words">
                    {op.text || '\u00a0'}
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
