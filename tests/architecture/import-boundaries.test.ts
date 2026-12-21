import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

const PRIVATE_MEMORYBOX_PACKAGES = new Set([
  'core',
  'storage-local',
  'storage',
  'daemon',
  'mcp-shim',
  'cli',
  'sync-hub',
]);

const PRIVATE_MEMORYBOX_SCOPED = new Set(
  Array.from(PRIVATE_MEMORYBOX_PACKAGES, (name) => `@memorybox/${name}`),
);

const SHARED_PURE_PACKAGES = new Set(['contracts', 'redaction']);

interface PackageManifest {
  readonly name?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

interface BoundaryViolation {
  readonly packageDir: string;
  readonly file: string;
  readonly specifier: string;
  readonly rule: string;
}

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];

  for (const regex of patterns) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(source)) !== null) {
      const spec = match[1];
      if (spec !== undefined) {
        specifiers.push(spec);
      }
    }
  }
  return specifiers;
}

function resolveCrossPackageTarget(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) {
    return null;
  }
  const resolved = path.resolve(path.dirname(fromFile), specifier);
  const relToPackages = path.relative(PACKAGES_DIR, resolved);
  if (relToPackages.startsWith('..') || path.isAbsolute(relToPackages)) {
    return null;
  }
  const [targetPkgDir] = relToPackages.split(path.sep);
  return targetPkgDir ?? null;
}

function checkSpecifierAgainstRules(options: {
  readonly packageDir: string;
  readonly file: string;
  readonly specifier: string;
  readonly isRuntimeDep?: boolean;
}): BoundaryViolation | null {
  const { packageDir, file, specifier, isRuntimeDep = false } = options;
  const crossPkgDir = resolveCrossPackageTarget(file, specifier);

  // Rule 1: packages/orch-* must never import Memory Box private packages
  if (packageDir.startsWith('orch-')) {
    for (const forbidden of PRIVATE_MEMORYBOX_SCOPED) {
      if (specifier === forbidden || specifier.startsWith(`${forbidden}/`)) {
        return {
          packageDir,
          file,
          specifier,
          rule: 'ADR-001: packages/orch-* must not import Memory Box private packages',
        };
      }
    }
    if (crossPkgDir !== null && PRIVATE_MEMORYBOX_PACKAGES.has(crossPkgDir)) {
      return {
        packageDir,
        file,
        specifier,
        rule: 'ADR-001: packages/orch-* must not import Memory Box private packages via relative path',
      };
    }
  }

  // Rule 2: Memory Box private packages must never import packages/orch-*
  if (PRIVATE_MEMORYBOX_PACKAGES.has(packageDir)) {
    if (specifier.startsWith('@memorybox/orch-')) {
      return {
        packageDir,
        file,
        specifier,
        rule: 'ADR-001: Memory Box packages must not import packages/orch-*',
      };
    }
    if (crossPkgDir !== null && crossPkgDir.startsWith('orch-')) {
      return {
        packageDir,
        file,
        specifier,
        rule: 'ADR-001: Memory Box packages must not import packages/orch-* via relative path',
      };
    }
  }

  // Rule 3: Shared pure packages (contracts, redaction) must never import private workspace packages or SQLite
  if (SHARED_PURE_PACKAGES.has(packageDir)) {
    if (
      specifier === 'better-sqlite3' ||
      specifier.startsWith('better-sqlite3/') ||
      specifier === '@memorybox/orch-' ||
      specifier.startsWith('@memorybox/orch-') ||
      Array.from(PRIVATE_MEMORYBOX_SCOPED).some(
        (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
      )
    ) {
      return {
        packageDir,
        file,
        specifier,
        rule: `ADR-001: packages/${packageDir} must stay pure (no private packages or SQLite)`,
      };
    }
    if (
      crossPkgDir !== null &&
      crossPkgDir !== packageDir &&
      (PRIVATE_MEMORYBOX_PACKAGES.has(crossPkgDir) || crossPkgDir.startsWith('orch-'))
    ) {
      return {
        packageDir,
        file,
        specifier,
        rule: `ADR-001: packages/${packageDir} must stay pure (no relative cross-package imports)`,
      };
    }
    if (isRuntimeDep && packageDir === 'contracts' && specifier !== 'zod') {
      return {
        packageDir,
        file,
        specifier,
        rule: 'CONTRACTS_SPEC §1: @memorybox/contracts must depend solely on zod at runtime',
      };
    }
    if (isRuntimeDep && packageDir === 'redaction' && specifier !== 'zod') {
      return {
        packageDir,
        file,
        specifier,
        rule: 'CONTRACTS_SPEC §1: @memorybox/redaction must depend solely on zod at runtime',
      };
    }
  }

  return null;
}

async function listTsFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      results.push(...(await listTsFiles(fullPath)));
    } else if (entry.isFile() && /\.(?:ts|mts|cts)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Architecture import boundaries (ADR-001 / AGENTS.md §2-§3)', () => {
  it('enforces clean boundaries across all workspace packages and manifests', async () => {
    const entries = await fs.readdir(PACKAGES_DIR, { withFileTypes: true });
    const packageDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(packageDirs).toContain('contracts');
    expect(packageDirs).toContain('redaction');

    const violations: BoundaryViolation[] = [];

    for (const pkgDir of packageDirs) {
      const pkgRoot = path.join(PACKAGES_DIR, pkgDir);
      const manifestPath = path.join(pkgRoot, 'package.json');
      const manifestRaw = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestRaw) as PackageManifest;

      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        const violation = checkSpecifierAgainstRules({
          packageDir: pkgDir,
          file: manifestPath,
          specifier: dep,
          isRuntimeDep: true,
        });
        if (violation !== null) {
          violations.push(violation);
        }
      }

      for (const dep of [
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]) {
        const violation = checkSpecifierAgainstRules({
          packageDir: pkgDir,
          file: manifestPath,
          specifier: dep,
        });
        if (violation !== null) {
          violations.push(violation);
        }
      }

      const srcFiles = await listTsFiles(path.join(pkgRoot, 'src'));
      for (const file of srcFiles) {
        const content = await fs.readFile(file, 'utf8');
        for (const specifier of extractImportSpecifiers(content)) {
          const violation = checkSpecifierAgainstRules({
            packageDir: pkgDir,
            file,
            specifier,
          });
          if (violation !== null) {
            violations.push(violation);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('catches forbidden imports in synthetic orch-*, memorybox, and shared package violations', () => {
    const orchImportDaemon = checkSpecifierAgainstRules({
      packageDir: 'orch-core',
      file: path.join(PACKAGES_DIR, 'orch-core/src/index.ts'),
      specifier: '@memorybox/daemon',
    });
    expect(orchImportDaemon).not.toBeNull();

    const orchRelativeStorage = checkSpecifierAgainstRules({
      packageDir: 'orch-runtime',
      file: path.join(PACKAGES_DIR, 'orch-runtime/src/runner.ts'),
      specifier: '../../storage-local/src/db.js',
    });
    expect(orchRelativeStorage).not.toBeNull();

    const coreImportOrch = checkSpecifierAgainstRules({
      packageDir: 'core',
      file: path.join(PACKAGES_DIR, 'core/src/index.ts'),
      specifier: '@memorybox/orch-core',
    });
    expect(coreImportOrch).not.toBeNull();

    const contractsImportSqlite = checkSpecifierAgainstRules({
      packageDir: 'contracts',
      file: path.join(PACKAGES_DIR, 'contracts/package.json'),
      specifier: 'better-sqlite3',
      isRuntimeDep: true,
    });
    expect(contractsImportSqlite).not.toBeNull();

    const redactionImportCore = checkSpecifierAgainstRules({
      packageDir: 'redaction',
      file: path.join(PACKAGES_DIR, 'redaction/src/index.ts'),
      specifier: '@memorybox/core',
    });
    expect(redactionImportCore).not.toBeNull();

    // Allowed boundary: orch-* importing @memorybox/contracts and @memorybox/redaction
    expect(
      checkSpecifierAgainstRules({
        packageDir: 'orch-core',
        file: path.join(PACKAGES_DIR, 'orch-core/src/index.ts'),
        specifier: '@memorybox/contracts',
      }),
    ).toBeNull();
    expect(
      checkSpecifierAgainstRules({
        packageDir: 'orch-telegram',
        file: path.join(PACKAGES_DIR, 'orch-telegram/src/bot.ts'),
        specifier: '@memorybox/redaction',
      }),
    ).toBeNull();
  });
});
