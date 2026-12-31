import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort } from '@main/domain/ports';
import type { StateExtraction } from '@shared/contracts/pipeline';
import type { CharacterDynamicState, UniqueItemRecord } from '@shared/types/domain';

type Event = {
  chapterIndex: number;
  holderId: string | null;
  action?: string;
  location?: string;
  description?: string;
  sourceChapterId?: string;
  evidenceQuote?: string;
};

type Change = StateExtraction['character_deltas'][number]['unique_item_transfers'][number];

function historyOf(item: UniqueItemRecord): Event[] | null {
  try {
    const rows = JSON.parse(item.holderHistoryJson || '[]') as Event[];
    if (!Array.isArray(rows) || !rows.every((r) => r && Number.isInteger(r.chapterIndex) &&
      r.chapterIndex >= 0 && (r.holderId === null || typeof r.holderId === 'string') &&
      (r.location === undefined || typeof r.location === 'string') &&
      (r.description === undefined || typeof r.description === 'string'))) return null;
    return rows.sort((a, b) => a.chapterIndex - b.chapterIndex);
  } catch {
    return null;
  }
}

/** A current row is not evidence of who held the item before a past chapter. */
export function itemsBeforeChapter(items: readonly UniqueItemRecord[], chapterIndex: number): UniqueItemRecord[] {
  return items.flatMap((item) => {
    if (!item.isUnique) return [];
    if (item.lastChapterIndex < chapterIndex) return [item];
    const prior = historyOf(item)?.filter((row) => row.chapterIndex < chapterIndex);
    const last = prior?.at(-1);
    if (!last) return [];
    return [{ ...item, currentHolderId: last.holderId, lastChapterIndex: last.chapterIndex,
      description: last.description ?? '', location: last.location ?? '', holderHistoryJson: JSON.stringify(prior) }];
  });
}

interface ItemChange extends Change {
  actorId: string;
  location: string | null;
}

/** Do not feed a stale inventory entry back as a second holder. Never alter the saved snapshot. */
export function visibleInventory(snap: CharacterDynamicState, priorItems: readonly UniqueItemRecord[]) {
  return snap.inventory.filter((name) => !priorItems.some((item) =>
    item.name === name && item.currentHolderId && item.currentHolderId !== snap.characterId &&
    item.lastChapterIndex >= snap.effectiveChapterIndex));
}

const handoffVerb = /递给|交给|还给|塞给|转交|托付|送给|抛给|扔给|转让|递到|交到|塞进|推到|接过|接住|夺过|抢过/u;
const acquireVerb = /拿起|拿到|取出|取走|拾起|捡起|抄起|收下|收到|收起|得到|接手|买下|夺回|偷走|揣进|握住|抓住/u;
const loseVerb = /丢失|丢下|丢了|失去|遗失|落下|掉落|扔掉|抛下|放下|毁掉|销毁|被抢|被夺|被盗/u;

function actionEvidence(prose: string, name: string, change: ItemChange, actor: string): string | null {
  const matches = (text: string) => text.includes(name) &&
    !/并未|没有|不曾|拒绝|想要|准备|试图|打算|假如|如果|[？?]/u.test(text) &&
    (handoffVerb.test(text) || (change.action === 'acquire' && acquireVerb.test(text)) ||
      (change.action === 'lose' && loseVerb.test(text)));
  const quote = change.evidence_quote;
  if (quote) return quote.length <= 240 && prose.includes(quote) && matches(quote) ? quote : null;
  // Older extractors have no quote field. Only accept one unambiguous named action.
  const lines = prose.split(/(?<=[。！？；])|[\r\n]+/u).map((line) => line.trim())
    .filter((line) => actor && line.startsWith(actor) && line.length <= 240 && matches(line));
  return lines.length === 1 ? lines[0]! : null;
}

/** Commit one chapter-end state per item. Run inside the caller's existing extraction transaction. */
export function commitItemChanges(params: {
  repo: BookRepositoryPort;
  chapterIndex: number;
  chapterId: string;
  prose: string;
  deltas: StateExtraction['character_deltas'];
  resolveCharId: (id: string) => string | null;
  skipped: string[];
}): void {
  const { repo, chapterIndex, chapterId, prose, resolveCharId, skipped } = params;
  if (!repo.listUniqueItems || !repo.upsertUniqueItem) return;
  const groups = new Map<string, ItemChange[]>();
  for (const delta of params.deltas) {
    const actorId = resolveCharId(delta.character_id);
    if (!actorId) continue;
    for (const change of delta.unique_item_transfers ?? []) {
      const name = change.item_name.trim();
      if (!name) continue;
      const group = groups.get(name) ?? [];
      group.push({ ...change, actorId, location: delta.location });
      groups.set(name, group);
    }
  }
  const items = repo.listUniqueItems();
  // A revised chapter can remove its earlier handoff. Revert only our own quote-backed
  // event, never a manual entry, and never discard subsequent chapter states.
  for (const item of items) {
    if (!item.isUnique || groups.has(item.name) || !item.holderHistoryJson.includes(chapterId)) continue;
    const history = historyOf(item);
    if (!history) continue;
    const stale = history.find((e) => e.chapterIndex === chapterIndex && e.sourceChapterId === chapterId &&
      e.evidenceQuote && !prose.includes(e.evidenceQuote));
    if (!stale) continue;
    const remaining = history.filter((e) => e !== stale);
    const last = remaining.at(-1);
    if (item.lastChapterIndex > chapterIndex) {
      repo.upsertUniqueItem({ ...item, holderHistoryJson: JSON.stringify(remaining) });
    } else if (item.lastChapterIndex === chapterIndex && item.currentHolderId === stale.holderId &&
        item.location === stale.location && item.description === stale.description) {
      repo.upsertUniqueItem({ ...item, holderHistoryJson: JSON.stringify(remaining),
        currentHolderId: last?.holderId ?? null, location: last?.location ?? '',
        description: last?.description ?? '', lastChapterIndex: last?.chapterIndex ?? chapterIndex });
    }
  }
  for (const [name, group] of groups) {
    const matches = items.filter((item) => item.name.trim() === name);
    const found = matches[0];
    const history = found ? historyOf(found) : [];
    if (!history || matches.length > 1 || (found && !found.isUnique)) {
      skipped.push('道具「' + name + '」历史不可解析或名称不唯一，保留原账本');
      continue;
    }
    // Capture the pre-existing manual/legacy state before overwriting the current row.
    if (found && found.lastChapterIndex < chapterIndex && history.at(-1)?.chapterIndex !== found.lastChapterIndex) {
      history.push({ chapterIndex: found.lastChapterIndex, holderId: found.currentHolderId,
        location: found.location, description: found.description, action: 'baseline' });
    }
    const before = history.filter((e) => e.chapterIndex < chapterIndex).at(-1);
    let holder = before?.holderId ?? null;
    let location = before?.location ?? '';
    let description = before?.description ?? '';
    let last: ItemChange | undefined;
    // The extractor groups by character, not by time. Prefer the order of verifiable quotes.
    const position = (c: ItemChange) => c.evidence_quote ? prose.indexOf(c.evidence_quote) : Number.MAX_SAFE_INTEGER;
    group.sort((a, b) => position(a) - position(b) || Number(a.action === 'acquire') - Number(b.action === 'acquire'));
    for (const change of group) {
      const { action, actorId } = change;
      const quote = actionEvidence(prose, name, change, repo.getCharacter(actorId)?.name ?? '');
      if (!quote) {
        skipped.push('道具「' + name + '」缺少正文依据，忽略变动');
        continue;
      }
      if (action !== 'acquire' && holder !== null && holder !== actorId) {
        skipped.push('道具「' + name + '」交出者与已知持有人不符');
        continue;
      }
      const recipient = change.to_character_id ? resolveCharId(change.to_character_id) : null;
      const recipientName = recipient && repo.getCharacter(recipient)?.name;
      if (action === 'transfer' && (!recipientName || recipient === actorId || !quote.includes(recipientName))) {
        skipped.push('道具「' + name + '」缺少有效接收人，未清空原持有人');
        continue;
      }
      if (action === 'acquire' && holder && holder !== actorId && !change.evidence_quote) {
        skipped.push('道具「' + name + '」易主缺少交接引文，保留原持有人');
        continue;
      }
      if ((action === 'lose' && !holder) || (action === 'acquire' && holder === actorId && last)) continue;
      holder = action === 'acquire' ? actorId : action === 'transfer' ? recipient : null;
      location = change.location ?? '';
      description = change.description || description;
      last = { ...change, evidence_quote: quote };
    }
    if (!last) continue;
    const next: Event = { chapterIndex, holderId: holder, action: last.action, location, description,
      sourceChapterId: chapterId, ...(last.evidence_quote ? { evidenceQuote: last.evidence_quote } : {}) };
    const events = history.filter((event) => event.chapterIndex !== chapterIndex || event.sourceChapterId !== chapterId);
    events.push(next);
    events.sort((a, b) => a.chapterIndex - b.chapterIndex);
    const later = found && found.lastChapterIndex > chapterIndex ? found : null;
    repo.upsertUniqueItem({ id: found?.id ?? randomUUID(), name, isUnique: true,
      currentHolderId: later ? later.currentHolderId : holder, lastChapterIndex: later?.lastChapterIndex ?? chapterIndex,
      location: later?.location ?? location, description: later?.description ?? description,
      holderHistoryJson: JSON.stringify(events) });
  }
}
