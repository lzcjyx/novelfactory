import {
  AppInfoResponseSchema,
  HealthPingRequestSchema,
  HealthPingResponseSchema,
  type AppInfoResponse,
  type HealthPingRequest,
  type HealthPingResponse
} from '@shared/contracts/health';
import type { ClockPort, RuntimeInfoPort } from '@main/domain/ports';

export interface HealthServiceDeps {
  clock: ClockPort;
  runtime: RuntimeInfoPort;
}

/**
 * Application-layer health and runtime diagnostics service.
 */
export class HealthService {
  constructor(private readonly deps: HealthServiceDeps) {}

  ping(rawInput: HealthPingRequest): HealthPingResponse {
    HealthPingRequestSchema.parse(rawInput);
    const versions = this.deps.runtime.getVersions();

    return HealthPingResponseSchema.parse({
      ok: true,
      serverTime: this.deps.clock.nowMs(),
      electronVersion: versions.electronVersion,
      nodeVersion: versions.nodeVersion,
      platform: versions.platform
    });
  }

  getAppInfo(): AppInfoResponse {
    return AppInfoResponseSchema.parse(this.deps.runtime.getAppMeta());
  }
}
