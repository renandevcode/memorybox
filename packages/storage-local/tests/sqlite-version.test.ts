import { createRequire } from 'node:module';
import type BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof BetterSqlite3;

const MIN_SQLITE_VERSION = [3, 51, 3] as const;

function parseSemverTuple(version: string): readonly [number, number, number] {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(`Unexpected SQLite version string: "${version}"`);
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  if (actual[0] !== minimum[0]) return actual[0] > minimum[0];
  if (actual[1] !== minimum[1]) return actual[1] > minimum[1];
  return actual[2] >= minimum[2];
}

describe('SQLite runtime version requirement (AGENTS.md §1)', () => {
  it('bundles SQLite >= 3.51.3 in better-sqlite3', () => {
    const db = new Database(':memory:');
    try {
      const row = db.prepare('SELECT sqlite_version() AS version').get() as {
        readonly version: string;
      };
      const parsed = parseSemverTuple(row.version);
      expect(
        isVersionAtLeast(parsed, MIN_SQLITE_VERSION),
        `Expected SQLite >= ${MIN_SQLITE_VERSION.join('.')}, got ${row.version}`,
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
