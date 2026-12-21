import * as path from 'node:path';
import {
  CANCELLABLE_TASK_RUN_STATES,
  isActiveTaskRunState,
  lintPlanSpec,
} from '@memorybox/orch-core';
import {
  OrchestratorRepository,
  openOrchestratorDb,
  resolveDefaultOrchestratorHome,
  resolveDefaultStateDbPath,
} from '@memorybox/orch-persistence';
import {
  OrchestratorRunner,
  recoverOrchestratorState,
  terminateProcessGroup,
  type CheckerExecutor,
  type MakerExecutor,
} from '@memorybox/orch-runtime';
import {
  ClaudeMakerAdapter,
  CodexCheckerAdapter,
  FakeAdapter,
  FakeCheckerAdapter,
} from '@memorybox/orch-adapters';
import { loadPlanInputFile } from './plan-loader.js';

export interface OrchCliIO {
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
}

export interface RunOrchCliOptions {
  readonly io?: OrchCliIO;
  readonly makerOverride?: MakerExecutor;
  readonly checkerOverride?: CheckerExecutor;
}

interface ParsedFlags {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set(['--db', '--home', '--plan', '--adapter', '--checker', '--model']);

function parseArgs(argv: readonly string[]): ParsedFlags {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags.set(token.slice(0, eqIdx), token.slice(eqIdx + 1));
      } else if (VALUE_FLAGS.has(token)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`Flag ${token} requires a value`);
        }
        flags.set(token, next);
        i += 1;
      } else {
        flags.set(token, true);
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === 'string' ? val : undefined;
}

function getBoolFlag(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

function resolvePaths(flags: Map<string, string | boolean>): {
  readonly orchestratorHome: string;
  readonly dbPath: string;
} {
  const explicitHome = getStringFlag(flags, '--home');
  const explicitDb = getStringFlag(flags, '--db');
  if (explicitDb !== undefined) {
    const resolvedDb = path.resolve(explicitDb);
    return {
      orchestratorHome:
        explicitHome !== undefined ? path.resolve(explicitHome) : path.dirname(resolvedDb),
      dbPath: resolvedDb,
    };
  }
  const home =
    explicitHome !== undefined ? path.resolve(explicitHome) : resolveDefaultOrchestratorHome();
  return {
    orchestratorHome: home,
    dbPath: resolveDefaultStateDbPath(home),
  };
}

function buildMakerFromFlags(
  flags: Map<string, string | boolean>,
  override?: MakerExecutor,
): MakerExecutor {
  if (override !== undefined) {
    return override;
  }
  const adapterName = getStringFlag(flags, '--adapter') ?? 'claude';
  if (adapterName === 'claude') {
    return new ClaudeMakerAdapter({
      model: getStringFlag(flags, '--model'),
    });
  }
  if (adapterName === 'fake') {
    return new FakeAdapter({
      handler: () => ({
        outcome: 'COMPLETED',
        summary: 'FakeAdapter no-op CLI run',
      }),
    });
  }
  throw new Error(`Unknown adapter "${adapterName}". Expected "claude" or "fake".`);
}

function buildCheckerFromFlags(
  flags: Map<string, string | boolean>,
  override?: CheckerExecutor,
): { readonly checker?: CheckerExecutor; readonly allowDirectIntegration: boolean } {
  if (override !== undefined) {
    return { checker: override, allowDirectIntegration: false };
  }
  const adapterName = getStringFlag(flags, '--adapter') ?? 'claude';
  const defaultChecker = adapterName === 'fake' ? 'fake' : 'codex';
  const checkerName = getStringFlag(flags, '--checker') ?? defaultChecker;

  if (checkerName === 'none') {
    return { checker: undefined, allowDirectIntegration: true };
  }
  if (checkerName === 'codex') {
    return {
      checker: new CodexCheckerAdapter(),
      allowDirectIntegration: false,
    };
  }
  if (checkerName === 'fake') {
    return {
      checker: new FakeCheckerAdapter({
        provider: 'codex',
        handler: () => ({
          result: {
            verdict: 'APPROVED',
            scope_compliant: true,
            summary: 'FakeCheckerAdapter approved CLI run',
            evidence: [],
            concerns: [],
          },
        }),
      }),
      allowDirectIntegration: false,
    };
  }
  throw new Error(`Unknown checker "${checkerName}". Expected "codex", "fake", or "none".`);
}

function printHelp(io: OrchCliIO): void {
  io.stdout(
    [
      'Usage: orch <command> [options]',
      '',
      'Commands:',
      '  orch lint <plan.json|plan.yaml> [--json]',
      '  orch import <plan.json|plan.yaml> [--db <path>] [--home <dir>] [--json]',
      '  orch run [--plan <plan_id>] [--adapter claude|fake] [--checker codex|fake|none] [--db <path>] [--home <dir>] [--json]',
      '  orch status [--plan <plan_id>] [--db <path>] [--home <dir>] [--json]',
      '  orch resume [--plan <plan_id>] [--adapter claude|fake] [--checker codex|fake|none] [--db <path>] [--home <dir>] [--json]',
      '  orch cancel <run_id|plan_id> [--db <path>] [--home <dir>] [--json]',
      '',
    ].join('\n'),
  );
}

export async function runOrchCli(
  argv: readonly string[],
  options: RunOrchCliOptions = {},
): Promise<number> {
  const io: OrchCliIO = options.io ?? {
    stdout: (chunk) => process.stdout.write(chunk),
    stderr: (chunk) => process.stderr.write(chunk),
  };

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printHelp(io);
    return 0;
  }

  const command = argv[0]!;
  let parsed: ParsedFlags;
  try {
    parsed = parseArgs(argv.slice(1));
  } catch (err) {
    io.stderr(`[orch] ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const asJson = getBoolFlag(parsed.flags, '--json');

  try {
    if (command === 'lint') {
      const filePath = parsed.positionals[0];
      if (filePath === undefined) {
        io.stderr('[orch] Usage: orch lint <plan.json|plan.yaml> [--json]\n');
        return 2;
      }
      const rawPlan = await loadPlanInputFile(filePath);
      const result = lintPlanSpec(rawPlan);
      if (asJson) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.valid) {
        io.stdout(`Plan "${result.plan!.plan_id}" is VALID\n`);
        io.stdout(`  spec_hash: ${result.spec_hash}\n`);
        io.stdout(`  order: ${result.topological_order!.join(' -> ')}\n`);
        for (const r of result.task_risks) {
          io.stdout(
            `  task ${r.task_id}: derived_risk=${r.derived_risk_level}, effective_risk=${r.effective_risk_level}\n`,
          );
        }
      } else {
        io.stderr(`Plan lint FAILED (${result.errors.length} error(s)):\n`);
        for (const err of result.errors) {
          io.stderr(`  - [${err.code}] ${err.path}: ${err.message}\n`);
        }
      }
      return result.valid ? 0 : 1;
    }

    if (command === 'import') {
      const filePath = parsed.positionals[0];
      if (filePath === undefined) {
        io.stderr('[orch] Usage: orch import <plan.json|plan.yaml> [--db <path>] [--json]\n');
        return 2;
      }
      const rawPlan = await loadPlanInputFile(filePath);
      const lint = lintPlanSpec(rawPlan);
      if (!lint.valid) {
        if (asJson) {
          io.stdout(`${JSON.stringify(lint, null, 2)}\n`);
        } else {
          for (const err of lint.errors) {
            io.stderr(`  - [${err.code}] ${err.path}: ${err.message}\n`);
          }
        }
        return 1;
      }

      const { dbPath } = resolvePaths(parsed.flags);
      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const imported = repo.importPlan(lint.plan!, lint.spec_hash!, lint.task_risks);
        if (asJson) {
          io.stdout(
            `${JSON.stringify(
              {
                plan_id: imported.plan.plan_id,
                spec_hash: imported.plan.spec_hash,
                already_imported: imported.alreadyImported,
                runs: imported.runs.map((r) => ({
                  run_id: r.run_id,
                  task_id: r.task_id,
                  state: r.state,
                  target_ref: r.target_ref,
                })),
              },
              null,
              2,
            )}\n`,
          );
        } else {
          io.stdout(
            `${imported.alreadyImported ? 'Already imported' : 'Imported'} plan "${imported.plan.plan_id}" (${imported.runs.length} run(s), spec_hash=${imported.plan.spec_hash})\n`,
          );
        }
        return 0;
      } finally {
        handle.close();
      }
    }

    if (command === 'status') {
      const { dbPath } = resolvePaths(parsed.flags);
      const planId = getStringFlag(parsed.flags, '--plan');
      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const plans =
          planId !== undefined ? [repo.getPlan(planId)].filter(Boolean) : repo.listPlans();
        const runs = repo.listTaskRuns(planId);
        const openIntents = repo.listOpenIntegrationIntents();
        const providerHealth = repo.listProviderHealth();

        const payload = {
          sqlite_version: handle.sqliteVersion,
          db_path: handle.dbPath,
          plans,
          runs,
          open_integration_intents: openIntents,
          provider_health: providerHealth,
        };

        if (asJson) {
          io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          io.stdout(`Orchestrator state (${handle.dbPath}, SQLite ${handle.sqliteVersion})\n`);
          io.stdout(
            `Plans: ${plans.length}, Runs: ${runs.length}, Open Intents: ${openIntents.length}\n`,
          );
          for (const run of runs) {
            io.stdout(
              `  ${run.run_id} [${run.plan_id}/${run.task_id}] state=${run.state} fencing=${run.fencing_token} repair=${run.repair_attempts_used} model=${run.model_calls_used}\n`,
            );
          }
        }
        return 0;
      } finally {
        handle.close();
      }
    }

    if (command === 'run' || command === 'resume') {
      const { orchestratorHome, dbPath } = resolvePaths(parsed.flags);
      const planId = getStringFlag(parsed.flags, '--plan');
      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const maker = buildMakerFromFlags(parsed.flags, options.makerOverride);
        const { checker, allowDirectIntegration } = buildCheckerFromFlags(
          parsed.flags,
          options.checkerOverride,
        );
        const runner = new OrchestratorRunner({
          repo,
          orchestratorHome,
          maker,
          checker,
          allowDirectIntegration,
        });
        const summary = await runner.runAll({ planId });
        if (asJson) {
          io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
        } else {
          io.stdout(
            `[orch ${command}] recovered=${summary.recovery.recoveredRuns.length}, processed=${summary.processedRuns.length}\n`,
          );
          for (const run of summary.finalRuns) {
            io.stdout(
              `  ${run.run_id} [${run.plan_id}/${run.task_id}] state=${run.state}${run.integrated_commit ? ` commit=${run.integrated_commit.slice(0, 10)}` : ''}${run.blocked_reason ? ` reason=${run.blocked_reason}` : ''}\n`,
            );
          }
        }
        return 0;
      } finally {
        handle.close();
      }
    }

    if (command === 'cancel') {
      const targetId = parsed.positionals[0];
      if (targetId === undefined) {
        io.stderr('[orch] Usage: orch cancel <run_id|plan_id> [--db <path>] [--json]\n');
        return 2;
      }
      const { orchestratorHome, dbPath } = resolvePaths(parsed.flags);
      const handle = openOrchestratorDb({ dbPath });
      try {
        const repo = new OrchestratorRepository(handle.db);
        const singleRun = repo.getTaskRun(targetId);
        const targetRuns = singleRun !== null ? [singleRun] : repo.listTaskRuns(targetId);

        if (targetRuns.length === 0) {
          io.stderr(`[orch] No TaskRun or Plan found matching "${targetId}"\n`);
          return 1;
        }

        const cancelledIds: string[] = [];
        for (const run of targetRuns) {
          let current = repo.getTaskRun(run.run_id)!;
          if (isActiveTaskRunState(current.state)) {
            // Terminate verified child processes & recover before cancelling
            for (const exec of repo.listSpawnedExecutions(current.run_id)) {
              if (exec.pid !== null) {
                await terminateProcessGroup({
                  pid: exec.pid,
                  pgid: exec.pgid,
                  expectedStartTime: exec.proc_start_time,
                });
              }
            }
            await recoverOrchestratorState({
              repo,
              orchestratorHome,
              planId: current.plan_id,
            });
            current = repo.getTaskRun(run.run_id)!;
          }

          if (CANCELLABLE_TASK_RUN_STATES.has(current.state)) {
            repo.transitionTaskRun({
              runId: current.run_id,
              toState: 'CANCELLED',
              eventType: 'run.cancelled',
              eventPayload: { requested_target: targetId },
              updates: { completed_at: new Date().toISOString() },
            });
            cancelledIds.push(current.run_id);
          }
        }

        if (asJson) {
          io.stdout(`${JSON.stringify({ target: targetId, cancelled: cancelledIds }, null, 2)}\n`);
        } else {
          io.stdout(`Cancelled ${cancelledIds.length} run(s) for "${targetId}"\n`);
        }
        return 0;
      } finally {
        handle.close();
      }
    }

    io.stderr(`[orch] Unknown command "${command}". Run "orch --help".\n`);
    return 2;
  } catch (err) {
    io.stderr(`[orch] Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
