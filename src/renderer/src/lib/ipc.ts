import type { NovelFactoryApi } from '@shared/types/domain';

export function getApi(): NovelFactoryApi {
  const api = window.novelFactory;
  if (!api) {
    throw new Error('Preload bridge window.novelFactory 未注入（请在 Electron 桌面端内运行）。');
  }
  return api;
}
