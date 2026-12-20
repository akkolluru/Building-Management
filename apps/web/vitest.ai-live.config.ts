import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      'server-only': fileURLToPath(new URL('./test/server-only-stub.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['test/ai-eval/ai-eval-live.live.ts'],
    exclude: ['e2e/**', 'node_modules/**', '.next/**'],
    testTimeout: 180_000,
    hookTimeout: 30_000,
  },
});
