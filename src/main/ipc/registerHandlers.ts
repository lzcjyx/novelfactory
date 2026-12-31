import { ipcMain, type WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/contracts/channels';
import type { PipelineStreamEvent } from '@shared/contracts/pipeline';
import type { VectorIndexRebuildProgressEvent } from '@shared/types/domain';
import type { GlobalRepositoryPort } from '@main/domain/ports';
import type { ModelRouter } from '@main/infra/ai/modelRouter';
import { redactSecrets } from '@main/infra/security/logRedactor';
import type { BookWorkspaceManager } from '@main/app/bookWorkspaceManager';
import type { IpcHandlerContext, IpcServices } from './handlers/handlerContext';
import { registerBookAndArchitectHandlers } from './handlers/bookAndArchitectHandlers';
import { registerStudioAndCodexHandlers } from './handlers/studioAndCodexHandlers';
import { registerAiAndEcosystemHandlers } from './handlers/aiAndEcosystemHandlers';

export type { IpcServices };

// These successful mutations change exported data without going through syncBookIndex.
// Reads, streamed text and WebDAV operations never start a local write.
const MIRROR_MUTATIONS = new Set<string>([
  IPC_CHANNELS.ARCHITECT_GENERATE_BLUEPRINT, IPC_CHANNELS.ARCHITECT_UPDATE_MASTER_OUTLINE,
  IPC_CHANNELS.ARCHITECT_APPROVE_MASTER_OUTLINE, IPC_CHANNELS.ARCHITECT_CREATE_VOLUME,
  IPC_CHANNELS.ARCHITECT_GENERATE_VOLUME_CHAPTERS, IPC_CHANNELS.ARCHITECT_COMMIT_VOLUME_CHAPTERS,
  IPC_CHANNELS.ARCHITECT_UPDATE_VOLUME, IPC_CHANNELS.ARCHITECT_APPROVE_VOLUME,
  IPC_CHANNELS.ARCHITECT_CREATE_CHAPTER, IPC_CHANNELS.ARCHITECT_UPDATE_CHAPTER_OUTLINE,
  IPC_CHANNELS.CHAPTER_SWAP_ORDER, IPC_CHANNELS.CHAPTER_ADOPT_SWIPE, IPC_CHANNELS.REPLAN_RESOLVE,
  IPC_CHANNELS.CHARACTER_UPSERT, IPC_CHANNELS.CHARACTER_PROMOTE_DRAFT, IPC_CHANNELS.CHARACTER_DELETE_DRAFT,
  IPC_CHANNELS.CHARACTER_IMPORT_V2_JSON, IPC_CHANNELS.CHARACTER_IMPORT_V2_PNG,
  IPC_CHANNELS.CHARACTER_IMPORT_V3_JSON, IPC_CHANNELS.CHARACTER_IMPORT_CHARX,
  IPC_CHANNELS.LORE_UPSERT, IPC_CHANNELS.LORE_CANDIDATE_REVIEW, IPC_CHANNELS.LORE_CANDIDATE_BATCH_REVIEW,
  IPC_CHANNELS.ITEM_UPSERT, IPC_CHANNELS.ITEM_DELETE, IPC_CHANNELS.FORESHADOWING_UPSERT,
  IPC_CHANNELS.BATCH_JOB_IMPORT_RESULT
]);

export function createVectorIndexProgressBroadcaster(
  getTargets: () => readonly WebContents[]
): (event: VectorIndexRebuildProgressEvent) => void {
  return (event) => {
    for (const target of getTargets()) {
      if (!target.isDestroyed()) {
        try {
          target.send(IPC_CHANNELS.BOOK_VECTOR_INDEX_PROGRESS, event);
        } catch {
          // Window may close between isDestroyed() and send()
        }
      }
    }
  };
}

export function createPipelineBroadcaster(
  getTargets: () => readonly WebContents[]
): (event: PipelineStreamEvent) => void {
  return (event) => {
    for (const target of getTargets()) {
      if (!target.isDestroyed()) {
        try {
          target.send(IPC_CHANNELS.PIPELINE_EVENT, event);
        } catch {
          // Window may close between isDestroyed() and send()
        }
      }
    }
  };
}

/**
 * Registers all main-process IPC handlers with strict Zod boundary validation
 * and secret redaction on error paths.
 */
export function registerIpcHandlers(services: IpcServices): void {
  const getSecrets = (): string[] => {
    if (!services.globalRepo) {
      return [];
    }
    try {
      return services.globalRepo
        .listProviders()
        .map((meta) => {
          try {
            return services.globalRepo?.getDecryptedProvider(meta.id)?.apiKey;
          } catch {
            return null;
          }
        })
        .filter((key): key is string => Boolean(key));
    } catch {
      return [];
    }
  };

  const handleSafe = (
    channel: string,
    handler: (payload: unknown) => unknown | Promise<unknown>
  ): void => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (_event, payload: unknown) => {
      try {
        const result = await handler(payload);
        if (MIRROR_MUTATIONS.has(channel) && payload && typeof payload === 'object' &&
            'bookId' in payload && typeof payload.bookId === 'string') {
          services.workspaceManager?.localMirror?.notify(payload.bookId);
        }
        return result;
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const safeMessage = redactSecrets(raw, getSecrets());
        const sanitized = new Error(safeMessage);
        if (err instanceof Error && err.name) {
          sanitized.name = err.name;
        }
        throw sanitized;
      }
    });
  };

  const requireWorkspace = (): BookWorkspaceManager => {
    if (!services.workspaceManager) {
      throw new Error('BookWorkspaceManager is not initialized.');
    }
    return services.workspaceManager;
  };

  const requireGlobalRepo = (): GlobalRepositoryPort => {
    if (!services.globalRepo) {
      throw new Error('GlobalRepository is not initialized.');
    }
    return services.globalRepo;
  };

  const requireModelRouter = (): ModelRouter => {
    if (!services.modelRouter) {
      throw new Error('ModelRouter is not initialized.');
    }
    return services.modelRouter;
  };

  const ctx: IpcHandlerContext = {
    services,
    handleSafe,
    requireWorkspace,
    requireGlobalRepo,
    requireModelRouter
  };

  registerBookAndArchitectHandlers(ctx);
  registerStudioAndCodexHandlers(ctx);
  registerAiAndEcosystemHandlers(ctx);
}
