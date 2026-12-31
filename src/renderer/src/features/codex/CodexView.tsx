import { BookMarked, Feather, Globe, Network, ScrollText, ShieldCheck, Users } from 'lucide-react';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { CharacterCardsTab } from './CharacterCardsTab';
import { LorebookTab } from './LorebookTab';
import { StyleSamplesTab } from './StyleSamplesTab';
import { LedgerTab } from './LedgerTab';
import { RelationshipGraphTab } from './RelationshipGraphTab';
import { ConsistencyAuditTab } from './ConsistencyAuditTab';
import { SeriesUniverseTab } from './SeriesUniverseTab';

export function CodexView() {
  const setShowBookModal = useAppStore((s) => s.setShowBookModal);
  const tab = useAppStore((s) => s.codexSubTab);
  const setTab = useAppStore((s) => s.setCodexSubTab);
  const bookId = useWorkspaceStore((s) => s.bookState?.book.id);
  const charCount = useWorkspaceStore((s) => s.bookState?.characters.length ?? 0);
  const draftCharCount = useWorkspaceStore(
    (s) => s.bookState?.characters.filter((c) => c.isDraft).length ?? 0
  );
  const loreCount = useWorkspaceStore((s) => s.bookState?.loreEntries.length ?? 0);
  const pendingLoreCount = useWorkspaceStore(
    (s) => s.bookState?.loreCandidates.filter((c) => c.status === 'pending').length ?? 0
  );
  const styleSampleCount = useWorkspaceStore((s) => s.bookState?.styleSamples.length ?? 0);
  const foreshadowCount = useWorkspaceStore((s) => s.bookState?.foreshadowing.length ?? 0);

  if (!bookId) {
    return (
      <div className="flex h-full items-center justify-center p-10">
        <div className="max-w-sm space-y-3 text-center">
          <BookMarked
            size={28}
            strokeWidth={1.5}
            className="mx-auto"
            style={{ color: 'var(--text-muted)' }}
          />
          <h2 className="text-[17px] font-semibold tracking-[-0.015em]">
            设定、角色卡与台账
          </h2>
          <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            请先创建或打开一本书，即可管理双层角色卡、世界书词条、伏笔台账与人物关系图。
          </p>
          <button
            type="button"
            onClick={() => setShowBookModal(true)}
            className="nf-btn-primary mt-1 px-4 py-2 text-[12.5px]"
          >
            打开 / 新建书籍
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full max-w-[1060px] flex-col space-y-5 px-6 py-6">
      <header
        className="flex flex-wrap items-end justify-between gap-4 border-b pb-4"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div>
          <h1 className="text-[20px] font-semibold tracking-[-0.02em]">
            设定、角色卡与台账
          </h1>
          <p className="mt-1 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            CCv2/CCv3 角色卡 · 章节动态快照 · 2 层递归 Lorebook · 力导向关系图 · 跨书系列宇宙
          </p>
        </div>

        <nav
          className="flex flex-wrap items-center gap-0.5 rounded-lg p-0.5"
          style={{ background: 'var(--bg-rail)' }}
          aria-label="设定中心子标签"
        >
          {[
            {
              id: 'cards' as const,
              label: `角色卡 (${charCount})`,
              badge: draftCharCount > 0 ? `草稿 ${draftCharCount}` : null,
              icon: Users
            },
            {
              id: 'lore' as const,
              label: `世界书 (${loreCount})`,
              badge: pendingLoreCount > 0 ? `待审 ${pendingLoreCount}` : null,
              icon: BookMarked
            },
            {
              id: 'styles' as const,
              label: `文风样本 (${styleSampleCount})`,
              badge: null,
              icon: Feather
            },
            {
              id: 'ledger' as const,
              label: `伏笔与时间线 (${foreshadowCount})`,
              badge: null,
              icon: ScrollText
            },
            { id: 'graph' as const, label: '人物关系图', badge: null, icon: Network },
            { id: 'audit' as const, label: '一致性体检', badge: null, icon: ShieldCheck },
            { id: 'series' as const, label: '系列宇宙', badge: null, icon: Globe }
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                data-testid={`codex-tab-${item.id}`}
                className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-medium transition-colors duration-150"
                style={{
                  background: active ? 'var(--bg-surface-elevated)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                  boxShadow: active ? '0 1px 2px rgba(0, 0, 0, 0.16)' : 'none'
                }}
              >
                <Icon size={13} strokeWidth={1.6} />
                {item.label}
                {item.badge && (
                  <span
                    className="rounded px-1.5 py-0.5 text-[10px] font-semibold leading-none"
                    style={{
                      background: 'var(--status-warn-soft)',
                      color: 'var(--status-warn)'
                    }}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </header>

      <div key={tab} className="animate-nf-view min-h-0 flex-1 overflow-y-auto pb-8">
        {tab === 'cards' && <CharacterCardsTab />}
        {tab === 'lore' && <LorebookTab />}
        {tab === 'styles' && <StyleSamplesTab />}
        {tab === 'ledger' && <LedgerTab />}
        {tab === 'graph' && <RelationshipGraphTab key={bookId} />}
        {tab === 'audit' && <ConsistencyAuditTab onNavigateTab={setTab} />}
        {tab === 'series' && <SeriesUniverseTab />}
      </div>
    </div>
  );
}
