export const GITHUB_RELEASES_LATEST_URL =
  'https://github.com/lzcjyx/novelfactory/releases/latest';

export function buildGitHubReleaseTagUrl(version?: string | null): string {
  const clean = (version ?? '').trim().replace(/^v/i, '');
  if (!clean) {
    return GITHUB_RELEASES_LATEST_URL;
  }
  return `https://github.com/lzcjyx/novelfactory/releases/tag/v${clean}`;
}

/**
 * Normalizes `electron-updater` releaseNotes (string or ReleaseNoteInfo[]) into
 * a safe plain-text summary suitable for compact UI preview without innerHTML.
 */
export function normalizeReleaseNotesSummary(
  raw: unknown,
  maxChars = 600
): string | null {
  if (!raw) return null;
  let combined = '';
  if (typeof raw === 'string') {
    combined = raw;
  } else if (Array.isArray(raw)) {
    combined = raw
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object' && 'note' in entry) {
          const note = (entry as { note?: unknown }).note;
          return typeof note === 'string' ? note : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else {
    return null;
  }

  const stripped = combined
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!stripped) return null;
  if (stripped.length <= maxChars) return stripped;
  return `${stripped.slice(0, maxChars).trimEnd()}…`;
}
