import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowRight, CheckCircle2, Compass, Plus, ShieldCheck, Wand2 } from 'lucide-react';
import {
  DEFAULT_BANNED_AI_PHRASES,
  DEFAULT_TARGET_CHAPTER_WORDS,
  GENRE_PRESETS
} from '@shared/presets/genres';
import type {
  GenrePresetId,
  PovMode,
  PreviewVolumeChapterDraft,
  VolumePacingStyle
} from '@shared/types/domain';
import type { MasterOutline, WorldRules } from '@shared/contracts/pipeline';
import { ApprovalBadge, Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { parseForeshadowingActionsEditorText } from '@shared/utils/chapterArcMeta';
import {
  computeVolumeLifecycleGuidance,
  computeVolumeWaveGuidance,
  estimateAvgChaptersPerVolume,
  parseVolumeEstimatedChapters,
  recommendVolumeCount
} from '@shared/utils/volumeSizing';
import { VolumePacingPanel } from './VolumePacingPanel';
import {
  ArchitectBlueprintSection,
  ArchitectBookConfigSection
} from './ArchitectBlueprintSections';
import {
  ArchitectIncrementalPreview,
  ArchitectManualChapterRow,
  ArchitectVolumeChapterList
} from './ArchitectVolumeChapterList';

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
    return { toneDescription: '', fewShotSamples: [], bannedPhrases: [...DEFAULT_BANNED_AI_PHRASES] };
  }
}

function safeParseJson<T>(raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function ArchitectView() {
  const pushToast = useAppStore((s) => s.pushToast);
  const setShowBookModal = useAppStore((s) => s.setShowBookModal);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setCodexSubTab = useAppStore((s) => s.setCodexSubTab);
  const focusReplanSignal = useAppStore((s) => s.focusReplanSignal);
  const clearFocusReplan = useAppStore((s) => s.clearFocusReplan);
  const restoreRevision = useAppStore((s) => s.restoreRevision);

  const bookState = useWorkspaceStore((s) => s.bookState);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const selectedVolumeId = useWorkspaceStore((s) => s.selectedVolumeId);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);

  const [title, setTitle] = useState('');
  const [genrePreset, setGenrePreset] = useState<GenrePresetId>('cn_xuanhuan');
  const [povMode, setPovMode] = useState<PovMode>('third_limited');
  const [targetTotalWords, setTargetTotalWords] = useState(500000);
  const [targetChapterWords, setTargetChapterWords] = useState(DEFAULT_TARGET_CHAPTER_WORDS);
  const [toneDescription, setToneDescription] = useState('');
  const [bannedText, setBannedText] = useState('');
  const [fewShotText, setFewShotText] = useState('');

  const [premise, setPremise] = useState('');
  const [estimatedVolumes, setEstimatedVolumes] = useState(() =>
    recommendVolumeCount(500000, DEFAULT_TARGET_CHAPTER_WORDS)
  );
  const estimatedVolumesTouchedRef = useRef(false);
  const [worldRulesJson, setWorldRulesJson] = useState('{}');
  const [masterOutlineJson, setMasterOutlineJson] = useState('{}');
  const [showRawJson, setShowRawJson] = useState(false);

  const [newVolTitle, setNewVolTitle] = useState('');
  const [newVolGoal, setNewVolGoal] = useState('');
  const [newVolBudget, setNewVolBudget] = useState('');
  const [genChapterCount, setGenChapterCount] = useState(5);
  const [genPacingStyle, setGenPacingStyle] = useState<VolumePacingStyle>('balanced');
  const [genBatchFocus, setGenBatchFocus] = useState('');
  const [previewDrafts, setPreviewDrafts] = useState<PreviewVolumeChapterDraft[] | null>(null);
  const [previewSelected, setPreviewSelected] = useState<Record<number, boolean>>({});
  const batchFocusInputRef = useRef<HTMLInputElement | null>(null);
  const newVolTitleInputRef = useRef<HTMLInputElement | null>(null);

  const [newChTitle, setNewChTitle] = useState('');
  const [newChBrief, setNewChBrief] = useState('');

  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [editChTitle, setEditChTitle] = useState('');
  const [editChBrief, setEditChBrief] = useState('');
  const [editChHook, setEditChHook] = useState('');
  const [editChCharacters, setEditChCharacters] = useState('');
  const [editChForeshadowing, setEditChForeshadowing] = useState('');

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [volumeSubTab, setVolumeSubTab] = useState<'chapters' | 'pacing'>('chapters');
  const [highlightReplan, setHighlightReplan] = useState(false);
  const replanSectionRef = useRef<HTMLDivElement | null>(null);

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
    estimatedVolumesTouchedRef.current = false;
    setEstimatedVolumes(recommendVolumeCount(book.targetTotalWords, book.targetChapterWords));
    setEditingChapterId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBookId, restoreRevision]);

  const parsedWorld = useMemo(() => safeParseJson<Partial<WorldRules>>(worldRulesJson), [worldRulesJson]);
  const parsedOutline = useMemo(() => safeParseJson<Partial<MasterOutline>>(masterOutlineJson), [masterOutlineJson]);

  const activeVolume = useMemo(() => {
    if (!bookState) return null;
    return bookState.volumes.find((v) => v.id === selectedVolumeId) ?? bookState.volumes[0] ?? null;
  }, [bookState, selectedVolumeId]);

  const volumeChapters = useMemo(() => {
    if (!bookState || !activeVolume) return [];
    return bookState.chapters
      .filter((c) => c.volumeId === activeVolume.id)
      .sort((a, b) => a.chapterIndex - b.chapterIndex);
  }, [bookState, activeVolume]);

  const recommendedVolumes = useMemo(
    () => recommendVolumeCount(targetTotalWords, targetChapterWords),
    [targetTotalWords, targetChapterWords]
  );

  const avgChaptersPerVolume = useMemo(
    () => estimateAvgChaptersPerVolume(targetTotalWords, targetChapterWords, estimatedVolumes),
    [targetTotalWords, targetChapterWords, estimatedVolumes]
  );

  useEffect(() => {
    if (!estimatedVolumesTouchedRef.current) setEstimatedVolumes(recommendedVolumes);
  }, [recommendedVolumes]);

  const volumeProgress = useMemo(() => {
    const finalizedCount = volumeChapters.filter((c) => c.status === 'finalized').length;
    const plannedCount = volumeChapters.length;
    const estimatedCount = activeVolume ? parseVolumeEstimatedChapters(activeVolume.outlineJson) : null;
    const denominator = Math.max(estimatedCount ?? plannedCount, plannedCount, 1);
    return {
      finalizedCount,
      plannedCount,
      estimatedCount,
      finalizedPct: Math.min(100, Math.round((finalizedCount / denominator) * 100)),
      plannedPct: Math.min(100, Math.round((plannedCount / denominator) * 100))
    };
  }, [activeVolume, volumeChapters]);

  const activeWaveGuidance = useMemo(() => {
    if (!activeVolume) return null;
    const est = volumeProgress.estimatedCount ?? Math.max(volumeProgress.plannedCount + genChapterCount, avgChaptersPerVolume);
    return computeVolumeWaveGuidance({
      existingVolumeChaptersCount: volumeProgress.plannedCount,
      batchCount: genChapterCount,
      estimatedVolumeChapters: est,
      pacingStyle: genPacingStyle
    });
  }, [activeVolume, volumeProgress.estimatedCount, volumeProgress.plannedCount, genChapterCount, avgChaptersPerVolume, genPacingStyle]);

  const lifecycleGuidance = useMemo(() => {
    if (!activeVolume || !bookState) return null;
    return computeVolumeLifecycleGuidance({
      volume: activeVolume,
      volumeChapters,
      allVolumes: bookState.volumes,
      estimatedVolumeChapters: volumeProgress.estimatedCount
    });
  }, [activeVolume, bookState, volumeChapters, volumeProgress.estimatedCount]);

  useEffect(() => {
    setPreviewDrafts(null);
    setPreviewSelected({});
  }, [activeBookId, activeVolume?.id]);

  useEffect(() => {
    if (focusReplanSignal === 0) return;
    if (!bookState) { clearFocusReplan(); return; }
    if (!activeVolume) {
      pushToast('warn', '请先创建或选择分卷，再触发滚动重规划');
      clearFocusReplan();
      return;
    }
    setVolumeSubTab('chapters');
    setHighlightReplan(true);
    clearFocusReplan();
  }, [focusReplanSignal, bookState, activeVolume, clearFocusReplan, pushToast]);

  useEffect(() => {
    if (!highlightReplan) return;
    const scrollTimer = window.setTimeout(() => {
      replanSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    const clearTimer = window.setTimeout(() => setHighlightReplan(false), 1800);
    return () => {
      window.clearTimeout(scrollTimer);
      window.clearTimeout(clearTimer);
    };
  }, [highlightReplan]);

  if (!bookState) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="max-w-sm space-y-3 text-center">
          <Compass size={28} strokeWidth={1.5} className="mx-auto" style={{ color: 'var(--text-muted)' }} />
          <h2 className="text-[17px] font-semibold tracking-[-0.015em]">欢迎来到 AI小说工厂</h2>
          <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            每部小说拥有独立本地 SQLite 项目库，创建时可自由选择保存位置，并开启四级策划与人工审批流程。
          </p>
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            data-testid="empty-create-book-btn"
            className="nf-btn-primary mt-1 px-4 py-2 text-[12.5px]"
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
      const bannedPhrases = bannedText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const fewShotSamples = fewShotText.split(/\n---\n/).map((s) => s.trim()).filter(Boolean).slice(0, 3);
      await getApi().updateBook({
        bookId: book.id,
        title: title.trim() || book.title,
        genrePreset,
        povMode,
        targetTotalWords,
        targetChapterWords,
        styleProfile: { toneDescription: toneDescription.trim(), bannedPhrases, fewShotSamples }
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
      const updated = await getApi().generateBlueprint({ bookId: book.id, userPremise: premise.trim(), estimatedVolumes });
      setWorldRulesJson(updated.book.worldRulesJson || '{}');
      setMasterOutlineJson(updated.book.masterOutlineJson || '{}');
      await refreshActiveBook();
      pushToast('ok', '已生成世界观基座、核心角色卡与全书分卷总纲，请审阅后批准');
    });

  const handleSaveMasterOutline = () =>
    runAction('saveMaster', async () => {
      await getApi().updateMasterOutline({ bookId: book.id, worldRulesJson, masterOutlineJson });
      await refreshActiveBook();
      pushToast('ok', '世界观与总纲已保存（如需进入生产请重新批准）');
    });

  const handleApproveMasterOutline = () =>
    runAction('approveMaster', async () => {
      try {
        JSON.parse(worldRulesJson);
        JSON.parse(masterOutlineJson);
        if (worldRulesJson !== book.worldRulesJson || masterOutlineJson !== book.masterOutlineJson) {
          await getApi().updateMasterOutline({ bookId: book.id, worldRulesJson, masterOutlineJson });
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
      if (!newVolTitle.trim()) { pushToast('warn', '请输入卷名'); return; }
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
      const vol = await getApi().createVolume({ bookId: book.id, title: newVolTitle.trim(), arcGoal: newVolGoal.trim(), budgetLimitUsd });
      setNewVolTitle(''); setNewVolGoal(''); setNewVolBudget('');
      await refreshActiveBook();
      selectVolume(vol.id);
      pushToast('ok', `已创建第${vol.volumeIndex}卷《${vol.title}》`);
    });

  const handleGenerateVolumeChapters = () => {
    if (!activeVolume) return;
    const isAlreadyApproved = activeVolume.outlineStatus === 'approved';
    return runAction('genChapters', async () => {
      const res = await getApi().generateVolumeChapters({
        bookId: book.id,
        volumeId: activeVolume.id,
        chapterCount: genChapterCount,
        pacingStyle: genPacingStyle,
        batchFocus: genBatchFocus.trim() || undefined,
        previewOnly: isAlreadyApproved
      });
      if (isAlreadyApproved && res.previewChapters) {
        const nextSel: Record<number, boolean> = {};
        for (const item of res.previewChapters) nextSel[item.chapterIndex] = true;
        setPreviewDrafts(res.previewChapters);
        setPreviewSelected(nextSel);
        pushToast('info', `已生成 ${res.previewChapters.length} 章增量细纲预览，确认后并入并维持本卷「已批准」`);
        return;
      }
      setGenBatchFocus('');
      await refreshActiveBook();
      pushToast('ok', `已为第${res.volume.volumeIndex}卷生成 ${res.chapters.length} 章细纲`);
    });
  };

  const handleCommitPreviewChapters = () => {
    if (!activeVolume || !previewDrafts) return;
    const selected = previewDrafts.filter((d) => previewSelected[d.chapterIndex] !== false);
    if (selected.length === 0) { pushToast('warn', '请至少勾选一章要并入的新细纲'); return; }
    return runAction('commitPreviewChapters', async () => {
      const res = await getApi().commitVolumeChapters({
        bookId: book.id,
        volumeId: activeVolume.id,
        chapters: selected.map((d) => ({
          chapterIndex: d.chapterIndex, title: d.title, outlineBrief: d.outlineBrief,
          chapterHook: d.chapterHook, featuredCharacterNames: d.featuredCharacterNames,
          foreshadowingActions: d.foreshadowingActions
        })),
        keepApproved: true
      });
      setPreviewDrafts(null); setPreviewSelected({}); setGenBatchFocus('');
      await refreshActiveBook();
      pushToast('ok', `已并入 ${res.chapters.length} 章新细纲，第${res.volume.volumeIndex}卷维持「${res.volume.outlineStatus === 'approved' ? '已批准' : res.volume.outlineStatus}」`);
    });
  };

  const handleQuickExportArchive = () =>
    runAction('quickArchive', async () => {
      const safeTitle = book.title.replace(/[\\/:*?"<>|]+/g, '_');
      const pick = await getApi().selectArchiveSavePath({
        title: '导出卷末 .anfbook 整书冷备',
        defaultPath: `${safeTitle}-v${activeVolume?.volumeIndex ?? 1}.anfbook`
      });
      if (pick.canceled || !pick.path) return;
      const res = await getApi().exportBookArchive({
        bookId: book.id, outputPath: pick.path, includeBackups: true, includeCharacterCards: true
      });
      pushToast('ok', `已导出冷备归档（含 ${res.manifest.files.length} 个校验文件）`);
    });

  const handleApproveVolume = (volumeId: string) =>
    runAction('approveVolume', async () => {
      const vol = await getApi().approveVolume({ bookId: book.id, volumeId });
      await refreshActiveBook();
      pushToast('ok', `第${vol.volumeIndex}卷《${vol.title}》已锁定批准，允许启动批量生产！`);
    });

  const handleCreateChapter = () => {
    if (!activeVolume) return;
    return runAction('createChapter', async () => {
      if (!newChTitle.trim()) { pushToast('warn', '请输入章名'); return; }
      const ch = await getApi().createChapter({
        bookId: book.id, volumeId: activeVolume.id, title: newChTitle.trim(), outlineBrief: newChBrief.trim()
      });
      setNewChTitle(''); setNewChBrief('');
      await refreshActiveBook();
      pushToast('ok', `已新增第${ch.chapterIndex}章《${ch.title}》`);
    });
  };

  const handleSaveChapterEdit = () => {
    if (!editingChapterId) return;
    return runAction('saveChEdit', async () => {
      const featuredNames = Array.from(new Set(editChCharacters.split(/[,，、]/).map((s) => s.trim()).filter(Boolean)));
      const actions = parseForeshadowingActionsEditorText(editChForeshadowing);
      await getApi().updateChapterOutline({
        bookId: book.id, chapterId: editingChapterId, title: editChTitle.trim(),
        outlineBrief: editChBrief.trim(), chapterHook: editChHook.trim(),
        featuredCharactersJson: JSON.stringify(featuredNames),
        foreshadowingActionsJson: JSON.stringify(actions)
      });
      setEditingChapterId(null);
      await refreshActiveBook();
      pushToast('ok', '单章细纲已更新');
    });
  };

  const handleUpdateVolumeBudget = (volumeId: string, raw: string) =>
    runAction('volBudget', async () => {
      const budgetLimitUsd = raw.trim() === '' ? null : Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : null;
      await getApi().updateVolume({ bookId: book.id, volumeId, budgetLimitUsd });
      await refreshActiveBook();
      pushToast('ok', '本卷费用熔断上限已更新');
    });

  const hasBlueprint = Boolean(parsedOutline?.logline || (parsedOutline?.volumes?.length ?? 0) > 0);
  const masterApproved = book.masterOutlineStatus === 'approved';
  const approvedVolCount = bookState.volumes.filter((v) => v.outlineStatus === 'approved' || v.outlineStatus === 'completed').length;

  return (
    <div className="mx-auto max-w-[1040px] space-y-8 px-6 py-6 pb-16">
      <header className="space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-[20px] font-semibold tracking-[-0.02em]">策划与审批向导</h1>
              <Badge tone={masterApproved ? 'ok' : 'warn'} dot>
                {masterApproved ? '总纲已批准锁定' : '总纲待人工批准'}
              </Badge>
            </div>
            <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
              世界观基座 → 全书总纲 → 卷纲 → 批章细纲；未批准卷纲禁止进入批量写稿
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" className="nf-btn-ghost px-2.5 py-1.5 text-xs" onClick={() => setActiveView('factory')}>
              工厂监控
            </button>
            <button type="button" className="nf-btn-secondary px-3 py-1.5 text-xs" onClick={() => setActiveView('studio')}>
              进入写作台
            </button>
          </div>
        </div>

        <div className="grid gap-4 border-y py-3.5 sm:grid-cols-4" style={{ borderColor: 'var(--border-subtle)' }}>
          {[
            { step: '01', title: '体裁与文风', done: true, meta: GENRE_PRESETS[book.genrePreset]?.label },
            { step: '02', title: '世界观与角色', done: hasBlueprint, meta: `${bookState.characters.length} 角色 · ${bookState.loreEntries.length} 词条` },
            { step: '03', title: '总纲锁定', done: masterApproved, meta: masterApproved ? '已拍板' : '待批准' },
            { step: '04', title: '卷纲与细纲', done: approvedVolCount > 0, meta: `${approvedVolCount}/${bookState.volumes.length} 卷已放行` }
          ].map((item) => (
            <div key={item.step} className="flex items-start gap-2.5">
              <span className="font-mono-data mt-0.5 text-[11px] font-semibold" style={{ color: item.done ? 'var(--mark-warm)' : 'var(--text-muted)' }}>
                {item.step}
              </span>
              <div className="min-w-0">
                <div className="truncate text-[12.5px] font-medium" style={{ color: item.done ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
                  {item.title}
                </div>
                <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>{item.meta}</div>
              </div>
            </div>
          ))}
        </div>
      </header>

      <ArchitectBookConfigSection
        title={title} setTitle={setTitle} genrePreset={genrePreset} setGenrePreset={setGenrePreset}
        povMode={povMode} setPovMode={setPovMode} targetChapterWords={targetChapterWords}
        setTargetChapterWords={setTargetChapterWords} targetTotalWords={targetTotalWords}
        setTargetTotalWords={setTargetTotalWords} toneDescription={toneDescription}
        setToneDescription={setToneDescription} bannedText={bannedText} setBannedText={setBannedText}
        fewShotText={fewShotText} setFewShotText={setFewShotText} busyAction={busyAction}
        onSaveBookSettings={() => void handleSaveBookSettings()}
      />

      <ArchitectBlueprintSection
        masterApproved={masterApproved} showRawJson={showRawJson} setShowRawJson={setShowRawJson}
        busyAction={busyAction} premise={premise} setPremise={setPremise}
        estimatedVolumes={estimatedVolumes} recommendedVolumes={recommendedVolumes}
        avgChaptersPerVolume={avgChaptersPerVolume}
        onEstimatedVolumesChange={(v) => { estimatedVolumesTouchedRef.current = true; setEstimatedVolumes(v); }}
        worldRulesJson={worldRulesJson} setWorldRulesJson={setWorldRulesJson}
        masterOutlineJson={masterOutlineJson} setMasterOutlineJson={setMasterOutlineJson}
        parsedWorld={parsedWorld} parsedOutline={parsedOutline}
        onGenerateBlueprint={() => void handleGenerateBlueprint()}
        onSaveMasterOutline={() => void handleSaveMasterOutline()}
        onApproveMasterOutline={() => void handleApproveMasterOutline()}
      />

      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-[14.5px] font-semibold tracking-[-0.01em]">3. 卷纲管理与批章细纲</h2>
          <span className="font-mono-data text-xs" style={{ color: 'var(--text-muted)' }}>
            共 {bookState.volumes.length} 卷 · {bookState.chapters.length} 章
          </span>
        </div>

        <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
          <div className="space-y-4">
            <div className="space-y-1">
              {bookState.volumes.map((vol) => {
                const isActive = activeVolume?.id === vol.id;
                const count = bookState.chapters.filter((c) => c.volumeId === vol.id).length;
                return (
                  <button
                    key={vol.id}
                    type="button"
                    onClick={() => selectVolume(vol.id)}
                    className="w-full rounded-md px-3 py-2 text-left transition-colors hover:bg-[var(--bg-surface-hover)]"
                    style={{ background: isActive ? 'var(--bg-surface-active)' : undefined }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium">第{vol.volumeIndex}卷 {vol.title}</span>
                      <ApprovalBadge status={vol.outlineStatus} compact />
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      <span>{count} 章细纲</span>
                      <span className="font-mono-data">{vol.budgetLimitUsd !== null ? `熔断 $${vol.budgetLimitUsd}` : '未设熔断'}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="space-y-2 border-t pt-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>手动新建卷</div>
              <input ref={newVolTitleInputRef} className="nf-input w-full px-2.5 py-1.5 text-xs" placeholder="卷标题（如：灰烬初燃）" value={newVolTitle} onChange={(e) => setNewVolTitle(e.target.value)} data-testid="new-volume-title" />
              <input className="nf-input w-full px-2.5 py-1.5 text-xs" placeholder="本卷核心目标" value={newVolGoal} onChange={(e) => setNewVolGoal(e.target.value)} data-testid="new-volume-goal" />
              <input type="number" step="0.1" min="0" className="nf-input font-mono-data w-full px-2.5 py-1.5 text-xs" placeholder="单卷预算熔断 USD（可选）" value={newVolBudget} onChange={(e) => setNewVolBudget(e.target.value)} />
              <button type="button" disabled={busyAction !== null} onClick={() => void handleCreateVolume()} data-testid="create-volume-btn" className="nf-btn-secondary inline-flex w-full items-center justify-center gap-1 px-3 py-1.5 text-xs">
                <Plus size={12.5} /> 添加卷
              </button>
            </div>
          </div>

          <div className="space-y-4 border-t pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0" style={{ borderColor: 'var(--border-subtle)' }}>
            {!activeVolume ? (
              <div className="flex h-40 items-center justify-center rounded-lg border border-dashed text-xs" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}>
                请先生成蓝图或在左侧新建第一卷
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-3.5" style={{ borderColor: 'var(--border-subtle)' }}>
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <h3 className="text-[15px] font-semibold">第{activeVolume.volumeIndex}卷《{activeVolume.title}》</h3>
                      <ApprovalBadge status={activeVolume.outlineStatus} />
                    </div>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>{activeVolume.arcGoal || '暂未填写卷级核心目标'}</p>
                    <div className="max-w-md space-y-1 pt-1" data-testid="volume-planning-progress">
                      <div className="font-mono-data flex items-center justify-between gap-3 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        <span>
                          已定稿 {volumeProgress.finalizedCount} · 已规划 {volumeProgress.plannedCount}
                          {volumeProgress.estimatedCount ? ` / 预计 ${volumeProgress.estimatedCount} 章` : ' 章'}
                        </span>
                        {volumeProgress.estimatedCount && (
                          <span>{Math.round((volumeProgress.finalizedCount / Math.max(volumeProgress.estimatedCount, volumeProgress.plannedCount, 1)) * 100)}% 完成</span>
                        )}
                      </div>
                      <div className="relative h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--bg-canvas)' }}>
                        <div className="absolute inset-y-0 left-0 rounded-full transition-all duration-300" style={{ width: `${volumeProgress.plannedPct}%`, background: 'color-mix(in srgb, var(--status-info) 45%, transparent)' }} />
                        <div className="absolute inset-y-0 left-0 rounded-full transition-all duration-300" style={{ width: `${volumeProgress.finalizedPct}%`, background: 'var(--status-ok)' }} />
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                      预算上限 $
                      <input
                        type="number" step="0.5" min="0"
                        defaultValue={activeVolume.budgetLimitUsd ?? ''}
                        key={`${activeVolume.id}-${activeVolume.budgetLimitUsd ?? 'none'}`}
                        onBlur={(e) => {
                          const next = e.target.value;
                          const prev = activeVolume.budgetLimitUsd === null ? '' : String(activeVolume.budgetLimitUsd);
                          if (next !== prev) void handleUpdateVolumeBudget(activeVolume.id, next);
                        }}
                        className="nf-input font-mono-data w-16 px-2 py-1 text-xs" placeholder="无"
                      />
                    </label>
                    <button type="button" disabled={busyAction !== null || activeVolume.outlineStatus === 'approved'} onClick={() => void handleApproveVolume(activeVolume.id)} data-testid="approve-volume-btn" className="nf-btn-ok inline-flex items-center gap-1.5 px-3 py-1.5 text-xs">
                      <CheckCircle2 size={13} />
                      {activeVolume.outlineStatus === 'approved' ? '已锁定批准' : '批准锁定进入生产'}
                    </button>
                  </div>
                </div>

                {lifecycleGuidance?.kind === 'mid_volume_low_buffer' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs" style={{ borderColor: 'color-mix(in srgb, var(--mark-warm) 35%, transparent)', background: 'var(--status-warn-soft)' }} data-testid="volume-lifecycle-mid-card">
                    <span style={{ color: 'var(--text-primary)' }}>
                      本卷剩余未写细纲仅 <strong>{lifecycleGuidance.unwrittenPlannedCount}</strong> 章（距预计卷末还差 {lifecycleGuidance.remainingToEstimate} 章），建议提前续拆避免断档。
                    </span>
                    <button type="button" className="nf-btn-secondary inline-flex shrink-0 items-center gap-1 px-2.5 py-1 text-[11px]" data-testid="lifecycle-expand-volume-btn" onClick={() => { setGenChapterCount(lifecycleGuidance.recommendedBatchCount); batchFocusInputRef.current?.focus(); }}>
                      <Wand2 size={11.5} /> 续拆后续 {lifecycleGuidance.recommendedBatchCount} 章
                    </button>
                  </div>
                )}

                {lifecycleGuidance?.kind === 'volume_completed_checklist' && (
                  <div className="space-y-2 rounded-md border px-3 py-2.5 text-xs" style={{ borderColor: 'color-mix(in srgb, var(--status-ok) 35%, transparent)', background: 'var(--status-ok-soft)' }} data-testid="volume-lifecycle-completed-card">
                    <div className="font-medium" style={{ color: 'var(--text-primary)' }}>第{lifecycleGuidance.volumeIndex}卷已全部定稿并生成卷摘要，建议完成卷末闭环：</div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" data-testid="lifecycle-goto-audit-btn" className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]" onClick={() => { setCodexSubTab('audit'); setActiveView('codex'); }}>
                        <ShieldCheck size={11.5} /> 1. 运行一致性审计
                      </button>
                      <button type="button" disabled={busyAction !== null} data-testid="lifecycle-export-archive-btn" className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]" onClick={() => void handleQuickExportArchive()}>
                        <Archive size={11.5} /> 2. 导出 .anfbook 冷备
                      </button>
                      <button type="button" data-testid="lifecycle-next-volume-btn" className="nf-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]" onClick={() => { if (lifecycleGuidance.nextVolumeId) selectVolume(lifecycleGuidance.nextVolumeId); else newVolTitleInputRef.current?.focus(); }}>
                        <ArrowRight size={11.5} />
                        {lifecycleGuidance.nextVolumeIndex ? `3. 切至第${lifecycleGuidance.nextVolumeIndex}卷拆细纲` : '3. 新建下一卷'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <input type="number" min={1} max={50} data-testid="gen-chapter-count-input" className="nf-input font-mono-data w-14 px-2 py-1 text-xs" value={genChapterCount} onChange={(e) => setGenChapterCount(Number(e.target.value) || 5)} />
                    <select data-testid="gen-pacing-style-select" aria-label="本批节奏倾向" className="nf-input px-2 py-1 text-xs" value={genPacingStyle} onChange={(e) => setGenPacingStyle(e.target.value as VolumePacingStyle)}>
                      <option value="balanced">均衡波浪</option>
                      <option value="accelerate">加快冲突</option>
                      <option value="breathe">放缓铺垫</option>
                    </select>
                    <input ref={batchFocusInputRef} className="nf-input min-w-[10rem] flex-1 px-2.5 py-1 text-xs" data-testid="gen-batch-focus-input" placeholder="本批走向偏好（可选，如：突出势力试探并回收赤蜡线）" value={genBatchFocus} onChange={(e) => setGenBatchFocus(e.target.value)} />
                    <button type="button" disabled={busyAction !== null || !masterApproved} data-testid="gen-volume-chapters-btn" onClick={() => void handleGenerateVolumeChapters()} className="nf-btn-secondary inline-flex shrink-0 items-center gap-1.5 px-3 py-1 text-xs" title={!masterApproved ? '请先批准全书总纲' : activeVolume.outlineStatus === 'approved' ? '先生成差异预览，确认后并入并维持已批准状态' : '调用 architect 模型拆解批章细纲'}>
                      <Wand2 size={12.5} />
                      {busyAction === 'genChapters' ? '拆解中…' : activeVolume.outlineStatus === 'approved' ? '生成增量预览' : 'AI 生成批章细纲'}
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
                    {activeWaveGuidance && (
                      <span className="font-mono-data" style={{ color: 'var(--text-muted)' }} data-testid="gen-wave-guidance-hint">
                        本批将位于卷内 {activeWaveGuidance.startPct}%–{activeWaveGuidance.endPct}% · {activeWaveGuidance.stageLabel}
                      </span>
                    )}
                    {!masterApproved && <span style={{ color: 'var(--status-warn)' }}>需先批准全书总纲才能拆解或批准本卷</span>}
                  </div>
                </div>

                {previewDrafts && previewDrafts.length > 0 && (
                  <ArchitectIncrementalPreview
                    previewDrafts={previewDrafts} previewSelected={previewSelected}
                    setPreviewSelected={setPreviewSelected} busyAction={busyAction}
                    onDiscard={() => { setPreviewDrafts(null); setPreviewSelected({}); }}
                    onCommit={() => void handleCommitPreviewChapters()}
                  />
                )}

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-0.5 rounded-md p-0.5" style={{ background: 'var(--bg-canvas)' }}>
                    <button type="button" data-testid="volume-tab-chapters" onClick={() => setVolumeSubTab('chapters')} className="rounded-[5px] px-2.5 py-1 text-[11px] font-medium transition-colors" style={{ background: volumeSubTab === 'chapters' ? 'var(--bg-surface-elevated)' : 'transparent', color: volumeSubTab === 'chapters' ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                      章节细纲 ({volumeChapters.length})
                    </button>
                    <button type="button" data-testid="volume-tab-pacing" onClick={() => setVolumeSubTab('pacing')} className="rounded-[5px] px-2.5 py-1 text-[11px] font-medium transition-colors" style={{ background: volumeSubTab === 'pacing' ? 'var(--bg-surface-elevated)' : 'transparent', color: volumeSubTab === 'pacing' ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                      节奏与质检看板
                    </button>
                  </div>
                </div>

                {volumeSubTab === 'pacing' ? (
                  <VolumePacingPanel bookId={book.id} volumeId={activeVolume.id} />
                ) : (
                  <ArchitectVolumeChapterList
                    bookId={book.id} activeVolume={activeVolume} volumeChapters={volumeChapters}
                    foreshadowing={bookState.foreshadowing} replanSectionRef={replanSectionRef}
                    highlightReplan={highlightReplan} editingChapterId={editingChapterId}
                    editChTitle={editChTitle} setEditChTitle={setEditChTitle}
                    editChBrief={editChBrief} setEditChBrief={setEditChBrief}
                    editChHook={editChHook} setEditChHook={setEditChHook}
                    editChCharacters={editChCharacters} setEditChCharacters={setEditChCharacters}
                    editChForeshadowing={editChForeshadowing} setEditChForeshadowing={setEditChForeshadowing}
                    onStartEdit={(ch, meta) => {
                      setEditingChapterId(ch.id); setEditChTitle(ch.title); setEditChBrief(ch.outlineBrief);
                      setEditChHook(meta.chapterHook); setEditChCharacters(meta.featuredCharacterNames.join('、'));
                      setEditChForeshadowing(meta.foreshadowingActionsText);
                    }}
                    onCancelEdit={() => setEditingChapterId(null)}
                    onSaveEdit={() => void handleSaveChapterEdit()}
                    onOpenStudio={async (chapterId) => { await selectChapter(chapterId); setActiveView('studio'); }}
                  />
                )}

                <ArchitectManualChapterRow
                  newChTitle={newChTitle} setNewChTitle={setNewChTitle}
                  newChBrief={newChBrief} setNewChBrief={setNewChBrief}
                  busyAction={busyAction} onCreateChapter={() => void handleCreateChapter()}
                />
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
