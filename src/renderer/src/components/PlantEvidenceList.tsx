import type { PlantEvidence } from '@shared/utils/plantEvidence';

export function PlantEvidenceList({ rows }: { rows: readonly PlantEvidence[] }) {
  if (!rows.length) return null;
  return (
    <section data-testid="plant-evidence" className="mb-3 space-y-1 text-[11px] leading-relaxed break-words">
      <h4 style={{ color: 'var(--text-secondary)' }}>伏笔原词核验 · 不代表剧情已回收</h4>
      {rows.map((entry, i) => (
        <p key={i} style={{ color: entry.status === 'manual' ? 'var(--text-muted)'
          : entry.status === 'missing' ? 'var(--status-danger)' : 'var(--status-ok)' }}>
          《{entry.title}》{entry.status === 'manual' ? '未指定原词，请人工核对'
            : entry.status === 'missing' ? `缺少原词：${entry.missingTerms.join('、')}`
              : `原词齐全：${entry.matchedTerms.join('、')}`}
        </p>
      ))}
    </section>
  );
}
