import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const rootDir = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const jiti = createJiti(import.meta.url, {
  alias: {
    '@shared': resolve(rootDir, 'src/shared'),
    '@main': resolve(rootDir, 'src/main')
  }
});

await jiti.import('./benchVectorIndex.ts');
