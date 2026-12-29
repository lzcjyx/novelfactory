import { create } from 'zustand';
import type { HealthPingResponse, AppInfoResponse } from '@shared/contracts/health';

export type WorkbenchView = 'architect' | 'studio' | 'codex' | 'factory';
export type CodexSubTabId =
  | 'cards'
  | 'lore'
  | 'styles'
  | 'ledger'
  | 'graph'
  | 'audit'
  | 'series';
export type CommandPaletteMode = 'jump' | 'replace';
export type ThemeMode = 'dark' | 'light';
export type EditorFontFamily = 'sans' | 'serif';

export interface ToastItem {
  id: string;
  tone: 'info' | 'ok' | 'warn' | 'danger';
  message: string;
}

const THEME_STORAGE_KEY = 'novel-factory-theme';
const EDITOR_FONT_KEY = 'novel-factory-editor-font';
const EDITOR_SIZE_KEY = 'novel-factory-editor-size';

function loadInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // ignore storage access issues
  }
  return 'dark';
}

function loadInitialEditorFont(): EditorFontFamily {
  try {
    const saved = window.localStorage.getItem(EDITOR_FONT_KEY);
    if (saved === 'serif' || saved === 'sans') {
      return saved;
    }
  } catch {
    // ignore
  }
  return 'sans';
}

function loadInitialEditorSize(): number {
  try {
    const raw = Number(window.localStorage.getItem(EDITOR_SIZE_KEY));
    if (Number.isFinite(raw) && raw >= 13 && raw <= 22) {
      return raw;
    }
  } catch {
    // ignore
  }
  return 15.5;
}

function applyThemeToDom(theme: ThemeMode): void {
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', theme);
  }
  if (typeof window !== 'undefined' && window.novelFactory?.setWindowTheme) {
    void window.novelFactory.setWindowTheme({ theme }).catch(() => {
      // ignore if window overlay is unavailable
    });
  }
}

interface AppState {
  activeView: WorkbenchView;
  theme: ThemeMode;
  editorFont: EditorFontFamily;
  editorFontSize: number;
  studioShowTree: boolean;
  studioShowInspector: boolean;
  health: HealthPingResponse | null;
  appInfo: AppInfoResponse | null;
  ipcError: string | null;
  isChecking: boolean;
  toasts: ToastItem[];
  showBookModal: boolean;
  showImportModal: boolean;
  showExportModal: boolean;
  showCommandPalette: boolean;
  commandPaletteMode: CommandPaletteMode;
  codexSubTab: CodexSubTabId;
  focusLoreId: string | null;
  focusReplanSignal: number;
  backupsRevision: number;
  restoreRevision: number;
  isStudioEditorDirty: boolean;
  editorJumpRequest: {
    chapterId: string;
    quote: string;
    quickFixInstruction?: string;
    nonce: number;
  } | null;
  setActiveView: (view: WorkbenchView) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  toggleEditorFont: () => void;
  setEditorFontSize: (size: number) => void;
  toggleStudioTree: () => void;
  toggleStudioInspector: () => void;
  setStudioShowTree: (show: boolean) => void;
  setStudioShowInspector: (show: boolean) => void;
  setShowBookModal: (open: boolean) => void;
  setShowImportModal: (open: boolean) => void;
  setShowExportModal: (open: boolean) => void;
  openCommandPalette: (mode?: CommandPaletteMode) => void;
  setShowCommandPalette: (open: boolean) => void;
  setCommandPaletteMode: (mode: CommandPaletteMode) => void;
  setCodexSubTab: (tab: CodexSubTabId) => void;
  setFocusLoreId: (id: string | null) => void;
  triggerFocusReplan: () => void;
  clearFocusReplan: () => void;
  bumpBackupsRevision: () => void;
  bumpRestoreRevision: () => void;
  setStudioEditorDirty: (dirty: boolean) => void;
  requestEditorJump: (
    chapterId: string,
    quote: string,
    quickFixInstruction?: string
  ) => void;
  clearEditorJumpRequest: () => void;
  pushToast: (tone: ToastItem['tone'], message: string) => void;
  dismissToast: (id: string) => void;
  checkIpcHealth: () => Promise<void>;
}

const initialTheme = loadInitialTheme();
applyThemeToDom(initialTheme);

export const useAppStore = create<AppState>((set, get) => ({
  activeView: 'architect',
  theme: initialTheme,
  editorFont: loadInitialEditorFont(),
  editorFontSize: loadInitialEditorSize(),
  studioShowTree: true,
  studioShowInspector: true,
  health: null,
  appInfo: null,
  ipcError: null,
  isChecking: false,
  toasts: [],
  showBookModal: false,
  showImportModal: false,
  showExportModal: false,
  showCommandPalette: false,
  commandPaletteMode: 'jump',
  codexSubTab: 'cards',
  focusLoreId: null,
  focusReplanSignal: 0,
  backupsRevision: 0,
  restoreRevision: 0,
  isStudioEditorDirty: false,
  editorJumpRequest: null,
  setActiveView: (activeView) => set({ activeView }),
  setTheme: (theme) => {
    applyThemeToDom(theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
    set({ theme });
  },
  toggleTheme: () => {
    const next: ThemeMode = get().theme === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },
  requestEditorJump: (chapterId, quote, quickFixInstruction) =>
    set({
      editorJumpRequest: {
        chapterId,
        quote,
        ...(quickFixInstruction ? { quickFixInstruction } : {}),
        nonce: Date.now()
      }
    }),
  clearEditorJumpRequest: () => set({ editorJumpRequest: null }),
  toggleEditorFont: () => {
    const next: EditorFontFamily = get().editorFont === 'sans' ? 'serif' : 'sans';
    try {
      window.localStorage.setItem(EDITOR_FONT_KEY, next);
    } catch {
      // ignore
    }
    set({ editorFont: next });
  },
  setEditorFontSize: (size) => {
    const clamped = Math.max(13, Math.min(22, size));
    try {
      window.localStorage.setItem(EDITOR_SIZE_KEY, String(clamped));
    } catch {
      // ignore
    }
    set({ editorFontSize: clamped });
  },
  toggleStudioTree: () => set((s) => ({ studioShowTree: !s.studioShowTree })),
  toggleStudioInspector: () =>
    set((s) => ({ studioShowInspector: !s.studioShowInspector })),
  setStudioShowTree: (studioShowTree) => set({ studioShowTree }),
  setStudioShowInspector: (studioShowInspector) => set({ studioShowInspector }),
  setShowBookModal: (showBookModal) => set({ showBookModal }),
  setShowImportModal: (showImportModal) => set({ showImportModal }),
  setShowExportModal: (showExportModal) => set({ showExportModal }),
  openCommandPalette: (mode = 'jump') =>
    set({ showCommandPalette: true, commandPaletteMode: mode }),
  setShowCommandPalette: (showCommandPalette) => set({ showCommandPalette }),
  setCommandPaletteMode: (commandPaletteMode) => set({ commandPaletteMode }),
  setCodexSubTab: (codexSubTab) => set({ codexSubTab }),
  setFocusLoreId: (focusLoreId) => set({ focusLoreId }),
  triggerFocusReplan: () =>
    set((s) => ({ activeView: 'architect', focusReplanSignal: s.focusReplanSignal + 1 })),
  clearFocusReplan: () => set({ focusReplanSignal: 0 }),
  bumpBackupsRevision: () =>
    set((s) => ({ backupsRevision: s.backupsRevision + 1 })),
  bumpRestoreRevision: () =>
    set((s) => ({
      restoreRevision: s.restoreRevision + 1,
      backupsRevision: s.backupsRevision + 1
    })),
  setStudioEditorDirty: (isStudioEditorDirty) => set({ isStudioEditorDirty }),
  pushToast: (tone, message) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((state) => ({
      toasts: [...state.toasts.slice(-1), { id, tone, message }]
    }));
    window.setTimeout(() => {
      set((state) => ({
        toasts: state.toasts.filter((item) => item.id !== id)
      }));
    }, tone === 'danger' ? 5500 : 2800);
  },
  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((item) => item.id !== id)
    })),
  checkIpcHealth: async () => {
    const bridge = window.novelFactory;
    if (!bridge) {
      set({
        ipcError: 'Preload bridge window.novelFactory 未注入（当前非 Electron 运行环境）',
        isChecking: false
      });
      return;
    }

    set({ isChecking: true, ipcError: null });
    try {
      const [health, appInfo] = await Promise.all([
        bridge.healthPing({ clientTime: Date.now() }),
        bridge.getAppInfo()
      ]);
      // Ensure native Windows titlebar overlay matches saved renderer theme once IPC is live.
      applyThemeToDom(get().theme);
      set({ health, appInfo, isChecking: false });
    } catch (error) {
      set({
        ipcError: error instanceof Error ? error.message : String(error),
        isChecking: false
      });
    }
  }
}));
