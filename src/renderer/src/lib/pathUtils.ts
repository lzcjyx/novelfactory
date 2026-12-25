export function getParentDir(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  if (idx <= 0) {
    return normalized;
  }
  // Preserve Windows drive root like "C:\"
  if (idx === 2 && /^[a-zA-Z]:$/.test(normalized.slice(0, 2))) {
    return normalized.slice(0, 3);
  }
  return normalized.slice(0, idx);
}

export function joinDisplayPath(dir: string, segment: string): string {
  const cleanDir = dir.replace(/[\\/]+$/, '');
  const sep = cleanDir.includes('\\') ? '\\' : '/';
  return `${cleanDir}${sep}${segment}`;
}

export function previewBookSlug(title: string): string {
  const sanitized = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${sanitized || 'book'}-xxxxxxxx`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
