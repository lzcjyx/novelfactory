import { Lock, Save, ShieldCheck, Sparkles } from 'lucide-react';
import {
  DEFAULT_BANNED_AI_PHRASES,
  DEFAULT_TARGET_CHAPTER_WORDS,
  GENRE_PRESETS,
  LONG_CHAPTER_WORD_THRESHOLD
} from '@shared/presets/genres';
import type { GenrePresetId, PovMode } from '@shared/types/domain';
import type { MasterOutline, WorldRules } from '@shared/contracts/pipeline';
import { Badge } from '@renderer/components/Badge';

interface ArchitectBookConfigSectionProps {
  title: string;
  setTitle: (v: string) => void;
  genrePreset: GenrePresetId;
  setGenrePreset: (v: GenrePresetId) => void;
  povMode: PovMode;
  setPovMode: (v: PovMode) => void;
  targetChapterWords: number;
  setTargetChapterWords: (v: number) => void;
  targetTotalWords: number;
  setTargetTotalWords: (v: number) => void;
  toneDescription: string;
  setToneDescription: (v: string) => void;
  bannedText: string;
  setBannedText: (v: string) => void;
  fewShotText: string;
  setFewShotText: (v: string) => void;
  busyAction: string | null;
  onSaveBookSettings: () => void;
}

export function ArchitectBookConfigSection(props: ArchitectBookConfigSectionProps) {
  const {
    title, setTitle, genrePreset, setGenrePreset, povMode, setPovMode,
    targetChapterWords, setTargetChapterWords, targetTotalWords, setTargetTotalWords,
    toneDescription, setToneDescription, bannedText, setBannedText,
    fewShotText, setFewShotText, busyAction, onSaveBookSettings
  } = props;

  return (
    <section className="nf-section space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-[14.5px] font-semibold tracking-[-0.01em]">
          1. 基础定位与文风锚点
        </h2>
        <button
          type="button"
          disabled={busyAction !== null}
          onClick={onSaveBookSettings}
          className="nf-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
          data-testid="save-book-settings-btn"
        >
          <Save size={12.5} />
          {busyAction === 'saveBook' ? '保存中…' : '保存配置'}
        </button>
      </div>

      <div className="grid gap-3 md:grid-cols-5">
        <div className="space-y-1 md:col-span-2">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>书名</label>
          <input
            className="nf-input w-full px-3 py-1.5 text-[13px]"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>体裁预设</label>
          <select
            className="nf-input w-full px-2.5 py-1.5 text-[13px]"
            value={genrePreset}
            onChange={(e) => setGenrePreset(e.target.value as GenrePresetId)}
          >
            {Object.values(GENRE_PRESETS).map((g) => (
              <option key={g.id} value={g.id}>{g.label}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>叙事视角</label>
          <select
            className="nf-input w-full px-2.5 py-1.5 text-[13px]"
            value={povMode}
            onChange={(e) => setPovMode(e.target.value as PovMode)}
          >
            <option value="third_limited">第三人称限制</option>
            <option value="first_person">第一人称</option>
            <option value="third_omniscient">第三人称全知</option>
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>章字数</label>
            <input
              type="number"
              min={300}
              max={20000}
              className="nf-input font-mono-data w-full px-2 py-1.5 text-[12.5px]"
              value={targetChapterWords}
              onChange={(e) => setTargetChapterWords(Number(e.target.value) || DEFAULT_TARGET_CHAPTER_WORDS)}
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>总字数</label>
            <input
              type="number"
              className="nf-input font-mono-data w-full px-2 py-1.5 text-[12.5px]"
              value={targetTotalWords}
              onChange={(e) => setTargetTotalWords(Number(e.target.value) || 500000)}
            />
          </div>
        </div>
      </div>

      {targetChapterWords < LONG_CHAPTER_WORD_THRESHOLD && (
        <p
          className="text-[11px]"
          style={{ color: 'var(--status-warn)' }}
          data-testid="short-chapter-target-warning"
        >
          当前单章目标 {targetChapterWords} 字低于 {LONG_CHAPTER_WORD_THRESHOLD} 字标准，将自动关闭长章保底扩写与字数门禁。
        </p>
      )}

      <div className="grid gap-4 md:grid-cols-3">
        <div className="space-y-1.5">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            语调与质感描述
          </label>
          <textarea
            rows={4}
            className="nf-input w-full resize-none px-3 py-2 text-xs leading-relaxed"
            placeholder="例如：冷峻克制、白描见骨，对话重潜台词，战斗讲代价与地形，拒绝爽文口号腔。"
            value={toneDescription}
            onChange={(e) => setToneDescription(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
              禁用 AI 套话黑名单
            </label>
            <button
              type="button"
              className="text-[11px] hover:underline"
              style={{ color: 'var(--text-muted)' }}
              onClick={() => setBannedText(DEFAULT_BANNED_AI_PHRASES.join('\n'))}
            >
              载入默认
            </button>
          </div>
          <textarea
            rows={4}
            className="nf-input w-full resize-none px-3 py-2 text-xs leading-relaxed"
            value={bannedText}
            onChange={(e) => setBannedText(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            文风 Few-Shot 样章（--- 分隔）
          </label>
          <textarea
            rows={4}
            className="nf-input w-full resize-none px-3 py-2 text-xs leading-relaxed"
            placeholder="粘贴 1–3 段代表目标文风的示范段落…"
            value={fewShotText}
            onChange={(e) => setFewShotText(e.target.value)}
          />
        </div>
      </div>
    </section>
  );
}

interface ArchitectBlueprintSectionProps {
  masterApproved: boolean;
  showRawJson: boolean;
  setShowRawJson: (fn: (v: boolean) => boolean) => void;
  busyAction: string | null;
  premise: string;
  setPremise: (v: string) => void;
  estimatedVolumes: number;
  recommendedVolumes: number;
  avgChaptersPerVolume: number;
  onEstimatedVolumesChange: (v: number) => void;
  worldRulesJson: string;
  setWorldRulesJson: (v: string) => void;
  masterOutlineJson: string;
  setMasterOutlineJson: (v: string) => void;
  parsedWorld: Partial<WorldRules> | null;
  parsedOutline: Partial<MasterOutline> | null;
  onGenerateBlueprint: () => void;
  onSaveMasterOutline: () => void;
  onApproveMasterOutline: () => void;
}

export function ArchitectBlueprintSection(props: ArchitectBlueprintSectionProps) {
  const {
    masterApproved, showRawJson, setShowRawJson, busyAction,
    premise, setPremise, estimatedVolumes, recommendedVolumes, avgChaptersPerVolume,
    onEstimatedVolumesChange, worldRulesJson, setWorldRulesJson,
    masterOutlineJson, setMasterOutlineJson, parsedWorld, parsedOutline,
    onGenerateBlueprint, onSaveMasterOutline, onApproveMasterOutline
  } = props;

  return (
    <section className="nf-section space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[14.5px] font-semibold tracking-[-0.01em]">
            2. 世界观基座与全书总纲
          </h2>
          <Badge tone={masterApproved ? 'ok' : 'warn'} dot>
            {masterApproved ? (
              <>
                <Lock size={10} /> 已批准锁定
              </>
            ) : (
              '草稿 · 待批准'
            )}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="nf-btn-ghost px-2.5 py-1.5 text-xs"
            onClick={() => setShowRawJson((v) => !v)}
          >
            {showRawJson ? '切换可视化卡片' : '编辑原始 JSON'}
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onSaveMasterOutline}
            className="nf-btn-secondary px-3 py-1.5 text-xs"
          >
            保存草稿
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={onApproveMasterOutline}
            data-testid="approve-master-outline-btn"
            className="nf-btn-ok inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs"
          >
            <ShieldCheck size={13} />
            {masterApproved ? '总纲已锁定（点击复核）' : '批准锁定全书总纲'}
          </button>
        </div>
      </div>

      <div
        className="flex flex-col gap-3 rounded-lg p-3.5 md:flex-row md:items-end"
        style={{ background: 'var(--bg-rail)' }}
      >
        <div className="flex-1 space-y-1">
          <label className="text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
            核心创意 / 金手指 / 终极卖点
          </label>
          <input
            className="nf-input w-full px-3 py-1.5 text-[13px]"
            placeholder="例如：凡人炼气士在寿命折损的灰烬纪元里，以残破青铜秤交易因果……"
            value={premise}
            onChange={(e) => setPremise(e.target.value)}
          />
        </div>
        <div className="w-36 space-y-1">
          <label
            className="flex items-center justify-between text-[11.5px]"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span>预计卷数</span>
            <span
              className="font-mono-data text-[10px]"
              style={{ color: 'var(--text-muted)' }}
              data-testid="recommended-volumes-hint"
            >
              推荐 {recommendedVolumes} 卷
            </span>
          </label>
          <input
            type="number"
            min={1}
            max={20}
            data-testid="estimated-volumes-input"
            title={`按约 25–30 章 / 15 万字每卷估算，当前约 ${avgChaptersPerVolume} 章/卷`}
            className="nf-input font-mono-data w-full px-2.5 py-1.5 text-[13px]"
            value={estimatedVolumes}
            onChange={(e) =>
              onEstimatedVolumesChange(Math.max(1, Math.min(20, Number(e.target.value) || 1)))
            }
          />
        </div>
        <button
          type="button"
          disabled={busyAction !== null}
          onClick={onGenerateBlueprint}
          className="nf-btn-primary inline-flex shrink-0 items-center gap-1.5 px-3.5 py-1.5 text-[12.5px]"
        >
          <Sparkles size={13.5} />
          {busyAction === 'genBlueprint' ? '推演中…' : '生成顶层蓝图'}
        </button>
      </div>

      {showRawJson ? (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1">
            <label className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
              world_rules_json
            </label>
            <textarea
              rows={12}
              className="nf-input font-mono-data w-full p-3 text-xs"
              value={worldRulesJson}
              onChange={(e) => setWorldRulesJson(e.target.value)}
              data-testid="world-rules-json-input"
            />
          </div>
          <div className="space-y-1">
            <label className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
              master_outline_json
            </label>
            <textarea
              rows={12}
              className="nf-input font-mono-data w-full p-3 text-xs"
              value={masterOutlineJson}
              onChange={(e) => setMasterOutlineJson(e.target.value)}
              data-testid="master-outline-json-input"
            />
          </div>
        </div>
      ) : (
        <div className="grid gap-6 pt-1 md:grid-cols-2">
          <div className="space-y-3">
            <h3
              className="text-[11px] font-medium uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              世界观硬规则
            </h3>
            {parsedWorld?.era_and_geography ? (
              <p className="text-[13px] leading-relaxed">{parsedWorld.era_and_geography}</p>
            ) : (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                尚未生成世界观。可使用上方 AI 蓝图生成，或切换原始 JSON 录入。
              </p>
            )}
            {Array.isArray(parsedWorld?.power_or_tech_system) &&
              parsedWorld.power_or_tech_system.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {parsedWorld.power_or_tech_system.map((tier) => (
                    <Badge key={`${tier.tier_order}-${tier.name}`} tone="neutral">
                      {tier.tier_order}. {tier.name}
                    </Badge>
                  ))}
                </div>
              )}
            {Array.isArray(parsedWorld?.hard_taboos) && parsedWorld.hard_taboos.length > 0 && (
              <ul className="space-y-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                {parsedWorld.hard_taboos.map((rule) => (
                  <li key={rule}>· {rule}</li>
                ))}
              </ul>
            )}
          </div>

          <div
            className="space-y-3 border-t pt-4 md:border-l md:border-t-0 md:pl-6 md:pt-0"
            style={{ borderColor: 'var(--border-subtle)' }}
          >
            <h3
              className="text-[11px] font-medium uppercase tracking-wider"
              style={{ color: 'var(--text-muted)' }}
            >
              全书主线总纲
            </h3>
            {parsedOutline?.logline ? (
              <>
                <p className="text-[13.5px] font-medium leading-relaxed">
                  {parsedOutline.logline}
                </p>
                {parsedOutline.central_conflict && (
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    终极矛盾：{parsedOutline.central_conflict}
                  </p>
                )}
              </>
            ) : (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                尚未录入全书一句话主线与分卷结构。
              </p>
            )}
            {Array.isArray(parsedOutline?.volumes) && parsedOutline.volumes.length > 0 && (
              <div className="space-y-1">
                {parsedOutline.volumes.map((v) => (
                  <div
                    key={v.volume_index}
                    className="flex items-baseline justify-between gap-2 border-b py-1.5 text-xs last:border-b-0"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <span className="font-medium">第{v.volume_index}卷《{v.title}》</span>
                    <span className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {v.arc_goal}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
