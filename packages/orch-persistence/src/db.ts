import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { runOrchestratorMigrations } from './migrations.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof BetterSqlite3;

export const MIN_SQLITE_VERSION = [3, 51, 3] as const;
export const DEFAULT_MIN_FREE_BYTES = 100 * 1024 * 1024; // 100 MiB

export class SqliteVersionError extends Error {
  readonly actualVersion: string;

  constructor(actualVersion: string) {
    super(
      `SQLite version ${actualVersion} is below required minimum ${MIN_SQLITE_VERSION.join('.')} (WAL-reset fix, AGENTS.md §1)`,
    );
    this.name = 'SqliteVersionError';
    this.actualVersion = actualVersion;
  }
}

export class SqliteIntegrityError extends Error {
  constructor(detail: string) {
    super(`SQLite quick_check failed during boot preflight: ${detail}`);
    this.name = 'SqliteIntegrityError';
  }
}

export class InsufficientDiskSpaceError extends Error {
  readonly freeBytes: number;
  readonly requiredBytes: number;

  constructor(freeBytes: number, requiredBytes: number, dirPath: string) {
    super(
      `Insufficient disk space at "${dirPath}": ${freeBytes} bytes free, minimum required is ${requiredBytes} bytes`,
    );
    this.name = 'InsufficientDiskSpaceError';
    this.freeBytes = freeBytes;
    this.requiredBytes = requiredBytes;
  }
}

export function resolveDefaultOrchestratorHome(): string {
  const envHome = process.env['ORCHESTRATOR_HOME'];
  if (envHome !== undefined && envHome.trim().length > 0) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.orchestrator');
}

export function resolveDefaultStateDbPath(orchestratorHome?: string): string {
  const home = orchestratorHome ?? resolveDefaultOrchestratorHome();
  return path.join(home, 'state.sqlite');
}

export function parseSqliteVersionTuple(version: string): readonly [number, number, number] {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) {
    throw new Error(`Unexpected SQLite version string: "${version}"`);
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

export function isSqliteVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  if (actual[0] !== minimum[0]) return actual[0] > minimum[0];
  if (actual[1] !== minimum[1]) return actual[1] > minimum[1];
  return actual[2] >= minimum[2];
}

export interface OpenOrchestratorDbOptions {
  readonly dbPath?: string;
  readonly orchestratorHome?: string;
  readonly minFreeBytes?: number;
  readonly skipDiskSpaceCheck?: boolean;
}

export interface OrchestratorDbHandle {
  readonly db: BetterSqlite3.Database;
  readonly dbPath: string;
  readonly sqliteVersion: string;
  readonly freeBytes: number | null;
  readonly appliedMigrations: readonly number[];
  readonly close: () => void;
}

/**
 * Opens `~/.orchestrator/state.sqlite` with mandatory durability PRAGMAs and boot preflight
 * checks (`sqlite_version >= 3.51.3`, `quick_check`, free disk space) per ORCHESTRATOR_SPEC §1.
 */
export function openOrchestratorDb(options: OpenOrchestratorDbOptions = {}): OrchestratorDbHandle {
  const dbPath = options.dbPath ?? resolveDefaultStateDbPath(options.orchestratorHome);
  const isMemory = dbPath === ':memory:';
  const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
  let freeBytes: number | null = null;

  if (!isMemory) {
    const parentDir = path.dirname(dbPath);
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

    if (options.skipDiskSpaceCheck !== true) {
      const stat = fs.statfsSync(parentDir);
      freeBytes = Number(stat.bavail) * Number(stat.bsize);
      if (freeBytes < minFreeBytes) {
        throw new InsufficientDiskSpaceError(freeBytes, minFreeBytes, parentDir);
      }
    }
  }

  const db = new Database(dbPath);
  try {
    // 1. Check SQLite version >= 3.51.3 before enabling WAL
    const versionRow = db.prepare('SELECT sqlite_version() AS version').get() as {
      readonly version: string;
    };
    const tuple = parseSqliteVersionTuple(versionRow.version);
    if (!isSqliteVersionAtLeast(tuple, MIN_SQLITE_VERSION)) {
      throw new SqliteVersionError(versionRow.version);
    }

    // 2. Mandatory durability & concurrency PRAGMAs (ORCHESTRATOR_SPEC §1)
    if (!isMemory) {
      db.pragma('journal_mode = WAL');
    }
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 10000');

    // 3. Quick integrity check on boot
    const quickCheckRow = db.prepare('PRAGMA quick_check(1)').get() as
      Record<string, unknown> | undefined;
    const quickCheckResult =
      quickCheckRow !== undefined ? String(Object.values(quickCheckRow)[0] ?? '') : '';
    if (quickCheckResult.toLowerCase() !== 'ok') {
      throw new SqliteIntegrityError(quickCheckResult || 'empty response');
    }

    // 4. Run versioned migrations
    const appliedMigrations = runOrchestratorMigrations(db);

    return {
      db,
      dbPath,
      sqliteVersion: versionRow.version,
      freeBytes,
      appliedMigrations,
      close: () => {
        if (db.open) {
          db.close();
        }
      },
    };
  } catch (error) {
    if (db.open) {
      db.close();
    }
    throw error;
  }
}
