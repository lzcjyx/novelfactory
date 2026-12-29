import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  placeholder as cmPlaceholder,
  ViewPlugin,
  type ViewUpdate,
  WidgetType
} from '@codemirror/view';
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';

export interface CmCriticHighlight {
  quote: string;
  severity: 'critical' | 'major' | 'minor' | 'warning';
  message: string;
}

export interface CmCodexEntity {
  term: string;
  kind: 'character' | 'lore' | 'item';
  tooltip: string;
}

export interface CmSelectionInfo {
  start: number;
  end: number;
  text: string;
  rect: { top: number; left: number };
}

export interface CmQuickFixInfo {
  kind: 'critic' | 'banned';
  start: number;
  end: number;
  quote: string;
  instruction: string;
}

const quickFixHandlerMap = new WeakMap<EditorView, (info: CmQuickFixInfo) => void>();

export interface CodeMirrorProseEditorHandle {
  focus(): void;
  setSelectionAndScroll(start: number, end: number): void;
  getValue(): string;
  getCursorPos(): number;
  acceptGhostText(): boolean;
  setGhostText(text: string | null): void;
}

const setDecorationsConfigEffect = StateEffect.define<{
  critic: readonly CmCriticHighlight[];
  banned: readonly string[];
  entities: readonly CmCodexEntity[];
}>();

const setGhostTextEffect = StateEffect.define<{ pos: number; text: string } | null>();

class GhostTextWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: GhostTextWidget) {
    return other.text === this.text;
  }
  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-nf-ghost-wrap';
    const span = document.createElement('span');
    span.className = 'cm-nf-ghost-text';
    span.textContent = this.text;
    const hint = document.createElement('span');
    hint.className = 'cm-nf-ghost-hint';
    hint.textContent = 'Tab 采纳 · Esc 取消';
    wrap.appendChild(span);
    wrap.appendChild(hint);
    return wrap;
  }
}

interface HighlightConfigState {
  critic: readonly CmCriticHighlight[];
  banned: readonly string[];
  entities: readonly CmCodexEntity[];
}

const highlightConfigField = StateField.define<HighlightConfigState>({
  create: () => ({ critic: [], banned: [], entities: [] }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDecorationsConfigEffect)) {
        return effect.value;
      }
    }
    return value;
  }
});

const ghostTextField = StateField.define<{ pos: number; text: string } | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGhostTextEffect)) {
        if (!effect.value) return null;
        return {
          pos: Math.max(0, Math.min(tr.state.doc.length, effect.value.pos)),
          text: effect.value.text
        };
      }
    }
    if (tr.docChanged && value !== null) {
      return null;
    }
    return value;
  },
  provide: (field) =>
    EditorView.decorations.from(field, (ghost) => {
      if (!ghost || !ghost.text) return Decoration.none;
      return Decoration.set([
        Decoration.widget({
          widget: new GhostTextWidget(ghost.text),
          side: 1
        }).range(Math.min(ghost.pos, Number.MAX_SAFE_INTEGER))
      ]);
    })
});

function findAllOccurrences(text: string, needle: string, maxPerTerm = 40): number[] {
  if (!needle || needle.length < 2) return [];
  const hits: number[] = [];
  let idx = 0;
  while (hits.length < maxPerTerm) {
    const found = text.indexOf(needle, idx);
    if (found < 0) break;
    hits.push(found);
    idx = found + needle.length;
  }
  return hits;
}

function buildInlineDecorations(view: EditorView): DecorationSet {
  const cfg = view.state.field(highlightConfigField);
  const text = view.state.doc.toString();
  const ranges: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const issue of cfg.critic) {
    const q = issue.quote.trim().replace(/^[“「『"']|[”」』"']$/g, '').trim();
    if (q.length < 2) continue;
    const pos = text.indexOf(q);
    if (pos >= 0) {
      ranges.push({
        from: pos,
        to: pos + q.length,
        deco: Decoration.mark({
          class:
            issue.severity === 'critical'
              ? 'cm-nf-critic-critical'
              : 'cm-nf-critic-underline',
          attributes: { 'data-nf-tip': issue.message }
        })
      });
    }
  }

  for (const phrase of cfg.banned) {
    const clean = phrase.trim();
    if (clean.length < 2) continue;
    for (const pos of findAllOccurrences(text, clean, 12)) {
      ranges.push({
        from: pos,
        to: pos + clean.length,
        deco: Decoration.mark({
          class: 'cm-nf-banned-underline',
          attributes: { 'data-nf-tip': `禁词 / 套话命中：「${clean}」` }
        })
      });
    }
  }

  const seenEntity = new Set<string>();
  for (const entity of cfg.entities) {
    const term = entity.term.trim();
    if (term.length < 2 || seenEntity.has(term)) continue;
    seenEntity.add(term);
    for (const pos of findAllOccurrences(text, term, 25)) {
      ranges.push({
        from: pos,
        to: pos + term.length,
        deco: Decoration.mark({
          class: `cm-nf-entity cm-nf-entity-${entity.kind}`,
          attributes: { 'data-nf-tip': entity.tooltip }
        })
      });
    }
  }

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const r of ranges) {
    if (r.to > r.from && r.to <= text.length) {
      builder.add(r.from, r.to, r.deco);
    }
  }
  return builder.finish();
}

const inlineHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(setDecorationsConfigEffect))
        )
      ) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations }
);

const nfHoverTooltip = hoverTooltip((view, pos) => {
  const cfg = view.state.field(highlightConfigField);
  const text = view.state.doc.toString();

  const buildFixDom = (
    message: string,
    info: CmQuickFixInfo
  ): HTMLElement => {
    const dom = document.createElement('div');
    dom.className = 'cm-nf-tooltip';
    const msgEl = document.createElement('div');
    msgEl.textContent = message;
    dom.appendChild(msgEl);
    if (quickFixHandlerMap.has(view)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cm-nf-tooltip-fix-btn';
      btn.setAttribute('data-testid', 'cm6-tooltip-quickfix-btn');
      btn.textContent = '一键定向修补';
      btn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        quickFixHandlerMap.get(view)?.(info);
      });
      dom.appendChild(btn);
    }
    return dom;
  };

  for (const issue of cfg.critic) {
    const q = issue.quote.trim().replace(/^[“「『"']|[”」』"']$/g, '').trim();
    if (q.length < 2) continue;
    const start = text.indexOf(q);
    if (start >= 0 && pos >= start && pos <= start + q.length) {
      return {
        pos: start,
        end: start + q.length,
        above: true,
        create: () => ({
          dom: buildFixDom(issue.message, {
            kind: 'critic',
            start,
            end: start + q.length,
            quote: q,
            instruction: issue.message.replace(/\n+/g, '；')
          })
        })
      };
    }
  }

  for (const phrase of cfg.banned) {
    const clean = phrase.trim();
    if (clean.length < 2) continue;
    for (const start of findAllOccurrences(text, clean, 12)) {
      if (pos >= start && pos <= start + clean.length) {
        return {
          pos: start,
          end: start + clean.length,
          above: true,
          create: () => ({
            dom: buildFixDom(`禁词 / AI 套话命中：「${clean}」`, {
              kind: 'banned',
              start,
              end: start + clean.length,
              quote: clean,
              instruction: `去除套话「${clean}」，改为具体动作或感官细节。`
            })
          })
        };
      }
    }
  }

  for (const entity of cfg.entities) {
    const term = entity.term.trim();
    if (term.length < 2) continue;
    for (const start of findAllOccurrences(text, term, 25)) {
      if (pos >= start && pos <= start + term.length) {
        return {
          pos: start,
          end: start + term.length,
          above: true,
          create: () => {
            const dom = document.createElement('div');
            dom.className = 'cm-nf-tooltip';
            dom.textContent = entity.tooltip;
            return { dom };
          }
        };
      }
    }
  }

  return null;
});

function buildEditorTheme(fontClass: 'serif' | 'sans', fontSize: number) {
  return EditorView.theme({
    '&': {
      height: '100%',
      backgroundColor: 'transparent',
      color: 'var(--text-primary)',
      fontSize: `${fontSize}px`
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      overflow: 'auto',
      lineHeight: '1.92',
      letterSpacing: '0.01em',
      fontFamily:
        fontClass === 'serif'
          ? 'var(--font-serif, "Noto Serif SC", Georgia, serif)'
          : 'var(--font-sans, "Inter", "Noto Sans SC", system-ui, sans-serif)'
    },
    '.cm-content': {
      padding: '0 0 18vh 0',
      caretColor: 'var(--accent)',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word'
    },
    '.cm-line': {
      padding: '0'
    },
    '.cm-cursor': {
      borderLeftColor: 'var(--accent)',
      borderLeftWidth: '2px'
    },
    '.cm-selectionBackground, ::selection': {
      backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent) !important'
    },
    '.cm-nf-critic-critical': {
      textDecoration: 'underline wavy var(--status-danger)',
      textUnderlineOffset: '3px'
    },
    '.cm-nf-critic-underline': {
      textDecoration: 'underline wavy var(--status-warn)',
      textUnderlineOffset: '3px'
    },
    '.cm-nf-banned-underline': {
      textDecoration: 'underline wavy var(--mark-warm)',
      backgroundColor: 'color-mix(in srgb, var(--mark-warm) 10%, transparent)',
      textUnderlineOffset: '3px'
    },
    '.cm-nf-entity': {
      borderRadius: '2px',
      borderBottom: '1px dotted color-mix(in srgb, var(--status-info) 60%, transparent)'
    },
    '.cm-nf-entity-character': {
      borderBottomColor: 'color-mix(in srgb, var(--accent) 65%, transparent)'
    },
    '.cm-nf-entity-item': {
      borderBottomColor: 'color-mix(in srgb, var(--mark-warm) 70%, transparent)'
    },
    '.cm-nf-ghost-text': {
      color: 'var(--text-muted)',
      opacity: '0.62',
      fontStyle: 'italic'
    },
    '.cm-nf-ghost-hint': {
      display: 'inline-block',
      marginLeft: '6px',
      padding: '0 5px',
      fontSize: '10px',
      lineHeight: '1.5',
      borderRadius: '4px',
      border: '1px solid var(--border-subtle)',
      backgroundColor: 'var(--bg-surface-elevated)',
      color: 'var(--text-muted)',
      verticalAlign: 'middle',
      userSelect: 'none'
    },
    '.cm-tooltip': {
      border: '1px solid var(--border-subtle)',
      backgroundColor: 'var(--bg-surface-elevated)',
      color: 'var(--text-primary)',
      borderRadius: '6px',
      boxShadow: 'var(--shadow-float)'
    },
    '.cm-nf-tooltip': {
      padding: '6px 10px',
      fontSize: '11.5px',
      lineHeight: '1.5',
      maxWidth: '300px',
      whiteSpace: 'pre-wrap'
    },
    '.cm-nf-tooltip-fix-btn': {
      display: 'inline-block',
      marginTop: '6px',
      padding: '2px 8px',
      fontSize: '11px',
      fontWeight: '500',
      borderRadius: '4px',
      border: '1px solid var(--accent-border)',
      backgroundColor: 'var(--accent)',
      color: 'var(--accent-ink)',
      cursor: 'pointer'
    }
  });
}

export interface CodeMirrorProseEditorProps {
  value: string;
  readOnly?: boolean;
  font: 'serif' | 'sans';
  fontSize: number;
  typewriterMode?: boolean;
  placeholder?: string;
  criticHighlights?: readonly CmCriticHighlight[];
  bannedPhrases?: readonly string[];
  codexEntities?: readonly CmCodexEntity[];
  onChange: (nextValue: string) => void;
  onSelectionChange?: (sel: CmSelectionInfo | null) => void;
  onRequestGhostText?: () => void;
  onQuickFix?: (info: CmQuickFixInfo) => void;
}

export const CodeMirrorProseEditor = forwardRef<
  CodeMirrorProseEditorHandle,
  CodeMirrorProseEditorProps
>(function CodeMirrorProseEditor(
  {
    value,
    readOnly = false,
    font,
    fontSize,
    typewriterMode = false,
    placeholder = '',
    criticHighlights = [],
    bannedPhrases = [],
    codexEntities = [],
    onChange,
    onSelectionChange,
    onRequestGhostText,
    onQuickFix
  },
  ref
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const readOnlyComp = useRef(new Compartment());
  const themeComp = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onSelectionRef = useRef(onSelectionChange);
  const onGhostRef = useRef(onRequestGhostText);
  const onQuickFixRef = useRef(onQuickFix);
  const typewriterRef = useRef(typewriterMode);
  const applyingExternalRef = useRef(false);

  onChangeRef.current = onChange;
  onSelectionRef.current = onSelectionChange;
  onGhostRef.current = onRequestGhostText;
  onQuickFixRef.current = onQuickFix;
  typewriterRef.current = typewriterMode;

  useImperativeHandle(ref, () => ({
    focus() {
      viewRef.current?.focus();
    },
    setSelectionAndScroll(start: number, end: number) {
      const view = viewRef.current;
      if (!view) return;
      const len = view.state.doc.length;
      const s = Math.max(0, Math.min(len, start));
      const e = Math.max(s, Math.min(len, end));
      view.dispatch({
        selection: { anchor: s, head: e },
        effects: EditorView.scrollIntoView(s, { y: 'center' })
      });
      view.focus();
    },
    getValue() {
      return viewRef.current?.state.doc.toString() ?? '';
    },
    getCursorPos() {
      return viewRef.current?.state.selection.main.head ?? 0;
    },
    acceptGhostText() {
      const view = viewRef.current;
      if (!view) return false;
      const ghost = view.state.field(ghostTextField);
      if (!ghost || !ghost.text) return false;
      view.dispatch({
        changes: { from: ghost.pos, to: ghost.pos, insert: ghost.text },
        selection: { anchor: ghost.pos + ghost.text.length },
        effects: setGhostTextEffect.of(null)
      });
      return true;
    },
    setGhostText(text: string | null) {
      const view = viewRef.current;
      if (!view) return;
      if (!text) {
        view.dispatch({ effects: setGhostTextEffect.of(null) });
        return;
      }
      const pos = view.state.selection.main.head;
      view.dispatch({ effects: setGhostTextEffect.of({ pos, text }) });
    }
  }));

  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: value,
      extensions: [
        history(),
        EditorView.lineWrapping,
        cmPlaceholder(placeholder),
        highlightConfigField,
        ghostTextField,
        inlineHighlightPlugin,
        nfHoverTooltip,
        readOnlyComp.current.of(EditorState.readOnly.of(readOnly)),
        themeComp.current.of(buildEditorTheme(font, fontSize)),
        keymap.of([
          {
            key: 'Tab',
            run: (view) => {
              const ghost = view.state.field(ghostTextField);
              if (!ghost || !ghost.text) return false;
              view.dispatch({
                changes: { from: ghost.pos, to: ghost.pos, insert: ghost.text },
                selection: { anchor: ghost.pos + ghost.text.length },
                effects: setGhostTextEffect.of(null)
              });
              return true;
            }
          },
          {
            key: 'Escape',
            run: (view) => {
              if (!view.state.field(ghostTextField)) return false;
              view.dispatch({ effects: setGhostTextEffect.of(null) });
              return true;
            }
          },
          {
            key: 'Mod-Space',
            run: () => {
              onGhostRef.current?.();
              return true;
            }
          },
          ...defaultKeymap,
          ...historyKeymap
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applyingExternalRef.current) {
            onChangeRef.current(update.state.doc.toString());
          }
          if (update.selectionSet) {
            const sel = update.state.selection.main;
            if (typewriterRef.current && sel.empty) {
              const head = sel.head;
              const targetView = update.view;
              queueMicrotask(() => {
                if (viewRef.current === targetView && head <= targetView.state.doc.length) {
                  targetView.dispatch({
                    effects: EditorView.scrollIntoView(head, { y: 'center' })
                  });
                }
              });
            }
            if (!onSelectionRef.current) return;
            if (sel.empty) {
              onSelectionRef.current(null);
            } else {
              const coords = update.view.coordsAtPos(sel.from);
              const hostRect = hostRef.current?.getBoundingClientRect();
              const top = coords && hostRect ? coords.top - hostRect.top : 16;
              const left = coords && hostRect ? coords.left - hostRect.left : 16;
              onSelectionRef.current({
                start: sel.from,
                end: sel.to,
                text: update.state.doc.sliceString(sel.from, sel.to),
                rect: { top, left }
              });
            }
          }
        })
      ]
    });

    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    quickFixHandlerMap.set(view, (info) => {
      onQuickFixRef.current?.(info);
    });

    return () => {
      quickFixHandlerMap.delete(view);
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally initialize CM6 once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      applyingExternalRef.current = true;
      try {
        view.dispatch({
          changes: { from: 0, to: current.length, insert: value }
        });
      } finally {
        applyingExternalRef.current = false;
      }
    }
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: readOnlyComp.current.reconfigure(EditorState.readOnly.of(readOnly))
    });
  }, [readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeComp.current.reconfigure(buildEditorTheme(font, fontSize))
    });
  }, [font, fontSize]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: setDecorationsConfigEffect.of({
        critic: criticHighlights,
        banned: bannedPhrases,
        entities: codexEntities
      })
    });
  }, [criticHighlights, bannedPhrases, codexEntities]);

  return (
    <div
      ref={hostRef}
      className="h-full w-full overflow-hidden"
      data-testid="studio-cm6-editor"
    />
  );
});
