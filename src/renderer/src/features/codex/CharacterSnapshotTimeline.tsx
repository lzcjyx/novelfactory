import { Heart, Package, Shield } from 'lucide-react';
import type {
  CharacterRecord,
  CharacterSnapshotRecord
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { CharacterTraitsBeliefsEditor } from './CharacterStateAndAvatarPanel';

export function parseCharacterJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function CharacterSnapshotTimeline({
  bookId,
  activeChar,
  sliderChapter,
  setSliderChapter,
  maxChapter,
  effectiveSnapshot,
  charNameMap,
  onSnapshotSaved
}: {
  bookId: string;
  activeChar: CharacterRecord | null;
  sliderChapter: number;
  setSliderChapter: (value: number) => void;
  maxChapter: number;
  effectiveSnapshot: CharacterSnapshotRecord | null;
  charNameMap: ReadonlyMap<string, string>;
  onSnapshotSaved: (updated: CharacterSnapshotRecord) => void;
}) {
  return (
    <div className="space-y-5">
      <div
        className="space-y-2.5 border-b pb-4"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center justify-between">
          <span className="text-[12.5px] font-medium">
            预览截至第{' '}
            <span className="font-mono-data font-semibold" style={{ color: 'var(--mark-warm)' }}>
              {sliderChapter}
            </span>{' '}
            章末的角色状态
          </span>
          <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
            第 0 — {maxChapter} 章
          </span>
        </div>
        <input
          type="range"
          min={0}
          max={maxChapter}
          value={sliderChapter}
          onChange={(e) => setSliderChapter(Number(e.target.value))}
          className="nf-range w-full"
          data-testid="char-snapshot-slider"
        />
      </div>

      {!effectiveSnapshot ? (
        <p className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
          截至第 {sliderChapter} 章暂无动态状态快照。可在下方手动登记持久伤残或非对称认知创建快照。
        </p>
      ) : (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-4">
            <div>
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>生效章节</div>
              <div className="font-mono-data mt-0.5 text-[13.5px] font-semibold">
                第 {effectiveSnapshot.effectiveChapterIndex} 章
              </div>
            </div>
            <div>
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>所在地点</div>
              <div className="mt-0.5 text-[13.5px] font-medium">
                {effectiveSnapshot.location || '未知'}
              </div>
            </div>
            <div>
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>境界 / 战力</div>
              <div className="mt-0.5 text-[13.5px] font-medium" style={{ color: 'var(--mark-warm)' }}>
                {effectiveSnapshot.powerRealm || '未设定'}
              </div>
            </div>
            <div>
              <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>生命状态</div>
              <div className="mt-1">
                <Badge tone={effectiveSnapshot.isAlive ? 'ok' : 'danger'} dot>
                  {effectiveSnapshot.isAlive ? '存活' : '死亡'}
                </Badge>
              </div>
            </div>
          </div>

          {effectiveSnapshot.physicalMentalStatus && (
            <div
              className="border-t pt-3 text-[12.5px]"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <span style={{ color: 'var(--text-muted)' }}>伤势 / 情绪：</span>
              {effectiveSnapshot.physicalMentalStatus}
            </div>
          )}

          <div
            className="grid gap-5 border-t pt-4 md:grid-cols-2"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                <Package size={13} style={{ color: 'var(--text-muted)' }} />
                持有道具 / 线索
              </div>
              <div className="flex flex-wrap gap-1.5">
                {parseCharacterJsonArray<string>(effectiveSnapshot.inventoryJson).length === 0 ? (
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>无</span>
                ) : (
                  parseCharacterJsonArray<string>(effectiveSnapshot.inventoryJson).map((item) => (
                    <Badge key={item} tone="neutral">{item}</Badge>
                  ))
                )}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                <Shield size={13} style={{ color: 'var(--status-info)' }} />
                已获知情报
              </div>
              <ul className="space-y-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {parseCharacterJsonArray<string>(effectiveSnapshot.knownSecretsJson).length === 0 ? (
                  <li style={{ color: 'var(--text-muted)' }}>暂无秘密记录</li>
                ) : (
                  parseCharacterJsonArray<string>(effectiveSnapshot.knownSecretsJson).map((sec) => (
                    <li key={sec}>· {sec}</li>
                  ))
                )}
              </ul>
            </div>
          </div>

          <div
            className="space-y-2 border-t pt-4"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <div className="flex items-center gap-1.5 text-[12px] font-semibold">
              <Heart size={13} style={{ color: 'var(--status-danger)' }} />
              当前关系态度
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {(() => {
                const rels = parseCharacterJsonArray<{
                  targetId: string;
                  attitudeScore: number;
                  label: string;
                  note: string;
                }>(effectiveSnapshot.relationshipsJson);
                if (rels.length === 0) {
                  return (
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      暂无关系记录
                    </span>
                  );
                }
                return rels.map((rel) => (
                  <div
                    key={rel.targetId}
                    className="flex items-center justify-between border-b py-2 text-[12px]"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div>
                      <div className="font-medium">
                        {charNameMap.get(rel.targetId) ?? rel.targetId} · {rel.label}
                      </div>
                      {rel.note && (
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {rel.note}
                        </div>
                      )}
                    </div>
                    <Badge
                      tone={
                        rel.attitudeScore >= 20
                          ? 'ok'
                          : rel.attitudeScore <= -20
                            ? 'danger'
                            : 'neutral'
                      }
                    >
                      {rel.attitudeScore >= 0 ? `+${rel.attitudeScore}` : rel.attitudeScore}
                    </Badge>
                  </div>
                ));
              })()}
            </div>
          </div>
        </div>
      )}

      {activeChar && (
        <CharacterTraitsBeliefsEditor
          bookId={bookId}
          characterId={activeChar.id}
          chapterIndex={sliderChapter}
          snapshot={effectiveSnapshot}
          onSaved={onSnapshotSaved}
        />
      )}
    </div>
  );
}
