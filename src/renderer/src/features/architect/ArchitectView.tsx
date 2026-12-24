import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Compass,
  Lock,
  Plus,
  Save,
  ShieldCheck,
  Sparkles,
  Wand2
} from 'lucide-react';
import {
  DEFAULT_BANNED_AI_PHRASES,
  DEFAULT_TARGET_CHAPTER_WORDS,
  GENRE_PRESETS
} from '@shared/presets/genres';
import type {
  GenrePresetId,
  PovMode
} from '@shared/types/domain';
import type { MasterOutline, WorldRules } from '@shared/contracts/pipeline';
import { ApprovalBadge, Badge, ChapterStatusBadge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

interface ParsedStyleProfile {
  toneDescription: string;
  fewShotSamples: string[];
  bannedPhrases: string[];
}

function parseStyleProfile(raw: string): ParsedStyleProfile {
  try {
    const obj = JSON.parse(raw) as Partial<ParsedStyleProfile>;
    return {
      toneDescription: typeof obj.toneDescription === 'string' ? obj.toneDescription : '',
      fewShotSamples: Array.isArray(obj.fewShotSamples)
        ? obj.fewShotSamples.filter((s): s is string => typeof s === 'string')
        : [],
      bannedPhrases: Array.isArray(obj.bannedPhrases)
        ? obj.bannedPhrases.filter((s): s is string => typeof s === 'string')
        : [...DEFAULT_BANNED_AI_PHRASES]
    };
  } catch {
    return {
      toneDescription: '',
      fewShotSamples: [],
      bannedPhrases: [...DEFAULT_BANNED_AI_PHRASES]
    };
  }
}

function safeParseJson<T>(raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as T;
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function ArchitectView() {
  const { pushToast, setShowBookModal, setActiveView } = useAppStore();
  const {
    bookState,
    refreshActiveBook,
    selectedVolumeId,
    selectVolume,
    selectChapter
  } = useWorkspaceStore();

  const [title, setTitle] = useState('');
  const [genrePreset, setGenrePreset] = useState<GenrePresetId>('cn_xuanhuan');
  const [povMode, setPovMode] = useState<PovMode>('third_limited');
  const [targetTotalWords, setTargetTotalWords] = useState(500000);
  const [targetChapterWords, setTargetChapterWords] = useState(DEFAULT_TARGET_CHAPTER_WORDS);
  const [toneDescription, setToneDescription] = useState('');
  const [bannedText, setBannedText] = useState('');
  const [fewShotText, setFewShotText] = useState('');

  const [premise, setPremise] = useState('');
  const [estimatedVolumes, setEstimatedVolumes] = useState(3);
  const [worldRulesJson, setWorldRulesJson] = useState('{}');
  const [masterOutlineJson, setMasterOutlineJson] = useState('{}');
  const [showRawJson, setShowRawJson] = useState(false);

  const [newVolTitle, setNewVolTitle] = useState('');
  const [newVolGoal, setNewVolGoal] = useState('');
  const [newVolBudget, setNewVolBudget] = useState('');
  const [genChapterCount, setGenChapterCount] = useState(5);

  const [newChTitle, setNewChTitle] = useState('');
  const [newChBrief, setNewChBrief] = useState('');

  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [editChTitle, setEditChTitle] = useState('');
  const [editChBrief, setEditChBrief] = useState('');

  const [busyAction, setBusyAction] = useState<string | null>(null);

  const activeBookId = bookState?.book.id ?? null;

  useEffect(() => {
    if (!bookState) return;
    const { book } = bookState;
    setTitle(book.title);
    setGenrePreset(book.genrePreset);
    setPovMode(book.povMode);
    setTargetTotalWords(book.targetTotalWords);
    setTargetChapterWords(book.targetChapterWords);

    const style = parseStyleProfile(book.styleProfileJson);
    setToneDescription(style.toneDescription);
    setBannedText(style.bannedPhrases.join('\n'));
    setFewShotText(style.fewShotSamples.join('\n---\n'));

    setWorldRulesJson(book.worldRulesJson || '{}');
    setMasterOutlineJson(book.masterOutlineJson || '{}');
    setEditingChapterId(null);
    // Reset local draft fields only when switching books, so background refreshes never clobber unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBookId]);

  const parsedWorld = useMemo(
    () => safeParseJson<Partial<WorldRules>>(worldRulesJson),
    [worldRulesJson]
  );
  const parsedOutline = useMemo(
    () => safeParseJson<Partial<MasterOutline>>(masterOutlineJson),
    [masterOutlineJson]
  );

  const activeVolume = useMemo(() => {
    if (!bookState) return null;
    return (
      bookState.volumes.find((v) => v.id === selectedVolumeId) ??
      bookState.volumes[0] ??
      null
    );
  }, [bookState, selectedVolumeId]);

  const volumeChapters = useMemo(() => {
    if (!bookState || !activeVolume) return [];
    return bookState.chapters
      .filter((c) => c.volumeId === activeVolume.id)
      .sort((a, b) => a.chapterIndex - b.chapterIndex);
  }, [bookState, activeVolume]);

  if (!bookState) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="nf-panel max-w-md space-y-4 p-8 text-center">
          <Compass size={32} className="mx-auto" style={{ color: 'var(--accent)' }} />
          <h2 className="font-serif-prose text-xl font-semibold">欢迎来到 AI小说工厂</h2>
          <p className="text-sm leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            每部小说拥有独立本地 SQLite 项目库，先创建或打开一本书，即可开启四级策划与人工审批卡点流程。
          </p>
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            data-testid="empty-create-book-btn"
            className="nf-btn-primary px-5 py-2.5 text-sm"
          >
            创建 / 切换书籍
          </button>
        </div>
      </div>
    );
  }

  const { book } = bookState;

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveBookSettings = () =>
    runAction('saveBook', async () => {
      const bannedPhrases = bannedText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const fewShotSamples = fewShotText
        .split(/\n---\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 3);
      await getApi().updateBook({
        bookId: book.id,
        title: title.trim() || book.title,
        genrePreset,
        povMode,
        targetTotalWords,
        targetChapterWords,
        styleProfile: {
          toneDescription: toneDescription.trim(),
          bannedPhrases,
          fewShotSamples
        }
      });
      await refreshActiveBook();
      pushToast('ok', '书籍基础配置与文风守卫已保存');
    });

  const handleGenerateBlueprint = () =>
    runAction('genBlueprint', async () => {
      if (premise.trim().length < 5) {
        pushToast('warn', '请输入至少 5 字的核心创意/卖点描述');
        return;
      }
      const updated = await getApi().generateBlueprint({
        bookId: book.id,
        userPremise: premise.trim(),
        estimatedVolumes
      });
      setWorldRulesJson(updated.book.worldRulesJson || '{}');
      setMasterOutlineJson(updated.book.masterOutlineJson || '{}');
      await refreshActiveBook();
      pushToast('ok', '已生成世界观基座、核心角色卡与全书分卷总纲，请审阅后批准');
    });

  const handleSaveMasterOutline = () =>
    runAction('saveMaster', async () => {
      await getApi().updateMasterOutline({
        bookId: book.id,
        worldRulesJson,
        masterOutlineJson
      });
      await refreshActiveBook();
      pushToast('ok', '世界观与总纲已保存（如需进入生产请重新批准）');
    });

  const handleApproveMasterOutline = () =>
    runAction('approveMaster', async () => {
      // Save any pending edits first if JSON parses cleanly
      try {
        JSON.parse(worldRulesJson);
        JSON.parse(masterOutlineJson);
        if (
          worldRulesJson !== book.worldRulesJson ||
          masterOutlineJson !== book.masterOutlineJson
        ) {
          await getApi().updateMasterOutline({
            bookId: book.id,
            worldRulesJson,
            masterOutlineJson
          });
        }
      } catch {
        pushToast('warn', '世界观或总纲 JSON 格式有误，请修正后再批准');
        return;
      }
      await getApi().approveMasterOutline({ bookId: book.id });
      await refreshActiveBook();
      pushToast('ok', '全书总纲已批准锁定，现可拆解与批准各卷纲');
    });

  const handleCreateVolume = () =>
    runAction('createVolume', async () => {
      if (!newVolTitle.trim()) {
        pushToast('warn', '请输入卷名');
        return;
      }
      const trimmedBudget = newVolBudget.trim();
      let budgetLimitUsd: number | null = null;
      if (trimmedBudget !== '') {
        const parsed = Number(trimmedBudget);
        if (!Number.isFinite(parsed) || parsed < 0) {
          pushToast('warn', '单卷预算熔断上限必须为大于或等于 0 的数字');
          return;
        }
        budgetLimitUsd = parsed;
      }
      const vol = await getApi().createVolume({
        bookId: book.id,
        title: newVolTitle.trim(),
        arcGoal: newVolGoal.trim(),
        budgetLimitUsd
      });
      setNewVolTitle('');
      setNewVolGoal('');
      setNewVolBudget('');
      await refreshActiveBook();
      selectVolume(vol.id);
      pushToast('ok', `已创建第${vol.volumeIndex}卷《${vol.title}》`);
    });

  const handleGenerateVolumeChapters = () => {
    if (!activeVolume) return;
    return runAction('genChapters', async () => {
      const res = await getApi().generateVolumeChapters({
        bookId: book.id,
        volumeId: activeVolume.id,
        chapterCount: genChapterCount
      });
      await refreshActiveBook();
      pushToast('ok', `已为第${res.volume.volumeIndex}卷生成 ${res.chapters.length} 章细纲`);
    });
  };

  const handleApproveVolume = (volumeId: string) =>
    runAction('approveVolume', async () => {
      const vol = await getApi().approveVolume({
        bookId: book.id,
        volumeId
      });
      await refreshActiveBook();
      pushToast('ok', `第${vol.volumeIndex}卷《${vol.title}》已锁定批准，允许启动批量生产！`);
    });

  const handleCreateChapter = () => {
    if (!activeVolume) return;
    return runAction('createChapter', async () => {
      if (!newChTitle.trim()) {
        pushToast('warn', '请输入章名');
        return;
      }
      const ch = await getApi().createChapter({
        bookId: book.id,
        volumeId: activeVolume.id,
        title: newChTitle.trim(),
        outlineBrief: newChBrief.trim()
      });
      setNewChTitle('');
      setNewChBrief('');
      await refreshActiveBook();
      pushToast('ok', `已新增第${ch.chapterIndex}章《${ch.title}》`);
    });
  };

  const handleSaveChapterEdit = () => {
    if (!editingChapterId) return;
    return runAction('saveChEdit', async () => {
      await getApi().updateChapterOutline({
        bookId: book.id,
        chapterId: editingChapterId,
        title: editChTitle.trim(),
        outlineBrief: editChBrief.trim()
      });
      setEditingChapterId(null);
      await refreshActiveBook();
      pushToast('ok', '单章细纲已更新');
    });
  };

  const handleUpdateVolumeBudget = (volumeId: string, raw: string) =>
    runAction('volBudget', async () => {
      const budgetLimitUsd =
        raw.trim() === '' ? null : Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : null;
      await getApi().updateVolume({
        bookId: book.id,
        volumeId,
        budgetLimitUsd
      });
      await refreshActiveBook();
      pushToast('ok', '本卷费用熔断上限已更新');
    });

  const hasBlueprint = Boolean(parsedOutline?.logline || (parsedOutline?.volumes?.length ?? 0) > 0);
  const masterApproved = book.masterOutlineStatus === 'approved';
  const approvedVolCount = bookState.volumes.filter((v) => v.outlineStatus === 'approved' || v.outlineStatus === 'completed').length;

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6 pb-14 animate-nf-in">
      {/* Header & 4-stage progress ribbon */}
      <header className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="font-serif-prose text-2xl font-bold tracking-tight">
                策划与审批向导
              </h1>
              <Badge tone={masterApproved ? 'ok' : 'warn'}>
                {masterApproved ? '总纲已批准锁定' : '总纲待人工批准'}
              </Badge>
            </div>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
              四级结构硬卡点：世界观基座 → 全书总纲 → 卷纲 → 批章细纲。未批准的卷纲严禁进入批量写稿流水线。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="nf-btn-secondary px-3 py-1.5 text-xs"
              onClick={() => setActiveView('factory')}
            >
              前往工厂监控批跑
            </button>
            <button
              type="button"
              className="nf-btn-secondary px-3 py-1.5 text-xs"
              onClick={() => setActiveView('studio')}
            >
              前往三栏写作台
            </button>
          </div>
        </div>

        <div className="grid gap-2 sm:grid-cols-4">
          {[
            { step: '01', title: '体裁与文风守卫', done: true, meta: GENRE_PRESETS[book.genrePreset]?.label },
            { step: '02', title: '世界观与核心角色', done: hasBlueprint, meta: `${bookState.characters.length} 角色 · ${bookState.loreEntries.length} 词条` },
            { step: '03', title: '全书总纲人工锁定', done: masterApproved, meta: masterApproved ? '已拍板' : '待拍板卡点' },
            { step: '04', title: '卷纲与批章细纲', done: approvedVolCount > 0, meta: `${approvedVolCount}/${bookState.volumes.length} 卷已放行` }
          ].map((item) => (
            <div
              key={item.step}
              className="flex items-center gap-3 rounded-lg border px-3.5 py-2.5"
              style={{
                background: item.done ? 'var(--accent-soft)' : 'var(--bg-surface)',
                borderColor: item.done ? 'var(--accent-border)' : 'var(--border-subtle)'
              }}
            >
              <span
                className="font-mono-data text-xs font-bold"
                style={{ color: item.done ? 'var(--accent-text)' : 'var(--text-muted)' }}
              >
                {item.step}
              </span>
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold">{item.title}</div>
                <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {item.meta}
                </div>
              </div>
            </div>
          ))}
        </div>
      </header>

      {/* Section 1: Book config & Style guard */}
      <section className="nf-panel space-y-4 p-5">
        <div className="flex items-center justify-between">
          <h2 className="font-serif-prose text-base font-semibold">
            1. 基础定位与反 AI 腔文风锚点
          </h2>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleSaveBookSettings()}
            className="nf-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs"
            data-testid="save-book-settings-btn"
          >
            <Save size={14} />
            {busyAction === 'saveBook' ? '保存中...' : '保存配置'}
          </button>
        </div>

        <div className="grid gap-4 md:grid-cols-5">
          <div className="space-y-1 md:col-span-2">
            <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>书名</label>
            <input
              className="nf-input w-full px-3 py-1.5 text-sm"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>体裁预设</label>
            <select
              className="nf-input w-full px-2.5 py-1.5 text-sm"
              value={genrePreset}
              onChange={(e) => setGenrePreset(e.target.value as GenrePresetId)}
            >
              {Object.values(GENRE_PRESETS).map((g) => (
                <option key={g.id} value={g.id}>{g.label}</option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>叙事视角</label>
            <select
              className="nf-input w-full px-2.5 py-1.5 text-sm"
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
              <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>章字数</label>
              <input
                type="number"
                className="nf-input font-mono-data w-full px-2 py-1.5 text-sm"
                value={targetChapterWords}
                onChange={(e) => setTargetChapterWords(Number(e.target.value) || DEFAULT_TARGET_CHAPTER_WORDS)}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>总字数</label>
              <input
                type="number"
                className="nf-input font-mono-data w-full px-2 py-1.5 text-sm"
                value={targetTotalWords}
                onChange={(e) => setTargetTotalWords(Number(e.target.value) || 500000)}
              />
            </div>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-3">
          <div className="space-y-1.5">
            <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>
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
              <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                禁用 AI 套话黑名单（每行一条）
              </label>
              <button
                type="button"
                className="text-[11px] underline"
                style={{ color: 'var(--accent-text)' }}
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
            <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              文风 Few-Shot 样章（最多 3 段，用独立行 --- 分隔）
            </label>
            <textarea
              rows={4}
              className="nf-input font-serif-prose w-full resize-none px-3 py-2 text-xs leading-relaxed"
              placeholder="粘贴 1–3 段代表目标文风的示范段落..."
              value={fewShotText}
              onChange={(e) => setFewShotText(e.target.value)}
            />
          </div>
        </div>
      </section>

      {/* Section 2 & 3: World Rules & Master Outline Gate */}
      <section className="nf-panel space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h2 className="font-serif-prose text-base font-semibold">
              2. 世界观基座与全书总纲（人工拍板卡点）
            </h2>
            <Badge tone={masterApproved ? 'ok' : 'warn'}>
              {masterApproved ? (
                <>
                  <Lock size={11} /> 已批准锁定
                </>
              ) : (
                '草稿 · 待批准'
              )}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="nf-btn-secondary px-3 py-1.5 text-xs"
              onClick={() => setShowRawJson((v) => !v)}
            >
              {showRawJson ? '切换可视化卡片' : '编辑原始 JSON'}
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleSaveMasterOutline()}
              className="nf-btn-secondary px-3 py-1.5 text-xs"
            >
              保存草稿
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleApproveMasterOutline()}
              data-testid="approve-master-outline-btn"
              className="nf-btn-ok inline-flex items-center gap-1.5 px-4 py-1.5 text-xs"
            >
              <ShieldCheck size={14} />
              {masterApproved ? '总纲已锁定（点击复核）' : '批准锁定全书总纲'}
            </button>
          </div>
        </div>

        {/* AI Blueprint Generator Strip */}
        <div
          className="flex flex-col gap-3 rounded-lg border p-3.5 md:flex-row md:items-end"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
        >
          <div className="flex-1 space-y-1">
            <label className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
              核心创意 / 金手指 / 终极卖点（调用 architect 模型生成蓝图）
            </label>
            <input
              className="nf-input w-full px-3 py-2 text-sm"
              placeholder="例如：凡人炼气士在寿命折损的灰烬纪元里，以残破青铜秤交易因果……"
              value={premise}
              onChange={(e) => setPremise(e.target.value)}
            />
          </div>
          <div className="w-24 space-y-1">
            <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>预计卷数</label>
            <input
              type="number"
              min={1}
              max={20}
              className="nf-input font-mono-data w-full px-2.5 py-2 text-sm"
              value={estimatedVolumes}
              onChange={(e) => setEstimatedVolumes(Number(e.target.value) || 3)}
            />
          </div>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleGenerateBlueprint()}
            className="nf-btn-primary inline-flex shrink-0 items-center gap-1.5 px-4 py-2 text-sm"
          >
            <Sparkles size={15} />
            {busyAction === 'genBlueprint' ? '推演中...' : '生成顶层蓝图'}
          </button>
        </div>

        {showRawJson ? (
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>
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
            <div className="space-y-1.5">
              <label className="text-xs" style={{ color: 'var(--text-secondary)' }}>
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
          <div className="grid gap-4 md:grid-cols-2">
            <div
              className="space-y-3 rounded-lg border p-4"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
            >
              <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--accent-text)' }}>
                世界观硬规则
              </h3>
              {parsedWorld?.era_and_geography ? (
                <p className="text-sm leading-relaxed">{parsedWorld.era_and_geography}</p>
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  尚未生成或填写世界观。可在上方调用 AI 生成蓝图，或点击「编辑原始 JSON」手工录入。
                </p>
              )}
              {Array.isArray(parsedWorld?.power_or_tech_system) &&
                parsedWorld.power_or_tech_system.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                      力量 / 科技阶梯
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {parsedWorld.power_or_tech_system.map((tier) => (
                        <Badge key={`${tier.tier_order}-${tier.name}`} tone="neutral">
                          {tier.tier_order}. {tier.name}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}
              {Array.isArray(parsedWorld?.hard_taboos) && parsedWorld.hard_taboos.length > 0 && (
                <ul className="space-y-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  {parsedWorld.hard_taboos.map((rule) => (
                    <li key={rule}>• {rule}</li>
                  ))}
                </ul>
              )}
            </div>

            <div
              className="space-y-3 rounded-lg border p-4"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
            >
              <h3 className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--accent-text)' }}>
                全书主线总纲
              </h3>
              {parsedOutline?.logline ? (
                <>
                  <p className="font-serif-prose text-sm font-medium leading-relaxed">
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
                <div className="space-y-1.5">
                  {parsedOutline.volumes.map((v) => (
                    <div
                      key={v.volume_index}
                      className="rounded border px-2.5 py-1.5 text-xs"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <span className="font-semibold">第{v.volume_index}卷《{v.title}》</span>
                      <span className="ml-2" style={{ color: 'var(--text-muted)' }}>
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

      {/* Section 4: Volumes & Chapter Arcs Approval */}
      <section className="nf-panel space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-serif-prose text-base font-semibold">
            3. 卷纲管理与批章细纲审批门禁
          </h2>
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
            共 {bookState.volumes.length} 卷 · {bookState.chapters.length} 章
          </span>
        </div>

        <div className="grid gap-5 lg:grid-cols-[19rem_1fr]">
          {/* Volume list & manual add */}
          <div className="space-y-3">
            <div className="space-y-2">
              {bookState.volumes.map((vol) => {
                const isActive = activeVolume?.id === vol.id;
                const count = bookState.chapters.filter((c) => c.volumeId === vol.id).length;
                return (
                  <button
                    key={vol.id}
                    type="button"
                    onClick={() => selectVolume(vol.id)}
                    className="w-full rounded-lg border p-3 text-left transition"
                    style={{
                      borderColor: isActive ? 'var(--accent-border)' : 'var(--border-subtle)',
                      background: isActive ? 'var(--accent-soft)' : 'var(--bg-input)'
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">
                        第{vol.volumeIndex}卷 {vol.title}
                      </span>
                      <ApprovalBadge status={vol.outlineStatus} />
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      <span>{count} 章细纲</span>
                      <span>
                        {vol.budgetLimitUsd !== null ? `熔断 $${vol.budgetLimitUsd}` : '未设熔断'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div
              className="space-y-2 rounded-lg border p-3"
              style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
            >
              <div className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                手动新建卷
              </div>
              <input
                className="nf-input w-full px-2.5 py-1.5 text-xs"
                placeholder="卷标题（如：灰烬初燃）"
                value={newVolTitle}
                onChange={(e) => setNewVolTitle(e.target.value)}
                data-testid="new-volume-title"
              />
              <input
                className="nf-input w-full px-2.5 py-1.5 text-xs"
                placeholder="本卷核心目标"
                value={newVolGoal}
                onChange={(e) => setNewVolGoal(e.target.value)}
                data-testid="new-volume-goal"
              />
              <input
                type="number"
                step="0.1"
                min="0"
                className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs"
                placeholder="单卷预算熔断 USD（可选）"
                value={newVolBudget}
                onChange={(e) => setNewVolBudget(e.target.value)}
              />
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleCreateVolume()}
                data-testid="create-volume-btn"
                className="nf-btn-secondary inline-flex w-full items-center justify-center gap-1 px-3 py-1.5 text-xs"
              >
                <Plus size={13} />
                添加卷
              </button>
            </div>
          </div>

          {/* Active Volume Details & Chapters */}
          <div className="space-y-4">
            {!activeVolume ? (
              <div
                className="flex h-48 items-center justify-center rounded-lg border border-dashed text-xs"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}
              >
                请先生成蓝图或在左侧手动新建第一卷
              </div>
            ) : (
              <>
                <div
                  className="flex flex-wrap items-start justify-between gap-3 rounded-lg border p-4"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <h3 className="font-serif-prose text-base font-semibold">
                        第{activeVolume.volumeIndex}卷《{activeVolume.title}》
                      </h3>
                      <ApprovalBadge status={activeVolume.outlineStatus} />
                    </div>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      {activeVolume.arcGoal || '暂未填写卷级核心目标'}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                      预算上限 $
                      <input
                        type="number"
                        step="0.5"
                        min="0"
                        defaultValue={activeVolume.budgetLimitUsd ?? ''}
                        key={`${activeVolume.id}-${activeVolume.budgetLimitUsd ?? 'none'}`}
                        onBlur={(e) => {
                          const next = e.target.value;
                          const prev =
                            activeVolume.budgetLimitUsd === null
                              ? ''
                              : String(activeVolume.budgetLimitUsd);
                          if (next !== prev) {
                            void handleUpdateVolumeBudget(activeVolume.id, next);
                          }
                        }}
                        className="nf-input font-mono-data w-20 px-2 py-1 text-xs"
                        placeholder="无"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={busyAction !== null || activeVolume.outlineStatus === 'approved'}
                      onClick={() => void handleApproveVolume(activeVolume.id)}
                      data-testid="approve-volume-btn"
                      className="nf-btn-ok inline-flex items-center gap-1.5 px-4 py-1.5 text-xs"
                    >
                      <CheckCircle2 size={14} />
                      {activeVolume.outlineStatus === 'approved'
                        ? '已锁定批准'
                        : '批准锁定进入生产'}
                    </button>
                  </div>
                </div>

                {/* AI Generate or Manual Add Chapter */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      max={50}
                      className="nf-input font-mono-data w-16 px-2 py-1.5 text-xs"
                      value={genChapterCount}
                      onChange={(e) => setGenChapterCount(Number(e.target.value) || 5)}
                    />
                    <button
                      type="button"
                      disabled={busyAction !== null || !masterApproved}
                      onClick={() => void handleGenerateVolumeChapters()}
                      className="nf-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs"
                      title={masterApproved ? '调用 architect 模型拆解批章细纲' : '请先批准全书总纲'}
                    >
                      <Wand2 size={13} />
                      {busyAction === 'genChapters' ? '拆解中...' : 'AI 生成批章细纲'}
                    </button>
                  </div>
                  {!masterApproved && (
                    <span className="text-[11px]" style={{ color: 'var(--status-warn)' }}>
                      需先批准全书总纲才能 AI 拆解或批准本卷
                    </span>
                  )}
                </div>

                <div className="space-y-2">
                  {volumeChapters.map((ch) => (
                    <div
                      key={ch.id}
                      className="rounded-lg border p-3"
                      style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
                    >
                      {editingChapterId === ch.id ? (
                        <div className="space-y-2">
                          <input
                            className="nf-input w-full px-2.5 py-1.5 text-sm"
                            value={editChTitle}
                            onChange={(e) => setEditChTitle(e.target.value)}
                          />
                          <textarea
                            rows={2}
                            className="nf-input w-full px-2.5 py-1.5 text-xs"
                            value={editChBrief}
                            onChange={(e) => setEditChBrief(e.target.value)}
                          />
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              className="nf-btn-secondary px-2.5 py-1 text-xs"
                              onClick={() => setEditingChapterId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="nf-btn-primary px-2.5 py-1 text-xs"
                              onClick={() => void handleSaveChapterEdit()}
                            >
                              保存细纲
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono-data text-[11px]" style={{ color: 'var(--accent-text)' }}>
                                第{ch.chapterIndex}章
                              </span>
                              <span className="text-sm font-medium">{ch.title}</span>
                              <ChapterStatusBadge status={ch.status} />
                              <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {ch.wordCount} 字
                              </span>
                            </div>
                            <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                              {ch.outlineBrief || '（缺失细纲，批准卷纲前请补全）'}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              className="nf-btn-secondary px-2 py-1 text-[11px]"
                              onClick={() => {
                                setEditingChapterId(ch.id);
                                setEditChTitle(ch.title);
                                setEditChBrief(ch.outlineBrief);
                              }}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="nf-btn-secondary px-2 py-1 text-[11px]"
                              onClick={async () => {
                                await selectChapter(ch.id);
                                setActiveView('studio');
                              }}
                            >
                              写作
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {/* Manual add chapter */}
                <div
                  className="grid gap-2 rounded-lg border p-3 md:grid-cols-[12rem_1fr_auto]"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-input)' }}
                >
                  <input
                    className="nf-input px-2.5 py-1.5 text-xs"
                    placeholder="章名（如：残秤初鸣）"
                    value={newChTitle}
                    onChange={(e) => setNewChTitle(e.target.value)}
                    data-testid="new-chapter-title"
                  />
                  <input
                    className="nf-input px-2.5 py-1.5 text-xs"
                    placeholder="单章细纲（起因、冲突、钩子）"
                    value={newChBrief}
                    onChange={(e) => setNewChBrief(e.target.value)}
                    data-testid="new-chapter-brief"
                  />
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleCreateChapter()}
                    data-testid="create-chapter-btn"
                    className="nf-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 text-xs"
                  >
                    <Plus size={13} />
                    手动加章
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
