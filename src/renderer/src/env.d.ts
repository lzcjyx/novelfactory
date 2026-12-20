/// <reference types="vite/client" />
import type { NovelFactoryApi } from '@shared/types/domain';

declare global {
  interface Window {
    novelFactory?: NovelFactoryApi;
  }
}

export {};
