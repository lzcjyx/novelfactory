import { useState } from 'react';
import { BookPlus, GitBranch, MessageSquare, ScrollText, Send, Trash2, UserCheck, X } from 'lucide-react';
import type { WorkshopChatMessage, WorkshopChatMode } from '@shared/types/domain';
import { Badge } from '@renderer/components/Badge';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { EMPTY_CHARACTERS } from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';

export function WorkshopChatDrawer({
  bookId,
  chapterId,
  chapterIndex,
  onClose
}: {
  bookId: string;
  chapterId: string;
  chapterIndex: number;
  onClose: () => void;
}) {
  const pushToast = useAppStore((s) => s.pushToast);
  const characters = useWorkspaceStore((s) => s.bookState?.characters ?? EMPTY_CHARACTERS);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const [mode, setMode] = useState<WorkshopChatMode>('brainstorm');
  const [characterId, setCharacterId] = useState<string>(characters[0]?.id ?? '');
  const effectiveCharacterId = characterId || characters[0]?.id || '';
  const [messages, setMessages] = useState<WorkshopChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [isSending, setIsSending] = useState(false);

  const handleSend = async () => {
    const clean = draft.trim();
    if (!clean || isSending) return;
    if (mode === 'character_interview' && !effectiveCharacterId) {
      pushToast('warn', '请先选择一位要访谈的角色');
      return;
    }
    const nextHistory: WorkshopChatMessage[] = [...messages, { role: 'user', content: clean }];
    setMessages(nextHistory);
    setDraft('');
    setIsSending(true);
    try {
      const res = await getApi().workshopChatSend({
        bookId,
        mode,
        chapterIndex,
        characterId: mode === 'character_interview' ? effectiveCharacterId : null,
        messages: nextHistory
      });
      setMessages([...nextHistory, { role: 'assistant', content: res.reply }]);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsSending(false);
    }
  };

  const handleSaveAsForeshadow = async (content: string) => {
    try {
      const snippet = content.replace(/\s+/g, ' ').trim();
      const safeChapterIndex = Math.max(1, chapterIndex);
      await getApi().upsertForeshadowing({
        bookId,
        title: `共创伏笔（第${safeChapterIndex}章）`,
        description: snippet.slice(0, 300),
        importance: 'sub_plot',
        plantedChapterIndex: safeChapterIndex,
        targetResolveVolume: null,
        resolvedChapterIndex: null,
        status: 'open',
        lastReferencedChapter: safeChapterIndex
      });
      await refreshActiveBook();
      pushToast('ok', '已一键沉淀至伏笔台账');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveAsLoreCandidate = async (content: string) => {
    try {
      const snippet = content.replace(/\s+/g, ' ').trim();
      const safeChapterIndex = Math.max(1, chapterIndex);
      const shortTitle = snippet.slice(0, 14).replace(/[，。！？、“”"'\s]+$/g, '') || `共创设定${safeChapterIndex}`;
      await getApi().workshopCreateLoreCandidate({
        bookId,
        chapterId,
        chapterIndex: safeChapterIndex,
        title: shortTitle,
        category: 'rule',
        content: snippet.slice(0, 600)
      });
      await refreshActiveBook();
      pushToast('ok', '已存为待审世界书词条（前往「设定与角色」审核）');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  const handleSaveAsOutlineProposal = async (content: string) => {
    try {
      const snippet = content.replace(/\s+/g, ' ').trim();
      await getApi().workshopCreateOutlineProposal({
        bookId,
        chapterId,
        proposedOutlineBrief: snippet.slice(0, 1200),
        changeReason: `来自 Workshop 第${chapterIndex}章共创对话一键沉淀`
      });
      await refreshActiveBook();
      pushToast('ok', '已存为待审细纲修订提案（前往「策划向导 → 滚动重规划」审阅）');
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <aside
      className="flex h-full w-[272px] shrink-0 flex-col border-l xl:w-[304px]"
      style={{
        borderColor: 'var(--border-subtle)',
        background: 'var(--bg-rail)'
      }}
      data-testid="workshop-chat-drawer"
    >
      <header
        className="flex items-center justify-between border-b px-3 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-1.5">
          <MessageSquare size={14} style={{ color: 'var(--accent)' }} />
          <span className="text-xs font-semibold">Workshop 共创对话</span>
          <Badge tone="neutral">第{chapterIndex}章</Badge>
        </div>
        <div className="flex items-center gap-0.5">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => setMessages([])}
              className="nf-btn-ghost p-1"
              title="清空对话"
              aria-label="清空对话"
            >
              <Trash2 size={12.5} />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="nf-btn-ghost p-1"
            aria-label="关闭共创对话"
          >
            <X size={13} />
          </button>
        </div>
      </header>

      <div
        className="space-y-2 border-b px-3 py-2 text-[11px]"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="grid grid-cols-2 gap-1">
          <button
            type="button"
            onClick={() => setMode('brainstorm')}
            data-testid="workshop-mode-brainstorm"
            className={
              mode === 'brainstorm'
                ? 'nf-btn-primary py-1 text-[11px] !transition-none'
                : 'nf-btn-secondary py-1 text-[11px] !transition-none'
            }
          >
            编辑头脑风暴
          </button>
          <button
            type="button"
            onClick={() => setMode('character_interview')}
            data-testid="workshop-mode-interview"
            className={
              mode === 'character_interview'
                ? 'nf-btn-primary inline-flex items-center justify-center gap-1 py-1 text-[11px] !transition-none'
                : 'nf-btn-secondary inline-flex items-center justify-center gap-1 py-1 text-[11px] !transition-none'
            }
          >
            <UserCheck size={11} />
            角色访谈
          </button>
        </div>

        {mode === 'character_interview' && (
          <select
            value={effectiveCharacterId}
            onChange={(e) => setCharacterId(e.target.value)}
            className="nf-input w-full px-2 py-1 text-[11px]"
            aria-label="选择访谈角色"
          >
            {characters.length === 0 ? (
              <option value="">（暂无角色）</option>
            ) : (
              characters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))
            )}
          </select>
        )}
      </div>

      <div className="pane-scroll flex-1 space-y-2.5 overflow-y-auto px-3 py-3 text-xs">
        {messages.length === 0 ? (
          <p className="py-8 text-center text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            {mode === 'brainstorm'
              ? '已挂载当前书世界铁律、已解锁世界书、未回收伏笔、远期记忆 RAG 与本章细纲。聊聊反转、节奏或卡点吧。'
              : '已严格锁定该角色截至本章前的防剧透快照，可直接试探口癖与动机。'}
          </p>
        ) : (
          messages.map((msg, idx) => (
            <div
              key={idx}
              className="space-y-1.5 rounded-md border px-2.5 py-2 leading-relaxed"
              style={{
                borderColor: 'var(--border-subtle)',
                background:
                  msg.role === 'user'
                    ? 'var(--bg-surface-active)'
                    : 'var(--bg-surface)'
              }}
            >
              <div
                className="text-[10px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                {msg.role === 'user' ? '作者' : mode === 'brainstorm' ? '策划编辑' : '角色'}
              </div>
              <div className="whitespace-pre-wrap text-[11.5px]">{msg.content}</div>
              {msg.role === 'assistant' && (
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void handleSaveAsForeshadow(msg.content)}
                    className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px]"
                    data-testid="workshop-save-foreshadow-btn"
                  >
                    <ScrollText size={10} />
                    沉淀为伏笔
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveAsLoreCandidate(msg.content)}
                    className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px]"
                    data-testid="workshop-save-lore-btn"
                  >
                    <BookPlus size={10} />
                    存为待审词条
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveAsOutlineProposal(msg.content)}
                    className="nf-btn-ghost inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px]"
                    data-testid="workshop-save-outline-btn"
                  >
                    <GitBranch size={10} />
                    存为细纲提案
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend();
        }}
        className="flex items-end gap-1.5 border-t p-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <textarea
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder={
            mode === 'brainstorm'
              ? '输入剧情问题（Enter 发送）…'
              : '向角色提问试台词（Enter 发送）…'
          }
          data-testid="workshop-chat-input"
          className="nf-input flex-1 resize-none px-2 py-1.5 text-[11.5px]"
        />
        <button
          type="submit"
          disabled={isSending || !draft.trim()}
          data-testid="workshop-chat-send-btn"
          className="nf-btn-primary inline-flex h-8 w-8 shrink-0 items-center justify-center"
          aria-label="发送消息"
        >
          <Send size={13} />
        </button>
      </form>
    </aside>
  );
}
