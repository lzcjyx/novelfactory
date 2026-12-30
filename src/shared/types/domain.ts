export * from './domainCore';
export * from './domainPipelineAndMemory';
export * from './domainEcosystem';
export type { NovelFactoryApiCore } from './novelFactoryApiCore';
export type { NovelFactoryApiExtra } from './novelFactoryApiExtra';

import type { NovelFactoryApiCore } from './novelFactoryApiCore';
import type { NovelFactoryApiExtra } from './novelFactoryApiExtra';

export type NovelFactoryApi = NovelFactoryApiCore & NovelFactoryApiExtra;
