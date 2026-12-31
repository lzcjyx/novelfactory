import type { CharacterDynamicState, UniqueItemRecord } from '@shared/types/domain';
import type { ContinuitySignal } from '@shared/contracts/continuity';

interface Custody {
  item: string;
  holder: string;
  source: 'ledger' | 'previous_tail' | 'current_prose';
  sourceChapter: number;
  prior: string;
}

export interface ContinuityFrame {
  chapterIndex: number;
  names: string[];
  unaware: Array<{ actor: string; topic: string; sourceChapter: number }>;
  custody: Custody[];
}

function sentences(text: string) {
  return text.split(/(?<=[。！？!?；;])|[\r\n]+/u).map((s) => s.trim()).filter(Boolean);
}

const speculative = /[?？]|难道|或许|可能|仿佛|好像|如果|要是|假如|猜测|怀疑|试探|猜想|猜到|似乎|大概|听说|据说|回忆|梦见|以为|倘若|并未|并不|尚未|没有|不曾|不知道|不知晓/u;
const give = /(?:交给|塞给|递给|还给|抛给|扔给|转交给|递到|交到|推到|塞进)/u;
const take = /(?:接过|接住|拿到|夺过|抢过|收下|拾起|抄起|捡起|拿起)/u;

/** A prior pickup is a lead only, never a new unique item. Ignore ambiguous or superseded actions. */
function pickupLeads(tail: string, names: string[], chapterIndex: number): Custody[] {
  if (!tail || chapterIndex <= 1) return [];
  const leads: Custody[] = [];
  const lines = sentences(tail);
  for (const [index, line] of lines.entries()) {
    const holder = names.find((name) => line.startsWith(name));
    if (!holder || speculative.test(line) || give.test(line)) continue;
    const picked = line.slice(holder.length).match(/^[^，。：“”]{0,8}(?:抄起|拾起|捡起|接过|拿起)([^，。；、：“”]{2,18})(?:[，。；]|$)/u);
    if (!picked) continue;
    const item = picked[1]!.split('的').at(-1)!.replace(/^(?:一|这|那)[个只封枚把件张柄块本支面条]/u, '');
    if (item.length < 2 || item.length > 10 || lines.slice(index + 1).some((s) => s.includes(item) || give.test(s))) continue;
    leads.push({ item, holder, source: 'previous_tail', sourceChapter: chapterIndex - 1, prior: line.slice(0, 120) });
  }
  return leads.slice(-3);
}

export function buildContinuityFrame(params: {
  chapterIndex: number;
  namesById: ReadonlyMap<string, string>;
  snapshots: ReadonlyMap<string, CharacterDynamicState | null>;
  priorItems: readonly UniqueItemRecord[];
  previousTail: string;
}): ContinuityFrame {
  const { chapterIndex, namesById, snapshots, priorItems, previousTail } = params;
  const names = [...new Set(namesById.values())].filter(Boolean).sort((a, b) => b.length - a.length);
  const unaware: ContinuityFrame['unaware'] = [];
  for (const [id, snap] of snapshots) {
    const actor = namesById.get(id);
    if (!actor || !snap || snap.effectiveChapterIndex >= chapterIndex) continue;
    for (const belief of snap.asymmetricBeliefs ?? []) {
      if (belief.beliefState === 'unaware' && belief.topic.length >= 2) {
        unaware.push({ actor, topic: belief.topic, sourceChapter: snap.effectiveChapterIndex });
      }
    }
  }
  const custody: Custody[] = [];
  const registered = new Set(priorItems.map((item) => item.name));
  for (const item of priorItems) {
    const holder = item.currentHolderId && namesById.get(item.currentHolderId);
    if (!holder || !item.isUnique || item.lastChapterIndex >= chapterIndex) continue;
    custody.push({ item: item.name, holder, source: 'ledger', sourceChapter: item.lastChapterIndex,
      prior: holder + '持有「' + item.name + '」' });
  }
  custody.push(...pickupLeads(previousTail, names, chapterIndex).filter((lead) => !registered.has(lead.item)));
  return { chapterIndex, names, unaware, custody };
}

function checkKnowledge(frame: ContinuityFrame, lines: string[], signals: ContinuitySignal[]) {
  for (const { actor, topic, sourceChapter } of frame.unaware) {
    for (const line of lines) {
      if (!line.includes(topic) || speculative.test(line)) continue;
      const prefix = line.slice(0, line.indexOf(topic));
      const recipientIndex = prefix.lastIndexOf(actor);
      if (recipientIndex > 0 && /(?:告诉|告知|通知|对|向)$/u.test(prefix.slice(0, recipientIndex)) &&
          /^(?:说|透露|说明|低声说)?[：:“「，, ]*$/u.test(prefix.slice(recipientIndex + actor.length))) break;
      if (!prefix.startsWith(actor)) continue;
      const action = prefix.slice(actor.length);
      if (frame.names.some((name) => name !== actor && action.includes(name))) continue;
      if (/听见|听到|目睹|看清|看到|看见|读到|读出|获悉|得知|才知道|发现|查明|辨认|认出/u.test(action)) break;
      if (!/^(?:早已|早就|早|已经|竟然|竟|原本|一直|分明|明明)?(?:知道|知晓|明白|知|断言|笃定|直言|脱口而出|说出|说道|说)[：:“「，, ]*$/u.test(action)) continue;
      signals.push({ kind: 'knowledge_gap', actor, subject: topic, source: 'snapshot', sourceChapter,
        prior: actor + '此前不知「' + topic + '」', quote: line.slice(0, 160) });
      break;
    }
  }
}

function checkCustody(frame: ContinuityFrame, lines: string[], signals: ContinuitySignal[]) {
  for (let state of frame.custody) {
    for (const line of lines) {
      const index = line.indexOf(state.item);
      if (index < 0 || speculative.test(line)) continue;
      const actor = frame.names.find((name) => line.startsWith(name));
      if (!actor) continue;
      const before = line.slice(actor.length, index);
      const after = line.slice(index + state.item.length);
      if (before.length > 32 || /[“”「」：]|未|没|想要|准备|试图|望见|看见|发现|盯着|指着/u.test(before)) continue;
      // Restrict the verb to the clause containing this object, not a different prop in the same sentence.
      const action = before.split(/[，、]/u).at(-1) ?? '';
      const clause = action + state.item + after.split(/[，、]/u)[0];
      const handoff = give.exec(clause);
      if (handoff && actor === state.holder) {
        const target = clause.slice(handoff.index + handoff[0].length);
        const recipient = frame.names.find((name) => target.startsWith(name));
        if (!recipient) break;
        state = { item: state.item, holder: recipient, source: 'current_prose',
          sourceChapter: frame.chapterIndex, prior: line.slice(0, 120) };
        continue;
      }
      if (actor === state.holder) continue;
      if (take.test(action) && !before.includes('不肯')) {
        state = { item: state.item, holder: actor, source: 'current_prose',
          sourceChapter: frame.chapterIndex, prior: line.slice(0, 120) };
        continue;
      }
      // Short named physical actions only. Seeing a prop, discussing it, or quoting another person is not possession.
      if (frame.names.some((name) => name !== actor && before.includes(name))) continue;
      const possession = /(?:手握|握着|拿着|捏着|攥着|紧握|掏出|取出|拆开|剖开|展开|亮出|翻开|拔出|藏起|手里的|怀里的|袖中的)(?:那|这)?(?:一?[只把封枚柄件块])?$/u.test(before);
      const carried = /^(?:贴在胸前|揣在怀里|攥在手里|藏在袖中|挂在腰间)/u.test(after) && before.endsWith('，');
      if (!possession && !carried) continue;
      signals.push({ kind: 'custody_gap', actor, subject: state.item, source: state.source,
        sourceChapter: state.sourceChapter, prior: state.prior, quote: line.slice(0, 160) });
      break;
    }
  }
}

/** Recompute on each draft. Never infer a leak merely from a topic or item name appearing. */
export function reviewContinuity(frame: ContinuityFrame | undefined, prose: string): ContinuitySignal[] {
  if (!frame || (!frame.unaware.length && !frame.custody.length)) return [];
  const lines = sentences(prose);
  const signals: ContinuitySignal[] = [];
  checkKnowledge(frame, lines, signals);
  checkCustody(frame, lines, signals);
  return signals.slice(0, 8);
}
