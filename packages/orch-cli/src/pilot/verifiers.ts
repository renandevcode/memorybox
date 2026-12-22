import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { runGit } from '@memorybox/orch-runtime';
import type { Task } from './manifest.js';

export interface Fixture {
  readonly file: string;
  readonly sha256: string;
}

export interface VerifierGateSandbox {
  readonly readonlyFiles: readonly { readonly source: string; readonly target: string }[];
  readonly extraEnv: Readonly<Record<string, string>>;
}

function digest(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

// Controller-only regression test for pilot-06 (be517df touched only src/ without adding a test).
// Appended into the frozen copy of context-compiler-delta.test.ts (which already imports
// LocalStorage, ContextBootstrapOutputSchema, generateUlid, fs, os, path, cleanupDirs, activeStorages).
// Bound read-only solely inside the verifier sandbox; never written to the Maker worktree or manifest.
const PILOT_06_EXTERNAL_REGRESSION_TEST = `
describe('pilot-06 external verifier: ToolRouter clock propagation and delta handoff dedup', () => {
  it('propagates injected clock to PassiveHandoffEngine and avoids re-emitting the same handoff_id in delta bootstrap', async () => {
    const { execFileSync } = await import('node:child_process');
    const { ToolRouter } = await import('../src/index.js');
    const fixedIso = '2025-06-15T12:00:00.000Z';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mb-pilot06-ver-'));
    cleanupDirs.push(root);
    const repoDir = path.join(root, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'pilot@example.test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Pilot'], { cwd: repoDir, stdio: 'ignore' });
    await fs.writeFile(path.join(repoDir, 'index.ts'), 'export const v = 1;\\n', 'utf8');
    execFileSync('git', ['add', 'index.ts'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const storageRes = LocalStorage.open({
      vaultDir: path.join(root, 'personal'),
      dbPath: path.join(root, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    activeStorages.push(storageRes.value);

    const router = new ToolRouter({
      storage: storageRes.value,
      socketPath: path.join(root, 'daemon.sock'),
      startedAtMs: Date.parse(fixedIso),
      now: () => new Date(fixedIso),
    });
    const session: SessionRecord = {
      token_id: generateUlid(),
      client_kind: 'claude-code',
      user_id: 'pilot-verifier',
      allowed_scopes: ['personal', 'project'],
      tenant_id: null,
      allowed_project_ids: null,
      created_at: fixedIso,
      revoked_at: null,
    };
    const handoffRes = await router.dispatch(session, 'memory_handoff', {
      repo_path: repoDir,
      summary: 'Clock propagation check',
      next_steps: ['Verify injected clock propagates to PassiveHandoffEngine'],
    });
    expect(handoffRes.ok).toBe(true);
    if (!handoffRes.ok) return;
    const handoff = handoffRes.value as { readonly id: string; readonly created_at: string };
    expect(handoff.created_at).toBe(fixedIso);

    const boot1Res = await router.dispatch(session, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'claude-code',
    });
    expect(boot1Res.ok).toBe(true);
    if (!boot1Res.ok) return;
    const boot1 = ContextBootstrapOutputSchema.parse(boot1Res.value);
    expect(boot1.handoff?.id).toBe(handoff.id);

    const boot2Res = await router.dispatch(session, 'context_bootstrap', {
      repo_path: repoDir,
      agent: 'claude-code',
      since_receipt_id: boot1.receipt_id,
    });
    expect(boot2Res.ok).toBe(true);
    if (!boot2Res.ok) return;
    const boot2 = ContextBootstrapOutputSchema.parse(boot2Res.value);
    expect(boot2.handoff).toBeUndefined();
  });
});
`;

// Controller-only fixed clock preload for pilot-17 (daace4c precedes the clock-propagation fix
// in be517df, so evals/golden-30.json requires wall clock aligned to its as_of 2026-12-18T12:00:00.000Z).
export const PILOT_17_FIXED_CLOCK_ISO = '2026-12-18T12:00:00.000Z';
export const PILOT_17_CLOCK_SANDBOX_PATH = '/tmp/p3c-pilot17-clock.cjs';
const PILOT_17_CLOCK_PRELOAD_CJS = `'use strict';
const OrigDate = Date;
const baseMs = OrigDate.parse('${PILOT_17_FIXED_CLOCK_ISO}');
function FixedDate(...args) {
  if (!(this instanceof FixedDate)) return new OrigDate(baseMs).toString();
  if (args.length === 0) return new OrigDate(baseMs);
  return new OrigDate(...args);
}
FixedDate.prototype = OrigDate.prototype;
FixedDate.now = () => baseMs;
FixedDate.parse = OrigDate.parse;
FixedDate.UTC = OrigDate.UTC;
Object.setPrototypeOf(FixedDate, OrigDate);
globalThis.Date = FixedDate;
`;
export const PILOT_17_CLOCK_SHA256 = digest(PILOT_17_CLOCK_PRELOAD_CJS);

export async function freezeVerifiers(
  source: string,
  output: string,
  task: Task,
): Promise<Fixture[]> {
  const files = task.gates.flatMap((g) => (g.argv[0] === 'test' ? g.argv.slice(1) : []));
  const fixtures: Fixture[] = [];
  for (const file of files) {
    const entry = (await runGit(source, ['ls-tree', task.reference, '--', file])).stdout;
    if (!/^100(?:644|755) blob /.test(entry))
      throw new Error(`Reference verifier missing or not a regular file for ${task.id}`);
    let content = (await runGit(source, ['show', `${task.reference}:${file}`])).stdout;
    if (task.id === 'pilot-06' && file === 'packages/daemon/tests/context-compiler-delta.test.ts') {
      content = `${content.trimEnd()}\n${PILOT_06_EXTERNAL_REGRESSION_TEST}`;
    }
    const sha256 = digest(content);
    const dest = path.join(output, 'verifiers', task.id, sha256);
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, content, { mode: 0o600 });
    fixtures.push({ file, sha256 });
  }
  if (task.id === 'pilot-17') {
    const clockDest = path.join(output, 'verifiers', task.id, PILOT_17_CLOCK_SHA256);
    await mkdir(path.dirname(clockDest), { recursive: true, mode: 0o700 });
    await writeFile(clockDest, PILOT_17_CLOCK_PRELOAD_CJS, { mode: 0o600 });
  }
  return fixtures;
}

export async function verifierBindings(
  output: string,
  taskId: string,
  worktree: string,
  fixtures: readonly Fixture[],
) {
  const bindings = [];
  for (const fixture of fixtures) {
    const target = path.resolve(worktree, fixture.file);
    if (!target.startsWith(worktree + path.sep) || !/^[a-f0-9]{64}$/.test(fixture.sha256))
      throw new Error('Invalid historical verifier binding');
    const source = path.join(output, 'verifiers', taskId, fixture.sha256);
    if (digest(await readFile(source)) !== fixture.sha256)
      throw new Error('Historical verifier contents changed since estimate');
    bindings.push({ source, target });
  }
  return bindings;
}

export async function verifierGateSandbox(
  output: string,
  taskId: string,
  worktree: string,
  fixtures: readonly Fixture[],
): Promise<VerifierGateSandbox> {
  const readonlyFiles = await verifierBindings(output, taskId, worktree, fixtures);
  if (taskId !== 'pilot-17') return { readonlyFiles, extraEnv: {} };
  const clockSource = path.join(output, 'verifiers', taskId, PILOT_17_CLOCK_SHA256);
  if (digest(await readFile(clockSource)) !== PILOT_17_CLOCK_SHA256)
    throw new Error('Historical verifier clock preload changed since estimate');
  return {
    readonlyFiles: [...readonlyFiles, { source: clockSource, target: PILOT_17_CLOCK_SANDBOX_PATH }],
    extraEnv: { NODE_OPTIONS: `--require ${PILOT_17_CLOCK_SANDBOX_PATH}` },
  };
}
