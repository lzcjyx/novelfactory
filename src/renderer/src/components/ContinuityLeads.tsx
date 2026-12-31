import type { ContinuitySignal } from '@shared/contracts/continuity';

const sourceLabel = { ledger: '道具账本', snapshot: '角色快照', previous_tail: '上章原文', current_prose: '本章原文' };

export function ContinuityLeads({ rows, onLocate }: {
  rows?: readonly ContinuitySignal[];
  onLocate?: (quote: string) => void;
}) {
  if (!rows?.length) return null;
  return (
    <details className="mb-3 text-[11px] leading-relaxed break-words" data-testid="continuity-leads">
      <summary className="cursor-pointer" style={{ color: 'var(--status-warn)' }}>
        连贯性待核对 · {rows.length} 条（不单独拦截）
      </summary>
      {rows.map((row, i) => (
        <div key={i} className="mt-2 border-l-2 pl-2" style={{ borderColor: 'var(--border-subtle)' }}>
          <strong>{row.actor} · {row.kind === 'knowledge_gap' ? '如何获知' : '是否交接'}「{row.subject}」？</strong>
          <p style={{ color: 'var(--text-secondary)' }}>
            {row.sourceChapter ? `第 ${row.sourceChapter} 章` : '初始'}{sourceLabel[row.source]}：{row.prior}
          </p>
          <p>本章：{row.quote}</p>
          {onLocate && <button type="button" className="nf-btn-ghost px-1" onClick={() => onLocate(row.quote)}>定位原句</button>}
        </div>
      ))}
    </details>
  );
}
