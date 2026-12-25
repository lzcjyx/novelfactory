/**
 * Wraps a title in a single pair of corner quotes `「...」` without producing nested
 * `「「...」」` when the input already carries outer corner quotes.
 * Repeated balanced outer `「...」` wrappers are collapsed into one pair; strings
 * with unbalanced leading/trailing corner quotes (e.g. `「甲」与「乙」`) use `『...』`.
 */
export function formatCornerQuotedTitle(raw: string): string {
  const trimmed = raw.trim();
  let inner = trimmed;

  while (inner.length >= 2 && inner.startsWith('「') && inner.endsWith('」')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '「') {
        depth += 1;
      } else if (ch === '」') {
        depth -= 1;
      }
      if (depth === 0 && i < inner.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole || depth !== 0) {
      break;
    }
    inner = inner.slice(1, -1).trim();
  }

  if (!inner) {
    return '「」';
  }
  if (inner.startsWith('「') || inner.endsWith('」')) {
    return `『${inner}』`;
  }
  return `「${inner}」`;
}
