import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 15_000,
    setupFiles: ['./tests/vitest-env-isolation.ts'],
    include: ['packages/*/tests/**/*.test.ts', 'packages/*/src/**/*.test.ts', 'tests/**/*.test.ts'],
    // The multi-tenant RLS suite requires a real PostgreSQL 16 and runs only via `pnpm test:rls`.
    exclude: [...configDefaults.exclude, 'packages/sync-hub/tests/rls/**'],
    passWithNoTests: false,
  },
});
