#!/usr/bin/env node
/**
 * P3C Paired Pilot bootstrap & 1-command launcher (`--prepare-only` | `--live`).
 *
 * Keeps ADR-001 intact: this standalone harness script orchestrates the two isolated Memory Box
 * daemons (`richSocket` with code.db depth-1 BFS + `continuitySocket` with
 * `MEMORYBOX_PILOT_CONTINUITY_ONLY=1`), issues a strictly read-only `P3C_CONTEXT_TOKEN`
 * (`capabilities: ['context:compile']`), seeds the 20 isolated base repositories + frozen
 * WorkItems into `<output>/corpus.json`, and (when `--live` is explicitly requested with
 * `--allow-external`, `--claude-model`, and `--codex-model`) launches `orch pilot --live`.
 *
 * Security & temporal isolation:
 * - Never touches `~/.memorybox` or `~/.orchestrator` (all state lives inside `--output-dir`).
 * - Each isolated base repo is checked out strictly at `task.base` with `assertReferenceAbsent`.
 * - Never prints raw `P3C_CONTEXT_TOKEN`.
 * - Fails closed if `--live` is invoked without `--allow-external` and both explicit models.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateUlid } from '../packages/core/dist/index.js';
import { FileTokenStore } from '../packages/daemon/dist/index.js';
import {
  assertReferenceAbsent,
  isolatedRepo,
  outputDirectory,
} from '../packages/orch-cli/dist/pilot/preflight.js';
import { loadManifest } from '../packages/orch-cli/dist/pilot/manifest.js';
import { ContextCompilerClient, runGit } from '../packages/orch-runtime/dist/index.js';
import { CodeIndexDatabase, LocalStorage } from '../packages/storage-local/dist/index.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DAEMON_BIN = path.join(REPO_ROOT, 'packages/daemon/dist/bin.js');
const ORCH_CLI_BIN = path.join(REPO_ROOT, 'packages/orch-cli/dist/bin.js');
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

function pilotRepoId(taskId) {
  return `memorybox-p3c:${taskId}`;
}

async function exists(target) {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

async function waitForSocket(socketPath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const sock = net.createConnection(socketPath);
        sock.once('connect', () => {
          sock.destroy();
          resolve();
        });
        sock.once('error', reject);
      });
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for daemon socket ${socketPath}`);
      }
      await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
    }
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = globalThis.setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already exited child.
      }
      resolve();
    }, 5_000);
    child.once('close', () => {
      globalThis.clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      globalThis.clearTimeout(timer);
      resolve();
    }
  });
}

function spawnDaemon({ homeDir, socketPath, tokenStorePath, continuityOnly }) {
  const child = spawn(process.execPath, [DAEMON_BIN], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      PATH: process.env['PATH'],
      HOME: homeDir,
      LANG: 'C.UTF-8',
      MEMORYBOX_HOME: homeDir,
      MEMORYBOX_SOCKET_PATH: socketPath,
      MEMORYBOX_TOKEN_STORE_PATH: tokenStorePath,
      MEMORYBOX_PID_FILE: path.join(homeDir, 'daemon.pid'),
      MEMORYBOX_PILOT_CONTINUITY_ONLY: continuityOnly ? '1' : '0',
    },
  });
  let stderrTail = '';
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4096);
  });
  return {
    child,
    getStderr: () => stderrTail,
  };
}

async function loadExistingWorkItems(corpusPath, tasks) {
  if (!(await exists(corpusPath))) return null;
  try {
    const parsed = JSON.parse(await fs.readFile(corpusPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.workItems) return null;
    for (const task of tasks) {
      if (!ULID_RE.test(parsed.workItems[task.id] ?? '')) return null;
    }
    return parsed.workItems;
  } catch {
    return null;
  }
}

async function ensureToken(tokenStorePath, tokenFilePath) {
  if ((await exists(tokenStorePath)) && (await exists(tokenFilePath))) {
    const rawToken = (await fs.readFile(tokenFilePath, 'utf8')).trim();
    const store = new FileTokenStore(tokenStorePath);
    const verified = await store.verifyToken(rawToken);
    if (verified.ok && verified.value !== null) {
      return rawToken;
    }
  }
  await fs.mkdir(path.dirname(tokenStorePath), { recursive: true, mode: 0o700 });
  const store = new FileTokenStore(tokenStorePath);
  // SEC-001: strictly read-only context:compile capability (never facts:activate or writes).
  const issued = await store.issueToken({
    client_kind: 'orchestrator',
    user_id: 'pilot-p3c',
    allowed_scopes: ['project'],
    capabilities: ['context:compile'],
  });
  if (!issued.ok) {
    throw new Error(`Failed to issue read-only pilot token: ${issued.error.message}`);
  }
  await fs.writeFile(tokenFilePath, `${issued.value.rawToken}\n`, { mode: 0o600 });
  return issued.value.rawToken;
}

async function seedStorage(baseDir, tasks, workItems) {
  const storageRes = LocalStorage.open({
    vaultDir: path.join(baseDir, 'personal'),
    dbPath: path.join(baseDir, 'index.sqlite'),
  });
  if (!storageRes.ok) {
    throw new Error(`Failed to open pilot LocalStorage at ${baseDir}: ${storageRes.error.message}`);
  }
  const storage = storageRes.value;
  try {
    for (const task of tasks) {
      const workItemId = workItems[task.id];
      const repoId = pilotRepoId(task.id);
      const upserted = storage.upsertWorkItem({
        work_item_id: workItemId,
        workspace_id: 'pilot-p3c',
        repo_id: repoId,
        title: `${task.id}: ${task.category}`,
        touches_paths: [...task.paths],
        status: 'active',
        lease_owner: 'orchestrator',
        caller_lease_owner: 'orchestrator',
        force_lease: true,
      });
      if (!upserted.ok) {
        throw new Error(`Failed to seed WorkItem ${task.id}: ${upserted.error.message}`);
      }
      const existingCp = storage.getLatestWorkCheckpointByWorkItem(workItemId);
      if (existingCp.ok && existingCp.value === null) {
        const cp = storage.appendWorkCheckpoint({
          work_item_id: workItemId,
          source: 'orchestrator_outbox',
          provider: 'pilot-p3c',
          base_commit: task.base,
          objective: task.objective,
          verified: [],
          changes: [],
          pending: ['Satisfy frozen acceptance gates'],
          decisions: [],
          next_action: 'Implement the task objective and verify acceptance gates',
        });
        if (!cp.ok) {
          throw new Error(`Failed to seed WorkCheckpoint ${task.id}: ${cp.error.message}`);
        }
      }
    }
  } finally {
    storage.close();
  }
}

async function prepareCorpus({ source, output, tasks, manifestBaselineSha }) {
  const daemonRoot = path.join(output, 'd');
  const richDir = path.join(daemonRoot, 'rich');
  const continuityDir = path.join(daemonRoot, 'continuity');
  const richSocket = path.join(daemonRoot, 'rich.sock');
  const continuitySocket = path.join(daemonRoot, 'continuity.sock');
  const tokenStorePath = path.join(daemonRoot, 'tokens.json');
  const tokenFilePath = path.join(daemonRoot, 'context.token');
  const corpusPath = path.join(output, 'corpus.json');

  await fs.mkdir(richDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(continuityDir, { recursive: true, mode: 0o700 });

  const workItems =
    (await loadExistingWorkItems(corpusPath, tasks)) ??
    Object.fromEntries(tasks.map((task) => [task.id, generateUlid()]));

  // Ensure all 20 isolated base repositories exist at task.base with reference strictly absent.
  for (const task of tasks) {
    const repoPath = path.join(output, 'repos', task.id);
    if (!(await exists(path.join(repoPath, '.git')))) {
      await isolatedRepo(source, repoPath, task.base, task.reference);
    } else {
      const head = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
      if (head !== task.base) {
        throw new Error(`Existing pilot repo ${task.id} HEAD does not match frozen base_sha`);
      }
      await assertReferenceAbsent(repoPath, task.reference);
    }
  }

  // Seed frozen WorkItems + WorkCheckpoints in both isolated daemons.
  await seedStorage(richDir, tasks, workItems);
  await seedStorage(continuityDir, tasks, workItems);

  // Index each isolated base checkout into rich's code.db under its task-scoped repoId.
  const codeDbRes = CodeIndexDatabase.open(path.join(richDir, 'code.db'));
  if (!codeDbRes.ok) {
    throw new Error(`Failed to open rich code.db: ${codeDbRes.error.message}`);
  }
  const codeDb = codeDbRes.value;
  try {
    for (const task of tasks) {
      const repoId = pilotRepoId(task.id);
      const existingMeta = codeDb.getMeta(repoId);
      if (existingMeta.ok && existingMeta.value?.base_commit === task.base) {
        continue;
      }
      const indexed = codeDb.indexRepository({
        repoId,
        repoPath: path.join(output, 'repos', task.id),
        baseCommit: task.base,
        forceRebuild: true,
      });
      if (!indexed.ok) {
        throw new Error(`Failed to index ${task.id} in code.db: ${indexed.error.message}`);
      }
    }
  } finally {
    codeDb.close();
  }

  const rawToken = await ensureToken(tokenStorePath, tokenFilePath);
  const corpus = {
    revision: manifestBaselineSha,
    richSocket,
    continuitySocket,
    workItems,
  };
  await fs.writeFile(corpusPath, `${JSON.stringify(corpus, null, 2)}\n`, { mode: 0o600 });

  return {
    corpusPath,
    corpus,
    richDir,
    continuityDir,
    tokenStorePath,
    tokenFilePath,
    rawToken,
  };
}

async function verifyDaemons({ corpus, rawToken, sampleTask }) {
  const makeRequest = () => ({
    schema_version: 1,
    principal: {
      principal_type: 'orchestrator',
      principal_id: 'pilot-p3c',
      allowed_scopes: ['project'],
    },
    execution: {
      run_id: 'pilot-smoke',
      attempt_id: 'attempt-1',
      execution_id: 'exec-1',
      role: 'maker',
      provider: 'claude-code',
      mode: 'autonomous',
    },
    work_item: {
      work_item_id: corpus.workItems[sampleTask.id],
      workspace_id: 'pilot-p3c',
      repo_id: pilotRepoId(sampleTask.id),
      epoch: 0,
    },
    objective: sampleTask.objective,
    acceptance_criteria: [],
    repository: {
      base_sha: sampleTask.base,
      touches_paths: [...sampleTask.paths],
    },
    token_budget: 1500,
    deadline_ms: 300,
    processing_policy: {
      allowed_providers: ['claude-code', 'codex'],
      local_only: false,
      external_transmission_allowed: true,
    },
  });
  const fallback = {
    workItemId: corpus.workItems[sampleTask.id],
    objective: sampleTask.objective,
    constraints: [],
  };

  const richClient = new ContextCompilerClient({
    socketPath: corpus.richSocket,
    token: rawToken,
  });
  const contClient = new ContextCompilerClient({
    socketPath: corpus.continuitySocket,
    token: rawToken,
  });
  const [richRes, contRes] = await Promise.all([
    richClient.compile(makeRequest(), fallback),
    contClient.compile(makeRequest(), fallback),
  ]);

  if (
    richRes.degradation_reasons.includes('MEMORY_UNAVAILABLE') ||
    richRes.degradation_reasons.includes('INDEX_STALE') ||
    richRes.degradation_reasons.includes('DEADLINE_EXCEEDED')
  ) {
    throw new Error(
      `Rich daemon compile degraded unexpectedly: ${richRes.degradation_reasons.join(', ')}`,
    );
  }
  if (contRes.degradation_reasons.includes('MEMORY_UNAVAILABLE')) {
    throw new Error(
      `Continuity daemon compile degraded unexpectedly: ${contRes.degradation_reasons.join(', ')}`,
    );
  }

  return {
    rich: {
      symbols: richRes.symbols.length,
      degradations: richRes.degradation_reasons,
      codeIndexRevision: richRes.code_index_revision ?? null,
    },
    continuity: {
      symbols: contRes.symbols.length,
      degradations: contRes.degradation_reasons,
      codeIndexRevision: contRes.code_index_revision ?? null,
    },
  };
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'prepare-only': { type: 'boolean' },
      live: { type: 'boolean' },
      'output-dir': { type: 'string' },
      source: { type: 'string' },
      'allow-external': { type: 'boolean' },
      'claude-model': { type: 'string' },
      'codex-model': { type: 'string' },
      resume: { type: 'boolean' },
      'confirm-retry': { type: 'boolean' },
      seed: { type: 'string' },
    },
  });

  if (Number(Boolean(values['prepare-only'])) + Number(Boolean(values.live)) !== 1) {
    throw new Error(
      'Usage: node scripts/p3c-pilot-live.mjs (--prepare-only | --live) [--output-dir <path>] [--allow-external --claude-model <m> --codex-model <m>] [--resume] [--confirm-retry]',
    );
  }

  if (values.live) {
    if (!values['allow-external'] || !values['claude-model'] || !values['codex-model']) {
      throw new Error(
        'Refusing --live: transmission is blocked without --allow-external, --claude-model, and --codex-model',
      );
    }
  }

  const root = (
    await runGit(values.source ?? REPO_ROOT, ['rev-parse', '--show-toplevel'])
  ).stdout.trim();
  const source = await fs.realpath(root);
  const manifestPath = path.join(source, 'tests/replay/pilot-20.manifest.json');
  const manifestRaw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const tasks = await loadManifest(manifestPath);
  const output = await outputDirectory(values['output-dir'] ?? '/tmp/p3c-pilot-live', source);

  const prepared = await prepareCorpus({
    source,
    output,
    tasks,
    manifestBaselineSha: manifestRaw.frozen_at_baseline_sha,
  });

  const richProc = spawnDaemon({
    homeDir: prepared.richDir,
    socketPath: prepared.corpus.richSocket,
    tokenStorePath: prepared.tokenStorePath,
    continuityOnly: false,
  });
  const contProc = spawnDaemon({
    homeDir: prepared.continuityDir,
    socketPath: prepared.corpus.continuitySocket,
    tokenStorePath: prepared.tokenStorePath,
    continuityOnly: true,
  });

  const cleanup = async () => {
    await Promise.all([stopChild(richProc.child), stopChild(contProc.child)]);
  };
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    await Promise.all([
      waitForSocket(prepared.corpus.richSocket),
      waitForSocket(prepared.corpus.continuitySocket),
    ]);
    const smoke = await verifyDaemons({
      corpus: prepared.corpus,
      rawToken: prepared.rawToken,
      sampleTask: tasks[0],
    });

    if (values['prepare-only']) {
      const transmissionConfigured = Boolean(
        values['allow-external'] && values['claude-model'] && values['codex-model'],
      );
      process.stdout.write(
        `${JSON.stringify(
          {
            mode: 'prepare-only',
            llmCalls: 0,
            outputDir: output,
            corpusPath: prepared.corpusPath,
            tokenFile: prepared.tokenFilePath,
            tokenCapabilities: ['context:compile'],
            workItemsCount: Object.keys(prepared.corpus.workItems).length,
            transmission: transmissionConfigured ? 'configured' : 'blocked',
            smoke,
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    const cliArgs = [
      ORCH_CLI_BIN,
      'pilot',
      '--live',
      '--allow-external',
      '--claude-model',
      values['claude-model'],
      '--codex-model',
      values['codex-model'],
      '--corpus',
      prepared.corpusPath,
      '--output-dir',
      output,
      '--source',
      source,
    ];
    if (values.resume) cliArgs.push('--resume');
    if (values['confirm-retry']) cliArgs.push('--confirm-retry');
    if (values.seed !== undefined) cliArgs.push('--seed', values.seed);

    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, cliArgs, {
        cwd: source,
        stdio: 'inherit',
        env: {
          ...process.env,
          P3C_CONTEXT_TOKEN: prepared.rawToken,
        },
      });
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
    process.exitCode = exitCode;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

main().catch((error) => {
  process.stderr.write(
    `[p3c-pilot-live] ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
