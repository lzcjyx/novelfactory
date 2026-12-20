import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { ClockPort, RuntimeInfoPort } from '@main/domain/ports';

function resolveAppVersion(): string {
  if (app.isPackaged) {
    return app.getVersion();
  }
  const candidates = [
    join(app.getAppPath(), 'package.json'),
    join(__dirname, '../../package.json')
  ];
  for (const pkgPath of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (pkg.name === 'ai-novel-factory' && typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  return app.getVersion();
}

export class ElectronRuntimeInfoAdapter implements RuntimeInfoPort {
  getVersions() {
    return {
      electronVersion: process.versions.electron ?? 'unknown',
      nodeVersion: process.versions.node ?? 'unknown',
      platform: process.platform
    };
  }

  getAppMeta() {
    return {
      name: app.getName(),
      version: resolveAppVersion(),
      isPackaged: app.isPackaged
    };
  }
}

export class SystemClockAdapter implements ClockPort {
  nowMs(): number {
    return Date.now();
  }
}
