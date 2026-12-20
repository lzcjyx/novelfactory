import { describe, expect, it } from 'vitest';
import {
  HealthPingRequestSchema,
  HealthPingResponseSchema,
  IPC_CHANNELS
} from '@shared/contracts/health';
import { DEFAULT_BANNED_AI_PHRASES, GENRE_PRESETS } from '@shared/presets/genres';
import { HealthService } from '@main/app/healthService';

describe('Phase 0 contracts & HealthService', () => {
  it('validates typed IPC health ping and app info through pure deps', () => {
    const service = new HealthService({
      clock: { nowMs: () => 1765985400000 },
      runtime: {
        getVersions: () => ({
          electronVersion: '45.8.1',
          nodeVersion: '24.14.0',
          platform: 'win32'
        }),
        getAppMeta: () => ({
          name: 'ai-novel-factory',
          version: '0.1.0',
          isPackaged: false
        })
      }
    });

    const ping = service.ping({ clientTime: 1765985399000 });
    expect(ping).toEqual({
      ok: true,
      serverTime: 1765985400000,
      electronVersion: '45.8.1',
      nodeVersion: '24.14.0',
      platform: 'win32'
    });
    expect(HealthPingResponseSchema.safeParse(ping).success).toBe(true);
    expect(service.getAppInfo().name).toBe('ai-novel-factory');
  });

  it('rejects malformed health ping payloads via Zod schema', () => {
    expect(HealthPingRequestSchema.safeParse({ clientTime: -1 }).success).toBe(false);
    expect(HealthPingRequestSchema.safeParse({ clientTime: 'bad' }).success).toBe(false);
    expect(IPC_CHANNELS.HEALTH_PING).toBe('health:ping');
  });

  it('exposes complete genre presets and starter anti-AI-slop phrases', () => {
    expect(Object.keys(GENRE_PRESETS)).toEqual([
      'cn_xuanhuan',
      'cn_urban',
      'scifi',
      'mystery',
      'cn_romance'
    ]);
    expect(DEFAULT_BANNED_AI_PHRASES.length).toBeGreaterThanOrEqual(8);
  });
});
