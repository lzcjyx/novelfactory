import { randomUUID } from 'node:crypto';
import type { BookRepositoryPort } from '@main/domain/ports';
import type {
  AsymmetricBelief,
  ChapterCharacterDelta,
  CharacterDynamicState,
  CharacterRelationship,
  CharacterSnapshotRecord
} from '@shared/types/domain';

function parseBeliefsJson(raw?: string): AsymmetricBelief[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' &&
        ['unaware', 'knows', 'false_belief'].includes(item.beliefState)))
      .map((item): AsymmetricBelief => ({
        topic: typeof item.topic === 'string' ? item.topic.trim() : '',
        beliefState: item.beliefState as AsymmetricBelief['beliefState'],
        note: typeof item.note === 'string' ? item.note : ''
      }))
      .filter((b) => b.topic.length > 0);
  } catch {
    return [];
  }
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function parseRelationshipsJson(raw: string): CharacterRelationship[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        targetId: typeof item.targetId === 'string' ? item.targetId : '',
        attitudeScore:
          typeof item.attitudeScore === 'number' && Number.isFinite(item.attitudeScore)
            ? item.attitudeScore
            : 0,
        label: typeof item.label === 'string' ? item.label : '',
        note: typeof item.note === 'string' ? item.note : ''
      }))
      .filter((rel) => rel.targetId.length > 0);
  } catch {
    return [];
  }
}

function clampAttitude(score: number): number {
  return Math.max(-100, Math.min(100, Math.round(score)));
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseCharacterSnapshot(
  record: CharacterSnapshotRecord
): CharacterDynamicState {
  const asymmetricBeliefs = parseBeliefsJson(record.asymmetricBeliefsJson);
  const unconfirmed = new Set(asymmetricBeliefs.filter((b) => b.beliefState !== 'knows').map((b) => b.topic));
  return {
    id: record.id,
    characterId: record.characterId,
    effectiveChapterIndex: record.effectiveChapterIndex,
    location: record.location,
    powerRealm: record.powerRealm,
    physicalMentalStatus: record.physicalMentalStatus,
    inventory: parseStringArrayJson(record.inventoryJson),
    relationships: parseRelationshipsJson(record.relationshipsJson),
    knownSecrets: parseStringArrayJson(record.knownSecretsJson).filter((s) => !unconfirmed.has(s.trim())),
    permanentTraits: parseStringArrayJson(record.permanentTraitsJson ?? '[]'),
    asymmetricBeliefs,
    isAlive: record.isAlive,
    sourceChapterId: record.sourceChapterId,
    createdAt: record.createdAt
  };
}

export interface CharacterSnapshotDiff {
  characterId: string;
  hasChanges: boolean;
  locationChanged?: { from: string; to: string };
  powerRealmChanged?: { from: string; to: string };
  statusChanged?: { from: string; to: string };
  isAliveChanged?: { from: boolean; to: boolean };
  inventoryAdded: string[];
  inventoryRemoved: string[];
  secretsAdded: string[];
  traitsAdded: string[];
  beliefsChanged: AsymmetricBelief[];
  relationshipChanges: Array<{
    targetId: string;
    fromScore: number | null;
    toScore: number;
    label: string;
    note: string;
  }>;
}

export function diffCharacterSnapshots(
  before: CharacterDynamicState | null,
  after: CharacterDynamicState
): CharacterSnapshotDiff {
  const prevLoc = before?.location ?? '';
  const prevRealm = before?.powerRealm ?? '';
  const prevStatus = before?.physicalMentalStatus ?? '';
  const prevAlive = before?.isAlive ?? true;
  const prevInventory = new Set(before?.inventory ?? []);
  const afterInventory = new Set(after.inventory);
  const prevSecrets = new Set(before?.knownSecrets ?? []);
  const prevRels = new Map((before?.relationships ?? []).map((r) => [r.targetId, r]));

  const inventoryAdded = after.inventory.filter((item) => !prevInventory.has(item));
  const inventoryRemoved = (before?.inventory ?? []).filter(
    (item) => !afterInventory.has(item)
  );
  const secretsAdded = after.knownSecrets.filter((secret) => !prevSecrets.has(secret));
  const traitsAdded = (after.permanentTraits ?? []).filter((t) => !before?.permanentTraits?.includes(t));
  const prevBeliefs = new Map(before?.asymmetricBeliefs?.map((b) => [b.topic, b]));
  const beliefsChanged = (after.asymmetricBeliefs ?? []).filter((b) => {
    const prev = prevBeliefs.get(b.topic);
    return prev?.beliefState !== b.beliefState || prev.note !== b.note;
  });

  const relationshipChanges: CharacterSnapshotDiff['relationshipChanges'] = [];
  for (const rel of after.relationships) {
    const prev = prevRels.get(rel.targetId);
    if (
      !prev ||
      prev.attitudeScore !== rel.attitudeScore ||
      prev.label !== rel.label ||
      prev.note !== rel.note
    ) {
      relationshipChanges.push({
        targetId: rel.targetId,
        fromScore: prev ? prev.attitudeScore : null,
        toScore: rel.attitudeScore,
        label: rel.label,
        note: rel.note
      });
    }
  }

  const locationChanged =
    prevLoc !== after.location ? { from: prevLoc, to: after.location } : undefined;
  const powerRealmChanged =
    prevRealm !== after.powerRealm
      ? { from: prevRealm, to: after.powerRealm }
      : undefined;
  const statusChanged =
    prevStatus !== after.physicalMentalStatus
      ? { from: prevStatus, to: after.physicalMentalStatus }
      : undefined;
  const isAliveChanged =
    prevAlive !== after.isAlive
      ? { from: prevAlive, to: after.isAlive }
      : undefined;

  const hasChanges =
    Boolean(locationChanged) ||
    Boolean(powerRealmChanged) ||
    Boolean(statusChanged) ||
    Boolean(isAliveChanged) ||
    inventoryAdded.length > 0 ||
    inventoryRemoved.length > 0 ||
    secretsAdded.length > 0 ||
    traitsAdded.length > 0 ||
    beliefsChanged.length > 0 ||
    relationshipChanges.length > 0;

  return {
    characterId: after.characterId,
    hasChanges,
    locationChanged,
    powerRealmChanged,
    statusChanged,
    isAliveChanged,
    inventoryAdded,
    inventoryRemoved,
    secretsAdded,
    traitsAdded,
    beliefsChanged,
    relationshipChanges
  };
}

export function mergeCharacterDelta(
  characterId: string,
  effectiveChapterIndex: number,
  sourceChapterId: string | null,
  baseline: CharacterDynamicState | null,
  delta: ChapterCharacterDelta
): {
  nextRecord: Omit<CharacterSnapshotRecord, 'createdAt'>;
  nextState: CharacterDynamicState;
  diff: CharacterSnapshotDiff;
} {
  const nextLocation =
    delta.location !== undefined && delta.location !== null
      ? delta.location
      : baseline?.location ?? '';
  const nextPowerRealm =
    delta.powerRealm !== undefined && delta.powerRealm !== null
      ? delta.powerRealm
      : baseline?.powerRealm ?? '';
  const nextPhysicalMentalStatus =
    delta.physicalMentalStatus !== undefined && delta.physicalMentalStatus !== null
      ? delta.physicalMentalStatus
      : baseline?.physicalMentalStatus ?? '';
  const nextIsAlive =
    delta.isAlive !== undefined && delta.isAlive !== null
      ? delta.isAlive
      : baseline?.isAlive ?? true;

  const removeSet = new Set((delta.inventoryRemove ?? []).map((item) => item.trim()));
  const retainedInventory = (baseline?.inventory ?? []).filter(
    (item) => !removeSet.has(item.trim())
  );
  const nextInventory = dedupeStrings([
    ...retainedInventory,
    ...(delta.inventoryAdd ?? [])
  ]);

  const relMap = new Map<string, CharacterRelationship>();
  for (const rel of baseline?.relationships ?? []) {
    relMap.set(rel.targetId, { ...rel });
  }
  for (const change of delta.relationshipChanges ?? []) {
    if (!change.targetCharacterId) {
      continue;
    }
    const existing = relMap.get(change.targetCharacterId);
    const nextScore = clampAttitude(
      (existing?.attitudeScore ?? 0) + change.attitudeDelta
    );
    relMap.set(change.targetCharacterId, {
      targetId: change.targetCharacterId,
      attitudeScore: nextScore,
      label: change.newLabel || existing?.label || '',
      note: change.reason || existing?.note || ''
    });
  }
  const nextRelationships = Array.from(relMap.values());

  const nextPermanentTraits = dedupeStrings([
    ...(baseline?.permanentTraits ?? []),
    ...(delta.permanentTraitsAdd ?? [])
  ]);

  const beliefMap = new Map<string, AsymmetricBelief>();
  for (const b of baseline?.asymmetricBeliefs ?? []) {
    beliefMap.set(b.topic, { ...b });
  }
  // Only an exact topic can supersede an old boundary; explicit state updates below win.
  for (const topic of dedupeStrings(delta.newlyLearnedSecrets ?? [])) {
    const prior = beliefMap.get(topic);
    if (prior && prior.beliefState !== 'knows') {
      beliefMap.set(topic, { topic, beliefState: 'knows', note: '' });
    }
  }
  for (const b of delta.asymmetricBeliefs ?? []) {
    if (!b.topic.trim()) continue;
    beliefMap.set(b.topic.trim(), {
      topic: b.topic.trim(),
      beliefState: b.beliefState,
      note: b.note
    });
  }
  const nextAsymmetricBeliefs = Array.from(beliefMap.values());
  const nextKnownSecrets = dedupeStrings([
    ...(baseline?.knownSecrets ?? []),
    ...(delta.newlyLearnedSecrets ?? [])
  ]).filter((topic) => !beliefMap.has(topic) || beliefMap.get(topic)?.beliefState === 'knows');

  const nextId = randomUUID();
  const nextRecord: Omit<CharacterSnapshotRecord, 'createdAt'> = {
    id: nextId,
    characterId,
    effectiveChapterIndex,
    location: nextLocation,
    powerRealm: nextPowerRealm,
    physicalMentalStatus: nextPhysicalMentalStatus,
    inventoryJson: JSON.stringify(nextInventory),
    relationshipsJson: JSON.stringify(nextRelationships),
    knownSecretsJson: JSON.stringify(nextKnownSecrets),
    permanentTraitsJson: JSON.stringify(nextPermanentTraits),
    asymmetricBeliefsJson: JSON.stringify(nextAsymmetricBeliefs),
    isAlive: nextIsAlive,
    sourceChapterId
  };

  const nextState: CharacterDynamicState = {
    id: nextId,
    characterId,
    effectiveChapterIndex,
    location: nextLocation,
    powerRealm: nextPowerRealm,
    physicalMentalStatus: nextPhysicalMentalStatus,
    inventory: nextInventory,
    relationships: nextRelationships,
    knownSecrets: nextKnownSecrets,
    permanentTraits: nextPermanentTraits,
    asymmetricBeliefs: nextAsymmetricBeliefs,
    isAlive: nextIsAlive,
    sourceChapterId,
    createdAt: 0
  };

  const diff = diffCharacterSnapshots(baseline, nextState);
  return { nextRecord, nextState, diff };
}

export class CharacterStateService {
  getCharacterStateBeforeChapter(
    repo: BookRepositoryPort,
    characterId: string,
    chapterIndex: number
  ): CharacterDynamicState | null {
    const raw = repo.getLatestSnapshotBeforeChapter(characterId, chapterIndex);
    return raw ? parseCharacterSnapshot(raw) : null;
  }

  getAllCharacterStatesBeforeChapter(
    repo: BookRepositoryPort,
    chapterIndex: number
  ): Map<string, CharacterDynamicState> {
    const rows = repo.listLatestSnapshotsBeforeChapter(chapterIndex);
    const result = new Map<string, CharacterDynamicState>();
    for (const row of rows) {
      result.set(row.characterId, parseCharacterSnapshot(row));
    }
    return result;
  }

  listCharacterEvolution(
    repo: BookRepositoryPort,
    characterId: string
  ): CharacterDynamicState[] {
    return repo
      .listCharacterSnapshots(characterId)
      .map((row) => parseCharacterSnapshot(row));
  }

  applyChapterCharacterDeltas(
    repo: BookRepositoryPort,
    chapterIndex: number,
    sourceChapterId: string | null,
    deltas: readonly ChapterCharacterDelta[],
    options: { writeUnchanged?: boolean } = {}
  ): {
    updatedSnapshots: CharacterDynamicState[];
    diffs: CharacterSnapshotDiff[];
  } {
    if (!Number.isInteger(chapterIndex) || chapterIndex < 0) {
      throw new Error(`Invalid chapterIndex "${chapterIndex}" for state delta.`);
    }

    return repo.transaction(() => {
      const updatedSnapshots: CharacterDynamicState[] = [];
      const diffs: CharacterSnapshotDiff[] = [];

      for (const delta of deltas) {
        const baselineRaw = repo.getLatestSnapshotBeforeChapter(
          delta.characterId,
          chapterIndex
        );
        const baseline = baselineRaw ? parseCharacterSnapshot(baselineRaw) : null;

        const merged = mergeCharacterDelta(
          delta.characterId,
          chapterIndex,
          sourceChapterId,
          baseline,
          delta
        );

        diffs.push(merged.diff);

        if (merged.diff.hasChanges || options.writeUnchanged) {
          const saved = repo.upsertCharacterSnapshot(merged.nextRecord);
          updatedSnapshots.push(parseCharacterSnapshot(saved));
        }
      }

      return { updatedSnapshots, diffs };
    });
  }
}
