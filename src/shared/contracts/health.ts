import { z } from 'zod';
export { IPC_CHANNELS } from './channels';

export const HealthPingRequestSchema = z.object({
  clientTime: z.number().int().nonnegative()
});

export type HealthPingRequest = z.infer<typeof HealthPingRequestSchema>;

export const HealthPingResponseSchema = z.object({
  ok: z.literal(true),
  serverTime: z.number().int().nonnegative(),
  electronVersion: z.string(),
  nodeVersion: z.string(),
  platform: z.string()
});

export type HealthPingResponse = z.infer<typeof HealthPingResponseSchema>;

export const AppInfoResponseSchema = z.object({
  name: z.string(),
  version: z.string(),
  isPackaged: z.boolean()
});

export type AppInfoResponse = z.infer<typeof AppInfoResponseSchema>;
