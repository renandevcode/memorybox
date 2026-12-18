import { defineConfig } from 'vitest/config';

/**
 * `pnpm test:rls` — negative multi-tenant isolation suite against a real PostgreSQL 16.
 * Fail-closed: missing database configuration fails the run, it is never skipped.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/sync-hub/tests/rls/**/*.test.ts'],
    passWithNoTests: false,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
