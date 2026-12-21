import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import * as path from 'node:path';
import {
  buildExecutorSandboxCommand,
  probeBwrapAvailability,
  runGit,
} from '@memorybox/orch-runtime';
import type { Task } from './manifest.js';
import { persist } from './checkpoint.js';
import { freezeVerifiers, verifierBindings, type Fixture } from './verifiers.js';

export async function command(
  executable: string,
  argv: readonly string[],
  cwd: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(executable, [...argv], {
      cwd,
      env: options?.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') reject(error);
      }
    }, options?.timeoutMs ?? 300_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-32_768);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-32_768);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stdout, stderr });
    });
  });
}

async function git(dir: string, args: readonly string[]): Promise<string> {
  const result = await command('git', args, dir, {
    env: {
      PATH: process.env['PATH'],
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  if (result.code !== 0) throw new Error(`Git ${args[0]} failed in pilot repository`);
  return result.stdout.trim();
}

export async function outputDirectory(directory: string, source: string): Promise<string> {
  const absolute = path.resolve(directory);
  // Resolve existing ancestors before mkdir so a symlink cannot redirect writes into Git.
  let parent = absolute;
  for (;;) {
    try {
      await access(parent);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      parent = path.dirname(parent);
    }
  }
  const resolved = path.resolve(await realpath(parent), path.relative(parent, absolute));
  if (
    resolved === source ||
    resolved.startsWith(source + path.sep) ||
    source.startsWith(resolved + path.sep)
  )
    throw new Error('--output-dir must be separate from the source repository');
  const probe = await runGit(parent, ['rev-parse', '--is-inside-work-tree'], {
    allowFailure: true,
  });
  if (probe.exitCode === 0) throw new Error('--output-dir must be outside Git');
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  return resolved;
}

export async function isolatedRepo(
  source: string,
  dir: string,
  revision: string,
  forbidden?: string,
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await git(dir, ['init', '--quiet']);
  await git(dir, ['fetch', '--no-tags', '--no-write-fetch-head', source, revision]);
  await git(dir, ['checkout', '--quiet', '--detach', revision]);
  await git(dir, ['config', 'user.email', 'pilot@localhost']);
  await git(dir, ['config', 'user.name', 'P3C Pilot']);
  if (
    (await git(dir, ['rev-parse', 'HEAD'])) !== revision ||
    (await git(dir, ['status', '--porcelain'])) ||
    (await git(dir, ['remote'])) ||
    (await git(dir, ['for-each-ref', '--format=%(refname)']))
  )
    throw new Error('Unexpected isolated Git state');
  try {
    await access(path.join(dir, '.git', 'objects', 'info', 'alternates'));
    throw new Error('Pilot object store uses alternates');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (forbidden) await assertReferenceAbsent(dir, forbidden);
}

export async function assertReferenceAbsent(dir: string, forbidden: string): Promise<void> {
  const check = await command('git', ['cat-file', '-e', `${forbidden}^{commit}`], dir);
  if (check.code !== 128) throw new Error('Reference commit absent check failed');
}

export interface CalibratedSide {
  readonly setup: string;
  readonly gates: readonly { id: string; exitCode: number | null }[];
}
interface Calibration {
  readonly id: string;
  readonly isolated: boolean;
  readonly base: CalibratedSide | null;
  readonly reference: CalibratedSide | null;
  readonly calibrated: boolean;
  readonly fixtures?: readonly Fixture[];
  readonly baseSha?: string;
  readonly referenceSha?: string;
  readonly reason?: string;
}
const offlineEnv = () => ({
  PATH: process.env['PATH'],
  HOME: process.env['HOME'],
  PNPM_HOME: process.env['PNPM_HOME'],
  CI: '1',
  COREPACK_ENABLE_NETWORK: '0',
  npm_config_offline: 'true',
  MEMORYBOX_ROLE: 'executor',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});
function setupReason(error: string, code: number | null) {
  if (code === null) return 'setup timeout';
  if (/NO_OFFLINE|not.*(?:cache|store)|not.*available.*offline/i.test(error))
    return 'offline dependency cache miss';
  if (/permission denied|read.only/i.test(error)) return 'offline cache permission';
  return `offline setup exit ${code}`;
}

async function calibrateSide(
  task: Task,
  dir: string,
  empty: string,
  source: string,
  output: string,
  fixtures: readonly Fixture[],
) {
  let setup;
  try {
    setup = await command(
      'pnpm',
      ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'],
      dir,
      { env: offlineEnv(), timeoutMs: 90_000 },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { setup: 'pnpm unavailable', gates: [] };
    throw error;
  }
  if (setup.code !== 0)
    return { setup: setupReason(setup.stdout + setup.stderr, setup.code), gates: [] };
  const readonlyFiles = await verifierBindings(output, task.id, dir, fixtures);
  const sandbox = (args: readonly string[]) =>
    buildExecutorSandboxCommand({
      worktreeDir: dir,
      command: ['pnpm', ...args],
      emptyRoDir: empty,
      maskDirs: [source],
      networkDisabled: true,
      readonlyFiles,
      allowlistedEnv: { CI: '1', COREPACK_ENABLE_NETWORK: '0', npm_config_offline: 'true' },
    });
  const gates: { id: string; exitCode: number | null }[] = [];
  for (const gate of task.gates) {
    const spec = sandbox(gate.argv);
    const result = await command(spec.executable, spec.argv, dir, {
      env: spec.env,
      timeoutMs: 60_000,
    });
    gates.push({ id: gate.id, exitCode: result.code });
    if (result.code !== 0) break;
  }
  return { setup: 'passed', gates };
}

async function calibrate(
  task: Task,
  source: string,
  output: string,
  sandboxReady: boolean,
): Promise<Calibration> {
  const work = await mkdtemp(path.join(output, 'calibration-'));
  const base = path.join(work, 'base');
  const reference = path.join(work, 'reference');
  const empty = path.join(work, 'empty');
  let isolated = false;
  try {
    const parent = (await runGit(source, ['rev-parse', `${task.reference}^`])).stdout.trim();
    if (parent !== task.base) throw new Error('Reference parent mismatch');
    await isolatedRepo(source, base, task.base, task.reference);
    isolated = true;
    if (!sandboxReady)
      return {
        id: task.id,
        isolated,
        base: null,
        reference: null,
        calibrated: false,
        reason: 'bwrap unavailable',
      };
    await isolatedRepo(source, reference, task.reference);
    const fixtures = await freezeVerifiers(source, output, task);
    const [baseResult, referenceResult] = await Promise.all([
      calibrateSide(task, base, empty, source, output, fixtures),
      calibrateSide(task, reference, empty, source, output, fixtures),
    ]);
    const baseFails =
      baseResult.setup === 'passed' &&
      baseResult.gates.some((g) => g.exitCode === 1 && g.id.endsWith('-tests'));
    const refPasses =
      referenceResult.gates.length === task.gates.length &&
      referenceResult.gates.every((g) => g.exitCode === 0);
    return {
      id: task.id,
      isolated,
      base: baseResult,
      reference: referenceResult,
      calibrated: baseFails && refPasses,
      fixtures,
      baseSha: task.base,
      referenceSha: task.reference,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      /Git |Reference |object store|object|isolated Git/.test(error.message)
    )
      return {
        id: task.id,
        isolated,
        base: null,
        reference: null,
        calibrated: false,
        reason: error.message,
      };
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function version(binary: string, output: string): Promise<string | null> {
  const home = await mkdtemp(path.join(output, 'version-'));
  try {
    const v = await command(binary, ['--version'], home, {
      timeoutMs: 5_000,
      env: { PATH: process.env['PATH'], HOME: home, CODEX_HOME: path.join(home, 'codex') },
    });
    return v.code === 0 ? (v.stdout.trim().split('\n')[0]?.slice(0, 120) ?? null) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
export interface PilotPolicy {
  readonly claudeModel?: string;
  readonly codexModel?: string;
  readonly externalAllowed: boolean;
}

export async function estimate(
  tasks: readonly Task[],
  source: string,
  output: string,
  policy: PilotPolicy,
) {
  const sandboxReady = probeBwrapAvailability().available;
  const providers = await Promise.all([
    version('claude', output).then((version) => ({
      provider: 'claude-code',
      version,
      model: policy.claudeModel ?? null,
    })),
    version('codex', output).then((version) => ({
      provider: 'codex',
      version,
      model: policy.codexModel ?? null,
    })),
  ]);
  const calibrated: Calibration[] = [];
  for (let index = 0; index < tasks.length; index += 4) {
    const batch = await Promise.all(
      tasks.slice(index, index + 4).map((task) => calibrate(task, source, output, sandboxReady)),
    );
    calibrated.push(...batch);
    await persist(path.join(output, 'estimate-progress.json'), calibrated);
  }
  const transmission = policy.externalAllowed && providers.every((p) => p.model && p.version);
  const result = {
    mode: 'estimate',
    llmCalls: 0,
    plannedRuns: 80,
    calibrationRuns: 4,
    repairLimit: 1,
    cliInvocationsUpperBound: 320,
    assumedMinutesPerRun: [5, 15],
    estimatedWallMinutes: [400, 1200],
    providers,
    transmission: transmission ? 'configured' : 'blocked',
    sandboxReady,
    isolated: calibrated.filter((t) => t.isolated).length,
    calibrated: calibrated.filter((t) => t.calibrated).length,
    tasks: calibrated,
  };
  await persist(path.join(output, 'estimate.json'), result);
  return result;
}
