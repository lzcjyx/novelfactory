import type { GlobalRepositoryPort } from '@main/domain/ports';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import type { HealthService } from '@main/app/healthService';
import type { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import type { AppUpdateStatus } from '@shared/types/domain';

export interface IpcServices {
  healthService: HealthService;
  workspaceManager?: BookWorkspaceManager;
  globalRepo?: GlobalRepositoryPort;
  modelRouter?: ModelRouter;
  selectFolder?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectBookFile?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectTextFiles?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{
    canceled: boolean;
    files: Array<{ fileName: string; content: string; byteLength: number }>;
  }>;
  selectArchiveSavePath?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  selectArchiveOpenPath?: (options?: {
    title?: string;
    defaultPath?: string;
  }) => Promise<{ canceled: boolean; path: string | null }>;
  revealPath?: (targetPath: string) => Promise<void> | void;
  setWindowTheme?: (theme: 'dark' | 'light') => void;
  renderHtmlToPdf?: (html: string) => Promise<Buffer>;
  autoUpdateService?: {
    getStatus: () => AppUpdateStatus;
    checkForUpdates: () => Promise<AppUpdateStatus>;
    quitAndInstall: () => Promise<{ ok: boolean; message: string }>;
  };
}

export interface IpcHandlerContext {
  services: IpcServices;
  handleSafe: (
    channel: string,
    handler: (payload: unknown) => unknown | Promise<unknown>
  ) => void;
  requireWorkspace: () => BookWorkspaceManager;
  requireGlobalRepo: () => GlobalRepositoryPort;
  requireModelRouter: () => ModelRouter;
}
