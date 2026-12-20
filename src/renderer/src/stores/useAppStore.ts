import { create } from 'zustand';
import type { HealthPingResponse, AppInfoResponse } from '@shared/contracts/health';

export type WorkbenchView = 'architect' | 'studio' | 'codex' | 'factory';
export type ThemeMode = 'dark' | 'light';

export interface ToastItem {
  id: string;
  tone: 'info' | 'ok' | 'warn' | 'danger';
  message: string;
}

const THEME_STORAGE_KEY = 'novel-factory-theme';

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

function applyThemeToDom(theme: ThemeMode): void {
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', theme);
  }
}

interface AppState {
  activeView: WorkbenchView;
  theme: ThemeMode;
  health: HealthPingResponse | null;
  appInfo: AppInfoResponse | null;
  ipcError: string | null;
  isChecking: boolean;
  toasts: ToastItem[];
  showBookModal: boolean;
  showExportModal: boolean;
  setActiveView: (view: WorkbenchView) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setShowBookModal: (open: boolean) => void;
  setShowExportModal: (open: boolean) => void;
  pushToast: (tone: ToastItem['tone'], message: string) => void;
  dismissToast: (id: string) => void;
  checkIpcHealth: () => Promise<void>;
}

const initialTheme = loadInitialTheme();
applyThemeToDom(initialTheme);

export const useAppStore = create<AppState>((set, get) => ({
  activeView: 'architect',
  theme: initialTheme,
  health: null,
  appInfo: null,
  ipcError: null,
  isChecking: false,
  toasts: [],
  showBookModal: false,
  showExportModal: false,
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
  setShowBookModal: (showBookModal) => set({ showBookModal }),
  setShowExportModal: (showExportModal) => set({ showExportModal }),
  pushToast: (tone, message) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((state) => ({
      toasts: [...state.toasts.slice(-2), { id, tone, message }]
    }));
    window.setTimeout(() => {
      set((state) => ({
        toasts: state.toasts.filter((item) => item.id !== id)
      }));
    }, tone === 'danger' ? 6000 : 3000);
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
      set({ health, appInfo, isChecking: false });
    } catch (error) {
      set({
        ipcError: error instanceof Error ? error.message : String(error),
        isChecking: false
      });
    }
  }
}));
