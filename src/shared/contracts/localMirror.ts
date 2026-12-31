import { z } from 'zod';

// Directory selection happens exclusively in the main process. Never accept a renderer path.
export const LocalMirrorInputSchema = z.object({
  bookId: z.string().trim().min(1),
  action: z.enum(['status', 'bind', 'sync', 'reveal', 'unbind'])
}).strict();

export const LocalMirrorStatusSchema = z.object({
  bookId: z.string(),
  directory: z.string().nullable(),
  phase: z.enum(['off', 'pending', 'syncing', 'synced', 'conflict', 'error']),
  lastSyncAt: z.number().nullable(),
  written: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  conflicts: z.array(z.string()),
  error: z.string().nullable()
});

export type LocalMirrorInput = z.infer<typeof LocalMirrorInputSchema>;
export type LocalMirrorStatus = z.infer<typeof LocalMirrorStatusSchema>;
