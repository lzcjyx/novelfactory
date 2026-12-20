import { useState } from 'react';
import { BookMarked, Network, ScrollText, Users } from 'lucide-react';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { CharacterCardsTab } from './CharacterCardsTab';
import { LorebookTab } from './LorebookTab';
import { LedgerTab } from './LedgerTab';
import { RelationshipGraphTab } from './RelationshipGraphTab';

type CodexTab = 'cards' | 'lore' | 'ledger' | 'graph';

export function CodexView() {
  const { setShowBookModal } = useAppStore();
  const { bookState } = useWorkspaceStore();
  const [tab, setTab] = useState<CodexTab>('cards');

  if (!bookState) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="nf-panel max-w-md space-y-4 p-8 text-center">
          <BookMarked size={30} className="mx-auto" style={{ color: 'var(--accent)' }} />
          <h2 className="font-serif-prose text-xl font-semibold">设定、角色卡与台账中心</h2>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            请先创建或打开一本书，即可管理双层角色卡、世界书词条、伏笔台账与人物关系图。
          </p>
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            className="nf-btn-primary px-5 py-2 text-sm"
          >
            打开 / 新建书籍
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full max-w-6xl flex-col space-y-5 p-6 animate-nf-in">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif-prose text-2xl font-bold tracking-tight">
            设定、角色卡与台账中心
          </h1>
          <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
            SillyTavern V2 PNG/JSON 双向兼容 · 随章节版本化的动态快照 · 2 层递归 Lorebook · 只读关系图
          </p>
        </div>

        <nav className="flex flex-wrap gap-1.5" aria-label="设定中心子标签">
          {[
            { id: 'cards' as const, label: `角色卡 (${bookState.characters.length})`, icon: Users },
            { id: 'lore' as const, label: `世界书 (${bookState.loreEntries.length})`, icon: BookMarked },
            { id: 'ledger' as const, label: `伏笔与时间线 (${bookState.foreshadowing.length})`, icon: ScrollText },
            { id: 'graph' as const, label: '人物关系图', icon: Network }
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                data-testid={`codex-tab-${item.id}`}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs ${
                  active ? 'nf-btn-primary' : 'nf-btn-secondary'
                }`}
              >
                <Icon size={13} />
                {item.label}
              </button>
            );
          })}
        </nav>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto pb-8">
        {tab === 'cards' && <CharacterCardsTab />}
        {tab === 'lore' && <LorebookTab />}
        {tab === 'ledger' && <LedgerTab />}
        {tab === 'graph' && <RelationshipGraphTab />}
      </div>
    </div>
  );
}
