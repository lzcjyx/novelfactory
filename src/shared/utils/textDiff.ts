export interface DiffInlineSegment {
  text: string;
  changed: boolean;
}

export interface DiffOp {
  type: 'same' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
  inlineSegments?: DiffInlineSegment[];
}

export function computeInlineSegmentPair(
  before: string,
  after: string
): {
  delSegments: DiffInlineSegment[];
  addSegments: DiffInlineSegment[];
} {
  if (!before && !after) {
    return { delSegments: [], addSegments: [] };
  }
  const a = Array.from(before);
  const b = Array.from(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const prefixText = a.slice(0, prefix).join('');
  const suffixText = suffix > 0 ? a.slice(a.length - suffix).join('') : '';

  const pushSeg = (arr: DiffInlineSegment[], text: string, changed: boolean) => {
    if (!text) return;
    const prev = arr[arr.length - 1];
    if (prev && prev.changed === changed) {
      prev.text += text;
    } else {
      arr.push({ text, changed });
    }
  };

  if (midA.length * midB.length > 16_000 || midA.length === 0 || midB.length === 0) {
    const delSegments: DiffInlineSegment[] = [];
    const addSegments: DiffInlineSegment[] = [];
    pushSeg(delSegments, prefixText, false);
    pushSeg(delSegments, midA.join(''), true);
    pushSeg(delSegments, suffixText, false);
    pushSeg(addSegments, prefixText, false);
    pushSeg(addSegments, midB.join(''), true);
    pushSeg(addSegments, suffixText, false);
    return { delSegments, addSegments };
  }

  const n = midA.length;
  const m = midB.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] =
        midA[i] === midB[j]
          ? nextRow[j + 1]! + 1
          : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const delSegments: DiffInlineSegment[] = [];
  const addSegments: DiffInlineSegment[] = [];
  pushSeg(delSegments, prefixText, false);
  pushSeg(addSegments, prefixText, false);

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      pushSeg(delSegments, midA[i]!, false);
      pushSeg(addSegments, midB[j]!, false);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      pushSeg(delSegments, midA[i]!, true);
      i += 1;
    } else {
      pushSeg(addSegments, midB[j]!, true);
      j += 1;
    }
  }
  while (i < n) {
    pushSeg(delSegments, midA[i]!, true);
    i += 1;
  }
  while (j < m) {
    pushSeg(addSegments, midB[j]!, true);
    j += 1;
  }

  pushSeg(delSegments, suffixText, false);
  pushSeg(addSegments, suffixText, false);
  return { delSegments, addSegments };
}

function attachInlineDiffs(ops: DiffOp[]): DiffOp[] {
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx]!.type !== 'del') {
      idx += 1;
      continue;
    }
    const delStart = idx;
    while (idx < ops.length && ops[idx]!.type === 'del') idx += 1;
    const delEnd = idx;
    const addStart = idx;
    while (idx < ops.length && ops[idx]!.type === 'add') idx += 1;
    const addEnd = idx;
    const pairCount = Math.min(delEnd - delStart, addEnd - addStart);
    for (let k = 0; k < pairCount; k += 1) {
      const delOp = ops[delStart + k]!;
      const addOp = ops[addStart + k]!;
      const { delSegments, addSegments } = computeInlineSegmentPair(delOp.text, addOp.text);
      delOp.inlineSegments = delSegments;
      addOp.inlineSegments = addSegments;
    }
  }
  return ops;
}

export function computeLineDiff(beforeText: string, afterText: string): DiffOp[] {
  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  const n = a.length;
  const m = b.length;

  if (n * m > 120_000) {
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < n - prefix &&
      suffix < m - prefix &&
      a[n - 1 - suffix] === b[m - 1 - suffix]
    ) {
      suffix += 1;
    }
    const ops: DiffOp[] = [];
    for (let i = 0; i < prefix; i += 1) {
      ops.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: i + 1 });
    }
    for (let i = prefix; i < n - suffix; i += 1) {
      ops.push({ type: 'del', text: a[i]!, oldLine: i + 1 });
    }
    for (let i = prefix; i < m - suffix; i += 1) {
      ops.push({ type: 'add', text: b[i]!, newLine: i + 1 });
    }
    for (let i = 0; i < suffix; i += 1) {
      ops.push({
        type: 'same',
        text: a[n - suffix + i]!,
        oldLine: n - suffix + i + 1,
        newLine: m - suffix + i + 1
      });
    }
    return attachInlineDiffs(ops);
  }

  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] =
        a[i] === b[j]
          ? nextRow[j + 1]! + 1
          : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: 'del', text: a[i]!, oldLine: i + 1 });
      i += 1;
    } else {
      ops.push({ type: 'add', text: b[j]!, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', text: a[i]!, oldLine: i + 1 });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'add', text: b[j]!, newLine: j + 1 });
    j += 1;
  }
  return attachInlineDiffs(ops);
}
