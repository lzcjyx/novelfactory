import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Columns2,
  Feather,
  GitBranch,
  Maximize2,
  MessageSquare,
  Minimize2,
  Minus,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Volume2,
  VolumeX,
  X
} from 'lucide-react';
import { DEFAULT_BANNED_AI_PHRASES } from '@shared/presets/genres';
import {
  CodeMirrorProseEditor,
  type CmCodexEntity,
  type CmCriticHighlight,
  type CodeMirrorProseEditorHandle
} from './CodeMirrorProseEditor';
import { WorkshopChatDrawer } from './WorkshopChatDrawer';
import type {
  ChapterVersionSource,
  PartialRewriteMode,
  TokenUsage
} from '@shared/types/domain';
import { Badge, ChapterStatusBadge } from '@renderer/components/Badge';
import { DiffViewer } from '@renderer/components/DiffViewer';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';

const REWRITE_MODE_OPTIONS: ReadonlyArray<{
  id: PartialRewriteMode;
  shortLabel: string;
  label: string;
}> = [
  { id: 'polish', shortLabel: '去 AI 味', label: '去 AI 味精修' },
  { id: 'expand', shortLabel: '扩写', label: '扩写细节' },
  { id: 'tighten', shortLabel: '压缩节奏', label: '压缩节奏' },
  { id: 'vivid', shortLabel: '画面感', label: '增强画面感' },
  { id: 'rewrite', shortLabel: '自定义', label: '自定义指令' }
];

function measureSelectionAnchor(
  textarea: HTMLTextAreaElement,
  container: HTMLElement,
  charIndex: number
): { top: number; left: number } {
  const mirror = document.createElement('div');
  const style = window.getComputedStyle(textarea);
  const props = [
    'boxSizing',
    'width',
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft',
    'borderTopWidth',
    'borderRightWidth',
    'borderBottomWidth',
    'borderLeftWidth',
    'fontFamily',
    'fontSize',
    'fontWeight',
    'fontStyle',
    'letterSpacing',
    'lineHeight',
    'textTransform',
    'wordBreak',
    'overflowWrap'
  ] as const;
  mirror.style.position = 'fixed';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.top = '-9999px';
  mirror.style.left = '-9999px';
  for (const prop of props) {
    mirror.style[prop] = style[prop];
  }
  mirror.textContent = textarea.value.slice(0, charIndex);
  const marker = document.createElement('span');
  marker.textContent = textarea.value.slice(charIndex, charIndex + 1) || '\u200b';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);

  const markerTop = marker.offsetTop - textarea.scrollTop;
  const markerLeft = marker.offsetLeft - textarea.scrollLeft;
  document.body.removeChild(mirror);

  const taRect = textarea.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  const rawTop = taRect.top - cRect.top + markerTop;
  const rawLeft = taRect.left - cRect.left + markerLeft;
  return {
    top: Math.max(10, Math.min(cRect.height - 56, rawTop - 48)),
    left: Math.max(12, Math.min(Math.max(12, cRect.width - 470), rawLeft - 24))
  };
}

const SOURCE_LABELS: Record<ChapterVersionSource, string> = {
  ai_initial: 'AI 初稿',
  critic_rewrite: 'Critic 返修',
  human_edit: '人工修订',
  partial_regen: '划词重写'
};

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
  const allChapters = useWorkspaceStore((s) => s.bookState?.chapters ?? []);
  const targetChapterWords = useWorkspaceStore(
    (s) => s.bookState?.book.targetChapterWords ?? 5500
  );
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

  const [draft, setDraft] = useState('');
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isReextracting, setIsReextracting] = useState(false);
  const [isTtsPlaying, setIsTtsPlaying] = useState(false);
  const [ttsRate, setTtsRate] = useState(1.1);
  const [ttsParagraphIdx, setTtsParagraphIdx] = useState<number | null>(null);
  const [ttsActiveSentence, setTtsActiveSentence] = useState<string>('');
  const [ttsTotalSentences, setTtsTotalSentences] = useState<number>(0);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const splitProseSentences = (text: string): Array<{ text: string; start: number; end: number }> => {
    const out: Array<{ text: string; start: number; end: number }> = [];
    const regex = /[^。！？；\n]+[。！？；]?/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const raw = match[0];
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const offset = raw.indexOf(trimmed);
      out.push({
        text: trimmed,
        start: match.index + offset,
        end: match.index + offset + trimmed.length
      });
    }
    return out;
  };

  const toggleTtsReadAloud = () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      pushToast('warn', '当前运行环境不支持系统语音朗读（Web Speech API）');
      return;
    }
    const synth = window.speechSynthesis;
    if (isTtsPlaying) {
      synth.cancel();
      setIsTtsPlaying(false);
      setTtsParagraphIdx(null);
      setTtsActiveSentence('');
      setTtsTotalSentences(0);
      return;
    }
    const sentences = splitProseSentences(draft);
    if (sentences.length === 0) {
      pushToast('warn', '当前章节暂无可朗读正文');
      return;
    }
    synth.cancel();
    setIsTtsPlaying(true);
    setTtsTotalSentences(sentences.length);
    let idx = 0;
    const speakNext = () => {
      if (idx >= sentences.length) {
        setIsTtsPlaying(false);
        setTtsParagraphIdx(null);
        setTtsActiveSentence('');
        setTtsTotalSentences(0);
        return;
      }
      const seg = sentences[idx]!;
      setTtsParagraphIdx(idx);
      setTtsActiveSentence(seg.text);
      if (editorMode === 'cm6' && cmRef.current) {
        cmRef.current.setSelectionAndScroll(seg.start, seg.end);
      } else if (textareaRef.current) {
        textareaRef.current.setSelectionRange(seg.start, seg.end);
      }
      const utter = new SpeechSynthesisUtterance(seg.text);
      utter.lang = 'zh-CN';
      utter.rate = ttsRate;
      utter.onend = () => {
        idx += 1;
        speakNext();
      };
      utter.onerror = () => {
        setIsTtsPlaying(false);
        setTtsParagraphIdx(null);
        setTtsActiveSentence('');
        setTtsTotalSentences(0);
      };
      synth.speak(utter);
    };
    speakNext();
  };
  const [reextractSummary, setReextractSummary] = useState<{
    message: string;
    hasUnwrittenAhead: boolean;
    volumeId: string;
  } | null>(null);
  const [showBrief, setShowBrief] = useState(true);

  const [diffMode, setDiffMode] = useState(false);
  const [compareVersionId, setCompareVersionId] = useState<string>('');

  const canvasRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cmRef = useRef<CodeMirrorProseEditorHandle | null>(null);
  const instructionInputRef = useRef<HTMLInputElement | null>(null);

  const [editorMode, setEditorMode] = useState<'cm6' | 'plain'>('cm6');
  const [zenMode, setZenMode] = useState(false);
  const [typewriterMode, setTypewriterMode] = useState(false);
  const [showWorkshopChat, setShowWorkshopChat] = useState(false);
  const [splitRefChapterId, setSplitRefChapterId] = useState('');
  const [splitRefContent, setSplitRefContent] = useState('');
  const [isGhostLoading, setIsGhostLoading] = useState(false);

  const prevPanesRef = useRef<{ tree: boolean; inspector: boolean } | null>(null);

  const handleToggleZenMode = () => {
    setZenMode((prev) => {
      const next = !prev;
      if (next) {
        const st = useAppStore.getState();
        prevPanesRef.current = {
          tree: st.studioShowTree,
          inspector: st.studioShowInspector
        };
        setStudioShowTree(false);
        setStudioShowInspector(false);
      } else {
        const restore = prevPanesRef.current ?? { tree: true, inspector: true };
        prevPanesRef.current = null;
        setStudioShowTree(restore.tree);
        setStudioShowInspector(restore.inspector);
      }
      return next;
    });
  };

  const handleToggleWorkshopChat = () => {
    setShowWorkshopChat((prev) => {
      const next = !prev;
      if (next) {
        setStudioShowInspector(false);
      }
      return next;
    });
  };

  const handleSelectSplitRef = (nextChapterId: string) => {
    setSplitRefChapterId(nextChapterId);
    if (nextChapterId) {
      setStudioShowTree(false);
    }
  };

  const characters = useWorkspaceStore((s) => s.bookState?.characters);
  const loreEntries = useWorkspaceStore((s) => s.bookState?.loreEntries);
  const bookChapters = useWorkspaceStore((s) => s.bookState?.chapters);
  const styleProfileJson = useWorkspaceStore((s) => s.bookState?.book.styleProfileJson);

  useEffect(() => {
    if (!bookId || !splitRefChapterId) {
      setSplitRefContent('');
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const detail = await getApi().getChapterDetail({
          bookId,
          chapterId: splitRefChapterId
        });
        if (!cancelled) {
          setSplitRefContent(detail.activeVersion?.contentMd ?? detail.chapter.outlineBrief ?? '');
        }
      } catch {
        if (!cancelled) setSplitRefContent('');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, splitRefChapterId]);
  const [selection, setSelection] = useState<{
    start: number;
    end: number;
    text: string;
    anchor: { top: number; left: number };
  } | null>(null);
  const [rewritePopoverOpen, setRewritePopoverOpen] = useState(false);
  const [rewriteMode, setRewriteMode] = useState<PartialRewriteMode>('polish');
  const [rewriteInstruction, setRewriteInstruction] = useState('');
  const [rewriteResult, setRewriteResult] = useState<string | null>(null);
  const [rewriteMeta, setRewriteMeta] = useState<{
    modelUsed: string;
    usage: TokenUsage;
  } | null>(null);
  const [isRewriting, setIsRewriting] = useState(false);

  const activeChapter = chapterDetail?.chapter ?? null;
  const activeVersion = chapterDetail?.activeVersion ?? null;
  const versions = chapterDetail?.versions ?? [];

  const isStreaming =
    streamingBuffer !== undefined && (isPipelineRunning || isGenerating);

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

  useEffect(() => {
    setReextractSummary(null);
  }, [activeChapter?.id]);

  useEffect(() => {
    setStudioEditorDirty(isDirty);
    return () => {
      setStudioEditorDirty(false);
    };
  }, [isDirty, setStudioEditorDirty]);

  useEffect(() => {
    if (isStreaming && textareaRef.current) {
      textareaRef.current.scrollTop = textareaRef.current.scrollHeight;
    }
  }, [isStreaming, streamingBuffer]);

  useEffect(() => {
    if (!editorJumpRequest || !activeChapter) return;
    if (editorJumpRequest.chapterId !== activeChapter.id) return;
    const rawQuote = editorJumpRequest.quote.trim();
    clearEditorJumpRequest();
    if (!rawQuote) return;
    const text = draft;
    let start = text.indexOf(rawQuote);
    let len = rawQuote.length;
    if (start < 0) {
      const stripped = rawQuote.replace(/^[“「『"']|[”」』"']$/g, '').trim();
      if (stripped.length >= 2) {
        start = text.indexOf(stripped);
        len = stripped.length;
      }
    }
    if (start < 0) {
      const norm = (s: string) =>
        s
          .replace(/[“”「」『』]/g, '"')
          .replace(/[‘’]/g, "'");
      const nText = norm(text);
      const nQuote = norm(rawQuote);
      start = nText.indexOf(nQuote);
      len = nQuote.length;
    }
    if (start < 0) {
      pushToast('warn', `未在正文中精确找到引文：“${rawQuote.slice(0, 24)}”`);
      return;
    }
    if (editorMode === 'cm6' && cmRef.current) {
      cmRef.current.setSelectionAndScroll(start, start + len);
      return;
    }
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(start, start + len);
    const linesBefore = text.slice(0, start).split('\n').length;
    const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || 28;
    textarea.scrollTop = Math.max(0, (linesBefore - 4) * lineHeight);
  }, [editorJumpRequest, activeChapter, draft, clearEditorJumpRequest, pushToast, editorMode]);

  const isStreamingRepairWait = Boolean(
    isStreaming && streamingProgress?.isRepairPass && !streamingBuffer
  );
  const displayedText =
    isStreaming && !isStreamingRepairWait ? (streamingBuffer ?? '') : draft;
  const wordCount = useMemo(
    () => displayedText.replace(/\s+/g, '').length,
    [displayedText]
  );

  const compareVersion = useMemo(
    () => versions.find((v) => v.id === compareVersionId) ?? null,
    [versions, compareVersionId]
  );

  const criticHighlights = useMemo<CmCriticHighlight[]>(() => {
    const raw = activeVersion?.criticReportJson;
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as {
        issues?: Array<{ quote?: string; severity?: string; explanation?: string; fix_instruction?: string }>;
      };
      if (!Array.isArray(parsed.issues)) return [];
      return parsed.issues
        .filter((i) => typeof i.quote === 'string' && i.quote.trim().length >= 2)
        .map((i) => ({
          quote: i.quote!,
          severity:
            i.severity === 'critical'
              ? 'critical'
              : i.severity === 'major'
                ? 'major'
                : 'minor',
          message: `${i.explanation ?? ''}${i.fix_instruction ? `\n修复：${i.fix_instruction}` : ''}`.trim()
        }));
    } catch {
      return [];
    }
  }, [activeVersion?.criticReportJson]);

  const bannedPhrases = useMemo<string[]>(() => {
    try {
      const parsed = JSON.parse(styleProfileJson ?? '{}') as { bannedPhrases?: unknown };
      const custom = Array.isArray(parsed.bannedPhrases)
        ? parsed.bannedPhrases.filter((p): p is string => typeof p === 'string')
        : [];
      return Array.from(new Set([...DEFAULT_BANNED_AI_PHRASES, ...custom]));
    } catch {
      return [...DEFAULT_BANNED_AI_PHRASES];
    }
  }, [styleProfileJson]);

  const codexEntities = useMemo<CmCodexEntity[]>(() => {
    const tierLabels: Record<string, string> = {
      protagonist: '主角',
      major: '重要配角',
      supporting: '配角',
      antagonist: '反派'
    };
    const catLabels: Record<string, string> = {
      faction: '势力',
      location: '地点',
      magic_tech: '功法/科技',
      item: '道具',
      history: '历史',
      rule: '世界规则'
    };
    const out: CmCodexEntity[] = [];
    for (const c of characters ?? []) {
      out.push({
        term: c.name,
        kind: 'character',
        tooltip: `角色：${c.name}（${tierLabels[c.roleTier] ?? c.roleTier}）${c.isDraft ? ' [草稿]' : ''}`
      });
    }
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

  const handleRequestGhostText = async () => {
    if (!bookId || !activeChapter || isGhostLoading || isStreaming) return;
    const cursor = cmRef.current?.getCursorPos() ?? draft.length;
    const prefix = draft.slice(0, cursor);
    if (!prefix.trim()) {
      pushToast('warn', '请先输入一段前文后再触发幽灵续写');
      return;
    }
    setIsGhostLoading(true);
    try {
      const res = await getApi().ghostCompleteProse({
        bookId,
        chapterId: activeChapter.id,
        prefixText: prefix
      });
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

  if (!bookId) {
    return null;
  }

  if (!activeChapter) {
    return (
      <div
        className="paper-surface flex flex-1 items-center justify-center p-8 text-[13px]"
        style={{ color: 'var(--text-muted)' }}
      >
        请在左侧目录中选择一章开始阅读、修订或启动流式生成
      </div>
    );
  }

  const handleSave = async (
    nextText = draft,
    source: 'human_edit' | 'partial_regen' = 'human_edit',
    provenance?: { modelUsed: string; usage: TokenUsage } | null
  ): Promise<boolean> => {
    setIsSaving(true);
    try {
      await getApi().saveHumanEdit({
        bookId,
        chapterId: activeChapter.id,
        contentMd: nextText,
        source,
        ...(source === 'partial_regen' && provenance
          ? { modelUsed: provenance.modelUsed, tokenUsage: provenance.usage }
          : {})
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      setIsDirty(false);
      pushToast(
        'ok',
        source === 'partial_regen' ? '已应用局部重写并保存为新版本' : '正文已保存为人工修订版本'
      );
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
      await getApi().switchChapterVersion({
        bookId,
        chapterId: activeChapter.id,
        versionId
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      pushToast('info', '已切换当前采纳版本');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleRunSingle = async () => {
    setIsGenerating(true);
    try {
      const res = await getApi().runSingleChapter({
        bookId,
        chapterId: activeChapter.id
      });
      await Promise.all([refreshChapterDetail(activeChapter.id), refreshActiveBook()]);
      if (res.status === 'finalized') {
        pushToast(
          'ok',
          `第${activeChapter.chapterIndex}章已生成并定稿（花费 $${res.spentUsd.toFixed(4)}）`
        );
      } else {
        pushToast(
          'warn',
          `第${activeChapter.chapterIndex}章暂停：${res.pauseReason ?? res.status}`
        );
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsGenerating(false);
    }
  };

  const clearSelectionState = () => {
    setSelection(null);
    setRewritePopoverOpen(false);
    setRewriteResult(null);
    setRewriteMeta(null);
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
        const anchor = measureSelectionAnchor(el, container, start);
        setSelection({ start, end, text, anchor });
        return;
      }
    }
    if (!rewritePopoverOpen && !isRewriting && rewriteResult === null) {
      setSelection(null);
    }
  };

  const handleReextractState = async () => {
    if (!activeChapter || !activeVersion || isDirty) return;
    setIsReextracting(true);
    try {
      const res = await getApi().reextractChapterState({
        bookId,
        chapterId: activeChapter.id
      });
      await Promise.all([
        refreshChapterDetail(activeChapter.id),
        refreshActiveBook(),
        refreshUsage()
      ]);
      const hasUnwrittenAhead = allChapters.some(
        (c) =>
          c.volumeId === activeChapter.volumeId &&
          c.chapterIndex > activeChapter.chapterIndex &&
          c.status === 'planned' &&
          !c.activeVersionId
      );
      const message = `本章状态已按最新正文同步（更新 ${res.updatedSnapshotCount} 项快照 · 草稿角色 +${res.createdDraftCharacterCount} · 待审词条 +${res.createdLoreCandidateCount} · 花费 $${res.costUsd.toFixed(4)}）`;
      setReextractSummary({
        message,
        hasUnwrittenAhead,
        volumeId: activeChapter.volumeId
      });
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
      clearSelectionState();
      pushToast('warn', '正文已变化，请重新选中需要改写的片段');
      return;
    }
    setRewriteMode(activeMode);
    setRewritePopoverOpen(true);
    setIsRewriting(true);
    setRewriteResult(null);
    setRewriteMeta(null);
    try {
      const res = await getApi().partialRewrite({
        bookId,
        chapterId: activeChapter.id,
        fullContentMd: draft,
        selectedText: selection.text,
        selectionStart: selection.start,
        selectionEnd: selection.end,
        mode: activeMode,
        instruction: rewriteInstruction
      });
      setRewriteResult(res.rewrittenText);
      setRewriteMeta({ modelUsed: res.modelUsed, usage: res.usage });
      const modeLabel =
        REWRITE_MODE_OPTIONS.find((m) => m.id === activeMode)?.label ?? '改写';
      pushToast('info', `已生成「${modeLabel}」建议（$${res.costUsd.toFixed(4)}）`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsRewriting(false);
    }
  };

  const handleSaveAsStyleSample = async () => {
    if (!selection || !activeChapter) return;
    if (selection.text.trim().length < 10) {
      pushToast('warn', '文风样本至少需选中 10 个字符');
      return;
    }
    try {
      await getApi().upsertStyleSample({
        bookId,
        title: `第${activeChapter.chapterIndex}章摘录`,
        sceneTag: 'general',
        content: selection.text.trim(),
        sourceChapterIndex: activeChapter.chapterIndex,
        pinned: false,
        enabled: true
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
      clearSelectionState();
      pushToast('warn', '正文已变化，请重新选中需要改写的片段');
      return;
    }
    const updated =
      draft.slice(0, selection.start) + rewriteResult + draft.slice(selection.end);
    const saved = await handleSave(updated, 'partial_regen', rewriteMeta);
    if (saved) {
      setDraft(updated);
      clearSelectionState();
      setRewriteInstruction('');
    }
  };

  const warnings = styleWarnings ?? [];
  const isRetryingBeat = Boolean(
    isStreaming && streamingProgress && streamingProgress.retryAttempt > 0
  );
  const streamingBeatLabel = streamingProgress?.beatIndex
    ? `第 ${streamingProgress.beatIndex}${
        streamingProgress.totalBeats ? `/${streamingProgress.totalBeats}` : ''
      } 拍`
    : streamingProgress?.isRepairPass
      ? '返修生成中'
      : '单次直写';
  const streamingWordCount = streamingProgress?.wordCount ?? wordCount;

  return (
    <div className="paper-surface relative flex min-w-0 flex-1 flex-col overflow-hidden">
      {/* Crisp Two-Tier Studio Header (never clips at 1080px or 1280px) */}
      <header
        className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-4"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-editor)' }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="font-mono-data shrink-0 text-[11px] font-medium"
            style={{ color: 'var(--mark-warm)' }}
          >
            第{activeChapter.chapterIndex}章
          </span>
          <h2 className="truncate text-[13.5px] font-semibold tracking-[-0.01em]">
            {activeChapter.title}
          </h2>
          <span className="hidden shrink-0 sm:inline-flex">
            <ChapterStatusBadge status={isStreaming ? 'generating' : activeChapter.status} compact />
          </span>
          {isDirty && <Badge tone="warn">未保存</Badge>}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {versions.length > 0 && (
            <select
              className="nf-input font-mono-data h-7 max-w-[172px] px-1.5 text-[11px] xl:max-w-[200px]"
              value={activeVersion?.id ?? ''}
              disabled={isPipelineRunning || isStreaming}
              onChange={(e) => void handleSwitchVersion(e.target.value)}
              aria-label="切换章节版本"
              data-testid="version-switcher-select"
            >
              {versions.map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.versionNo} · {SOURCE_LABELS[v.source]} ({v.contentMd.replace(/\s+/g, '').length}字)
                </option>
              ))}
            </select>
          )}

          {versions.length >= 2 && (
            <button
              type="button"
              onClick={() => setDiffMode((m) => !m)}
              className={`inline-flex h-7 items-center gap-1 px-2 text-[11.5px] ${
                diffMode ? 'nf-btn-primary' : 'nf-btn-ghost'
              }`}
              data-testid="toggle-diff-btn"
              title="版本 Diff 对比"
            >
              <Columns2 size={13} />
              <span className="hidden xl:inline">Diff</span>
            </button>
          )}

          <button
            type="button"
            disabled={isSaving || isStreaming || isPipelineRunning || isReextracting}
            onClick={() => void handleSave()}
            className="nf-btn-secondary inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
            data-testid="save-chapter-btn"
          >
            <Save size={12.5} />
            <span>{isSaving ? '保存中' : '保存修订'}</span>
          </button>

          <button
            type="button"
            disabled={isGenerating || isPipelineRunning}
            onClick={() => void handleRunSingle()}
            className="nf-btn-primary inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px]"
            data-testid="run-single-chapter-btn"
          >
            <Play size={12} />
            <span>{isGenerating ? '生成中' : '单章运行'}</span>
          </button>
        </div>
      </header>

      {/* Quiet Writing Tools Strip */}
      <div
        className="flex min-h-[34px] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b px-4 py-1"
        style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
      >
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => setEditorMode((m) => (m === 'cm6' ? 'plain' : 'cm6'))}
            className="nf-btn-ghost font-mono-data inline-flex h-6 items-center px-1.5 text-[10.5px]"
            data-testid="toggle-editor-mode-btn"
            title="切换 CodeMirror 6 富交互编辑器 / 经典纯文本"
          >
            {editorMode === 'cm6' ? 'CM6' : '纯文本'}
          </button>

          {editorMode === 'cm6' && (
            <>
              <button
                type="button"
                disabled={isGhostLoading || isStreaming}
                onClick={() => void handleRequestGhostText()}
                className="nf-btn-ghost inline-flex h-6 items-center gap-1 px-1.5 text-[11px]"
                data-testid="ghost-complete-btn"
                title="光标级幽灵续写（快捷键 Ctrl+Space，Tab 采纳）"
              >
                <Sparkles size={11.5} className={isGhostLoading ? 'animate-pulse' : undefined} />
                <span>续写</span>
              </button>
              <button
                type="button"
                onClick={() => setTypewriterMode((v) => !v)}
                className={`inline-flex h-6 items-center px-1.5 text-[10.5px] ${
                  typewriterMode ? 'nf-btn-primary' : 'nf-btn-ghost'
                }`}
                title="打字机居中滚动"
              >
                居中
              </button>
            </>
          )}

          <button
            type="button"
            onClick={handleToggleZenMode}
            className={`inline-flex h-6 items-center gap-1 px-1.5 text-[10.5px] ${
              zenMode ? 'nf-btn-primary' : 'nf-btn-ghost'
            }`}
            data-testid="toggle-zen-btn"
            title="专注禅模式（收起目录与透视栏）"
          >
            {zenMode ? <Minimize2 size={11.5} /> : <Maximize2 size={11.5} />}
            <span>{zenMode ? '退出专注' : '专注'}</span>
          </button>

          <select
            value={splitRefChapterId}
            onChange={(e) => handleSelectSplitRef(e.target.value)}
            className="nf-input h-6 max-w-[126px] px-1.5 text-[10.5px]"
            data-testid="split-ref-select"
            aria-label="双章对照参考章"
            title="双章对照（左侧只读钉住任意前章伏笔）"
          >
            <option value="">对照参考…</option>
            {(bookChapters ?? [])
              .filter((c) => c.id !== activeChapter.id)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  #{c.chapterIndex} {c.title}
                </option>
              ))}
          </select>

          <button
            type="button"
            disabled={
              isReextracting ||
              isDirty ||
              !activeVersion ||
              isStreaming ||
              isPipelineRunning
            }
            onClick={() => void handleReextractState()}
            className="nf-btn-ghost inline-flex h-6 items-center gap-1 px-1.5 text-[11px]"
            data-testid="reextract-chapter-state-btn"
            aria-label="重抽本章状态"
            title={
              isDirty
                ? '请先保存修订后再重抽本章状态'
                : !activeVersion
                  ? '暂无已保存正文'
                  : '按当前已保存正文重抽摘要、快照、时间线与待审词条（保留已审核正式设定与审核备注）'
            }
          >
            <RefreshCw size={11.5} className={isReextracting ? 'animate-spin' : undefined} />
            <span>{isReextracting ? '抽取中' : '重抽状态'}</span>
          </button>

          <button
            type="button"
            onClick={toggleTtsReadAloud}
            className={`inline-flex h-6 items-center gap-1 px-1.5 text-[11px] ${
              isTtsPlaying ? 'nf-btn-primary' : 'nf-btn-ghost'
            }`}
            data-testid="toggle-tts-btn"
            title={
              isTtsPlaying
                ? `停止朗读（第 ${(ttsParagraphIdx ?? 0) + 1} 段 · ${ttsRate}x）`
                : 'TTS 听书审稿（逐段朗读检查别扭台词）'
            }
          >
            {isTtsPlaying ? <VolumeX size={12} /> : <Volume2 size={12} />}
            <span>{isTtsPlaying ? `停止(${(ttsParagraphIdx ?? 0) + 1})` : '听审'}</span>
          </button>

          {isTtsPlaying && (
            <select
              value={ttsRate}
              onChange={(e) => setTtsRate(Number(e.target.value))}
              className="nf-input h-6 px-1 text-[10.5px]"
              aria-label="朗读倍速"
            >
              <option value={0.9}>0.9x</option>
              <option value={1.0}>1.0x</option>
              <option value={1.1}>1.1x</option>
              <option value={1.3}>1.3x</option>
            </select>
          )}
        </div>

        <button
          type="button"
          onClick={handleToggleWorkshopChat}
          className={`inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px] ${
            showWorkshopChat ? 'nf-btn-primary' : 'nf-btn-ghost'
          }`}
          data-testid="toggle-workshop-chat-btn"
          title="Workshop Chat 自由对话共创台（自动收起右侧透视栏）"
        >
          <MessageSquare size={11.5} />
          <span>共创</span>
        </button>
      </div>

      {/* Whisper-quiet Brief / TTS Sync / Live Progress / Re-extract / Style Warning Strip */}
      {(isTtsPlaying || isStreaming || reextractSummary || (activeChapter.outlineBrief && showBrief) || warnings.length > 0) && (
        <div
          className="flex items-center justify-between gap-3 border-b px-4 py-1.5 text-[11.5px]"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-canvas)' }}
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            {isTtsPlaying && ttsActiveSentence && (
              <div
                className="flex items-center gap-2 text-[11px]"
                style={{ color: 'var(--accent)' }}
                data-testid="tts-sync-banner"
              >
                <span className="font-mono-data shrink-0">
                  朗读 {(ttsParagraphIdx ?? 0) + 1}/{ttsTotalSentences}
                </span>
                <span className="truncate">{ttsActiveSentence}</span>
              </div>
            )}
            {reextractSummary && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                style={{ color: 'var(--status-ok)' }}
                data-testid="reextract-result-banner"
              >
                <span className="min-w-0 truncate">{reextractSummary.message}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {reextractSummary.hasUnwrittenAhead && (
                    <button
                      type="button"
                      onClick={() => {
                        selectVolume(reextractSummary.volumeId);
                        setActiveView('architect');
                        triggerFocusReplan();
                      }}
                      data-testid="reextract-goto-replan-btn"
                      className="nf-btn-secondary inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px]"
                    >
                      <GitBranch size={10.5} />
                      前往滚动重规划
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setReextractSummary(null)}
                    className="nf-btn-ghost p-0.5"
                    aria-label="关闭同步提示"
                  >
                    <X size={11} />
                  </button>
                </div>
              </div>
            )}
            {isStreaming && (
              <div
                className="flex flex-wrap items-center gap-2 text-[11px]"
                data-testid="studio-streaming-progress"
              >
                <span
                  className="inline-flex items-center gap-1.5 font-medium"
                  style={{
                    color: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full animate-nf-pulse"
                    style={{
                      background: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
                    }}
                  />
                  {streamingBeatLabel}
                </span>
                <span
                  className="font-mono-data"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {isStreamingRepairWait
                    ? '定向修补 / 准备输出中'
                    : `已生成 ${streamingWordCount.toLocaleString()} 字`}
                </span>
                {isRetryingBeat && streamingProgress && (
                  <span
                    data-testid="studio-streaming-retry"
                    className="min-w-0 max-w-full truncate rounded px-1.5 py-0.5 font-mono-data text-[10.5px]"
                    style={{
                      color: 'var(--status-warn)',
                      background: 'var(--status-warn-soft)'
                    }}
                    title={streamingProgress.retryReason ?? ''}
                  >
                    重试 {streamingProgress.retryAttempt}/{streamingProgress.maxRetryAttempts}
                    {streamingProgress.retryReason ? ` · ${streamingProgress.retryReason}` : ''}
                  </span>
                )}
              </div>
            )}
            {activeChapter.outlineBrief && showBrief && (
              <p className="truncate" style={{ color: 'var(--text-secondary)' }}>
                <span style={{ color: 'var(--text-muted)' }}>细纲 · </span>
                {activeChapter.outlineBrief}
              </p>
            )}
            {warnings.length > 0 && (
              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: 'var(--status-warn)' }}
              >
                <AlertTriangle size={11} />
                <span className="truncate">{warnings[warnings.length - 1]}</span>
              </div>
            )}
          </div>
          {activeChapter.outlineBrief && showBrief && (
            <button
              type="button"
              onClick={() => setShowBrief(false)}
              className="nf-btn-ghost shrink-0 p-0.5"
              aria-label="收起细纲提示"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Main Writing Canvas */}
      <div ref={canvasRef} className="relative flex-1 overflow-hidden">
        {isLoadingChapter ? (
          <div
            className="flex h-full items-center justify-center text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            正在载入章节…
          </div>
        ) : diffMode && activeVersion ? (
          <div className="flex h-full flex-col gap-2.5 p-4">
            <div
              className="flex items-center gap-2 text-xs"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span>对比基准：</span>
              <select
                className="nf-input font-mono-data px-2 py-1 text-xs"
                value={compareVersionId}
                onChange={(e) => setCompareVersionId(e.target.value)}
              >
                {versions
                  .filter((v) => v.id !== activeVersion.id)
                  .map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.versionNo} · {SOURCE_LABELS[v.source]} ({v.modelUsed})
                    </option>
                  ))}
              </select>
            </div>
            <div className="min-h-0 flex-1">
              {compareVersion ? (
                <DiffViewer
                  beforeLabel={`v${compareVersion.versionNo} (${SOURCE_LABELS[compareVersion.source]})`}
                  afterLabel={`v${activeVersion.versionNo} (${SOURCE_LABELS[activeVersion.source]})`}
                  beforeText={compareVersion.contentMd}
                  afterText={draft}
                />
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  请选择对比版本
                </p>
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
                  style={{
                    borderColor: 'var(--border-subtle)',
                    background: 'var(--bg-rail)'
                  }}
                  data-testid="split-reference-pane"
                >
                  <div
                    className="mb-3 flex items-center justify-between gap-2 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span className="inline-flex min-w-0 items-center gap-1 font-medium">
                      <BookOpen size={12} className="shrink-0" />
                      <span className="truncate">
                        {refChapter
                          ? `参考 · 第${refChapter.chapterIndex}章《${refChapter.title}》`
                          : '对照参考章（只读）'}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setSplitRefChapterId('')}
                      className="nf-btn-ghost shrink-0 p-0.5"
                      aria-label="关闭对照参考"
                    >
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
                splitRefChapterId
                  ? 'max-w-none px-5 py-6 lg:px-6'
                  : zenMode
                    ? 'w-full max-w-[820px] px-6 py-7 lg:px-10'
                    : 'w-full max-w-[720px] px-6 py-7 lg:px-10'
              }`}
            >
              {editorMode === 'cm6' ? (
                <CodeMirrorProseEditor
                  ref={cmRef}
                  value={displayedText}
                  readOnly={isStreaming}
                  font={editorFont}
                  fontSize={editorFontSize}
                  typewriterMode={typewriterMode}
                  criticHighlights={criticHighlights}
                  bannedPhrases={bannedPhrases}
                  codexEntities={codexEntities}
                  placeholder={
                    '在此直接撰写正文，或点击右上角「单章运行」启动流式创作。\n\n选中任意段落可唤起「划词局部 AI 润色 / 扩写 / 重写」；Ctrl+Space 触发幽灵续写。'
                  }
                  onChange={(nextVal) => {
                    setDraft(nextVal);
                    setIsDirty(true);
                    if (selection) {
                      clearSelectionState();
                    }
                  }}
                  onSelectionChange={(sel) => {
                    if (!sel || !sel.text.trim()) {
                      if (selection) clearSelectionState();
                      return;
                    }
                    setSelection({
                      start: sel.start,
                      end: sel.end,
                      text: sel.text,
                      anchor: {
                        top: Math.max(10, sel.rect.top - 10),
                        left: Math.max(12, Math.min(sel.rect.left, 260))
                      }
                    });
                  }}
                  onRequestGhostText={() => void handleRequestGhostText()}
                  onQuickFix={(info) => {
                    cmRef.current?.setSelectionAndScroll(info.start, info.end);
                    setSelection({
                      start: info.start,
                      end: info.end,
                      text: info.quote,
                      anchor: { top: 64, left: 24 }
                    });
                    setRewriteMode(info.kind === 'banned' ? 'polish' : 'rewrite');
                    setRewriteInstruction(info.instruction);
                    setRewriteResult(null);
                    setRewriteMeta(null);
                    setRewritePopoverOpen(true);
                  }}
                />
              ) : (
                <textarea
                  ref={textareaRef}
                  value={displayedText}
                  readOnly={isStreaming}
                  onSelect={handleSelectionCheck}
                  onMouseUp={handleSelectionCheck}
                  onKeyUp={handleSelectionCheck}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setIsDirty(true);
                    if (selection) {
                      clearSelectionState();
                    }
                  }}
                  placeholder={
                    '在此直接撰写正文，或点击右上角「单章运行」启动流式创作。\n\n选中任意段落可唤起「划词局部 AI 润色 / 扩写 / 重写」。'
                  }
                  data-testid="studio-prose-textarea"
                  className={`${
                    editorFont === 'serif' ? 'font-serif-prose' : 'font-sans-prose'
                  } pane-scroll h-full w-full resize-none bg-transparent leading-[1.92] tracking-[0.01em] focus:outline-none`}
                  style={{
                    color: 'var(--text-primary)',
                    fontSize: `${editorFontSize}px`
                  }}
                />
              )}
            </div>

            {showWorkshopChat && (
              <WorkshopChatDrawer
                bookId={bookId}
                chapterId={activeChapter.id}
                chapterIndex={activeChapter.chapterIndex}
                onClose={() => setShowWorkshopChat(false)}
              />
            )}
          </div>
        )}

        {/* Floating Quick Selection AI Toolbar */}
        {selection && !rewritePopoverOpen && !diffMode && !isStreaming && (
          <div
            className="animate-nf-pop absolute z-20 flex flex-wrap items-center gap-0.5 rounded-lg border p-1"
            style={{
              top: `${selection.anchor.top}px`,
              left: `${selection.anchor.left}px`,
              maxWidth: 'calc(100% - 1.5rem)',
              background: 'var(--bg-surface-elevated)',
              borderColor: 'var(--border-subtle)',
              boxShadow: 'var(--shadow-float)'
            }}
            data-testid="selection-floating-toolbar"
          >
            <span
              className="inline-flex items-center gap-1 px-1.5 text-[10.5px]"
              style={{ color: 'var(--mark-warm)' }}
            >
              <Sparkles size={11} />
              <span className="font-mono-data">{selection.text.length}字</span>
            </span>
            {REWRITE_MODE_OPTIONS.filter((m) => m.id !== 'rewrite').map((m) => (
              <button
                key={m.id}
                type="button"
                data-testid={`selection-action-${m.id}`}
                onClick={() => void handlePartialRewrite(m.id)}
                className="nf-btn-ghost whitespace-nowrap px-2 py-1 text-[11px] font-medium"
              >
                {m.shortLabel}
              </button>
            ))}
            <button
              type="button"
              data-testid="selection-action-rewrite"
              onClick={() => {
                setRewriteMode('rewrite');
                setRewritePopoverOpen(true);
                window.setTimeout(() => instructionInputRef.current?.focus(), 20);
              }}
              className="nf-btn-secondary whitespace-nowrap px-2 py-1 text-[11px]"
            >
              自定义…
            </button>
            <button
              type="button"
              data-testid="selection-action-save-sample"
              onClick={() => void handleSaveAsStyleSample()}
              className="nf-btn-ghost inline-flex items-center gap-1 whitespace-nowrap px-2 py-1 text-[11px]"
              title="将选中段落保存至专属文风样本库"
            >
              <Feather size={11} />
              存为样本
            </button>
            <button
              type="button"
              className="nf-btn-ghost p-1"
              onClick={clearSelectionState}
              aria-label="关闭划词工具栏"
            >
              <X size={11.5} />
            </button>
          </div>
        )}

        {/* Partial AI Rewrite Diff Popover */}
        {selection && rewritePopoverOpen && !diffMode && !isStreaming && (
          <div
            className="animate-nf-pop absolute bottom-5 right-5 z-20 w-[min(560px,calc(100%-2rem))] space-y-2.5 rounded-xl border p-3.5"
            style={{
              background: 'var(--bg-surface-elevated)',
              borderColor: 'var(--border-subtle)',
              boxShadow: 'var(--shadow-float)'
            }}
            data-testid="partial-rewrite-popover"
          >
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium">
                <Sparkles size={13} style={{ color: 'var(--mark-warm)' }} />
                划词 AI 改写（已选 {selection.text.length} 字）
              </span>
              <button
                type="button"
                className="nf-btn-ghost p-1"
                onClick={clearSelectionState}
                aria-label="关闭局部重写浮窗"
              >
                <X size={13} />
              </button>
            </div>

            <div className="flex flex-wrap gap-1 rounded-md p-0.5" style={{ background: 'var(--bg-input)' }}>
              {REWRITE_MODE_OPTIONS.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  data-testid={`rewrite-mode-${m.id}`}
                  onClick={() => setRewriteMode(m.id)}
                  className={`flex-1 whitespace-nowrap rounded-[5px] px-2 py-1 text-[11px] transition-colors ${
                    rewriteMode === m.id ? 'nf-btn-primary' : 'nf-btn-ghost'
                  }`}
                >
                  {m.shortLabel}
                </button>
              ))}
            </div>

            <input
              ref={instructionInputRef}
              className="nf-input w-full px-2.5 py-1.5 text-xs"
              data-testid="partial-rewrite-instruction-input"
              placeholder="可选补充指令（如：削弱心理直叙，增加环境动作细节）"
              value={rewriteInstruction}
              onChange={(e) => setRewriteInstruction(e.target.value)}
            />

            {rewriteResult !== null && (
              <div className="h-48 min-h-0" data-testid="partial-rewrite-diff">
                <DiffViewer
                  beforeLabel="原片段"
                  afterLabel="建议替换"
                  beforeText={selection.text}
                  afterText={rewriteResult}
                />
              </div>
            )}

            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={clearSelectionState}
                className="nf-btn-ghost px-2.5 py-1 text-[11.5px]"
              >
                放弃
              </button>
              <button
                type="button"
                disabled={isRewriting}
                onClick={() => void handlePartialRewrite()}
                data-testid="partial-rewrite-generate-btn"
                className="nf-btn-secondary px-3 py-1 text-[11.5px]"
              >
                {isRewriting ? '生成中…' : rewriteResult !== null ? '重新生成' : '生成建议'}
              </button>
              {rewriteResult !== null && (
                <button
                  type="button"
                  disabled={isSaving || isPipelineRunning}
                  onClick={() => void handleApplyRewrite()}
                  data-testid="partial-rewrite-apply-btn"
                  className="nf-btn-primary px-3 py-1 text-[11.5px]"
                >
                  应用并存为新版本
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Minimal Status & Reading Controls Footer */}
      <footer
        className="flex h-8 shrink-0 items-center justify-between gap-2 border-t px-4 text-[10.5px]"
        style={{
          borderColor: 'var(--border-subtle)',
          background: 'var(--bg-editor)',
          color: 'var(--text-muted)'
        }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="font-mono-data shrink-0">
            {wordCount} / {targetChapterWords} 字
          </span>
          {activeVersion && (
            <span className="font-mono-data truncate">模型：{activeVersion.modelUsed}</span>
          )}
          {activeChapter.outlineBrief && !showBrief && (
            <button
              type="button"
              onClick={() => setShowBrief(true)}
              className="nf-btn-ghost px-1.5 py-0.5 text-[10px]"
            >
              显示细纲
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {isStreaming && (
            <span
              className="inline-flex items-center gap-1.5"
              style={{
                color: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full animate-nf-pulse"
                style={{
                  background: isRetryingBeat ? 'var(--status-warn)' : 'var(--status-info)'
                }}
              />
              {isRetryingBeat ? '重试中' : '流式接收中'}
            </span>
          )}

          {/* Reader Typography Switch (Obsidian-style) */}
          <div className="hidden items-center gap-0.5 sm:flex">
            <button
              type="button"
              onClick={toggleEditorFont}
              className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]"
              title="切换正文字体（黑体 / 宋体）"
            >
              {editorFont === 'serif' ? '宋体' : '黑体'}
            </button>
            <button
              type="button"
              onClick={() => setEditorFontSize(editorFontSize - 0.5)}
              className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center"
              aria-label="减小字号"
            >
              <Minus size={10} />
            </button>
            <span className="font-mono-data w-7 text-center text-[10px]">
              {editorFontSize.toFixed(0)}
            </span>
            <button
              type="button"
              onClick={() => setEditorFontSize(editorFontSize + 0.5)}
              className="nf-btn-ghost inline-flex h-5 w-5 items-center justify-center"
              aria-label="增大字号"
            >
              <Plus size={10} />
            </button>
          </div>

          <span className="hidden md:inline">视角：{povMode}</span>
        </div>
      </footer>
    </div>
  );
}
