import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import { HealthService } from '@main/app/healthService';
import {
  createPipelineBroadcaster,
  registerIpcHandlers
} from '@main/ipc/registerHandlers';
import { ModelRouter } from '@main/infra/ai/modelRouter';
import {
  GLOBAL_MIGRATIONS,
  GlobalRepository,
  openSqliteDatabase,
  runSqliteMigrations,
  type SqliteDatabase
} from '@main/infra/db';
import { ElectronRuntimeInfoAdapter, SystemClockAdapter } from '@main/infra/runtimeInfo';
import { ElectronSecretVault } from '@main/infra/security/secretVault';

let globalDb: SqliteDatabase | null = null;
let workspaceManager: BookWorkspaceManager | null = null;

if (process.env['NOVEL_FACTORY_USER_DATA_DIR']) {
  app.setPath('userData', process.env['NOVEL_FACTORY_USER_DATA_DIR']);
}

const TITLE_BAR_OVERLAY = {
  dark: { color: '#0f0f11', symbolColor: '#a1a1aa', height: 36 },
  light: { color: '#f3f3f1', symbolColor: '#52525b', height: 36 }
} as const;

function createMainWindow(): BrowserWindow {
  const mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: '#0f0f11',
    title: 'AI小说工厂 (AI Novel Factory)',
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: TITLE_BAR_OVERLAY.dark
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Prevent arbitrary external navigation or popup windows inside the app shell.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const devUrl = process.env['ELECTRON_RENDERER_URL'];
    if (devUrl && targetUrl.startsWith(devUrl)) {
      return;
    }
    if (!devUrl && targetUrl.startsWith('file://')) {
      return;
    }
    event.preventDefault();
  });

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  return mainWindow;
}

function applyProductionCsp(): void {
  if (!app.isPackaged) {
    return;
  }

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;"
        ]
      }
    });
  });
}

app.whenReady().then(() => {
  applyProductionCsp();

  const clock = new SystemClockAdapter();
  const userDataDir = app.getPath('userData');
  const globalDbPath = join(userDataDir, 'global.sqlite');
  globalDb = openSqliteDatabase(globalDbPath);
  runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);

  const secretVault = new ElectronSecretVault();
  const globalRepo = new GlobalRepository(globalDb, secretVault, clock);
  globalRepo.ensureDefaultPricingSeeded();
  const modelRouter = ModelRouter.fromGlobalRepository(globalRepo, { clock });

  const broadcastPipelineEvent = createPipelineBroadcaster(() =>
    BrowserWindow.getAllWindows().map((win) => win.webContents)
  );

  workspaceManager = new BookWorkspaceManager({
    booksRootDir: join(userDataDir, 'books'),
    userDataDir,
    globalDbPath,
    globalRepo,
    modelRouter,
    clock,
    onPipelineEvent: broadcastPipelineEvent
  });

  const healthService = new HealthService({
    clock,
    runtime: new ElectronRuntimeInfoAdapter()
  });

  registerIpcHandlers({
    healthService,
    workspaceManager,
    globalRepo,
    modelRouter,
    selectFolder: async (options) => {
      const targetWin = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options?.title ?? '选择小说项目保存目录',
        properties: ['openDirectory', 'createDirectory'],
        ...(options?.defaultPath && existsSync(options.defaultPath)
          ? { defaultPath: options.defaultPath }
          : {})
      };
      const result = targetWin
        ? await dialog.showOpenDialog(targetWin, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true, path: null };
      }
      return { canceled: false, path: result.filePaths[0]! };
    },
    selectBookFile: async (options) => {
      const targetWin = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options?.title ?? '选择已有小说项目文件 (novel.sqlite)',
        properties: ['openFile'],
        filters: [{ name: 'AI小说工厂项目库', extensions: ['sqlite', 'db'] }],
        ...(options?.defaultPath && existsSync(options.defaultPath)
          ? { defaultPath: options.defaultPath }
          : {})
      };
      const result = targetWin
        ? await dialog.showOpenDialog(targetWin, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true, path: null };
      }
      return { canceled: false, path: result.filePaths[0]! };
    },
    revealPath: async (targetPath) => {
      const resolved = resolve(targetPath);
      if (!existsSync(resolved)) {
        throw new Error(`路径不存在或已被移动：${resolved}`);
      }
      if (statSync(resolved).isDirectory()) {
        const err = await shell.openPath(resolved);
        if (err) {
          throw new Error(err);
        }
      } else {
        shell.showItemInFolder(resolved);
      }
    },
    setWindowTheme: (theme) => {
      const overlay = TITLE_BAR_OVERLAY[theme];
      const bg = theme === 'dark' ? '#0f0f11' : '#f3f3f1';
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        win.setBackgroundColor(bg);
        if (process.platform === 'win32' && typeof win.setTitleBarOverlay === 'function') {
          win.setTitleBarOverlay(overlay);
        }
      }
    }
  });
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('will-quit', () => {
  workspaceManager?.closeAll();
  workspaceManager = null;
  if (globalDb?.open) {
    globalDb.close();
  }
  globalDb = null;
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
