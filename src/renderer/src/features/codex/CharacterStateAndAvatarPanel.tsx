import { useEffect, useState } from 'react';
import { EyeOff, Plus, Save, Sparkles, Trash2, UserCircle2 } from 'lucide-react';
import type {
  AsymmetricBelief,
  CharacterRecord,
  CharacterSnapshotRecord
} from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { uint8ArrayToBase64 } from '@renderer/components/download';
import { svgBase64ToPngBase64 } from '@renderer/components/svgToPng';
import { useAppStore } from '@renderer/stores/useAppStore';
import { getApi } from '@renderer/lib/ipc';

function parseArraySafe<T>(raw: string | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

const BELIEF_LABELS: Record<AsymmetricBelief['beliefState'], string> = {
  knows: '知情',
  unaware: '未知',
  false_belief: '误解'
};

export function CharacterAvatarPortraitBar({
  bookId,
  character,
  onUpdated
}: {
  bookId: string;
  character: CharacterRecord;
  onUpdated: () => Promise<void>;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const [isGenerating, setIsGenerating] = useState(false);

  const avatarSrc = character.avatarPng && character.avatarPng.byteLength > 0
    ? `data:image/png;base64,${uint8ArrayToBase64(character.avatarPng)}`
    : null;

  const handleGeneratePortrait = async () => {
    setIsGenerating(true);
    try {
      const res = await getApi().generateImageAsset({
        kind: 'portrait',
        prompt: `${character.name}，${character.roleTier}，小说角色半身立绘`,
        title: character.name,
        subtitle: character.roleTier
      });
      const pngBase64 =
        res.mimeType === 'image/png'
          ? res.base64
          : await svgBase64ToPngBase64(res.base64, 512, 512);
      await getApi().setCharacterAvatar({
        bookId,
        characterId: character.id,
        pngBase64
      });
      await onUpdated();
      pushToast(
        res.usedFallback ? 'info' : 'ok',
        res.usedFallback
          ? '未检测到生图 Key，已自动将 SVG 版式转为 512×512 PNG 占位头像并保存'
          : 'AI 立绘已生成并写入角色卡 PNG 头像'
      );
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsGenerating(false);
    }
  };

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
      data-testid="char-avatar-bar"
    >
      <div className="flex min-w-0 items-center gap-3">
        {avatarSrc ? (
          <img
            src={avatarSrc}
            alt={`${character.name}头像`}
            data-testid="char-avatar-preview-img"
            className="h-12 w-12 shrink-0 rounded-md border object-cover"
            style={{ borderColor: 'var(--border-subtle)' }}
          />
        ) : (
          <div
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md border"
            style={{
              borderColor: 'var(--border-subtle)',
              background: 'var(--bg-surface)',
              color: 'var(--text-muted)'
            }}
          >
            <UserCircle2 size={24} strokeWidth={1.4} />
          </div>
        )}
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium">角色立绘 / 导出头像（PNG）</div>
          <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {avatarSrc
              ? '已存为真实 PNG，导出 CCv2 PNG / CharX 时自动内嵌'
              : '暂无头像；点击右侧可调用生图或自动生成 512×512 PNG 占位头像'}
          </div>
        </div>
      </div>
      <button
        type="button"
        disabled={isGenerating}
        onClick={() => void handleGeneratePortrait()}
        data-testid="generate-char-portrait-btn"
        className="nf-btn-secondary inline-flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-[11.5px]"
      >
        <Sparkles size={12.5} />
        {isGenerating ? '生成中…' : avatarSrc ? '重绘 PNG 头像' : 'AI 立绘 / 占位头像'}
      </button>
    </div>
  );
}

export function CharacterTraitsBeliefsEditor({
  bookId,
  characterId,
  chapterIndex,
  snapshot,
  onSaved
}: {
  bookId: string;
  characterId: string;
  chapterIndex: number;
  snapshot: CharacterSnapshotRecord | null;
  onSaved: (next: CharacterSnapshotRecord) => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);

  const [traits, setTraits] = useState<string[]>([]);
  const [newTrait, setNewTrait] = useState('');
  const [beliefs, setBeliefs] = useState<AsymmetricBelief[]>([]);
  const [newTopic, setNewTopic] = useState('');
  const [newState, setNewState] = useState<AsymmetricBelief['beliefState']>('unaware');
  const [newNote, setNewNote] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setTraits(parseArraySafe<string>(snapshot?.permanentTraitsJson));
    setBeliefs(parseArraySafe<AsymmetricBelief>(snapshot?.asymmetricBeliefsJson));
  }, [snapshot?.id, snapshot?.permanentTraitsJson, snapshot?.asymmetricBeliefsJson, chapterIndex]);

  const handleAddTrait = () => {
    const clean = newTrait.trim();
    if (!clean || traits.includes(clean)) return;
    setTraits((prev) => [...prev, clean]);
    setNewTrait('');
  };

  const handleAddBelief = () => {
    const topic = newTopic.trim();
    if (!topic) return;
    setBeliefs((prev) => [
      ...prev,
      { topic, beliefState: newState, note: newNote.trim() }
    ]);
    setNewTopic('');
    setNewNote('');
  };

  const handleSaveMeta = async () => {
    setIsSaving(true);
    try {
      const updated = await getApi().updateCharacterSnapshotMeta({
        bookId,
        characterId,
        effectiveChapterIndex: chapterIndex,
        permanentTraits: traits,
        asymmetricBeliefs: beliefs
      });
      onSaved(updated);
      pushToast('ok', `已保存第 ${chapterIndex} 章持久伤残与非对称认知`);
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="space-y-4 border-t pt-4"
      style={{ borderColor: 'var(--border-subtle)' }}
      data-testid="char-traits-beliefs-editor"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold">
          <EyeOff size={13} style={{ color: 'var(--mark-warm)' }} />
          持久伤残 & 非对称认知（第 {chapterIndex} 章手动维护）
        </div>
        <button
          type="button"
          disabled={isSaving}
          onClick={() => void handleSaveMeta()}
          data-testid="save-traits-beliefs-btn"
          className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
        >
          <Save size={11.5} />
          {isSaving ? '保存中…' : '保存至本章快照'}
        </button>
      </div>

      {/* Permanent traits */}
      <div className="space-y-2">
        <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
          持久伤残 / 不可逆印记（ConsistencyAuditor 规则 11 会自动检查后续自相矛盾）
        </div>
        <div className="flex flex-wrap gap-1.5">
          {traits.length === 0 ? (
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>暂无登记</span>
          ) : (
            traits.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px]"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
              >
                {t}
                <button
                  type="button"
                  onClick={() => setTraits((prev) => prev.filter((x) => x !== t))}
                  className="nf-btn-ghost p-0.5"
                  aria-label={`删除 ${t}`}
                >
                  <Trash2 size={10} />
                </button>
              </span>
            ))
          )}
        </div>
        <div className="flex items-center gap-2">
          <input
            value={newTrait}
            onChange={(e) => setNewTrait(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddTrait();
              }
            }}
            placeholder="例如：左臂断肢、眉心旧疤"
            data-testid="new-trait-input"
            className="nf-input flex-1 px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            onClick={handleAddTrait}
            data-testid="add-trait-btn"
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          >
            <Plus size={11} />
            添加
          </button>
        </div>
      </div>

      {/* Asymmetric beliefs */}
      <div className="space-y-2">
        <div className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
          非对称认知 / 信息差（防止 AI 让角色提前知道不该知道的秘密）
        </div>
        {beliefs.length > 0 && (
          <div className="space-y-1.5">
            {beliefs.map((b, idx) => (
              <div
                key={`${b.topic}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11.5px]"
                style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
              >
                <div className="min-w-0 flex-1 space-x-2">
                  <span className="font-medium">{b.topic}</span>
                  <Badge
                    tone={
                      b.beliefState === 'false_belief'
                        ? 'danger'
                        : b.beliefState === 'knows'
                          ? 'ok'
                          : 'warn'
                    }
                  >
                    {BELIEF_LABELS[b.beliefState]}
                  </Badge>
                  {b.note && (
                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {b.note}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setBeliefs((prev) => prev.filter((_, i) => i !== idx))}
                  className="nf-btn-ghost p-0.5"
                  aria-label="删除认知条目"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={newTopic}
            onChange={(e) => setNewTopic(e.target.value)}
            placeholder="事件/秘密主题"
            data-testid="new-belief-topic-input"
            className="nf-input min-w-[130px] flex-1 px-2.5 py-1 text-xs"
          />
          <select
            value={newState}
            onChange={(e) => setNewState(e.target.value as AsymmetricBelief['beliefState'])}
            className="nf-input px-2 py-1 text-xs"
            aria-label="认知状态"
          >
            <option value="unaware">未知</option>
            <option value="false_belief">误解</option>
            <option value="knows">知情</option>
          </select>
          <input
            value={newNote}
            onChange={(e) => setNewNote(e.target.value)}
            placeholder="补充说明（可选）"
            className="nf-input min-w-[140px] flex-1 px-2.5 py-1 text-xs"
          />
          <button
            type="button"
            onClick={handleAddBelief}
            data-testid="add-belief-btn"
            className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
          >
            <Plus size={11} />
            添加
          </button>
        </div>
      </div>
    </div>
  );
}
