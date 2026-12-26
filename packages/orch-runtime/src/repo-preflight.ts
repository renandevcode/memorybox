import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PlanSpec } from '@memorybox/contracts';
import { DEFAULT_GATE_CATALOG, type GateCatalog } from '@memorybox/orch-core';
import { formatSecretScanSummary, redactText, scanTextForSecrets } from '@memorybox/redaction';
import {
  ensureDisposableWorktree,
  isAccessibleGitRepo,
  removeDisposableWorktree,
  resolveRefSha,
  runGit,
} from './git-worktree.js';
import { resolveGateCatalogAtCommit } from './repo-stack.js';
import { ProcessSupervisor } from './supervisor.js';
import { ensureWorkspaceDependenciesBuilt } from './worktree-deps.js';

export interface InitialCommitProposal {
  readonly hasGitignore: boolean;
  readonly candidateFilesCount: number;
  readonly sampleFiles: readonly string[];
  readonly secretsFoundCount: number;
  readonly secretSummary: string | null;
  readonly safeToCommit: boolean;
  readonly suggestedMessage: string;
}

export interface RepoPreflightReport {
  readonly repoPath: string;
  readonly exists: boolean;
  readonly isGitRepo: boolean;
  readonly hasHead: boolean;
  readonly headSha: string | null;
  readonly isDirty: boolean;
  readonly uncommittedChanges: readonly string[];
  readonly initialCommitProposal: InitialCommitProposal | null;
}

export class InitialCommitBlockedError extends Error {
  readonly secretsFoundCount: number;
  readonly secretSummary: string;

  constructor(secretsFoundCount: number, secretSummary: string) {
    super(
      `Refusing to create initial commit: detected ${secretsFoundCount} potential secret(s) (${secretSummary})`,
    );
    this.name = 'InitialCommitBlockedError';
    this.secretsFoundCount = secretsFoundCount;
    this.secretSummary = secretSummary;
  }
}

const IGNORED_PREFLIGHT_PREFIXES = ['.memorybox/'];
const IGNORED_ORCH_STATE_DB_REGEX = /(?:^|\/)state\.sqlite(?:-wal|-shm)?$/;

function isIgnoredPreflightPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (IGNORED_ORCH_STATE_DB_REGEX.test(norm)) return true;
  return IGNORED_PREFLIGHT_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

async function listCandidateInitialFiles(repoPath: string): Promise<string[]> {
  const res = await runGit(repoPath, ['ls-files', '--others', '--exclude-standard', '-z'], {
    allowFailure: true,
  });
  if (res.exitCode === 0) {
    return res.stdout
      .split('\0')
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !isIgnoredPreflightPath(p))
      .sort();
  }
  return [];
}

async function scanFilesForInitialCommitSecrets(
  repoPath: string,
  relPaths: readonly string[],
): Promise<{ readonly secretsFoundCount: number; readonly secretSummary: string | null }> {
  const findings = [];
  for (const rel of relPaths.slice(0, 500)) {
    const abs = path.join(repoPath, rel);
    try {
      const stat = await fs.lstat(abs);
      if (!stat.isFile() || stat.size > 512 * 1024) continue;
      const buf = await fs.readFile(abs);
      // Skip binary files (NUL byte)
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
      const scan = scanTextForSecrets(text);
      for (const finding of scan.findings) {
        findings.push(finding);
      }
    } catch {
      // ignore unreadable entry
    }
  }
  return {
    secretsFoundCount: findings.length,
    secretSummary: findings.length > 0 ? formatSecretScanSummary(findings) : null,
  };
}

/**
 * Inspects a repository prior to plan approval (Fase 2.2-A):
 * - Detects unborn `HEAD` (no commits yet) and prepares a safe initial-commit proposal checked
 *   against `.gitignore` and `@memorybox/redaction`.
 * - Detects uncommitted staged/unstaged/untracked changes so they are NEVER silently ignored.
 */
export async function inspectRepoPreflight(repoPath: string): Promise<RepoPreflightReport> {
  let exists = false;
  try {
    exists = (await fs.stat(repoPath)).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) {
    return {
      repoPath,
      exists: false,
      isGitRepo: false,
      hasHead: false,
      headSha: null,
      isDirty: false,
      uncommittedChanges: [],
      initialCommitProposal: null,
    };
  }

  const isGitRepo = await isAccessibleGitRepo(repoPath);
  if (!isGitRepo) {
    return {
      repoPath,
      exists: true,
      isGitRepo: false,
      hasHead: false,
      headSha: null,
      isDirty: false,
      uncommittedChanges: [],
      initialCommitProposal: null,
    };
  }

  const headSha = await resolveRefSha(repoPath, 'HEAD');
  if (headSha === null) {
    let hasGitignore = false;
    try {
      hasGitignore = (await fs.stat(path.join(repoPath, '.gitignore'))).isFile();
    } catch {
      hasGitignore = false;
    }
    const candidates = await listCandidateInitialFiles(repoPath);
    const { secretsFoundCount, secretSummary } = await scanFilesForInitialCommitSecrets(
      repoPath,
      candidates,
    );
    return {
      repoPath,
      exists: true,
      isGitRepo: true,
      hasHead: false,
      headSha: null,
      isDirty: candidates.length > 0,
      uncommittedChanges: candidates.slice(0, 50),
      initialCommitProposal: {
        hasGitignore,
        candidateFilesCount: candidates.length,
        sampleFiles: candidates.slice(0, 20),
        secretsFoundCount,
        secretSummary,
        safeToCommit: secretsFoundCount === 0,
        suggestedMessage: 'chore: initial baseline commit',
      },
    };
  }

  const statusRes = await runGit(repoPath, ['status', '--porcelain=v1', '-z', '-uall'], {
    allowFailure: true,
  });
  const uncommitted: string[] = [];
  if (statusRes.exitCode === 0 && statusRes.stdout.length > 0) {
    const tokens = statusRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token === undefined || token.length < 3) continue;
      const xy = token.slice(0, 2);
      const filePath = token.slice(3);
      if (xy.includes('R') || xy.includes('C')) {
        i += 1;
      }
      if (!isIgnoredPreflightPath(filePath)) {
        uncommitted.push(`${xy.trim() || 'M'} ${filePath}`);
      }
    }
  }

  return {
    repoPath,
    exists: true,
    isGitRepo: true,
    hasHead: true,
    headSha,
    isDirty: uncommitted.length > 0,
    uncommittedChanges: uncommitted,
    initialCommitProposal: null,
  };
}

const DEFAULT_SAFE_GITIGNORE = `# Generated by Memory Box Orchestrator preflight
.env
.env.*
node_modules/
__pycache__/
*.pyc
.pytest_cache/
.venv/
dist/
`;

/**
 * Creates a safe initial commit on an unborn-HEAD repository after verifying `.gitignore` and
 * scanning every candidate file with `@memorybox/redaction` (fail-closed if secrets are found).
 * Never executes repository git hooks (`core.hooksPath=/dev/null`).
 */
export async function createSafeInitialCommit(
  repoPath: string,
  options?: {
    readonly message?: string;
    readonly ensureGitignore?: boolean;
  },
): Promise<{
  readonly commitSha: string;
  readonly filesCommitted: number;
  readonly createdGitignore: boolean;
}> {
  const existingHead = await resolveRefSha(repoPath, 'HEAD');
  if (existingHead !== null) {
    return { commitSha: existingHead, filesCommitted: 0, createdGitignore: false };
  }

  // Scan all candidate files BEFORE modifying anything on disk so a secret-blocked attempt
  // never leaves untracked side effects (such as a newly written .gitignore) behind.
  const preCandidates = await listCandidateInitialFiles(repoPath);
  const { secretsFoundCount, secretSummary } = await scanFilesForInitialCommitSecrets(
    repoPath,
    preCandidates,
  );
  if (secretsFoundCount > 0) {
    throw new InitialCommitBlockedError(
      secretsFoundCount,
      secretSummary ?? 'secrets detected by @memorybox/redaction',
    );
  }

  let createdGitignore = false;
  const gitignorePath = path.join(repoPath, '.gitignore');
  let hasGitignore = false;
  try {
    hasGitignore = (await fs.stat(gitignorePath)).isFile();
  } catch {
    hasGitignore = false;
  }
  if (!hasGitignore && options?.ensureGitignore !== false) {
    await fs.writeFile(gitignorePath, DEFAULT_SAFE_GITIGNORE, 'utf8');
    createdGitignore = true;
  }

  const candidates = await listCandidateInitialFiles(repoPath);

  for (const rel of candidates) {
    await runGit(repoPath, ['add', '--', rel]);
  }
  const message = options?.message ?? 'chore: initial baseline commit';
  await runGit(repoPath, [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'user.name=MemoryBox Orchestrator',
    '-c',
    'user.email=orchestrator@memorybox.local',
    'commit',
    ...(candidates.length === 0 ? ['--allow-empty'] : []),
    '-m',
    message,
  ]);
  const commitSha = (await resolveRefSha(repoPath, 'HEAD')) ?? '';
  if (!/^[0-9a-f]{40}$/i.test(commitSha)) {
    throw new Error('Failed to resolve initial commit SHA after creating safe initial commit');
  }
  return { commitSha, filesCommitted: candidates.length, createdGitignore };
}

export interface BaselineGatePreflightResult {
  readonly ok: boolean;
  readonly skippedEmptyRepo: boolean;
  readonly gateConfigSource: '.orch/gate.yml' | '.orch/gate.yaml' | null;
  readonly executedGates: readonly {
    readonly gateId: string;
    readonly passed: boolean;
    readonly exitCode: number;
    readonly outputRedacted: string;
  }[];
  readonly summaryRedacted: string;
}

/**
 * Executes all required command gates declared in the plan against an immutable clean worktree
 * checked out at `baseSha` (reading Gate commands and optional `.orch/gate.yml` strictly from
 * `baseSha`, never from the user's dirty checkout or Maker edits). Fails preflight if the
 * baseline is already red.
 */
export async function runBaselineGatePreflight(input: {
  readonly repoPath: string;
  readonly baseSha: string;
  readonly plan: PlanSpec;
  readonly catalog?: GateCatalog;
  readonly supervisor?: ProcessSupervisor;
}): Promise<BaselineGatePreflightResult> {
  const resolved =
    input.catalog !== undefined
      ? {
          stack: null,
          catalog: input.catalog,
          gateConfigSource: null as '.orch/gate.yml' | '.orch/gate.yaml' | null,
        }
      : resolveGateCatalogAtCommit(input.repoPath, input.baseSha, { mode: 'runtime' });

  if (
    resolved.stack !== null &&
    resolved.stack.isEmptyRepo === true &&
    resolved.gateConfigSource === null
  ) {
    return {
      ok: true,
      skippedEmptyRepo: true,
      gateConfigSource: null,
      executedGates: [],
      summaryRedacted: 'Baseline gate check skipped on empty initial repository',
    };
  }

  // Deduplicate required command gates across all plan tasks (skipping file_exists/grep builtins
  // which assert post-implementation outputs rather than baseline health).
  const seen = new Set<string>();
  const commandChecks: Array<{
    readonly gateId: string;
    readonly args?: Readonly<Record<string, string | number | boolean>>;
  }> = [];
  for (const task of input.plan.tasks) {
    for (const check of task.acceptance) {
      if (!check.required) continue;
      const def = resolved.catalog[check.cmd];
      if (def === undefined) {
        if (DEFAULT_GATE_CATALOG[check.cmd] !== undefined) continue;
        return {
          ok: false,
          skippedEmptyRepo: false,
          gateConfigSource: resolved.gateConfigSource ?? null,
          executedGates: [
            {
              gateId: check.cmd,
              passed: false,
              exitCode: 2,
              outputRedacted: `Unregistered gate_id "${check.cmd}" rejected at baseline preflight (SEC-005)`,
            },
          ],
          summaryRedacted: `Unregistered gate_id "${check.cmd}"`,
        };
      }
      if (def.kind !== 'command') continue;
      const key = `${check.cmd}:${JSON.stringify(check.args ?? {})}`;
      if (seen.has(key)) continue;
      seen.add(key);
      commandChecks.push({ gateId: check.cmd, args: check.args });
    }
  }

  if (commandChecks.length === 0) {
    return {
      ok: true,
      skippedEmptyRepo: false,
      gateConfigSource: resolved.gateConfigSource ?? null,
      executedGates: [],
      summaryRedacted: 'No required command gates to verify on baseline',
    };
  }

  const supervisor = input.supervisor ?? new ProcessSupervisor();
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orch-baseline-preflight-'));
  const tempWorktree = path.join(tempRoot, 'wt');
  const executedGates: Array<{
    readonly gateId: string;
    readonly passed: boolean;
    readonly exitCode: number;
    readonly outputRedacted: string;
  }> = [];

  try {
    await ensureDisposableWorktree({
      repoPath: input.repoPath,
      worktreePath: tempWorktree,
      baseSha: input.baseSha,
    });

    const safeGateEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (
        /TELEGRAM/i.test(k) ||
        k === 'ORCH_EVENTS_TOKEN' ||
        k === 'ORCH_CONTEXT_TOKEN' ||
        k === 'ORCH_REVIEW_TOKEN' ||
        k === 'MEMORYBOX_TOKEN' ||
        k === 'MEMORYBOX_WRITE_TOKEN' ||
        k === 'MEMORYBOX_ADMIN_TOKEN'
      ) {
        continue;
      }
      safeGateEnv[k] = v;
    }
    safeGateEnv['MEMORYBOX_ROLE'] = 'executor';
    safeGateEnv['PYTHONDONTWRITEBYTECODE'] = '1';
    safeGateEnv['GOCACHE'] = '/tmp/go-build-cache';

    const workspaceBootstrap = await ensureWorkspaceDependenciesBuilt({
      worktreePath: tempWorktree,
      commandChecks,
      supervisor,
      env: safeGateEnv,
    });
    if (workspaceBootstrap.ran && !workspaceBootstrap.passed) {
      executedGates.push({
        gateId: 'workspace_build',
        passed: false,
        exitCode: workspaceBootstrap.exitCode,
        outputRedacted: workspaceBootstrap.outputRedacted,
      });
    }

    if (executedGates.length === 0) {
      for (const check of commandChecks) {
        const def = resolved.catalog[check.gateId]!;
        if (def.kind !== 'command') continue;
        const cmd = def.buildCommand(check.args);
        const res = await supervisor.run({
          executable: cmd.executable,
          argv: cmd.argv,
          cwd: tempWorktree,
          env: safeGateEnv,
          wallTimeoutMs: def.defaultTimeoutMs,
          idleTimeoutMs: def.defaultTimeoutMs,
        });
        const passed = res.exitReason === 'EXITED' && res.exitCode === 0;
        const combined = [res.stdoutRedacted, res.stderrRedacted]
          .filter((s) => s.trim().length > 0)
          .join('\n');
        executedGates.push({
          gateId: check.gateId,
          passed,
          exitCode: res.exitCode ?? 1,
          outputRedacted: redactText(
            combined ||
              res.spawnError ||
              `Baseline gate "${check.gateId}" exited ${String(res.exitCode)}`,
          ).redacted.slice(0, 1500),
        });
      }
    }
  } finally {
    await removeDisposableWorktree(input.repoPath, tempWorktree).catch(() => undefined);
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  const failed = executedGates.filter((g) => !g.passed);
  const ok = failed.length === 0;
  const summaryRedacted = ok
    ? `Baseline verde (${executedGates.length} gate(s) aprovados em ${input.baseSha.slice(0, 10)})`
    : redactText(
        `Baseline já está vermelha em ${input.baseSha.slice(0, 10)}: ${failed
          .map((f) => `${f.gateId} (exit=${f.exitCode}): ${f.outputRedacted.slice(0, 300)}`)
          .join('; ')}`,
      ).redacted;

  return {
    ok,
    skippedEmptyRepo: false,
    gateConfigSource: resolved.gateConfigSource ?? null,
    executedGates,
    summaryRedacted,
  };
}
