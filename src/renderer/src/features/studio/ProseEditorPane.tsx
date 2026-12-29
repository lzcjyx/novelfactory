import { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, X } from 'lucide-react';
import { DEFAULT_BANNED_AI_PHRASES } from '@shared/presets/genres';
import {
  CodeMirrorProseEditor,
  type CmCodexEntity,
  type CmCriticHighlight,
  type CodeMirrorProseEditorHandle
} from './CodeMirrorProseEditor';
import { WorkshopChatDrawer } from './WorkshopChatDrawer';
import type { PartialRewriteMode, TokenUsage } from '@shared/types/domain';
import { DiffViewer } from '@renderer/components/DiffViewer';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { EMPTY_CHAPTERS } from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import {
  REWRITE_MODE_OPTIONS,
  SOURCE_LABELS,
  measureSelectionAnchor,
  splitProseSentences,
  type ProseSelectionState
} from './proseEditorHelpers';
import { ProseSelectionPopovers } from './ProseSelectionPopovers';
import {
  ProseEditorFooter,
  ProseEditorHeaders,
  ProseEditorStatusStrip
} from './ProseEditorToolbars';

export function ProseEditorPane() {
  const pushToast = useAppStore((s) => s.pushToast);
  const editorFont = useAppStore((s) => s.editorFont);
  const editorFontSize = useAppStore((s) => s.editorFontSize);
  const toggleEditorFont = useAppStore((s) => s.toggleEditorFont);
  const setEditorFontSize = useAppStore((s) => s.setEditorFontSize);
  const setStudioEditorDirty = useAppStore((s) => s.setStudioEditorDirty);
  const editorJumpRequest = useAppStore((s) => s.editorJumpRequest);
  const clearEditorJumpRequest = useAppStore((s) => s.clearEditorJumpRequest);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const triggerFocusReplan = useAppStore((s) => s.triggerFocusReplan);
  const setStudioShowTree = useAppStore((s) => s.setStudioShowTree);
  const setStudioShowInspector = useAppStore((s) => s.setStudioShowInspector);

  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const allChapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const targetChapterWords = useWorkspaceStore((s) => s.bookState?.book.targetChapterWords ?? 5500);
  const povMode = useWorkspaceStore((s) => s.bookState?.book.povMode ?? 'third_limited');
  const chapterDetail = useWorkspaceStore((s) => s.chapterDetail);
  const isLoadingChapter = useWorkspaceStore((s) => s.isLoadingChapter);
  const activeChapterId = chapterDetail?.chapter.id ?? null;
  const streamingBuffer = useWorkspaceStore((s) =>
    activeChapterId ? s.streamingTextByChapter[activeChapterId] : undefined
  );
  const streamingProgress = useWorkspaceStore((s) =>
    activeChapterId ? s.streamingProgressByChapter[activeChapterId] : undefined
  );
  const styleWarnings = useWorkspaceStore((s) =>
    activeChapterId ? s.styleWarningsByChapter[activeChapterId] : undefined
  );
  const isPipelineRunning = useWorkspaceStore((s) => s.liveRun?.status === 'running');
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);
  const refreshChapterDetail = useWorkspaceStore((s) => s.refreshChapterDetail);
  const refreshUsage = useWorkspaceStore((s) => s.refreshUsage);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const characters = useWorkspaceStore((s) => s.bookState?.characters);
  const loreEntries = useWorkspaceStore((s) => s.bookState?.loreEntries);
  const bookChapters = useWorkspaceStore((s) => s.bookState?.chapters);
  const styleProfileJson = useWorkspaceStore((s) => s.bookState?.book.styleProfileJson);

  const [draft, setDraft] = useState('');
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isReextracting, setIsReextracting] = useState(false);
  const [isTtsPlaying, setIsTtsPlaying] = useState(false);
  const [ttsRate, setTtsRate] = useState(1.1);
  const [ttsParagraphIdx, setTtsParagraphIdx] = useState<number | null>(null);
  const [ttsActiveSentence, setTtsActiveSentence] = useState('');
  const [ttsTotalSentences, setTtsTotalSentences] = useState(0);
  const [reextractSummary, setReextractSummary] = useState<{
    message: string;
    hasUnwrittenAhead: boolean;
    volumeId: string;
  } | null>(null);
  const [showBrief, setShowBrief] = useState(true);
  const [diffMode, setDiffMode] = useState(false);
  const [compareVersionId, setCompareVersionId] = useState('');
  const [editorMode, setEditorMode] = useState<'cm6' | 'plain'>('cm6');
  const [zenMode, setZenMode] = useState(false);
  const [typewriterMode, setTypewriterMode] = useState(false);
  const [showWorkshopChat, setShowWorkshopChat] = useState(false);
  const [splitRefChapterId, setSplitRefChapterId] = useState('');
  const [splitRefContent, setSplitRefContent] = useState('');
  const [isGhostLoading, setIsGhostLoading] = useState(false);
  const [selection, setSelection] = useState<ProseSelectionState | null>(null);
  const [rewritePopoverOpen, setRewritePopoverOpen] = useState(false);
  const [rewriteMode, setRewriteMode] = useState<PartialRewriteMode>('polish');
  const [rewriteInstruction, setRewriteInstruction] = useState('');
  const [rewriteResult, setRewriteResult] = useState<string | null>(null);
  const [rewriteMeta, setRewriteMeta] = useState<{ modelUsed: string; usage: TokenUsage } | null>(null);
  const [isRewriting, setIsRewriting] = useState(false);

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cmRef = useRef<CodeMirrorProseEditorHandle | null>(null);
  const instructionInputRef = useRef<HTMLInputElement | null>(null);
  const prevPanesRef = useRef<{ tree: boolean; inspector: boolean } | null>(null);

  const activeChapter = chapterDetail?.chapter ?? null;
  const activeVersion = chapterDetail?.activeVersion ?? null;
  const versions = chapterDetail?.versions ?? [];
  const isStreaming = streamingBuffer !== undefined && (isPipelineRunning || isGenerating);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel();
    };
  }, []);

  useEffect(() => {
    if (!bookId || !splitRefChapterId) { setSplitRefContent(''); return; }
    let cancelled = false;
    void (async () => {
      try {
        const detail = await getApi().getChapterDetail({ bookId, chapterId: splitRefChapterId });
        if (!cancelled) setSplitRefContent(detail.activeVersion?.contentMd ?? detail.chapter.outlineBrief ?? '');
      } catch {
        if (!cancelled) setSplitRefContent('');
      }
    })();
    return () => { cancelled = true; };
  }, [bookId, splitRefChapterId]);

  useEffect(() => {
    setDraft(activeVersion?.contentMd ?? '');
    setIsDirty(false);
    setSelection(null);
    setRewritePopoverOpen(false);
    setRewriteResult(null);
    setRewriteMeta(null);
    setDiffMode(false);
    if (versions.length >= 2 && activeVersion) {
      const other =
        versions.find((v) => v.id !== activeVersion.id && v.versionNo < activeVersion.versionNo) ??
        versions.find((v) => v.id !== activeVersion.id);
      setCompareVersionId(other?.id ?? '');
    } else {
      setCompareVersionId('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChapter?.id, activeVersion?.id]);

  useEffect(() => { setReextractSummary(null); }, [activeChapter?.id]);

  useEffect(() => {
    setStudioEditorDirty(isDirty);
    return () => { setStudioEditorDirty(false); };
  }, [isDirty, setStudioEditorDirty]);

  useEffect(() => {
    if (isStreaming && textareaRef.current) {
      textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
    }
  }, [isStreaming, streamingBuffer]);

  useEffect(() => {
    if (
      !editorJumpRequest ||
      isLoadingChapter ||
      !activeChapter ||
      editorJumpRequest.chapterId !== activeChapter.id
    ) {
      return;
    }
    const expectedContent = activeVersion?.contentMd ?? '';
    if (!draft && expectedContent.length > 0) {
      return;
    }
    const rawQuote = editorJumpRequest.quote.trim();
    const quickFixInstruction = editorJumpRequest.quickFixInstruction?.trim() ?? '';
    clearEditorJumpRequest();
    if (!rawQuote) return;
    const text = draft;
    let start = text.indexOf(rawQuote);
    let len = rawQuote.length;
    if (start < 0) {
      const stripped = rawQuote.replace(/^[“「『"']|[”」』"']$/g, '').trim();
      if (stripped.length >= 2) { start = text.indexOf(stripped); len = stripped.length; }
    }
    if (start < 0) {
      const norm = (s: string) => s.replace(/[“”「」『』]/g, '"').replace(/[‘’]/g, "'");
      start = norm(text).indexOf(norm(rawQuote));
      len = norm(rawQuote).length;
    }
    if (start < 0) {
      pushToast('warn', `未在正文中精确找到引文：“${rawQuote.slice(0, 24)}”`);
      return;
    }
    const end = start + len;
    if (editorMode === 'cm6' && cmRef.current) {
      cmRef.current.setSelectionAndScroll(start, end);
    } else if (textareaRef.current) {
      const textarea = textareaRef.current;
      textarea.focus();
      textarea.setSelectionRange(start, end);
      const linesBefore = text.slice(0, start).split('\n').length;
      const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || 28;
      textarea.scrollTop = Math.max(0, (linesBefore - 4) * lineHeight);
    }
    if (quickFixInstruction) {
      setSelection({
        start,
        end,
        text: text.slice(start, end),
        anchor: { top: 64, left: 24 }
      });
      setRewriteMode('rewrite');
      setRewriteInstruction(quickFixInstruction);
      setRewriteResult(null);
      setRewriteMeta(null);
      setRewritePopoverOpen(true);
    }
  }, [
    editorJumpRequest,
    isLoadingChapter,
    activeChapter,
    activeVersion?.contentMd,
    draft,
    clearEditorJumpRequest,
    pushToast,
    editorMode
  ]);

  const isStreamingRepairWait = Boolean(isStreaming && streamingProgress?.isRepairPass && !streamingBuffer);
  const displayedText = isStreaming && !isStreamingRepairWait ? (streamingBuffer ?? '') : draft;
  const wordCount = useMemo(() => displayedText.replace(/\s+/g, '').length, [displayedText]);
  const compareVersion = useMemo(() => versions.find((v) => v.id === compareVersionId) ?? null, [versions, compareVersionId]);

  const criticHighlights = useMemo<CmCriticHighlight[]>(() => {
    const raw = activeVersion?.criticReportJson;
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as { issues?: Array<{ quote?: string; severity?: string; explanation?: string; fix_instruction?: string }> };
      if (!Array.isArray(parsed.issues)) return [];
      return parsed.issues
        .filter((i) => typeof i.quote === 'string' && i.quote.trim().length >= 2)
        .map((i) => ({
          quote: i.quote!,
          severity: i.severity === 'critical' ? 'critical' : i.severity === 'major' ? 'major' : 'minor',
          message: `${i.explanation ?? ''}${i.fix_instruction ? `\n修复：${i.fix_instruction}` : ''}`.trim()
        }));
    } catch { return []; }
  }, [activeVersion?.criticReportJson]);

  const bannedPhrases = useMemo<string[]>(() => {
    try {
      const parsed = JSON.parse(styleProfileJson ?? '{}') as { bannedPhrases?: unknown };
      const custom = Array.isArray(parsed.bannedPhrases) ? parsed.bannedPhrases.filter((p): p is string => typeof p === 'string') : [];
      return Array.from(new Set([...DEFAULT_BANNED_AI_PHRASES, ...custom]));
    } catch { return [...DEFAULT_BANNED_AI_PHRASES]; }
  }, [styleProfileJson]);

  const codexEntities = useMemo<CmCodexEntity[]>(() => {
    const tierLabels: Record<string, string> = { protagonist: '主角', major: '重要配角', supporting: '配角', antagonist: '反派' };
    const catLabels: Record<string, string> = { faction: '势力', location: '地点', magic_tech: '功法/科技', item: '道具', history: '历史', rule: '世界规则' };
    const out: CmCodexEntity[] = (characters ?? []).map((c) => ({
      term: c.name,
      kind: 'character',
      tooltip: `角色：${c.name}（${tierLabels[c.roleTier] ?? c.roleTier}）${c.isDraft ? ' [草稿]' : ''}`
    }));
    const chIdx = activeChapter?.chapterIndex ?? 0;
    for (const l of loreEntries ?? []) {
      if (!l.enabled || l.unlockedChapterIndex > chIdx) continue;
      out.push({
        term: l.title,
        kind: l.category === 'item' ? 'item' : 'lore',
        tooltip: `设定：${l.title}（${catLabels[l.category] ?? l.category}）\n${l.content.slice(0, 120)}`
      });
    }
    return out;
  }, [characters, loreEntries, activeChapter?.chapterIndex]);

  const toggleTtsReadAloud = () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      pushToast('warn', '当前运行环境不支持系统语音朗读（Web Speech API）');
      return;
    }
    const synth = window.speechSynthesis;
    if (isTtsPlaying) {
      synth.cancel(); setIsTtsPlaying(false); setTtsParagraphIdx(null); setTtsActiveSentence(''); setTtsTotalSentences(0);
      return;
    }
    const sentences = splitProseSentences(draft);
    if (sentences.length === 0) { pushToast('warn', '当前章节暂无可朗读正文'); return; }
    synth.cancel(); setIsTtsPlaying(true); setTtsTotalSentences(sentences.length);
    let idx = 0;
    const speakNext = () => {
      if (idx >= sentences.length) {
        setIsTtsPlaying(false); setTtsParagraphIdx(null); setTtsActiveSentence(''); setTtsTotalSentences(0);
        return;
      }
      const seg = sentences[idx]!;
      setTtsParagraphIdx(idx); setTtsActiveSentence(seg.text);
      if (editorMode === 'cm6' && cmRef.current) cmRef.current.setSelectionAndScroll(seg.start, seg.end);
      else if (textareaRef.current) textareaRef.current.setSelectionRange(seg.start, seg.end);
      const utter = new SpeechSynthesisUtterance(seg.text);
      utter.lang = 'zh-CN'; utter.rate = ttsRate;
      utter.onend = () => { idx += 1; speakNext(); };
      utter.onerror = () => { setIsTtsPlaying(false); setTtsParagraphIdx(null); setTtsActiveSentence(''); setTtsTotalSentences(0); };
      synth.speak(utter);
    };
    speakNext();
  };

  const handleToggleZenMode = () => {
    setZenMode((prev) => {
      const next = !prev;
      if (next) {
        const st = useAppStore.getState();
        prevPanesRef.current = { tree: st.studioShowTree, inspector: st.studioShowInspector };
        setStudioShowTree(false); setStudioShowInspector(false);
      } else {
        const restore = prevPanesRef.current ?? { tree: true, inspector: true };
        prevPanesRef.current = null;
        setStudioShowTree(restore.tree); setStudioShowInspector(restore.inspector);
      }
      return next;
    });
  };

  const handleToggleWorkshopChat = () => {
    setShowWorkshopChat((prev) => {
      const next = !prev;
      if (next) setStudioShowInspector(false);
      return next;
    });
  };

  const handleRequestGhostText = async () => {
    if (!bookId || !activeChapter || isGhostLoading || isStreaming) return;
    const cursor = cmRef.current?.getCursorPos() ?? draft.length;
    const prefix = draft.slice(0, cursor);
    if (!prefix.trim()) { pushToast('warn', '请先输入一段前文后再触发幽灵续写'); return; }
    setIsGhostLoading(true);
    try {
      const res = await getApi().ghostCompleteProse({ bookId, chapterId: activeChapter.id, prefixText: prefix });
      if (res.completion) {
        cmRef.current?.setGhostText(res.completion);
        pushToast('info', '已生成幽灵续写（按 Tab 采纳 / Esc 取消）');
      }
    } catch (err) {
      pushToast('danger', err instanceof Error ? err.message : String(err));
    } finally {
      setIsGhostLoading(false);
    }
  };

  if (!bookId) return null;
  if (!activeChapter) {
    return (
      <div className="paper-surface flex flex-1 items-center justify-center p-8 text-[13px]" style={{ color: 'var(--text-muted)' }}>
        请在左侧目录中选择一章开始阅读、修订或启动流式生成
      </div>
    );
  }

  const clearSelectionState = () => {
    setSelection(null); setRewritePopoverOpen(false); setRewriteResult(null); setRewriteMeta(null);
  };

  const handleSave = async (
    nextText = draft,
    source: 'human_edit' | 'partial_regen' = 'human_edit',
    provenance?: { modelUsed: string; usage: TokenUsage } | null
  ): Promise<boolean> => {
    setIsSaving(true);
    try {
      await getApi().saveHumanEdit({
        bookId, chapterId: activeChapter.id, contentMd: nextText, source,
        ...(source === 'partial_regen' && provenance ? { modelUsed: provenance.modelUsed, tokenUsage: provenance.usage } : {})
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      setIsDirty(false);
      pushToast('ok', source === 'partial_regen' ? '已应用局部重写并保存为新版本' : '正文已保存为人工修订版本');
      return true;
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSwitchVersion = async (versionId: string) => {
    try {
      await getApi().switchChapterVersion({ bookId, chapterId: activeChapter.id, versionId });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      pushToast('info', '已切换当前采纳版本');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleRunSingle = async () => {
    setIsGenerating(true);
    try {
      const res = await getApi().runSingleChapter({ bookId, chapterId: activeChapter.id });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      if (res.status === 'finalized') pushToast('ok', `第${activeChapter.chapterIndex}章已生成并定稿（花费 $${res.spentUsd.toFixed(4)}）`);
      else pushToast('warn', `第${activeChapter.chapterIndex}章暂停：${res.pauseReason ?? res.status}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsGenerating(false);
    }
  };

  const handleSelectionCheck = () => {
    const el = textareaRef.current;
    const container = canvasRef.current;
    if (!el || !container || isStreaming || diffMode) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (end > start) {
      const text = draft.slice(start, end);
      if (text.trim().length >= 2) {
        setSelection({ start, end, text, anchor: measureSelectionAnchor(el, container, start) });
        return;
      }
    }
    if (!rewritePopoverOpen && !isRewriting && rewriteResult === null) setSelection(null);
  };

  const handleReextractState = async () => {
    if (!activeVersion || isDirty) return;
    setIsReextracting(true);
    try {
      const res = await getApi().reextractChapterState({ bookId, chapterId: activeChapter.id });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook(), refreshUsage()]);
      const hasUnwrittenAhead = allChapters.some(
        (c) => c.volumeId === activeChapter.volumeId && c.chapterIndex > activeChapter.chapterIndex && c.status === 'planned' && !c.activeVersionId
      );
      const message = `本章状态已按最新正文同步（更新 ${res.updatedSnapshotCount} 项快照 · 草稿角色 +${res.createdDraftCharacterCount} · 待审词条 +${res.createdLoreCandidateCount} · 花费 $${res.costUsd.toFixed(4)}）`;
      setReextractSummary({ message, hasUnwrittenAhead, volumeId: activeChapter.volumeId });
      pushToast('ok', message);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsReextracting(false);
    }
  };

  const handlePartialRewrite = async (modeOverride?: PartialRewriteMode) => {
    if (!selection) return;
    const activeMode = modeOverride ?? rewriteMode;
    if (draft.slice(selection.start, selection.end) !== selection.text) {
      clearSelectionState(); pushToast('warn', '正文已变化，请重新选中需要改写的片段'); return;
    }
    setRewriteMode(activeMode); setRewritePopoverOpen(true); setIsRewriting(true);
    setRewriteResult(null); setRewriteMeta(null);
    try {
      const res = await getApi().partialRewrite({
        bookId, chapterId: activeChapter.id, fullContentMd: draft,
        selectedText: selection.text, selectionStart: selection.start, selectionEnd: selection.end,
        mode: activeMode, instruction: rewriteInstruction
      });
      setRewriteResult(res.rewrittenText);
      setRewriteMeta({ modelUsed: res.modelUsed, usage: res.usage });
      const modeLabel = REWRITE_MODE_OPTIONS.find((m) => m.id === activeMode)?.label ?? '改写';
      pushToast('info', `已生成「${modeLabel}」建议（$${res.costUsd.toFixed(4)}）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsRewriting(false);
    }
  };

  const handleSaveAsStyleSample = async () => {
    if (!selection) return;
    if (selection.text.trim().length < 10) { pushToast('warn', '文风样本至少需选中 10 个字符'); return; }
    try {
      await getApi().upsertStyleSample({
        bookId, title: `第${activeChapter.chapterIndex}章摘录`, sceneTag: 'general',
        content: selection.text.trim(), sourceChapterIndex: activeChapter.chapterIndex, pinned: false, enabled: true
      });
      await refreshActiveBook();
      pushToast('ok', '已存入专属文风样本库（可在「设定与角色 → 文风样本」调整场景标签）');
      clearSelectionState();
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleApplyRewrite = async () => {
    if (!selection || rewriteResult === null) return;
    if (draft.slice(selection.start, selection.end) !== selection.text) {
      clearSelectionState(); pushToast('warn', '正文已变化，请重新选中需要改写的片段'); return;
    }
    const updated = draft.slice(0, selection.start) + rewriteResult + draft.slice(selection.end);
    const saved = await handleSave(updated, 'partial_regen', rewriteMeta);
    if (saved) { setDraft(updated); clearSelectionState(); setRewriteInstruction(''); }
  };

  const warnings = styleWarnings ?? [];
  const isRetryingBeat = Boolean(isStreaming && streamingProgress && streamingProgress.retryAttempt > 0);
  const streamingBeatLabel = streamingProgress?.beatIndex
    ? `第 ${streamingProgress.beatIndex}${streamingProgress.totalBeats ? `/${streamingProgress.totalBeats}` : ''} 拍`
    : streamingProgress?.isRepairPass ? '返修生成中' : '单次直写';

  return (
    <div className="paper-surface relative flex min-w-0 flex-1 flex-col overflow-hidden">
      <ProseEditorHeaders
        activeChapter={activeChapter} activeVersion={activeVersion} versions={versions}
        isStreaming={isStreaming} isDirty={isDirty} isPipelineRunning={isPipelineRunning}
        diffMode={diffMode} isSaving={isSaving} isReextracting={isReextracting}
        isGenerating={isGenerating} editorMode={editorMode} isGhostLoading={isGhostLoading}
        typewriterMode={typewriterMode} zenMode={zenMode} splitRefChapterId={splitRefChapterId}
        bookChapters={bookChapters} isTtsPlaying={isTtsPlaying} ttsParagraphIdx={ttsParagraphIdx}
        ttsRate={ttsRate} setTtsRate={setTtsRate} showWorkshopChat={showWorkshopChat}
        onSwitchVersion={(vid) => void handleSwitchVersion(vid)}
        onToggleDiff={() => setDiffMode((m) => !m)}
        onSave={() => void handleSave()}
        onRunSingle={() => void handleRunSingle()}
        onToggleEditorMode={() => setEditorMode((m) => (m === 'cm6' ? 'plain' : 'cm6'))}
        onRequestGhostText={() => void handleRequestGhostText()}
        onToggleTypewriter={() => setTypewriterMode((v) => !v)}
        onToggleZen={handleToggleZenMode}
        onSelectSplitRef={(cid) => { setSplitRefChapterId(cid); if (cid) setStudioShowTree(false); }}
        onReextractState={() => void handleReextractState()}
        onToggleTts={toggleTtsReadAloud}
        onToggleWorkshopChat={handleToggleWorkshopChat}
      />

      <ProseEditorStatusStrip
        isTtsPlaying={isTtsPlaying} ttsActiveSentence={ttsActiveSentence}
        ttsParagraphIdx={ttsParagraphIdx} ttsTotalSentences={ttsTotalSentences}
        reextractSummary={reextractSummary}
        onGotoReplan={(volumeId) => { selectVolume(volumeId); setActiveView('architect'); triggerFocusReplan(); }}
        onDismissReextract={() => setReextractSummary(null)}
        isStreaming={isStreaming} isRetryingBeat={isRetryingBeat}
        streamingBeatLabel={streamingBeatLabel} isStreamingRepairWait={isStreamingRepairWait}
        streamingWordCount={streamingProgress?.wordCount ?? wordCount}
        retryAttempt={streamingProgress?.retryAttempt}
        maxRetryAttempts={streamingProgress?.maxRetryAttempts}
        retryReason={streamingProgress?.retryReason}
        outlineBrief={activeChapter.outlineBrief} showBrief={showBrief}
        onHideBrief={() => setShowBrief(false)} warnings={warnings}
      />

      <div ref={canvasRef} className="relative flex-1 overflow-hidden">
        {isLoadingChapter ? (
          <div className="flex h-full items-center justify-center text-xs" style={{ color: 'var(--text-muted)' }}>
            正在载入章节…
          </div>
        ) : diffMode && activeVersion ? (
          <div className="flex h-full flex-col gap-2.5 p-4">
            <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
              <span>对比基准：</span>
              <select className="nf-input font-mono-data px-2 py-1 text-xs" value={compareVersionId} onChange={(e) => setCompareVersionId(e.target.value)}>
                {versions.filter((v) => v.id !== activeVersion.id).map((v) => (
                  <option key={v.id} value={v.id}>v{v.versionNo} · {SOURCE_LABELS[v.source]} ({v.modelUsed})</option>
                ))}
              </select>
            </div>
            <div className="min-h-0 flex-1">
              {compareVersion ? (
                <DiffViewer
                  beforeLabel={`v${compareVersion.versionNo} (${SOURCE_LABELS[compareVersion.source]})`}
                  afterLabel={`v${activeVersion.versionNo} (${SOURCE_LABELS[activeVersion.source]})`}
                  beforeText={compareVersion.contentMd} afterText={draft}
                />
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>请选择对比版本</p>
              )}
            </div>
          </div>
        ) : (
          <div className="flex h-full w-full min-w-0 overflow-hidden">
            {splitRefChapterId && (() => {
              const refChapter = (bookChapters ?? []).find((c) => c.id === splitRefChapterId);
              return (
                <div
                  className="pane-scroll h-full min-w-0 flex-[0.78] overflow-y-auto border-r px-4 py-5 lg:px-5"
                  style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
                  data-testid="split-reference-pane"
                >
                  <div className="mb-3 flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    <span className="inline-flex min-w-0 items-center gap-1 font-medium">
                      <BookOpen size={12} className="shrink-0" />
                      <span className="truncate">
                        {refChapter ? `参考 · 第${refChapter.chapterIndex}章《${refChapter.title}》` : '对照参考章（只读）'}
                      </span>
                    </span>
                    <button type="button" onClick={() => setSplitRefChapterId('')} className="nf-btn-ghost shrink-0 p-0.5" aria-label="关闭对照参考">
                      <X size={11} />
                    </button>
                  </div>
                  <div
                    className={`${editorFont === 'serif' ? 'font-serif-prose' : 'font-sans-prose'} whitespace-pre-wrap leading-[1.85]`}
                    style={{ fontSize: `${Math.max(13, editorFontSize - 1)}px`, color: 'var(--text-secondary)' }}
                  >
                    {splitRefContent || '（参考章暂无正文）'}
                  </div>
                </div>
              );
            })()}

            <div
              className={`mx-auto flex h-full min-w-[240px] flex-1 flex-col ${
                splitRefChapterId ? 'max-w-none px-5 py-6 lg:px-6' : zenMode ? 'w-full max-w-[820px] px-6 py-7 lg:px-10' : 'w-full max-w-[720px] px-6 py-7 lg:px-10'
              }`}
            >
              {editorMode === 'cm6' ? (
                <CodeMirrorProseEditor
                  ref={cmRef} value={displayedText} readOnly={isStreaming}
                  font={editorFont} fontSize={editorFontSize} typewriterMode={typewriterMode}
                  criticHighlights={criticHighlights} bannedPhrases={bannedPhrases} codexEntities={codexEntities}
                  placeholder={'在此直接撰写正文，或点击右上角「单章运行」启动流式创作。\n\n选中任意段落可唤起「划词局部 AI 润色 / 扩写 / 重写」；Ctrl+Space 触发幽灵续写。'}
                  onChange={(nextVal) => { setDraft(nextVal); setIsDirty(true); if (selection) clearSelectionState(); }}
                  onSelectionChange={(sel) => {
                    if (!sel || !sel.text.trim()) { if (selection) clearSelectionState(); return; }
                    setSelection({
                      start: sel.start, end: sel.end, text: sel.text,
                      anchor: { top: Math.max(10, sel.rect.top - 10), left: Math.max(12, Math.min(sel.rect.left, 260)) }
                    });
                  }}
                  onRequestGhostText={() => void handleRequestGhostText()}
                  onQuickFix={(info) => {
                    cmRef.current?.setSelectionAndScroll(info.start, info.end);
                    setSelection({ start: info.start, end: info.end, text: info.quote, anchor: { top: 64, left: 24 } });
                    setRewriteMode(info.kind === 'banned' ? 'polish' : 'rewrite');
                    setRewriteInstruction(info.instruction); setRewriteResult(null); setRewriteMeta(null);
                    setRewritePopoverOpen(true);
                  }}
                />
              ) : (
                <textarea
                  ref={textareaRef} value={displayedText} readOnly={isStreaming}
                  onSelect={handleSelectionCheck} onMouseUp={handleSelectionCheck} onKeyUp={handleSelectionCheck}
                  onChange={(e) => { setDraft(e.target.value); setIsDirty(true); if (selection) clearSelectionState(); }}
                  placeholder={'在此直接撰写正文，或点击右上角「单章运行」启动流式创作。\n\n选中任意段落可唤起「划词局部 AI 润色 / 扩写 / 重写」。'}
                  data-testid="studio-prose-textarea"
                  className={`${editorFont === 'serif' ? 'font-serif-prose' : 'font-sans-prose'} pane-scroll h-full w-full resize-none bg-transparent leading-[1.92] tracking-[0.01em] focus:outline-none`}
                  style={{ color: 'var(--text-primary)', fontSize: `${editorFontSize}px` }}
                />
              )}
            </div>

            {showWorkshopChat && (
              <WorkshopChatDrawer
                bookId={bookId} chapterId={activeChapter.id}
                chapterIndex={activeChapter.chapterIndex} onClose={() => setShowWorkshopChat(false)}
              />
            )}
          </div>
        )}

        {selection && (
          <ProseSelectionPopovers
            selection={selection} rewritePopoverOpen={rewritePopoverOpen}
            diffMode={diffMode} isStreaming={isStreaming} rewriteMode={rewriteMode}
            setRewriteMode={setRewriteMode} rewriteInstruction={rewriteInstruction}
            setRewriteInstruction={setRewriteInstruction} rewriteResult={rewriteResult}
            isRewriting={isRewriting} isSaving={isSaving} isPipelineRunning={isPipelineRunning}
            instructionInputRef={instructionInputRef}
            onOpenCustomRewrite={() => {
              setRewriteMode('rewrite'); setRewritePopoverOpen(true);
              window.setTimeout(() => instructionInputRef.current?.focus(), 20);
            }}
            onPartialRewrite={(modeOverride) => void handlePartialRewrite(modeOverride)}
            onSaveAsStyleSample={() => void handleSaveAsStyleSample()}
            onApplyRewrite={() => void handleApplyRewrite()}
            onClearSelection={clearSelectionState}
          />
        )}
      </div>

      <ProseEditorFooter
        wordCount={wordCount} targetChapterWords={targetChapterWords}
        modelUsed={activeVersion?.modelUsed ?? null}
        hasOutlineBrief={Boolean(activeChapter.outlineBrief)} showBrief={showBrief}
        onShowBrief={() => setShowBrief(true)} isStreaming={isStreaming}
        isRetryingBeat={isRetryingBeat} editorFont={editorFont} editorFontSize={editorFontSize}
        povMode={povMode} onToggleFont={toggleEditorFont} onSetFontSize={setEditorFontSize}
      />
    </div>
  );
}
