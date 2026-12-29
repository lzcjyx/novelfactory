import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Download,
  Heart,
  Package,
  Plus,
  Save,
  Shield,
  Trash2,
  Upload,
  UserCircle2
} from 'lucide-react';
import type { CharacterSnapshotRecord, RoleTier } from '@shared/types/domain';
import { Badge, RoleTierBadge } from '@renderer/components/Badge';
import {
  CharacterAvatarPortraitBar,
  CharacterTraitsBeliefsEditor
} from './CharacterStateAndAvatarPanel';
import {
  triggerBase64Download,
  triggerTextDownload,
  uint8ArrayToBase64
} from '@renderer/components/download';
import { useAppStore } from '@renderer/stores/useAppStore';
import { useWorkspaceStore } from '@renderer/stores/useWorkspaceStore';
import {
  EMPTY_CHAPTERS,
  EMPTY_CHARACTERS
} from '@renderer/lib/emptyBookArrays';
import { getApi } from '@renderer/lib/ipc';
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';

interface ParsedV2CardFields {
  description: string;
  personality: string;
  scenario: string;
  mesExample: string;
  firstMes: string;
}

function parseV2Fields(raw: string): ParsedV2CardFields {
  try {
    const obj = JSON.parse(raw) as { data?: Record<string, unknown> };
    const data = obj?.data ?? {};
    return {
      description: typeof data.description === 'string' ? data.description : '',
      personality: typeof data.personality === 'string' ? data.personality : '',
      scenario: typeof data.scenario === 'string' ? data.scenario : '',
      mesExample: typeof data.mes_example === 'string' ? data.mes_example : '',
      firstMes: typeof data.first_mes === 'string' ? data.first_mes : ''
    };
  } catch {
    return { description: '', personality: '', scenario: '', mesExample: '', firstMes: '' };
  }
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function CharacterCardsTab() {
  const pushToast = useAppStore((s) => s.pushToast);

  const bookId = useWorkspaceStore((s) => s.bookState?.book.id ?? null);
  const characters = useWorkspaceStore((s) => s.bookState?.characters ?? EMPTY_CHARACTERS);
  const chapters = useWorkspaceStore((s) => s.bookState?.chapters ?? EMPTY_CHAPTERS);
  const timelineCount = useWorkspaceStore((s) => s.bookState?.timelineEvents.length ?? 0);
  const selectedCharacterId = useWorkspaceStore((s) => s.selectedCharacterId);
  const selectCharacter = useWorkspaceStore((s) => s.selectCharacter);
  const refreshActiveBook = useWorkspaceStore((s) => s.refreshActiveBook);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [subTab, setSubTab] = useState<'static' | 'timeline'>('static');
  const [listFilter, setListFilter] = useState<'all' | 'draft'>('all');
  const [confirmDeleteDraft, setConfirmDeleteDraft] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const [editId, setEditId] = useState<string | undefined>(undefined);
  const [name, setName] = useState('');
  const [aliasesText, setAliasesText] = useState('');
  const [roleTier, setRoleTier] = useState<RoleTier>('supporting');
  const [description, setDescription] = useState('');
  const [personality, setPersonality] = useState('');
  const [scenario, setScenario] = useState('');
  const [mesExample, setMesExample] = useState('');
  const [isBusy, setIsBusy] = useState(false);

  const [snapshots, setSnapshots] = useState<CharacterSnapshotRecord[]>([]);
  const [sliderChapter, setSliderChapter] = useState(1);

  const activeChar = useMemo(
    () => characters.find((c) => c.id === selectedCharacterId) ?? null,
    [characters, selectedCharacterId]
  );

  const draftCount = useMemo(
    () => characters.filter((c) => c.isDraft).length,
    [characters]
  );

  useEffect(() => {
    if (draftCount === 0 && listFilter === 'draft') {
      setListFilter('all');
    }
  }, [draftCount, listFilter]);

  const visibleCharacters = useMemo(() => {
    if (listFilter === 'draft' && draftCount > 0) {
      return characters.filter((c) => c.isDraft);
    }
    return characters;
  }, [characters, listFilter, draftCount]);

  const maxChapter = useMemo(() => {
    const chMax = chapters.length > 0 ? Math.max(...chapters.map((c) => c.chapterIndex)) : 1;
    const snapMax =
      snapshots.length > 0 ? Math.max(...snapshots.map((s) => s.effectiveChapterIndex)) : 0;
    return Math.max(1, chMax, snapMax);
  }, [chapters, snapshots]);

  const snapshotRefreshKey = `${timelineCount}-${chapters.reduce((acc, c) => acc + c.updatedAt, 0)}`;

  useEffect(() => {
    if (!activeChar) {
      setEditId(undefined);
      setName('');
      setAliasesText('');
      setRoleTier('supporting');
      setDescription('');
      setPersonality('');
      setScenario('');
      setMesExample('');
      setSnapshots([]);
      return;
    }
    setEditId(activeChar.id);
    setConfirmDeleteDraft(false);
    setName(activeChar.name);
    setAliasesText(parseJsonArray<string>(activeChar.aliasesJson).join(', '));
    setRoleTier(activeChar.roleTier);
    const fields = parseV2Fields(activeChar.coreCardV2Json);
    setDescription(fields.description);
    setPersonality(fields.personality);
    setScenario(fields.scenario);
    setMesExample(fields.mesExample);

    if (!bookId) return;
    let cancelled = false;
    void getApi()
      .getCharacterSnapshots({ bookId, characterId: activeChar.id })
      .then((list) => {
        if (cancelled) return;
        setSnapshots(list);
        const highest =
          list.length > 0 ? Math.max(...list.map((s) => s.effectiveChapterIndex)) : 1;
        setSliderChapter(Math.max(1, highest));
      })
      .catch(() => {
        if (!cancelled) setSnapshots([]);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChar?.id, activeChar?.updatedAt, bookId, snapshotRefreshKey]);

  const effectiveSnapshot = useMemo(() => {
    const candidates = snapshots
      .filter((s) => s.effectiveChapterIndex <= sliderChapter)
      .sort((a, b) => b.effectiveChapterIndex - a.effectiveChapterIndex);
    return candidates[0] ?? null;
  }, [snapshots, sliderChapter]);

  const charNameMap = useMemo(
    () => new Map(characters.map((c) => [c.id, c.name])),
    [characters]
  );

  if (!bookId) return null;

  const handleSaveCard = async () => {
    if (!name.trim()) {
      pushToast('warn', '角色名称不能为空');
      return;
    }
    setIsBusy(true);
    try {
      const aliases = aliasesText
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const baseCard = (() => {
        try {
          const parsed = activeChar
            ? (JSON.parse(activeChar.coreCardV2Json) as { data?: Record<string, unknown> })
            : null;
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      })();
      const baseData =
        baseCard.data && typeof baseCard.data === 'object' ? baseCard.data : {};
      const nextCard = {
        ...baseCard,
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
          ...baseData,
          name: name.trim(),
          description,
          personality,
          scenario,
          mes_example: mesExample,
          extensions: {
            ...((baseData.extensions as Record<string, unknown>) ?? {}),
            novelFactory: {
              ...(((baseData.extensions as Record<string, unknown>)?.novelFactory as Record<string, unknown>) ?? {}),
              aliases,
              roleTier
            }
          }
        }
      };

      const saved = await getApi().upsertCharacter({
        bookId,
        id: editId,
        name: name.trim(),
        aliasesJson: JSON.stringify(aliases),
        roleTier,
        coreCardV2Json: JSON.stringify(nextCard),
        arcPlanJson: activeChar?.arcPlanJson ?? '{}',
        isActive: true,
        isDraft: activeChar?.isDraft ?? false,
        sourceChapterIndex: activeChar?.sourceChapterIndex ?? null
      });
      await refreshActiveBook();
      selectCharacter(saved.id);
      pushToast('ok', `已保存角色卡${formatCornerQuotedTitle(saved.name)}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handlePromoteDraft = async () => {
    if (!activeChar || !activeChar.isDraft) return;
    setIsBusy(true);
    try {
      const promoted = await getApi().promoteCharacterDraft({
        bookId,
        characterId: activeChar.id
      });
      await refreshActiveBook();
      selectCharacter(promoted.id);
      pushToast('ok', `角色${formatCornerQuotedTitle(promoted.name)}已确认为正式角色卡`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteDraft = async () => {
    if (!activeChar || !activeChar.isDraft) return;
    setIsBusy(true);
    try {
      const deletedName = activeChar.name;
      await getApi().deleteCharacterDraft({
        bookId,
        characterId: activeChar.id
      });
      setConfirmDeleteDraft(false);
      setSubTab('static');
      selectCharacter(null);
      await refreshActiveBook();
      pushToast('ok', `已删除草稿角色卡${formatCornerQuotedTitle(deletedName)}`);
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleImportFile = async (file: File) => {
    setIsBusy(true);
    try {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.charx')) {
        const buffer = await file.arrayBuffer();
        const base64 = uint8ArrayToBase64(new Uint8Array(buffer));
        const res = await getApi().importCharacterCharx({ bookId, base64 });
        await refreshActiveBook();
        selectCharacter(res.character.id);
        pushToast(
          'ok',
          `已导入 CharX 角色卡${formatCornerQuotedTitle(res.character.name)}（同步 ${res.importedLoreCount} 条私有世界书${res.hasAvatar ? ' · 含头像' : ''}）`
        );
      } else if (lower.endsWith('.png')) {
        const buffer = await file.arrayBuffer();
        const pngBase64 = uint8ArrayToBase64(new Uint8Array(buffer));
        const res = await getApi().importCharacterV2Png({ bookId, pngBase64 });
        await refreshActiveBook();
        selectCharacter(res.character.id);
        pushToast(
          'ok',
          `已导入 V2 PNG 角色卡${formatCornerQuotedTitle(res.character.name)}（同步 ${res.importedLoreCount} 条私有世界书）`
        );
      } else if (lower.endsWith('.json')) {
        const jsonText = await file.text();
        let isV3 = false;
        try {
          const parsed = JSON.parse(jsonText) as { spec?: unknown };
          isV3 = parsed?.spec === 'chara_card_v3';
        } catch {
          isV3 = false;
        }
        const res = isV3
          ? await getApi().importCharacterV3Json({ bookId, rawJson: jsonText })
          : await getApi().importCharacterV2Json({ bookId, jsonText });
        await refreshActiveBook();
        selectCharacter(res.character.id);
        pushToast(
          'ok',
          `已导入 ${isV3 ? 'CCv3' : 'V2'} JSON 角色卡${formatCornerQuotedTitle(res.character.name)}（同步 ${res.importedLoreCount} 条私有世界书）`
        );
      } else {
        pushToast('warn', '仅支持导入 SillyTavern .png / .json / .charx 角色卡文件');
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleExport = async (kind: 'png' | 'json' | 'v3' | 'charx') => {
    if (!activeChar) return;
    setIsBusy(true);
    try {
      const asOfChapterIndex = subTab === 'timeline' ? sliderChapter + 1 : undefined;
      if (kind === 'charx') {
        const res = await getApi().exportCharacterCharx({
          bookId,
          characterId: activeChar.id,
          includeWorldBook: true
        });
        triggerBase64Download(res.base64, res.suggestedFileName, 'application/zip');
        pushToast('ok', `已导出${formatCornerQuotedTitle(activeChar.name)} CharX (.charx) 归档`);
      } else if (kind === 'png') {
        const res = await getApi().exportCharacterV2Png({
          bookId,
          characterId: activeChar.id,
          asOfChapterIndex
        });
        triggerBase64Download(res.pngBase64, `${activeChar.name}-v2.png`, 'image/png');
        pushToast('ok', `已导出${formatCornerQuotedTitle(activeChar.name)} V2 PNG 角色卡`);
      } else if (kind === 'v3') {
        const res = await getApi().exportCharacterV3Json({
          bookId,
          characterId: activeChar.id,
          includeWorldBook: true
        });
        triggerTextDownload(res.json, res.suggestedFileName);
        pushToast('ok', `已导出${formatCornerQuotedTitle(activeChar.name)} CCv3 JSON 角色卡`);
      } else {
        const res = await getApi().exportCharacterV2Json({
          bookId,
          characterId: activeChar.id,
          asOfChapterIndex
        });
        triggerTextDownload(res.jsonText, `${activeChar.name}-v2.json`);
        pushToast('ok', `已导出${formatCornerQuotedTitle(activeChar.name)} V2 JSON 角色卡`);
      }
    } catch (error) {
      pushToast('danger', error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="grid min-h-[32rem] gap-6 lg:grid-cols-[248px_1fr]">
      {/* Left Character List */}
      <div className="flex flex-col space-y-3">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            const file = e.dataTransfer.files[0];
            if (file) void handleImportFile(file);
          }}
          className="rounded-lg border border-dashed p-3.5 text-center transition-colors"
          style={{
            borderColor: isDragging ? 'var(--mark-warm)' : 'var(--border-strong)',
            background: isDragging ? 'var(--bg-surface-hover)' : 'transparent'
          }}
          data-testid="chara-card-dropzone"
        >
          <Upload size={15} className="mx-auto mb-1" style={{ color: 'var(--text-muted)' }} />
          <p className="text-[12px] font-medium">拖入 V2/V3 PNG / JSON / CharX</p>
          <p className="mt-0.5 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
            自动解析 tEXt(chara) 与私有词条
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.json,.charx"
            data-testid="chara-card-file-input"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImportFile(file);
            }}
          />
          <button
            type="button"
            disabled={isBusy}
            onClick={() => fileInputRef.current?.click()}
            className="nf-btn-secondary mt-2 px-2.5 py-1 text-[11px]"
          >
            选择文件导入
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            selectCharacter(null);
            setEditId(undefined);
            setName('');
            setAliasesText('');
            setRoleTier('supporting');
            setDescription('');
            setPersonality('');
            setScenario('');
            setMesExample('');
            setSubTab('static');
          }}
          className="nf-btn-ghost inline-flex w-full items-center justify-center gap-1.5 border py-1.5 text-xs"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <Plus size={13} />
          新建空白角色卡
        </button>

        {draftCount > 0 && (
          <div className="flex items-center gap-1 rounded-md p-0.5" style={{ background: 'var(--bg-rail)' }}>
            <button
              type="button"
              onClick={() => setListFilter('all')}
              className="flex-1 rounded-[5px] px-2 py-1 text-[11px] font-medium transition-colors"
              style={{
                background: listFilter === 'all' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: listFilter === 'all' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              全部 ({characters.length})
            </button>
            <button
              type="button"
              onClick={() => setListFilter('draft')}
              data-testid="filter-draft-chars-btn"
              className="flex-1 rounded-[5px] px-2 py-1 text-[11px] font-medium transition-colors"
              style={{
                background: listFilter === 'draft' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: listFilter === 'draft' ? 'var(--status-warn)' : 'var(--text-muted)'
              }}
            >
              草稿 ({draftCount})
            </button>
          </div>
        )}

        <div className="flex-1 space-y-0.5 overflow-y-auto">
          {visibleCharacters.length === 0 ? (
            <p className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {listFilter === 'draft' ? '暂无待确认草稿角色' : '暂无角色，可导入 V2 卡或新建'}
            </p>
          ) : (
            visibleCharacters.map((ch) => {
              const active = ch.id === selectedCharacterId;
              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => selectCharacter(ch.id)}
                  data-testid={`codex-char-${ch.name}`}
                  className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-surface-hover)]"
                  style={{
                    background: active ? 'var(--bg-surface-active)' : undefined
                  }}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <UserCircle2
                      size={15}
                      strokeWidth={1.6}
                      style={{ color: active ? 'var(--mark-warm)' : 'var(--text-muted)' }}
                    />
                    <span className="truncate text-[12.5px] font-medium">{ch.name}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {ch.isDraft && <Badge tone="warn">草稿</Badge>}
                    <RoleTierBadge tier={ch.roleTier} />
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Dual-Tab Card Editor */}
      <div
        className="flex flex-col border-t pt-4 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div
          className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b pb-2.5"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex gap-1 rounded-md p-0.5" style={{ background: 'var(--bg-rail)' }}>
            <button
              type="button"
              onClick={() => setSubTab('static')}
              className="rounded-[5px] px-3 py-1 text-[11.5px] font-medium transition-colors"
              style={{
                background: subTab === 'static' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: subTab === 'static' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              静态 V2 核心卡
            </button>
            <button
              type="button"
              onClick={() => setSubTab('timeline')}
              disabled={!activeChar}
              data-testid="char-timeline-tab"
              className="inline-flex items-center gap-1.5 rounded-[5px] px-3 py-1 text-[11.5px] font-medium transition-colors disabled:opacity-40"
              style={{
                background: subTab === 'timeline' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: subTab === 'timeline' ? 'var(--text-primary)' : 'var(--text-muted)'
              }}
            >
              <Clock size={12} />
              章节演化时间滑块 ({snapshots.length})
            </button>
          </div>

          {activeChar && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleExport('json')}
                data-testid="export-char-json-btn"
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <Download size={11} />
                导出 JSON
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleExport('v3')}
                data-testid="export-char-v3-btn"
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <Download size={11} />
                CCv3 JSON
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleExport('charx')}
                data-testid="export-char-charx-btn"
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <Package size={11} />
                CharX
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleExport('png')}
                data-testid="export-char-png-btn"
                className="nf-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <Download size={11} />
                导出 PNG
              </button>
            </div>
          )}
        </div>

        {activeChar?.isDraft && (
          <div
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-xs"
            style={{
              borderColor: 'color-mix(in srgb, var(--status-warn) 34%, transparent)',
              background: 'var(--status-warn-soft)'
            }}
            data-testid="draft-char-banner"
          >
            <div style={{ color: 'var(--text-primary)' }}>
              <span className="font-semibold" style={{ color: 'var(--status-warn)' }}>
                自动提取草稿卡
              </span>
              <span className="ml-2" style={{ color: 'var(--text-secondary)' }}>
                {activeChar.sourceChapterIndex
                  ? `源自第 ${activeChar.sourceChapterIndex} 章定稿抽取，可补充人设后转正或删除。`
                  : '由章节抽取生成，可补充人设后转正或删除。'}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {confirmDeleteDraft ? (
                <>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleDeleteDraft()}
                    data-testid="confirm-delete-draft-char-btn"
                    className="nf-btn-danger px-2.5 py-1 text-[11px]"
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setConfirmDeleteDraft(false)}
                    className="nf-btn-ghost px-2 py-1 text-[11px]"
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setConfirmDeleteDraft(true)}
                  data-testid="delete-draft-char-btn"
                  className="nf-btn-danger inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
                >
                  <Trash2 size={11} />
                  删除草稿
                </button>
              )}
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handlePromoteDraft()}
                data-testid="promote-draft-char-btn"
                className="nf-btn-ok inline-flex items-center gap-1 px-2.5 py-1 text-[11px]"
              >
                <CheckCircle2 size={11} />
                确认转正
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto">
          {subTab === 'static' ? (
            <div className="space-y-4">
              {activeChar && (
                <CharacterAvatarPortraitBar
                  bookId={bookId}
                  character={activeChar}
                  onUpdated={refreshActiveBook}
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
                  onClick={() => void handleSaveCard()}
                  className="nf-btn-primary inline-flex items-center gap-1.5 px-4 py-1.5 text-[12.5px]"
                >
                  <Save size={13} />
                  保存静态角色卡
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <div
                className="space-y-2.5 border-b pb-4"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-[12.5px] font-medium">
                    预览截至第{' '}
                    <span className="font-mono-data font-semibold" style={{ color: 'var(--mark-warm)' }}>
                      {sliderChapter}
                    </span>{' '}
                    章末的角色状态
                  </span>
                  <span className="font-mono-data text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    第 0 — {maxChapter} 章
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={maxChapter}
                  value={sliderChapter}
                  onChange={(e) => setSliderChapter(Number(e.target.value))}
                  className="nf-range w-full"
                  data-testid="char-snapshot-slider"
                />
              </div>

              {!effectiveSnapshot ? (
                <p className="py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                  截至第 {sliderChapter} 章暂无动态状态快照。可在下方手动登记持久伤残或非对称认知创建快照。
                </p>
              ) : (
                <div className="space-y-5">
                  <div className="grid gap-4 sm:grid-cols-4">
                    <div>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>生效章节</div>
                      <div className="font-mono-data mt-0.5 text-[13.5px] font-semibold">
                        第 {effectiveSnapshot.effectiveChapterIndex} 章
                      </div>
                    </div>
                    <div>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>所在地点</div>
                      <div className="mt-0.5 text-[13.5px] font-medium">
                        {effectiveSnapshot.location || '未知'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>境界 / 战力</div>
                      <div className="mt-0.5 text-[13.5px] font-medium" style={{ color: 'var(--mark-warm)' }}>
                        {effectiveSnapshot.powerRealm || '未设定'}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>生命状态</div>
                      <div className="mt-1">
                        <Badge tone={effectiveSnapshot.isAlive ? 'ok' : 'danger'} dot>
                          {effectiveSnapshot.isAlive ? '存活' : '死亡'}
                        </Badge>
                      </div>
                    </div>
                  </div>

                  {effectiveSnapshot.physicalMentalStatus && (
                    <div
                      className="border-t pt-3 text-[12.5px]"
                      style={{ borderColor: 'var(--border-subtle)' }}
                    >
                      <span style={{ color: 'var(--text-muted)' }}>伤势 / 情绪：</span>
                      {effectiveSnapshot.physicalMentalStatus}
                    </div>
                  )}

                  <div
                    className="grid gap-5 border-t pt-4 md:grid-cols-2"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="space-y-2">
                      <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                        <Package size={13} style={{ color: 'var(--text-muted)' }} />
                        持有道具 / 线索
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {parseJsonArray<string>(effectiveSnapshot.inventoryJson).length === 0 ? (
                          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>无</span>
                        ) : (
                          parseJsonArray<string>(effectiveSnapshot.inventoryJson).map((item) => (
                            <Badge key={item} tone="neutral">{item}</Badge>
                          ))
                        )}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                        <Shield size={13} style={{ color: 'var(--status-info)' }} />
                        已获知情报
                      </div>
                      <ul className="space-y-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                        {parseJsonArray<string>(effectiveSnapshot.knownSecretsJson).length === 0 ? (
                          <li style={{ color: 'var(--text-muted)' }}>暂无秘密记录</li>
                        ) : (
                          parseJsonArray<string>(effectiveSnapshot.knownSecretsJson).map((sec) => (
                            <li key={sec}>· {sec}</li>
                          ))
                        )}
                      </ul>
                    </div>
                  </div>

                  <div
                    className="space-y-2 border-t pt-4"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                      <Heart size={13} style={{ color: 'var(--status-danger)' }} />
                      当前关系态度
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {(() => {
                        const rels = parseJsonArray<{
                          targetId: string;
                          attitudeScore: number;
                          label: string;
                          note: string;
                        }>(effectiveSnapshot.relationshipsJson);
                        if (rels.length === 0) {
                          return (
                            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                              暂无关系记录
                            </span>
                          );
                        }
                        return rels.map((rel) => (
                          <div
                            key={rel.targetId}
                            className="flex items-center justify-between border-b py-2 text-[12px]"
                            style={{ borderColor: 'var(--border-subtle)' }}
                          >
                            <div>
                              <div className="font-medium">
                                {charNameMap.get(rel.targetId) ?? rel.targetId} · {rel.label}
                              </div>
                              {rel.note && (
                                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  {rel.note}
                                </div>
                              )}
                            </div>
                            <Badge
                              tone={
                                rel.attitudeScore >= 20
                                  ? 'ok'
                                  : rel.attitudeScore <= -20
                                    ? 'danger'
                                    : 'neutral'
                              }
                            >
                              {rel.attitudeScore >= 0 ? `+${rel.attitudeScore}` : rel.attitudeScore}
                            </Badge>
                          </div>
                        ));
                      })()}
                    </div>
                  </div>
                </div>
              )}

              {activeChar && (
                <CharacterTraitsBeliefsEditor
                  bookId={bookId}
                  characterId={activeChar.id}
                  chapterIndex={sliderChapter}
                  snapshot={effectiveSnapshot}
                  onSaved={(updated) => {
                    setSnapshots((prev) => {
                      const idx = prev.findIndex((s) => s.id === updated.id);
                      if (idx >= 0) {
                        const next = [...prev];
                        next[idx] = updated;
                        return next;
                      }
                      return [...prev, updated].sort(
                        (a, b) => a.effectiveChapterIndex - b.effectiveChapterIndex
                      );
                    });
                  }}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
