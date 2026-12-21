import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import process from 'node:process';
import { extendGateCatalog } from '../../packages/orch-core/dist/index.js';
import {
  OrchestratorRepository,
  openOrchestratorDb,
} from '../../packages/orch-persistence/dist/index.js';
import { OrchestratorRunner, runGit } from '../../packages/orch-runtime/dist/index.js';
import { FakeAdapter } from '../../packages/orch-adapters/dist/index.js';

const mode = process.argv[2];
const dbPath = process.argv[3];
const orchHome = process.argv[4];
const planId = process.argv[5];

if (!mode || !dbPath || !orchHome || !planId) {
  process.stderr.write(
    'Usage: node recovery-worker-harness.mjs <mode> <dbPath> <orchHome> <planId>\n',
  );
  process.exit(2);
}

const handle = openOrchestratorDb({ dbPath });
const repo = new OrchestratorRepository(handle.db);

const slowGateCatalog = extendGateCatalog({
  slow_gate: {
    id: 'slow_gate',
    kind: 'command',
    description: 'Deterministic slow gate for kill-9 recovery testing',
    defaultTimeoutMs: 60_000,
    allowedArgs: [],
    buildCommand: () => ({
      executable: process.execPath,
      argv: ['-e', 'setInterval(() => {}, 1000)'],
    }),
  },
});

async function pauseForever() {
  await new Promise(() => {
    // Wait until parent sends SIGKILL (kill -9)
  });
}

let maker;
let hooks = {};
let catalog = undefined;

if (mode === 'kill-executing') {
  maker = new FakeAdapter({
    handler: () => ({
      customAction: async (ctx) => {
        // 1. Staged file
        await fs.writeFile(
          path.join(ctx.worktreePath, 'src', 'staged.ts'),
          'export const staged = "preserved-staged";\n',
          'utf8',
        );
        await runGit(ctx.worktreePath, ['add', 'src/staged.ts']);

        // 2. Unstaged modification of tracked file
        await fs.writeFile(
          path.join(ctx.worktreePath, 'src', 'app.ts'),
          'export const version = "preserved-unstaged";\n',
          'utf8',
        );

        // 3. Brand-new untracked file
        await fs.writeFile(
          path.join(ctx.worktreePath, 'src', 'untracked-new.ts'),
          'export const untracked = "preserved-untracked";\n',
          'utf8',
        );

        // 4. Renamed tracked file
        await runGit(ctx.worktreePath, ['mv', 'src/rename-me.ts', 'src/renamed.ts']);
      },
      spawnCommand: {
        executable: process.execPath,
        argv: ['-e', 'setInterval(() => {}, 1000)'],
      },
    }),
  });

  // Intercept execution spawn to notify parent with child PID as soon as SQLite has it persisted.
  const origRecordSpawned = repo.recordExecutionSpawned.bind(repo);
  repo.recordExecutionSpawned = (input) => {
    const rec = origRecordSpawned(input);
    process.stdout.write(`READY_FOR_SIGKILL:${String(rec.pid ?? 0)}\n`);
    return rec;
  };
} else if (mode === 'kill-gate') {
  catalog = slowGateCatalog;
  maker = new FakeAdapter({
    handler: () => ({
      edits: [
        {
          path: 'src/app.ts',
          content: 'export const version = "edited-before-gate-kill";\n',
        },
      ],
    }),
  });
  hooks = {
    onGateProcessSpawned: (execId) => {
      const exec = repo.listSpawnedExecutions().find((e) => e.execution_id === execId);
      process.stdout.write(`READY_FOR_SIGKILL:${String(exec?.pid ?? 0)}\n`);
    },
  };
} else if (mode === 'kill-integrating-before-ref') {
  maker = new FakeAdapter({
    handler: () => ({
      edits: [{ path: 'src/app.ts', content: 'export const version = "v2-before-ref";\n' }],
    }),
  });
  hooks = {
    onBeforeUpdateRef: async (info) => {
      process.stdout.write(`READY_FOR_SIGKILL:${info.integrationId}:${info.candidateCommit}\n`);
      await pauseForever();
    },
  };
} else if (mode === 'kill-integrating-after-ref') {
  maker = new FakeAdapter({
    handler: () => ({
      edits: [{ path: 'src/app.ts', content: 'export const version = "v2-after-ref";\n' }],
    }),
  });
  hooks = {
    onAfterUpdateRef: async (info) => {
      process.stdout.write(`READY_FOR_SIGKILL:${info.integrationId}:${info.candidateCommit}\n`);
      await pauseForever();
    },
  };
} else {
  process.stderr.write(`Unknown harness mode: ${mode}\n`);
  process.exit(2);
}

const runner = new OrchestratorRunner({
  repo,
  orchestratorHome: orchHome,
  maker,
  catalog,
  hooks,
  allowDirectIntegration: true,
});

await runner.runAll({ planId });
handle.close();
