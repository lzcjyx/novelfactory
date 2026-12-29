import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BookMarked,
  BookOpen,
  Compass,
  Download,
  FileText,
  GitBranch,
  HardDrive,
  Moon,
  PenTool,
  Replace,
  Search,
  ShieldCheck,
  Sun,
  Users,
  X
} from 'lucide-react';
import type { LoreCategory, RoleTier } from '@shared/types/domain';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import { getApi } from '@renderer/lib/ipc';
import { CommandPaletteReplacePane } from './CommandPaletteModalReplace';

interface PaletteItem {
  id: string;
  group: '命令' | '章节' | '角色' | '世界书';
  title: string;
  subtitle?: string;
  badge?: string;
  icon: typeof Search;
  keywords: string;
  onSelect: () => void | Promise<void>;
}

const ROLE_TIER_LABELS: Record<RoleTier, string> = {
  protagonist: '主角',
  major: '核心',
  supporting: '配角',
  antagonist: '反派'
};

const LORE_CATEGORY_LABELS: Record<LoreCategory, string> = {
  faction: '势力',
  location: '地点',
  magic_tech: '体系',
  item: '道具',
  history: '历史',
  rule: '规则'
};

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string')
      : [];
  } catch {
    return [];
  }
}

export function CommandPaletteModal() {
  const showCommandPalette = useAppStore((s) => s.showCommandPalette);
  const mode = useAppStore((s) => s.commandPaletteMode);
  const theme = useAppStore((s) => s.theme);
  const setShowCommandPalette = useAppStore((s) => s.setShowCommandPalette);
  const setCommandPaletteMode = useAppStore((s) => s.setCommandPaletteMode);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const setShowBookModal = useAppStore((s) => s.setShowBookModal);
  const setShowExportModal = useAppStore((s) => s.setShowExportModal);
  const setCodexSubTab = useAppStore((s) => s.setCodexSubTab);
  const setFocusLoreId = useAppStore((s) => s.setFocusLoreId);
  const triggerFocusReplan = useAppStore((s) => s.triggerFocusReplan);
  const bumpBackupsRevision = useAppStore((s) => s.bumpBackupsRevision);
  const pushToast = useAppStore((s) => s.pushToast);

  const bookState = useWorkspaceStore((s) => s.bookState);
  const activeBookId = useWorkspaceStore((s) => s.activeBookId);
  const selectVolume = useWorkspaceStore((s) => s.selectVolume);
  const selectChapter = useWorkspaceStore((s) => s.selectChapter);
  const selectCharacter = useWorkspaceStore((s) => s.selectCharacter);

  const [jumpQuery, setJumpQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const jumpInputRef = useRef<HTMLInputElement | null>(null);
  const activeJumpItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!showCommandPalette) {
      setJumpQuery('');
      return;
    }
    setActiveIndex(0);
    if (mode === 'jump') {
      const timer = window.setTimeout(() => jumpInputRef.current?.focus(), 20);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [showCommandPalette, mode]);

  useEffect(() => {
    if (!showCommandPalette) {
      return;
    }
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowCommandPalette(false);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [showCommandPalette, setShowCommandPalette]);

  const closePalette = () => {
    setShowCommandPalette(false);
  };

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    if (bookState) {
      items.push({
        id: 'cmd-replace',
        group: '命令',
        title: '跨章查找与批量替换…',
        subtitle: '预览并安全替换人名、宗门名、境界名（保留历史版本）',
        badge: 'Ctrl+Shift+H',
        icon: Replace,
        keywords: '查找 搜索 替换 批量 改名 人名 宗门 境界 find replace',
        onSelect: () => {
          setCommandPaletteMode('replace');
        }
      });
      items.push({
        id: 'cmd-replan',
        group: '命令',
        title: '触发滚动重规划',
        subtitle: '跳转至策划向导并定位未来未写章节滚动重规划面板',
        icon: GitBranch,
        keywords: '滚动 重规划 细纲 replan architect',
        onSelect: () => {
          closePalette();
          triggerFocusReplan();
        }
      });
      items.push({
        id: 'cmd-export',
        group: '命令',
        title: '导出书稿 / 设定圣经',
        subtitle: '按章拆分 TXT、MD、EPUB 3 或导出全书设定圣经',
        icon: Download,
        keywords: '导出 txt epub md zip bible 设定圣经 export',
        onSelect: () => {
          closePalette();
          setShowExportModal(true);
        }
      });
      items.push({
        id: 'cmd-backup',
        group: '命令',
        title: '立即备份当前书库',
        subtitle: '通过 SQLite Online Backup 在 backups/ 滚动保留最近 5 份',
        icon: HardDrive,
        keywords: '备份 backup sqlite 恢复 restore 安全',
        onSelect: async () => {
          closePalette();
          try {
            const res = await getApi().createBookBackup({
              bookId: bookState.book.id,
              reason: 'manual'
            });
            bumpBackupsRevision();
            pushToast('ok', `已创建备份：${res.backup.fileName}（当前 ${res.backups.length}/${res.maxKeep} 份）`);
          } catch (error) {
            pushToast('danger', error instanceof Error ? error.message : String(error));
          }
        }
      });
      items.push({
        id: 'cmd-audit',
        group: '命令',
        title: '一致性体检',
        subtitle: '零 Token 检测超期伏笔、亡者细纲、缺失声线与死词条',
        icon: ShieldCheck,
        keywords: '体检 一致性 伏笔 audit consistency',
        onSelect: () => {
          closePalette();
          setCodexSubTab('audit');
          setActiveView('codex');
        }
      });
    }

    items.push(
      {
        id: 'cmd-books',
        group: '命令',
        title: '打开书籍库 / 新建或导入书籍',
        subtitle: '切换本地项目、逆向导入 .md/.txt 或新建小说',
        icon: BookOpen,
        keywords: '书籍 新建 导入 切换 book library',
        onSelect: () => {
          closePalette();
          setShowBookModal(true);
        }
      },
      {
        id: 'cmd-theme',
        group: '命令',
        title: theme === 'dark' ? '切换为浅色纸感主题' : '切换为深色石墨主题',
        subtitle: '即时切换桌面端视觉主题',
        icon: theme === 'dark' ? Sun : Moon,
        keywords: '主题 明暗 浅色 深色 夜间 theme dark light',
        onSelect: () => {
          toggleTheme();
          closePalette();
        }
      },
      {
        id: 'cmd-view-architect',
        group: '命令',
        title: '前往「策划向导」',
        icon: Compass,
        keywords: '策划 总纲 卷纲 architect',
        onSelect: () => {
          closePalette();
          setActiveView('architect');
        }
      },
      {
        id: 'cmd-view-studio',
        group: '命令',
        title: '前往「写作台」',
        icon: PenTool,
        keywords: '写作 编辑器 正文 studio',
        onSelect: () => {
          closePalette();
          setActiveView('studio');
        }
      },
      {
        id: 'cmd-view-codex',
        group: '命令',
        title: '前往「设定与角色」',
        icon: BookMarked,
        keywords: '设定 角色 世界书 codex lore',
        onSelect: () => {
          closePalette();
          setActiveView('codex');
        }
      },
      {
        id: 'cmd-view-factory',
        group: '命令',
        title: '前往「工厂与设置」',
        icon: HardDrive,
        keywords: '工厂 设置 批跑 备份 模型 密钥 factory settings backup',
        onSelect: () => {
          closePalette();
          setActiveView('factory');
        }
      }
    );

    if (bookState) {
      const volMap = new Map(bookState.volumes.map((v) => [v.id, v]));
      const sortedChapters = [...bookState.chapters].sort(
        (a, b) => a.chapterIndex - b.chapterIndex
      );
      for (const ch of sortedChapters) {
        const vol = volMap.get(ch.volumeId);
        items.push({
          id: `ch-${ch.id}`,
          group: '章节',
          title: `第${ch.chapterIndex}章 ${ch.title}`,
          subtitle: `${vol ? `第${vol.volumeIndex}卷 ${vol.title}` : '未分卷'} · ${ch.wordCount} 字`,
          badge: ch.status === 'finalized' ? '定稿' : ch.activeVersionId ? '有稿' : '未写',
          icon: FileText,
          keywords: `第${ch.chapterIndex}章 ${ch.title} ${ch.outlineBrief} ${vol?.title ?? ''}`,
          onSelect: async () => {
            closePalette();
            selectVolume(ch.volumeId);
            await selectChapter(ch.id);
            setActiveView('studio');
          }
        });
      }

      for (const char of bookState.characters) {
        const aliases = parseStringArray(char.aliasesJson);
        items.push({
          id: `char-${char.id}`,
          group: '角色',
          title: char.name,
          subtitle: aliases.length > 0 ? `别名：${aliases.join('、')}` : ROLE_TIER_LABELS[char.roleTier],
          badge: char.isDraft ? '草稿' : ROLE_TIER_LABELS[char.roleTier],
          icon: Users,
          keywords: `${char.name} ${aliases.join(' ')} ${ROLE_TIER_LABELS[char.roleTier]}`,
          onSelect: () => {
            closePalette();
            selectCharacter(char.id);
            setCodexSubTab('cards');
            setActiveView('codex');
          }
        });
      }

      for (const lore of bookState.loreEntries) {
        const keys = parseStringArray(lore.keysJson);
        items.push({
          id: `lore-${lore.id}`,
          group: '世界书',
          title: lore.title,
          subtitle: keys.length > 0 ? `触发词：${keys.join('、')}` : LORE_CATEGORY_LABELS[lore.category],
          badge: LORE_CATEGORY_LABELS[lore.category],
          icon: BookMarked,
          keywords: `${lore.title} ${keys.join(' ')} ${LORE_CATEGORY_LABELS[lore.category]}`,
          onSelect: () => {
            closePalette();
            setCodexSubTab('lore');
            setFocusLoreId(lore.id);
            setActiveView('codex');
          }
        });
      }
    }

    return items;
  }, [
    bookState,
    theme,
    toggleTheme,
    setActiveView,
    setShowBookModal,
    setShowExportModal,
    setCodexSubTab,
    setFocusLoreId,
    triggerFocusReplan,
    bumpBackupsRevision,
    setCommandPaletteMode,
    selectVolume,
    selectChapter,
    selectCharacter,
    pushToast
  ]);

  const filteredItems = useMemo<PaletteItem[]>(() => {
    const q = jumpQuery.trim().toLowerCase();
    if (!q) {
      const groupCounts = new Map<PaletteItem['group'], number>();
      const caps: Record<PaletteItem['group'], number> = {
        命令: 12,
        章节: 6,
        角色: 6,
        世界书: 6
      };
      return allItems.filter((item) => {
        const c = groupCounts.get(item.group) ?? 0;
        if (c >= caps[item.group]) return false;
        groupCounts.set(item.group, c + 1);
        return true;
      });
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    return allItems
      .filter((item) => {
        const hay = `${item.title} ${item.subtitle ?? ''} ${item.keywords} ${item.group}`.toLowerCase();
        return tokens.every((tok) => hay.includes(tok));
      })
      .slice(0, 40);
  }, [allItems, jumpQuery]);

  useEffect(() => {
    setActiveIndex(0);
  }, [jumpQuery, mode]);

  useEffect(() => {
    if (showCommandPalette && mode === 'jump') {
      activeJumpItemRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, showCommandPalette, mode]);

  if (!showCommandPalette) {
    return null;
  }

  const handleJumpKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
      return;
    }
    if (filteredItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filteredItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const target = filteredItems[Math.min(activeIndex, filteredItems.length - 1)];
      if (target) {
        void target.onSelect();
      }
    }
  };

  const groupedJump = (() => {
    const groups: Array<{ label: PaletteItem['group']; items: Array<{ item: PaletteItem; flatIdx: number }> }> = [];
    const indexByGroup = new Map<PaletteItem['group'], number>();
    filteredItems.forEach((item, flatIdx) => {
      let gIdx = indexByGroup.get(item.group);
      if (gIdx === undefined) {
        gIdx = groups.length;
        indexByGroup.set(item.group, gIdx);
        groups.push({ label: item.group, items: [] });
      }
      groups[gIdx]!.items.push({ item, flatIdx });
    });
    return groups;
  })();

  return (
    <div
      className="animate-nf-backdrop fixed inset-0 z-50 flex items-start justify-center px-4 pt-[9vh]"
      style={{ background: 'var(--backdrop-scrim)' }}
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板与跨章查找替换"
      data-testid="command-palette-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          closePalette();
        }
      }}
    >
      <div
        className="nf-panel animate-nf-modal flex max-h-[78vh] w-full max-w-[680px] flex-col overflow-hidden"
        style={{
          background: 'var(--bg-surface-elevated)',
          boxShadow: 'var(--shadow-float)'
        }}
      >
        <div
          className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5"
          style={{ borderColor: 'var(--border-subtle)', background: 'var(--bg-rail)' }}
        >
          <div className="flex items-center gap-1 rounded-md p-0.5" style={{ background: 'var(--bg-surface)' }}>
            <button
              type="button"
              onClick={() => setCommandPaletteMode('jump')}
              data-testid="palette-tab-jump"
              className="inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium transition-colors"
              style={{
                background: mode === 'jump' ? 'var(--bg-surface-active)' : 'transparent',
                color: mode === 'jump' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              <Search size={12.5} />
              跳转与命令
            </button>
            <button
              type="button"
              disabled={!activeBookId}
              onClick={() => setCommandPaletteMode('replace')}
              data-testid="palette-tab-replace"
              className="inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-40"
              style={{
                background: mode === 'replace' ? 'var(--bg-surface-active)' : 'transparent',
                color: mode === 'replace' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              <Replace size={12.5} />
              跨章查找替换
            </button>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-mono-data hidden text-[10px] sm:inline" style={{ color: 'var(--text-muted)' }}>
              ESC 关闭
            </span>
            <button
              type="button"
              onClick={closePalette}
              className="nf-btn-ghost inline-flex h-6 w-6 items-center justify-center"
              aria-label="关闭命令面板"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {mode === 'jump' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="border-b px-3.5 py-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="flex items-center gap-2.5">
                <Search size={15} style={{ color: 'var(--text-muted)' }} className="shrink-0" />
                <input
                  ref={jumpInputRef}
                  value={jumpQuery}
                  onChange={(e) => setJumpQuery(e.target.value)}
                  onKeyDown={handleJumpKeyDown}
                  data-testid="palette-jump-input"
                  placeholder="搜索章节、角色、世界书词条或命令（如：导出、重规划、主题、备份）…"
                  className="w-full bg-transparent text-[13.5px] outline-none placeholder:text-[var(--text-muted)]"
                  style={{ color: 'var(--text-primary)' }}
                />
                {jumpQuery && (
                  <button
                    type="button"
                    onClick={() => setJumpQuery('')}
                    className="nf-btn-ghost px-1.5 py-0.5 text-[10.5px]"
                  >
                    清空
                  </button>
                )}
              </div>
            </div>

            <div className="pane-scroll min-h-[160px] flex-1 overflow-y-auto px-2 py-2">
              {groupedJump.length === 0 ? (
                <div className="py-10 text-center text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                  未找到匹配的命令、章节、角色或词条
                </div>
              ) : (
                groupedJump.map((group) => (
                  <div key={group.label} className="mb-2 last:mb-0">
                    <div
                      className="px-2.5 pb-1 pt-1.5 text-[10.5px] font-medium tracking-wide"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {group.label}
                    </div>
                    {group.items.map(({ item, flatIdx }) => {
                      const Icon = item.icon;
                      const isActive = flatIdx === activeIndex;
                      return (
                        <button
                          key={item.id}
                          ref={isActive ? activeJumpItemRef : undefined}
                          type="button"
                          onMouseEnter={() => setActiveIndex(flatIdx)}
                          onClick={() => void item.onSelect()}
                          data-testid={`palette-item-${item.id}`}
                          className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors"
                          style={{
                            background: isActive ? 'var(--bg-surface-active)' : 'transparent',
                            color: 'var(--text-primary)'
                          }}
                        >
                          <Icon
                            size={14}
                            strokeWidth={1.6}
                            className="shrink-0"
                            style={{ color: isActive ? 'var(--mark-warm)' : 'var(--text-muted)' }}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[12.5px] font-medium">{item.title}</div>
                            {item.subtitle && (
                              <div className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {item.subtitle}
                              </div>
                            )}
                          </div>
                          {item.badge && (
                            <span
                              className="font-mono-data shrink-0 rounded px-1.5 py-0.5 text-[10px]"
                              style={{
                                background: 'var(--bg-rail)',
                                color: 'var(--text-secondary)'
                              }}
                            >
                              {item.badge}
                            </span>
                          )}
                          <ArrowRight
                            size={12}
                            className="shrink-0 transition-opacity"
                            style={{
                              opacity: isActive ? 0.8 : 0,
                              color: 'var(--text-muted)'
                            }}
                          />
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {mode === 'replace' && <CommandPaletteReplacePane onClose={closePalette} />}
      </div>
    </div>
  );
}
