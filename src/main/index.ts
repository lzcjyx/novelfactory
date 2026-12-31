import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import { HealthService } from '@main/app/healthService';
import { AutoUpdateService } from '@main/app/autoUpdateService';
import {
  createPipelineBroadcaster,
  createVectorIndexProgressBroadcaster,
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
import { formatCornerQuotedTitle } from '@shared/utils/formatQuotedTitle';
import { IPC_CHANNELS } from '@shared/contracts/channels';

let globalDb: SqliteDatabase | null = null;
let workspaceManager: BookWorkspaceManager | null = null;
let secretVaultRef: ElectronSecretVault | null = null;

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

app.whenReady().then(async () => {
  applyProductionCsp();

  const clock = new SystemClockAdapter();
  const userDataDir = app.getPath('userData');
  const globalDbPath = join(userDataDir, 'global.sqlite');
  globalDb = openSqliteDatabase(globalDbPath);
  runSqliteMigrations(globalDb, GLOBAL_MIGRATIONS);

  const secretVault = new ElectronSecretVault();
  secretVaultRef = secretVault;
  await secretVault.initializeAsync();
  const globalRepo = new GlobalRepository(globalDb, secretVault, clock);
  await globalRepo.warmSecretVaultAsync();
  globalRepo.ensureDefaultPricingSeeded();
  const modelRouter = ModelRouter.fromGlobalRepository(globalRepo, { clock });

  const broadcastPipelineEvent = createPipelineBroadcaster(() =>
    BrowserWindow.getAllWindows().map((win) => win.webContents)
  );
  const broadcastVectorProgress = createVectorIndexProgressBroadcaster(() =>
    BrowserWindow.getAllWindows().map((win) => win.webContents)
  );

  workspaceManager = new BookWorkspaceManager({
    booksRootDir: join(userDataDir, 'books'),
    userDataDir,
    globalDbPath,
    appVersion: app.getVersion(),
    globalRepo,
    secretVault,
    modelRouter,
    clock,
    onPipelineEvent: broadcastPipelineEvent,
    onLocalMirrorStatus: (status) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(IPC_CHANNELS.BOOK_LOCAL_MIRROR_STATUS, status);
        }
      }
    },
    onVectorIndexProgress: broadcastVectorProgress
  });

  const runtimeInfo = new ElectronRuntimeInfoAdapter();
  const healthService = new HealthService({
    clock,
    runtime: runtimeInfo
  });
  const autoUpdateService = new AutoUpdateService(runtimeInfo.getAppMeta().version);

  registerIpcHandlers({
    healthService,
    workspaceManager,
    globalRepo,
    modelRouter,
    autoUpdateService,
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
    selectTextFiles: async (options) => {
      const targetWin = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options?.title ?? '选择要逆向导入的正文或大纲文件 (.md / .txt)',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '文本与大纲文件', extensions: ['md', 'markdown', 'txt'] }
        ],
        ...(options?.defaultPath && existsSync(options.defaultPath)
          ? { defaultPath: options.defaultPath }
          : {})
      };
      const result = targetWin
        ? await dialog.showOpenDialog(targetWin, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true, files: [] };
      }
      const MAX_TOTAL_BYTES = 5 * 1024 * 1024;
      let totalBytes = 0;
      const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
      const files: Array<{ fileName: string; content: string; byteLength: number }> = [];
      for (const filePath of result.filePaths) {
        const stat = statSync(filePath);
        if (!stat.isFile()) {
          continue;
        }
        totalBytes += stat.size;
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new Error('所选文本文件总大小超过 5 MB 上限，请分批或精简后再导入。');
        }
        const buf = readFileSync(filePath);
        if (buf.includes(0)) {
          throw new Error(`文件${formatCornerQuotedTitle(basename(filePath))}包含二进制空字节，仅支持 UTF-8 纯文本。`);
        }
        let content: string;
        try {
          content = utf8Decoder.decode(buf);
        } catch {
          throw new Error(
            `文件${formatCornerQuotedTitle(basename(filePath))}不是有效的 UTF-8 编码（可能是 GBK/ANSI），请另存为 UTF-8 后再导入。`
          );
        }
        files.push({
          fileName: basename(filePath),
          content,
          byteLength: buf.byteLength
        });
      }
      return { canceled: false, files };
    },
    selectArchiveSavePath: async (options) => {
      const targetWin = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions: Electron.SaveDialogOptions = {
        title: options?.title ?? '导出整书归档 (.anfbook)',
        filters: [{ name: 'AI小说工厂整书归档', extensions: ['anfbook'] }],
        ...(options?.defaultPath ? { defaultPath: options.defaultPath } : {})
      };
      const result = targetWin
        ? await dialog.showSaveDialog(targetWin, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions);
      if (result.canceled || !result.filePath) {
        return { canceled: true, path: null };
      }
      const outPath = result.filePath.toLowerCase().endsWith('.anfbook')
        ? result.filePath
        : `${result.filePath}.anfbook`;
      return { canceled: false, path: outPath };
    },
    selectArchiveOpenPath: async (options) => {
      const targetWin = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options?.title ?? '选择要导入的整书归档 (.anfbook)',
        properties: ['openFile'],
        filters: [{ name: 'AI小说工厂整书归档', extensions: ['anfbook'] }],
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
    },
    renderHtmlToPdf: async (html) => {
      const printWin = new BrowserWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          javascript: false
        }
      });
      try {
        await printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        const pdfBytes = await printWin.webContents.printToPDF({
          printBackground: true,
          pageSize: 'A4'
        });
        return Buffer.from(pdfBytes);
      } finally {
        if (!printWin.isDestroyed()) {
          printWin.destroy();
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

let isQuitBackupDone = false;
let isQuitBackupInFlight = false;

app.on('before-quit', (event) => {
  if (isQuitBackupDone || !workspaceManager) {
    return;
  }
  workspaceManager.abortActiveRuns();
  if (!workspaceManager.hasDirtyOpenedBooks() && !workspaceManager.localMirror.hasPending()) {
    isQuitBackupDone = true;
    return;
  }
  event.preventDefault();
  if (isQuitBackupInFlight) {
    return;
  }
  isQuitBackupInFlight = true;
  const wm = workspaceManager;
  const timeout = new Promise<void>((resolveTimeout) => {
    const timer = setTimeout(resolveTimeout, 4000);
    timer.unref?.();
  });
  const flush = Promise.all([
    wm.backupAllOpened('quit', { onlyDirty: true }).catch((error) => {
      console.error('[backup] quit online backup failed:', error);
    }),
    wm.localMirror.flushPending()
  ]);
  void Promise.race([flush, timeout])
    .catch((err) => {
      console.error('[mirror] quit flush failed:', err);
    })
    .finally(() => {
      isQuitBackupDone = true;
      app.quit();
    });
});

app.on('will-quit', () => {
  workspaceManager?.closeAll();
  workspaceManager = null;
  secretVaultRef?.clearCache();
  secretVaultRef = null;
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
