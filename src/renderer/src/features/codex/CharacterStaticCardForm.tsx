import { Save } from 'lucide-react';
import type { CharacterRecord, RoleTier } from '@shared/types/domain';
import { CharacterAvatarPortraitBar } from './CharacterStateAndAvatarPanel';

export function CharacterStaticCardForm({
  bookId,
  activeChar,
  name,
  setName,
  aliasesText,
  setAliasesText,
  roleTier,
  setRoleTier,
  description,
  setDescription,
  personality,
  setPersonality,
  mesExample,
  setMesExample,
  scenario,
  setScenario,
  isBusy,
  onAvatarUpdated,
  onSave
}: {
  bookId: string;
  activeChar: CharacterRecord | null;
  name: string;
  setName: (v: string) => void;
  aliasesText: string;
  setAliasesText: (v: string) => void;
  roleTier: RoleTier;
  setRoleTier: (v: RoleTier) => void;
  description: string;
  setDescription: (v: string) => void;
  personality: string;
  setPersonality: (v: string) => void;
  mesExample: string;
  setMesExample: (v: string) => void;
  scenario: string;
  setScenario: (v: string) => void;
  isBusy: boolean;
  onAvatarUpdated: () => Promise<void>;
  onSave: () => Promise<void>;
}) {
  return (
    <div className="space-y-4">
      {activeChar && (
        <CharacterAvatarPortraitBar
          bookId={bookId}
          character={activeChar}
          onUpdated={onAvatarUpdated}
        />
      )}
      <div className="grid gap-3 md:grid-cols-3">
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            角色姓名
          </label>
          <input
            className="nf-input w-full px-3 py-1.5 text-[13px]"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：沈烬"
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            触发别名（逗号分隔）
          </label>
          <input
            className="nf-input w-full px-3 py-1.5 text-[13px]"
            value={aliasesText}
            onChange={(e) => setAliasesText(e.target.value)}
            placeholder="烬哥, 执秤人"
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            定位层级
          </label>
          <select
            className="nf-input w-full px-2.5 py-1.5 text-[13px]"
            value={roleTier}
            onChange={(e) => setRoleTier(e.target.value as RoleTier)}
          >
            <option value="protagonist">主角 (protagonist)</option>
            <option value="major">核心配角 (major)</option>
            <option value="supporting">普通配角 (supporting)</option>
            <option value="antagonist">反派 (antagonist)</option>
          </select>
        </div>
      </div>

      <div className="space-y-1">
        <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
          人设描述 (description)
        </label>
        <textarea
          rows={4}
          className="nf-input w-full p-3 text-[13px] leading-relaxed"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            核心性格底线 (personality)
          </label>
          <textarea
            rows={4}
            className="nf-input w-full p-3 text-[12.5px] leading-relaxed"
            value={personality}
            onChange={(e) => setPersonality(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            对白声线样本 (mes_example)
          </label>
          <textarea
            rows={4}
            className="nf-input w-full p-3 text-[12.5px] leading-relaxed"
            value={mesExample}
            onChange={(e) => setMesExample(e.target.value)}
          />
        </div>
      </div>

      <div className="space-y-1">
        <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
          初始处境与背景 (scenario)
        </label>
        <textarea
          rows={2}
          className="nf-input w-full p-3 text-[12.5px] leading-relaxed"
          value={scenario}
          onChange={(e) => setScenario(e.target.value)}
        />
      </div>

      <div className="flex justify-end pt-1">
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void onSave()}
          className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-[12.5px]"
        >
          <Save size={13} />
          保存静态角色卡
        </button>
      </div>
    </div>
  );
}
