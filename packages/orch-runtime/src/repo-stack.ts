import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_GATE_CATALOG,
  applyOrchGateConfigToCatalog,
  buildGateCatalogForStack,
  parseOrchGateConfig,
  type DetectedRepoStack,
  type GateCatalog,
} from '@memorybox/orch-core';

let cachedPytestAvailable: boolean | null = null;

function isPytestAvailable(): boolean {
  if (cachedPytestAvailable !== null) {
    return cachedPytestAvailable;
  }
  const probe = spawnSync('python3', ['-B', '-m', 'pytest', '--version'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 5_000,
  });
  cachedPytestAvailable = probe.error === undefined && probe.status === 0;
  return cachedPytestAvailable;
}

function isFile(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function isDir(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function dirHasPyFiles(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.py')) {
        return true;
      }
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '__pycache__') {
        const nested = fs.readdirSync(path.join(dirPath, entry.name), { withFileTypes: true });
        if (nested.some((child) => child.isFile() && child.name.endsWith('.py'))) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function readUtf8Safe(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function textMentionsPytest(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line.length === 0) continue;
    if (/\bpytest\b/i.test(line)) {
      return true;
    }
  }
  return false;
}

function hasExplicitPytestConfigInDir(
  repoPath: string,
  entries: readonly fs.Dirent[],
  pyproject: string,
  testsDirName: string | undefined,
): boolean {
  if (
    isFile(path.join(repoPath, 'pytest.ini')) ||
    isFile(path.join(repoPath, '.pytest.ini')) ||
    isFile(path.join(repoPath, 'conftest.py')) ||
    (testsDirName !== undefined && isFile(path.join(repoPath, testsDirName, 'conftest.py')))
  ) {
    return true;
  }
  if (/\[tool\.pytest\b/i.test(pyproject) || textMentionsPytest(pyproject)) {
    return true;
  }
  if (isFile(path.join(repoPath, 'setup.cfg'))) {
    const setupCfg = readUtf8Safe(path.join(repoPath, 'setup.cfg'));
    if (/\[tool:pytest\]/i.test(setupCfg)) {
      return true;
    }
  }
  for (const entry of entries) {
    if (entry.isFile() && /^requirements.*\.txt$/i.test(entry.name)) {
      if (textMentionsPytest(readUtf8Safe(path.join(repoPath, entry.name)))) {
        return true;
      }
    }
  }
  return false;
}

function hasExplicitPytestConfigAtCommit(
  repoPath: string,
  baseSha: string,
  files: readonly string[],
  fileSet: ReadonlySet<string>,
  pyproject: string,
): boolean {
  if (
    fileSet.has('pytest.ini') ||
    fileSet.has('.pytest.ini') ||
    files.some((f) => f === 'conftest.py' || f.endsWith('/conftest.py'))
  ) {
    return true;
  }
  if (/\[tool\.pytest\b/i.test(pyproject) || textMentionsPytest(pyproject)) {
    return true;
  }
  if (fileSet.has('setup.cfg')) {
    const setupCfg = readGitFileAtCommit(repoPath, baseSha, 'setup.cfg') ?? '';
    if (/\[tool:pytest\]/i.test(setupCfg)) {
      return true;
    }
  }
  for (const relPath of files) {
    if (/^requirements[^/]*\.txt$/i.test(relPath)) {
      const content = readGitFileAtCommit(repoPath, baseSha, relPath) ?? '';
      if (textMentionsPytest(content)) {
        return true;
      }
    }
  }
  return false;
}

export interface DetectRepoStackOptions {
  /**
   * Optional planned `touches_paths` hint used ONLY when `repoPath` is an empty Git repository
   * (zero non-`.git` entries) during `plan_draft` / `plan_validate` before files are created.
   */
  readonly touchesPathsHint?: readonly string[];
  /** Override pytest availability probe for deterministic unit testing. */
  readonly pytestAvailable?: boolean;
}

/**
 * Deterministically inspects a repository or worktree directory to classify its language stack
 * (`node`, `python`, `go`, or `unknown`) without invoking any LLM or shell command.
 */
export function detectRepoStack(
  repoPath: string,
  options?: DetectRepoStackOptions,
): DetectedRepoStack {
  if (!isDir(repoPath)) {
    return { kind: 'unknown', directoryExists: false };
  }

  let entries: fs.Dirent[];
  try {
    entries = fs
      .readdirSync(repoPath, { withFileTypes: true })
      .filter(
        (entry) => entry.name !== '.git' && !/^state\.sqlite(?:-wal|-shm)?$/.test(entry.name),
      );
  } catch {
    return { kind: 'unknown', directoryExists: false };
  }

  // 1. Node / package.json
  const pkgPath = path.join(repoPath, 'package.json');
  if (isFile(pkgPath)) {
    let nodeScripts: string[] = [];
    let packageManagerField: string | undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        readonly scripts?: Record<string, unknown>;
        readonly packageManager?: unknown;
      };
      if (parsed.scripts !== undefined && typeof parsed.scripts === 'object') {
        nodeScripts = Object.keys(parsed.scripts);
      }
      if (typeof parsed.packageManager === 'string') {
        packageManagerField = parsed.packageManager;
      }
    } catch {
      // Malformed package.json leaves nodeScripts empty (fail-closed)
    }

    const isWorkspace = isFile(path.join(repoPath, 'pnpm-workspace.yaml'));
    const usePnpm =
      isWorkspace ||
      isFile(path.join(repoPath, 'pnpm-lock.yaml')) ||
      packageManagerField?.startsWith('pnpm') === true;

    return {
      kind: 'node',
      directoryExists: true,
      isEmptyRepo: false,
      packageManager: usePnpm ? 'pnpm' : 'npm',
      nodeScripts,
      isWorkspace,
    };
  }

  // 2. Go / go.mod
  if (isFile(path.join(repoPath, 'go.mod'))) {
    return {
      kind: 'go',
      directoryExists: true,
      isEmptyRepo: false,
      hasGoMod: true,
    };
  }

  // 3. Python (*.py + tests/, pyproject.toml, setup.py, requirements.txt, pytest.ini)
  const hasRootPy = entries.some((entry) => entry.isFile() && entry.name.endsWith('.py'));
  const hasPythonManifest = [
    'pyproject.toml',
    'setup.py',
    'setup.cfg',
    'requirements.txt',
    'pytest.ini',
    'Pipfile',
  ].some((name) => isFile(path.join(repoPath, name)));
  const testsDirName = isDir(path.join(repoPath, 'tests'))
    ? 'tests'
    : isDir(path.join(repoPath, 'test'))
      ? 'test'
      : undefined;
  const hasTestsPy = testsDirName !== undefined && dirHasPyFiles(path.join(repoPath, testsDirName));
  const hasSrcPy = isDir(path.join(repoPath, 'src')) && dirHasPyFiles(path.join(repoPath, 'src'));

  if (hasRootPy || hasPythonManifest || hasTestsPy || hasSrcPy) {
    const pyproject = isFile(path.join(repoPath, 'pyproject.toml'))
      ? readUtf8Safe(path.join(repoPath, 'pyproject.toml'))
      : '';
    const hasPythonTypecheck =
      isFile(path.join(repoPath, 'mypy.ini')) ||
      isFile(path.join(repoPath, '.mypy.ini')) ||
      /\[tool\.mypy\b/i.test(pyproject);
    const hasPythonLint =
      isFile(path.join(repoPath, 'ruff.toml')) ||
      isFile(path.join(repoPath, '.ruff.toml')) ||
      /\[tool\.ruff\b/i.test(pyproject);
    const hasPytestEvidence = hasExplicitPytestConfigInDir(
      repoPath,
      entries,
      pyproject,
      testsDirName,
    );
    const pytestReady = hasPytestEvidence && (options?.pytestAvailable ?? isPytestAvailable());

    return {
      kind: 'python',
      directoryExists: true,
      isEmptyRepo: false,
      pythonTestRunner: pytestReady ? 'pytest' : 'unittest',
      pythonTestsDir: testsDirName,
      hasPythonTypecheck,
      hasPythonLint,
    };
  }

  // 4. Completely empty repository (only .git): optionally infer from planned touches_paths
  if (entries.length === 0) {
    const hints = options?.touchesPathsHint ?? [];
    if (hints.some((p) => /\.py$/i.test(p))) {
      return {
        kind: 'python',
        directoryExists: true,
        isEmptyRepo: true,
        pythonTestRunner: 'unittest',
      };
    }
    if (hints.some((p) => /\.go$/i.test(p))) {
      return {
        kind: 'go',
        directoryExists: true,
        isEmptyRepo: true,
        hasGoMod: false,
      };
    }
    return { kind: 'unknown', directoryExists: true, isEmptyRepo: true };
  }

  return { kind: 'unknown', directoryExists: true, isEmptyRepo: false };
}

export interface ResolvedRepoGateCatalog {
  readonly stack: DetectedRepoStack;
  readonly catalog: GateCatalog;
  readonly gateConfigSource?: '.orch/gate.yml' | '.orch/gate.yaml' | null;
}

function readGitFileAtCommit(repoPath: string, baseSha: string, relPath: string): string | null {
  const res = spawnSync('git', ['show', `${baseSha}:${relPath}`], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return res.stdout;
}

function listGitTreeFilesAtCommit(repoPath: string, baseSha: string): string[] | null {
  const res = spawnSync('git', ['ls-tree', '-r', '--name-only', baseSha], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Deterministically detects repository stack strictly from the immutable Git `baseSha` tree
 * (never trusting files modified or added by the Maker inside the worktree — SEC-005).
 */
export function detectRepoStackAtCommit(
  repoPath: string,
  baseSha: string,
  options?: DetectRepoStackOptions,
  prelistedFiles?: string[] | null,
): DetectedRepoStack {
  const files =
    prelistedFiles !== undefined ? prelistedFiles : listGitTreeFilesAtCommit(repoPath, baseSha);
  if (files === null) {
    return detectRepoStack(repoPath, options);
  }
  const fileSet = new Set(files);

  if (fileSet.has('package.json')) {
    const rawPkg = readGitFileAtCommit(repoPath, baseSha, 'package.json') ?? '';
    let nodeScripts: string[] = [];
    let packageManagerField: string | undefined;
    try {
      const parsed = JSON.parse(rawPkg) as {
        readonly scripts?: Record<string, unknown>;
        readonly packageManager?: unknown;
      };
      if (parsed.scripts !== undefined && typeof parsed.scripts === 'object') {
        nodeScripts = Object.keys(parsed.scripts);
      }
      if (typeof parsed.packageManager === 'string') {
        packageManagerField = parsed.packageManager;
      }
    } catch {
      // Malformed package.json at baseSha leaves scripts empty (fail-closed)
    }

    const isWorkspace = fileSet.has('pnpm-workspace.yaml');
    const usePnpm =
      isWorkspace ||
      fileSet.has('pnpm-lock.yaml') ||
      packageManagerField?.startsWith('pnpm') === true;

    return {
      kind: 'node',
      directoryExists: true,
      isEmptyRepo: false,
      packageManager: usePnpm ? 'pnpm' : 'npm',
      nodeScripts,
      isWorkspace,
    };
  }

  if (fileSet.has('go.mod')) {
    return {
      kind: 'go',
      directoryExists: true,
      isEmptyRepo: false,
      hasGoMod: true,
    };
  }

  const hasRootPy = files.some((f) => !f.includes('/') && f.endsWith('.py'));
  const hasPythonManifest = [
    'pyproject.toml',
    'setup.py',
    'setup.cfg',
    'requirements.txt',
    'pytest.ini',
    'Pipfile',
  ].some((name) => fileSet.has(name));
  const testsDirName = files.some((f) => f.startsWith('tests/'))
    ? 'tests'
    : files.some((f) => f.startsWith('test/'))
      ? 'test'
      : undefined;
  const hasTestsPy =
    testsDirName !== undefined &&
    files.some((f) => f.startsWith(`${testsDirName}/`) && f.endsWith('.py'));
  const hasSrcPy = files.some((f) => f.startsWith('src/') && f.endsWith('.py'));

  if (hasRootPy || hasPythonManifest || hasTestsPy || hasSrcPy) {
    const pyproject = fileSet.has('pyproject.toml')
      ? (readGitFileAtCommit(repoPath, baseSha, 'pyproject.toml') ?? '')
      : '';
    const hasPythonTypecheck =
      fileSet.has('mypy.ini') || fileSet.has('.mypy.ini') || /\[tool\.mypy\b/i.test(pyproject);
    const hasPythonLint =
      fileSet.has('ruff.toml') || fileSet.has('.ruff.toml') || /\[tool\.ruff\b/i.test(pyproject);
    const hasPytestEvidence = hasExplicitPytestConfigAtCommit(
      repoPath,
      baseSha,
      files,
      fileSet,
      pyproject,
    );
    const pytestReady = hasPytestEvidence && (options?.pytestAvailable ?? isPytestAvailable());

    return {
      kind: 'python',
      directoryExists: true,
      isEmptyRepo: false,
      pythonTestRunner: pytestReady ? 'pytest' : 'unittest',
      pythonTestsDir: testsDirName,
      hasPythonTypecheck,
      hasPythonLint,
    };
  }

  if (files.length === 0) {
    const hints = options?.touchesPathsHint ?? [];
    if (hints.some((p) => /\.py$/i.test(p))) {
      return {
        kind: 'python',
        directoryExists: true,
        isEmptyRepo: true,
        pythonTestRunner: 'unittest',
      };
    }
    if (hints.some((p) => /\.go$/i.test(p))) {
      return {
        kind: 'go',
        directoryExists: true,
        isEmptyRepo: true,
        hasGoMod: false,
      };
    }
    return { kind: 'unknown', directoryExists: true, isEmptyRepo: true };
  }

  return { kind: 'unknown', directoryExists: true, isEmptyRepo: false };
}

/**
 * Resolves the closed `GateCatalog` strictly from the immutable Git `baseSha` commit (stack
 * detection + optional `.orch/gate.yml` / `.orch/gate.yaml` read via `git show <baseSha>:...`).
 * Never reads Gate commands from the Maker-edited worktree (SEC-005).
 */
export function resolveGateCatalogAtCommit(
  repoPath: string,
  baseSha: string,
  options?: DetectRepoStackOptions & { readonly mode?: 'planning' | 'runtime' },
): ResolvedRepoGateCatalog {
  const mode = options?.mode ?? 'runtime';
  const files = listGitTreeFilesAtCommit(repoPath, baseSha);
  const fileSet = files !== null ? new Set(files) : null;
  const stack = detectRepoStackAtCommit(repoPath, baseSha, options, files);

  let catalog: GateCatalog;
  if (mode === 'planning' && !stack.directoryExists) {
    catalog = DEFAULT_GATE_CATALOG;
  } else if (mode === 'planning' && stack.kind === 'unknown' && stack.isEmptyRepo === true) {
    const hints = options?.touchesPathsHint ?? [];
    catalog =
      hints.length === 0 || hints.some((p) => /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(p))
        ? DEFAULT_GATE_CATALOG
        : buildGateCatalogForStack(stack);
  } else {
    catalog = buildGateCatalogForStack(stack);
  }

  const hasGateYml = fileSet === null || fileSet.has('.orch/gate.yml');
  const hasGateYaml = !hasGateYml && (fileSet === null || fileSet.has('.orch/gate.yaml'));
  const gateYml = hasGateYml ? readGitFileAtCommit(repoPath, baseSha, '.orch/gate.yml') : null;
  const gateYaml =
    gateYml === null && hasGateYaml
      ? readGitFileAtCommit(repoPath, baseSha, '.orch/gate.yaml')
      : null;
  const rawConfig = gateYml ?? gateYaml;
  const gateConfigSource =
    gateYml !== null ? '.orch/gate.yml' : gateYaml !== null ? '.orch/gate.yaml' : null;

  if (rawConfig !== null) {
    const parsed = parseOrchGateConfig(rawConfig);
    catalog = applyOrchGateConfigToCatalog(catalog, parsed);
  }

  return { stack, catalog, gateConfigSource };
}

/**
 * Resolves the effective closed `GateCatalog` for plan drafting/validation (`orch-mcp`, CLI)
 * or runtime Gate execution (`runDeterministicGates`).
 *
 * - For `mode: 'runtime'` (actual worktree execution): ALWAYS enforces the detected worktree
 *   stack strictly — never falls back to Node/pnpm when `package.json` is absent.
 * - For `mode: 'planning'` (`plan_draft` / `plan_validate` / `plan_submit`): uses the detected
 *   stack whenever the repository exists and has files (or Python/Go path hints); preserves
 *   `DEFAULT_GATE_CATALOG` only for nonexistent paths (unit tests) or brand-new empty repos
 *   targeting TS/JS paths before `package.json` is scaffolded.
 */
export function resolveGateCatalogForRepo(
  repoPath: string,
  options?: DetectRepoStackOptions & { readonly mode?: 'planning' | 'runtime' },
): ResolvedRepoGateCatalog {
  const mode = options?.mode ?? 'planning';
  const stack = detectRepoStack(repoPath, options);

  if (mode === 'planning') {
    if (!stack.directoryExists) {
      return { stack, catalog: DEFAULT_GATE_CATALOG };
    }
    if (stack.kind === 'unknown' && stack.isEmptyRepo === true) {
      const hints = options?.touchesPathsHint ?? [];
      if (hints.length === 0 || hints.some((p) => /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(p))) {
        return { stack, catalog: DEFAULT_GATE_CATALOG };
      }
    }
  }

  return {
    stack,
    catalog: buildGateCatalogForStack(stack),
  };
}
