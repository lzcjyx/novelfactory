/**
 * Single-pass `{{variable}}` template renderer.
 * Values inserted from user text or generated prose are never re-scanned,
 * preventing accidental double-interpolation when story text contains `{{...}}`.
 */
export function renderPromptTemplate<T extends Record<string, string | number>>(
  template: string,
  variables: T
): string {
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, rawKey: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, rawKey)) {
      throw new Error(`Missing prompt template variable "{{${rawKey}}}".`);
    }
    const value = variables[rawKey as keyof T];
    return String(value);
  });
}

export interface RenderedPromptPair {
  promptId: string;
  systemPrompt: string;
  userPrompt: string;
}
