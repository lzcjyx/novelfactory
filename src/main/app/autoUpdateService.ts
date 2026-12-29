import { app } from 'electron';
import type { AppUpdateStatus } from '@shared/types/domain';
import {
  GITHUB_RELEASES_LATEST_URL,
  buildGitHubReleaseTagUrl,
  normalizeReleaseNotesSummary
} from '@shared/utils/updateFormatting';

export class AutoUpdateService {
  private readonly currentVersion: string;
  private status: AppUpdateStatus;
  private initialized = false;
  private updaterRef: typeof import('electron-updater').autoUpdater | null = null;

  constructor(currentVersion?: string) {
    this.currentVersion = currentVersion ?? app.getVersion();
    this.status = {
      state: app.isPackaged && process.platform === 'win32' ? 'idle' : 'dev_disabled',
      currentVersion: this.currentVersion,
      availableVersion: null,
      releaseNotes: null,
      releaseUrl: GITHUB_RELEASES_LATEST_URL,
      checksumHint: 'Windows 安装包校验：可通过 latest.yml 与 SHA256/SHA512 核验完整性',
      message:
        app.isPackaged && process.platform === 'win32'
          ? '就绪（仅 Windows x64 安装版启用 GitHub Releases 检查）'
          : '开发/未打包模式已禁用自动更新检查'
    };
  }

  private async ensureUpdater() {
    if (this.updaterRef) return this.updaterRef;
    const mod = await import('electron-updater');
    const updater = mod.autoUpdater;
    if (!this.initialized) {
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = false;
      updater.on('checking-for-update', () => {
        this.status = { ...this.status, state: 'checking', message: '正在检查新版本…' };
      });
      updater.on('update-available', (info) => {
        const firstHash = info.files?.[0]?.sha512;
        this.status = {
          ...this.status,
          state: 'available',
          availableVersion: info.version,
          releaseNotes: normalizeReleaseNotesSummary(info.releaseNotes),
          releaseUrl: buildGitHubReleaseTagUrl(info.version),
          checksumHint: firstHash
            ? `SHA512 摘要：${String(firstHash).slice(0, 24)}…（以 latest.yml 为准）`
            : '请核对 GitHub Release 附带的 latest.yml 与安装包校验值',
          message: `发现新版本 v${info.version}，可查看更新摘要或前往下载。`
        };
      });
      updater.on('update-not-available', () => {
        this.status = {
          ...this.status,
          state: 'up_to_date',
          availableVersion: null,
          releaseNotes: null,
          releaseUrl: buildGitHubReleaseTagUrl(this.currentVersion),
          message: `当前已是最新版本 v${this.currentVersion}`
        };
      });
      updater.on('update-downloaded', (info) => {
        const firstHash = info.files?.[0]?.sha512;
        this.status = {
          ...this.status,
          state: 'downloaded',
          availableVersion: info.version,
          releaseNotes: normalizeReleaseNotesSummary(info.releaseNotes) ?? this.status.releaseNotes,
          releaseUrl: buildGitHubReleaseTagUrl(info.version),
          checksumHint: firstHash
            ? `SHA512 校验通过：${String(firstHash).slice(0, 24)}…`
            : this.status.checksumHint,
          message: `v${info.version} 已下载就绪，重启后完成安装。`
        };
      });
      updater.on('error', (err) => {
        this.status = {
          ...this.status,
          state: 'error',
          releaseUrl: GITHUB_RELEASES_LATEST_URL,
          message: `检查更新失败：${err instanceof Error ? err.message : String(err)}（如遇未签名或网络限制，可手动前往 GitHub Release 下载）`
        };
      });
      this.initialized = true;
    }
    this.updaterRef = updater;
    return updater;
  }

  getStatus(): AppUpdateStatus {
    return { ...this.status };
  }

  async checkForUpdates(): Promise<AppUpdateStatus> {
    if (!app.isPackaged || process.platform !== 'win32') {
      return this.getStatus();
    }
    try {
      const updater = await this.ensureUpdater();
      await updater.checkForUpdates();
    } catch (err) {
      this.status = {
        ...this.status,
        state: 'error',
        message: `检查更新异常：${err instanceof Error ? err.message : String(err)}`
      };
    }
    return this.getStatus();
  }

  async quitAndInstall(): Promise<{ ok: boolean; message: string }> {
    if (!app.isPackaged || process.platform !== 'win32' || this.status.state !== 'downloaded') {
      return { ok: false, message: '暂无已下载就绪的安装包。' };
    }
    const updater = await this.ensureUpdater();
    updater.quitAndInstall();
    return { ok: true, message: '正在重启并安装更新…' };
  }
}
